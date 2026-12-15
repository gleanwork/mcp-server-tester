import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { gradeRun, runEval, savedRunOf } from './runEval.js';
import { ClientUnavailableError } from './clientUnavailable.js';
import { resetPluginsForTests } from '../plugins/extensions.js';
import type { Plugin } from '../plugins/plugin.js';
import type {
  ClientBatchRequest,
  ClientRunResult,
} from './evalFrameworkTypes.js';

const dirs: string[] = [];

afterEach(async () => {
  resetPluginsForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

/**
 * A two-variant eval on a session client; `prepare` plans two transcripts at open. With
 * `datasets: 2`, each variant runs two datasets (one batch each).
 */
async function fixture(
  prepare: (requests: ClientBatchRequest[]) => Promise<ClientRunResult[]>,
  {
    datasets = 1,
    judgeError,
    storeResponses = false,
  }: {
    datasets?: number;
    judgeError?: string;
    /** Store unredacted transcripts, so the run can be regraded. */
    storeResponses?: boolean;
  } = {}
) {
  // The judge's error, which a test may clear before a regrade.
  const state = { judgeError };
  const plugin: Plugin = {
    meta: { name: 'failures-test-plugin', namespace: 'test' },
    judges: {
      flaky: {
        schema: z.object({}).passthrough(),
        async evaluate() {
          if (state.judgeError) throw new Error(state.judgeError);
          return { score: 1 };
        },
      },
    },
    clients: {
      batch: {
        schema: z.object({ type: z.string() }),
        evidence: 'structured',
        async open(options) {
          const requests = ['one', 'two'].map((caseId) => ({
            ...options,
            caseId,
            trial: 0,
            input: { ...options.input, prompt: caseId },
          }));
          const transcripts = await prepare(requests);
          if (transcripts.length !== requests.length)
            throw new Error(
              'Session fixture returned an incomplete transcript set; refusing to resubmit.'
            );
          let index = 0;
          return {
            async run() {
              return {
                result: transcripts[index++]!,
                continuation: 'continue',
              };
            },
            async reset() {},
            async close() {},
          };
        },
      },
    },
    datasetSources: {
      cases: {
        schema: z.object({ type: z.string(), suffix: z.string() }),
        async load(config) {
          const { suffix } = config as unknown as { suffix: string };
          return {
            name: `cases${suffix}`,
            cases: ['one', 'two'].map((id) => ({
              id: `${id}${suffix}`,
              input: id,
              assertions: { containsText: 'OK' },
            })),
          };
        },
      },
    },
  };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-run-failures-'));
  dirs.push(dir);
  const configPath = path.join(dir, 'eval.json');
  await fs.writeFile(
    configPath,
    JSON.stringify({
      name: 'failures',
      client: 'test/client/batch',
      datasets: Array.from({ length: datasets }, (_, index) => ({
        type: 'test/dataset/cases',
        suffix: index ? `-${index + 1}` : '',
      })),
      servers: {},
      variants: [{ name: 'baseline' }, { name: 'candidate' }],
      ...(judgeError ? { judges: [{ type: 'test/judge/flaky' }] } : {}),
      ...(storeResponses ? { redactStoredResponses: false } : {}),
    })
  );
  const outputDir = path.join(dir, 'out');
  const runsDir = path.join(outputDir, 'runs');
  const base = { configPath, rootDir: dir, plugins: [plugin], outputDir };
  return {
    state,
    outputDir,
    run: (options: { grade?: false; results?: string } = {}) =>
      runEval({ ...base, ...options }),
    regrade: (run: string) => gradeRun({ ...base, run }),
    async runDirectory() {
      const [id] = await fs.readdir(runsDir);
      return path.join(runsDir, id!);
    },
    async runCount() {
      return (await fs.readdir(runsDir).catch(() => [])).length;
    },
  };
}

async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await fs.readFile(file, 'utf8')) as T;
}

interface StoredCase {
  id: string;
  variant: string;
  pass: boolean;
  error?: string;
}

async function storedRun(runDirectory: string) {
  const run = await readJson<{
    phases: unknown;
    variants: Array<{ name: string }>;
  }>(path.join(runDirectory, 'run.json'));
  const { cases } = await readJson<{ cases: StoredCase[] }>(
    path.join(runDirectory, 'results.json')
  );
  return { run, cases };
}

const ok = () => ({ finalText: 'OK', events: [] });

describe('a run that meets failures', () => {
  it('records an unavailable client as infrastructure failures and goes on', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let batches = 0;
    const f = await fixture(async (requests) => {
      batches += 1;
      if (batches === 2)
        throw new ClientUnavailableError(
          'Cowork desktop is locked by another run'
        );
      return requests.map(ok);
    });
    const result = await f.run();
    const runDirectory = await f.runDirectory();
    const { run, cases } = await storedRun(runDirectory);
    expect(run.phases).toEqual({ collect: 'complete', grade: 'complete' });
    expect(
      cases.filter((c) => c.variant === 'baseline').map((c) => c.pass)
    ).toEqual([true, true]);
    const candidate = cases.filter((c) => c.variant === 'candidate');
    expect(candidate).toHaveLength(2);
    for (const c of candidate) {
      expect(c.pass).toBe(false);
      expect(c.error).toBe(
        'Not run: the test/client/batch client was unavailable: Cowork desktop is locked by another run'
      );
    }
    // Infrastructure failures, not failed grades.
    for (const id of ['one', 'two']) {
      const trial = await readJson<{ infrastructureError: boolean }>(
        path.join(runDirectory, 'transcripts', 'candidate', id, '0.json')
      );
      expect(trial.infrastructureError).toBe(true);
    }
    const baselineTrial = await readJson<{ infrastructureError: boolean }>(
      path.join(runDirectory, 'transcripts', 'baseline', 'one', '0.json')
    );
    expect(baselineTrial.infrastructureError).toBe(false);
    expect(result.summary.variants.map((v) => v.name)).toEqual([
      'baseline',
      'candidate',
    ]);
  });

  it('never stores a credential from an unavailable client', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('MST_TEST_TOKEN', 'sk-SECRET123');
    const f = await fixture(async () => {
      throw new ClientUnavailableError('no desktop for token=sk-SECRET123');
    });
    await f.run();
    const { cases } = await storedRun(await f.runDirectory());
    expect(cases[0]?.error).toBe(
      'Not run: the test/client/batch client was unavailable: no desktop for token=[REDACTED]'
    );
    expect(JSON.stringify(cases)).not.toContain('sk-SECRET123');
    expect(console.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('sk-SECRET123')
    );
  });

  it('saves a failed run to its result store too, and names it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let batches = 0;
    const f = await fixture(async (requests) => {
      batches += 1;
      if (batches === 2) throw new Error('invalid client option: model');
      return requests.map(ok);
    });
    const store = path.join(f.outputDir, '..', 'store');
    const error: unknown = await f.run({ results: `file:${store}` }).then(
      () => undefined,
      (thrown: unknown) => thrown
    );
    expect(String(error)).toContain('invalid client option: model');
    const runDirectory = await f.runDirectory();
    expect(savedRunOf(error)).toBe(runDirectory);
    // Its machine may not outlive it: the store has what came back.
    const stored = (await fs.readdir(store, { recursive: true })).filter(
      (file) =>
        file.endsWith(`${path.basename(runDirectory)}${path.sep}run.json`)
    );
    expect(stored).toHaveLength(1);
    const run = JSON.parse(
      await fs.readFile(path.join(store, stored[0]!), 'utf8')
    ) as { phases: unknown };
    expect(run.phases).toEqual({ collect: 'failed', grade: 'partial' });
  });

  it('keeps a failed run, and names it, when its result store refuses it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let batches = 0;
    const f = await fixture(async (requests) => {
      batches += 1;
      if (batches === 2) throw new Error('invalid client option: model');
      return requests.map(ok);
    });
    // A file where the store's directory would go: every upload fails.
    const blocker = path.join(f.outputDir, '..', 'blocker');
    await fs.writeFile(blocker, '');
    const error: unknown = await f
      .run({ results: `file:${path.join(blocker, 'runs')}` })
      .then(
        () => undefined,
        (thrown: unknown) => thrown
      );
    expect(String(error)).toContain('invalid client option: model');
    const runDirectory = await f.runDirectory();
    expect(savedRunOf(error)).toBe(runDirectory);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        new RegExp(
          `^\\[mst\\] Couldn't save the failed run to the result store .*; it is in ${runDirectory.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: `
        )
      )
    );
  });

  it("doesn't name a failed run it couldn't save", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let batches = 0;
    const f = await fixture(async (requests) => {
      batches += 1;
      if (batches === 2) {
        // The run's directory is gone, and a file stands in its place.
        const runDirectory = await f.runDirectory();
        await fs.rename(runDirectory, `${runDirectory}.moved`);
        await fs.writeFile(runDirectory, '');
        throw new Error('invalid client option: model');
      }
      return requests.map(ok);
    });
    const error: unknown = await f.run().then(
      () => undefined,
      (thrown: unknown) => thrown
    );
    expect(String(error)).toContain('invalid client option: model');
    expect(savedRunOf(error)).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/^\[mst\] Couldn't save the run so far: /)
    );
  });

  it('stops on any other client error, keeping the variants that finished', async () => {
    let batches = 0;
    const f = await fixture(async (requests) => {
      batches += 1;
      if (batches === 2) throw new Error('invalid client option: model');
      return requests.map(ok);
    });
    await expect(f.run()).rejects.toThrow('invalid client option: model');
    const { run, cases } = await storedRun(await f.runDirectory());
    expect(run.phases).toEqual({ collect: 'failed', grade: 'partial' });
    expect(run.variants.map((v) => v.name)).toEqual(['baseline']);
    expect(cases.map((c) => `${c.variant}/${c.id}`)).toEqual([
      'baseline/one',
      'baseline/two',
    ]);
  });

  it('a collect-only run that stops is collect: failed, grade: skipped', async () => {
    let batches = 0;
    const f = await fixture(
      async (requests) => {
        batches += 1;
        if (batches === 2) throw new Error('invalid client option: model');
        return requests.map(ok);
      },
      { storeResponses: true }
    );
    await expect(f.run({ grade: false })).rejects.toThrow(
      'invalid client option: model'
    );
    const { run } = await storedRun(await f.runDirectory());
    expect(run.phases).toEqual({ collect: 'failed', grade: 'skipped' });
  });

  it("a regrade keeps its run's collect phase and doesn't become the latest of a run that stopped", async () => {
    let batches = 0;
    const f = await fixture(
      async (requests) => {
        batches += 1;
        if (batches === 2) throw new Error('invalid client option: model');
        return requests.map(ok);
      },
      { storeResponses: true }
    );
    await expect(f.run()).rejects.toThrow('invalid client option: model');
    const regrade = await f.regrade(await f.runDirectory());
    const { run } = await storedRun(regrade.outputDir);
    expect(run.phases).toEqual({ collect: 'failed', grade: 'complete' });
    await expect(
      fs.stat(path.join(f.outputDir, 'latest.json'))
    ).rejects.toThrow();
  });

  it('leaves out the cases of a variant that failed partway', async () => {
    let batches = 0;
    const f = await fixture(
      async (requests) => {
        batches += 1;
        // The candidate's second dataset breaks the contract: fewer transcripts.
        return batches === 4 ? [] : requests.map(ok);
      },
      { datasets: 2 }
    );
    await expect(f.run()).rejects.toThrow('incomplete transcript set');
    const { run, cases } = await storedRun(await f.runDirectory());
    expect(run.phases).toEqual({ collect: 'failed', grade: 'partial' });
    expect(run.variants.map((v) => v.name)).toEqual(['baseline']);
    expect(new Set(cases.map((c) => c.variant))).toEqual(new Set(['baseline']));
    expect(cases).toHaveLength(4);
  });

  it('writes no run when nothing finished', async () => {
    const f = await fixture(async () => {
      throw new Error('invalid client option: model');
    });
    await expect(f.run()).rejects.toThrow('invalid client option: model');
    expect(await f.runCount()).toBe(0);
  });

  it('leaves a trial a judge failed on ungraded, not failed', async () => {
    const f = await fixture(async (requests) => requests.map(ok), {
      judgeError: 'Cannot find package @anthropic-ai/sdk',
    });
    const result = await f.run();
    const runDirectory = await f.runDirectory();
    const { run, cases } = await storedRun(runDirectory);
    // A regrade would finish these.
    expect(run.phases).toEqual({ collect: 'complete', grade: 'partial' });
    expect(cases[0]?.error).toBe(
      'Not graded: judge: Judge "test/judge/flaky" error: Cannot find package @anthropic-ai/sdk'
    );
    const trial = await readJson<{
      infrastructureError: boolean;
      ending: unknown;
      gradingError?: string;
    }>(path.join(runDirectory, 'transcripts', 'baseline', 'one', '0.json'));
    // The client's attempt ended fine: a trial, just not graded (ADR 0010).
    expect(trial.infrastructureError).toBe(false);
    expect(trial.ending).toEqual({ kind: 'trial' });
    expect(trial.gradingError).toBeDefined();
    // The other graders' scores, and the judge's error, are kept.
    const graders = await fs.readdir(path.join(runDirectory, 'scores'));
    expect(graders.sort()).toEqual(
      ['containsText', 'judge.test/judge/flaky'].map(encodeURIComponent).sort()
    );
    // No judge verdict to report; the trial pass rate leaves them out too.
    const baseline = result.summary.variants[0]!;
    expect(baseline.result?.caseResults.every((c) => !c.pass)).toBe(true);
    expect(baseline.metrics).not.toHaveProperty('judge_pass_rate');
    expect(baseline.metrics).not.toHaveProperty('trial_pass_rate');
  });

  it('a regrade of a grade: partial run finishes the trials a judge failed on', async () => {
    const f = await fixture(async (requests) => requests.map(ok), {
      judgeError: 'rate limited',
      storeResponses: true,
    });
    await f.run();
    const source = await f.runDirectory();
    expect((await storedRun(source)).run.phases).toEqual({
      collect: 'complete',
      grade: 'partial',
    });
    f.state.judgeError = undefined;
    const regrade = await f.regrade(source);
    const { run, cases } = await storedRun(regrade.outputDir);
    expect(run.phases).toEqual({ collect: 'complete', grade: 'complete' });
    expect(cases).toHaveLength(4);
    expect(cases.every((c) => c.pass && c.error === undefined)).toBe(true);
    // Now complete, the regrade is the latest.
    expect(
      (await readJson<{ runId: string }>(path.join(f.outputDir, 'latest.json')))
        .runId
    ).toBe(path.basename(regrade.outputDir));
  });

  it('still fails a trial another grader failed, when a judge errors', async () => {
    const f = await fixture(
      async (requests) =>
        requests.map(() => ({ finalText: 'NOPE', events: [] })),
      { judgeError: 'rate limited' }
    );
    await f.run();
    const runDirectory = await f.runDirectory();
    const { run, cases } = await storedRun(runDirectory);
    // The assertion's fail settles the case: a graded fail, not "not
    // graded". The judge still has no verdict, so the grading is partial:
    // `mst grade --resume` would run that judge.
    expect(run.phases).toEqual({ collect: 'complete', grade: 'partial' });
    expect(cases[0]?.pass).toBe(false);
    expect(cases[0]?.error).toBeUndefined();
    const trial = await readJson<{ infrastructureError: boolean }>(
      path.join(runDirectory, 'transcripts', 'baseline', 'one', '0.json')
    );
    expect(trial.infrastructureError).toBe(false);
  });

  it('saves the run after each variant, while later variants run', async () => {
    let seen: { phases: unknown; variants: string[] } | undefined;
    let batches = 0;
    const f = await fixture(async (requests) => {
      batches += 1;
      if (batches === 2) {
        const { run, cases } = await storedRun(await f.runDirectory());
        seen = {
          phases: run.phases,
          variants: [...new Set(cases.map((c) => c.variant))],
        };
      }
      return requests.map(ok);
    });
    await f.run();
    expect(seen).toEqual({
      phases: { collect: 'partial', grade: 'partial' },
      variants: ['baseline'],
    });
  });
});
