import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resumeRun, runEval, savedRunOf } from './runEval.js';
import { shardOf } from './runners/shardedCollect.js';
import { resetPluginsForTests } from '../plugins/extensions.js';
import { readyStdioServer } from '../../tests/mocks/readyServers.js';

const mock = (name: string) =>
  fileURLToPath(new URL(`../../tests/mocks/${name}`, import.meta.url));
const CASES = ['alpha', 'bravo', 'charlie', 'delta'];
const dirs: string[] = [];

afterEach(async () => {
  resetPluginsForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

/** Four cases, two variants, on the shard-test client, in fork/runner/children. */
async function fixture({
  redact = true,
  extra = {},
  cases = CASES,
}: {
  redact?: boolean;
  extra?: Record<string, unknown>;
  cases?: string[];
} = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-run-shards-'));
  dirs.push(dir);
  await fs.writeFile(
    path.join(dir, 'cases.json'),
    JSON.stringify({
      name: 'cases',
      cases: cases.map((id) => ({
        id,
        input: id,
        assertions: { containsText: 'then' },
      })),
    })
  );
  const configPath = path.join(dir, 'eval.json');
  await fs.writeFile(
    configPath,
    JSON.stringify({
      name: 'shards',
      plugins: [mock('forkRunnerPlugin.ts'), mock('shardTestPlugin.ts')],
      client: 'shard-test/client/probe',
      datasets: ['./cases.json'],
      servers: {},
      variants: [{ name: 'baseline' }, { name: 'candidate' }],
      ...(redact ? {} : { redactStoredResponses: false }),
      ...extra,
    })
  );
  const outputDir = path.join(dir, 'out');
  const readJson = async <T>(file: string) =>
    JSON.parse(await fs.readFile(file, 'utf8')) as T;
  return {
    outputDir,
    readJson,
    resume: (
      run: string,
      runnerOptions?: Record<string, string>,
      runner?: string,
      grade?: false
    ) =>
      resumeRun({
        configPath,
        rootDir: dir,
        outputDir,
        run,
        ...(runnerOptions ? { runnerOptions } : {}),
        ...(runner ? { runner } : {}),
        ...(grade === false ? { grade } : {}),
      }),
    run: (runnerOptions: Record<string, string>, grade = true) =>
      runEval({
        configPath,
        rootDir: dir,
        outputDir,
        runner: 'fork/runner/children',
        runnerOptions,
        ...(grade ? {} : { grade: false }),
      }),
  };
}

interface StoredCase {
  id: string;
  variant: string;
  pass: boolean;
  error?: string;
}

describe('a run in a runner with shards', () => {
  it('collects every variant on shards and gathers one run', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const f = await fixture();
    const result = await f.run({ shards: '2' });

    expect(result.summary.metrics).toMatchObject({ passed: 8, total: 8 });
    const run = await f.readJson<{
      runner: Record<string, unknown>;
      phases: unknown;
    }>(path.join(result.outputDir, 'run.json'));
    expect(run.runner).toMatchObject({
      name: 'fork/runner/children',
      shards: 2,
    });
    expect(run.phases).toEqual({ collect: 'complete', grade: 'complete' });
    // A complete run becomes the eval's latest.
    await expect(
      fs.stat(path.join(f.outputDir, 'latest.json'))
    ).resolves.toBeDefined();
    const transcripts = (
      await fs.readdir(path.join(result.outputDir, 'transcripts'), {
        recursive: true,
      })
    ).filter((name) => name.endsWith('.json'));
    expect(transcripts).toHaveLength(8);
  }, 60_000);

  it("saves the run's trials before failing when the runner can't close", async () => {
    const logged: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
      logged.push(String(line));
    });
    const f = await fixture();
    const error: unknown = await f
      .run({ shards: '2', failClose: 'Account shutdown failed.' })
      .then(
        () => undefined,
        (thrown: unknown) => thrown
      );
    expect(String(error)).toMatch(
      /^Error: The runner couldn't close after collecting: Account shutdown failed\. Run \S+ was saved to .+\.$/
    );
    expect(logged).toContain(
      "[mst] the runner couldn't close: Account shutdown failed."
    );
    const [runId] = await fs.readdir(path.join(f.outputDir, 'runs'));
    // `mst run` names it, so a detached run's coordinator goes on with it.
    expect(savedRunOf(error)).toBe(path.join(f.outputDir, 'runs', runId!));
    const { cases } = await f.readJson<{ cases: StoredCase[] }>(
      path.join(f.outputDir, 'runs', runId!, 'results.json')
    );
    expect(cases).toHaveLength(CASES.length * 2);
    expect(cases.every((stored) => stored.pass)).toBe(true);
  }, 60_000);

  it('fails the run when the runner closes with an empty error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const f = await fixture();
    await expect(f.run({ shards: '1', failClose: '' })).rejects.toThrow(
      /^The runner couldn't close after collecting: it gave no reason\. Run /
    );
  }, 60_000);

  it("marks a lost shard's trials missing, not failed, and leaves the run partial", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const f = await fixture();
    const lost = CASES.filter((id) => shardOf(id, 2) === 1);
    expect(lost.length).toBeGreaterThan(0);

    const result = await f.run({ shards: '2', fail: '1' });

    const { cases } = await f.readJson<{ cases: StoredCase[] }>(
      path.join(result.outputDir, 'results.json')
    );
    for (const stored of cases) {
      if (lost.includes(stored.id))
        expect(stored.error).toMatch(
          /^Missing: shard 2 ended before this trial came back \(Couldn't create a machine for shard 2: machine 1 never came up\)\.$/
        );
      else expect(stored).toMatchObject({ pass: true });
    }
    // Missing trials aren't failures: their cases are incomplete, and left
    // out of the counts and the pass rate.
    expect(result.summary.metrics).toMatchObject({
      total: (CASES.length - lost.length) * 2,
      passed: (CASES.length - lost.length) * 2,
      failed: 0,
      passRate: 1,
      incomplete: lost.length * 2,
    });
    const run = await f.readJson<{ phases: unknown }>(
      path.join(result.outputDir, 'run.json')
    );
    expect(run.phases).toEqual({ collect: 'partial', grade: 'complete' });
    await expect(
      fs.stat(path.join(f.outputDir, 'latest.json'))
    ).rejects.toThrow();
  }, 60_000);

  it('--resume collects only the missing trials and completes the run', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const f = await fixture({ redact: false });
    const lost = CASES.filter((id) => shardOf(id, 2) === 1);
    const partial = await f.run({ shards: '2', fail: '1' });
    const runId = path.basename(partial.outputDir);
    log.mockClear();

    // The run's own runner and options, without the failure.
    const resumed = await f.resume(runId, { shards: '2' });

    expect(resumed.outputDir).toBe(partial.outputDir);
    expect(resumed.summary.metrics).toMatchObject({
      total: 8,
      passed: 8,
      failed: 0,
    });
    expect(resumed.summary.metrics).not.toHaveProperty('incomplete');
    // Only the lost shard's trials ran again.
    const collected = log.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => / collected$/.test(line));
    expect(collected).toHaveLength(lost.length * 2);
    for (const line of collected)
      expect(lost.some((id) => line.includes(` ${id} `))).toBe(true);
    const run = await f.readJson<{ phases: unknown; gradedFrom?: string }>(
      path.join(resumed.outputDir, 'run.json')
    );
    expect(run.phases).toEqual({ collect: 'complete', grade: 'complete' });
    expect(run.gradedFrom).toBeUndefined();
    // Complete now, so it is the eval's latest.
    const latest = await f.readJson<{ runId: string }>(
      path.join(f.outputDir, 'latest.json')
    );
    expect(latest.runId).toBe(runId);
    // Every stored transcript, the ones collected before the resume too,
    // keeps what the client recorded beyond its events.
    const transcripts = (
      await fs.readdir(path.join(resumed.outputDir, 'transcripts'), {
        recursive: true,
      })
    ).filter((name) => name.endsWith('.json'));
    expect(transcripts).toHaveLength(8);
    for (const name of transcripts) {
      const { caseId, transcript } = await f.readJson<{
        caseId: string;
        transcript: Record<string, unknown>;
      }>(path.join(resumed.outputDir, 'transcripts', name));
      expect(transcript).toMatchObject({
        startedAt: '2026-01-01T00:00:00.000Z',
        completedAt: '2026-01-01T00:00:02.000Z',
        modelCalls: [{ requestId: `req-${caseId}` }],
        hostTelemetry: {
          events: [{ attributes: { request_id: `req-${caseId}` } }],
        },
      });
    }

    await expect(f.resume(runId)).rejects.toThrow(
      `Run ${runId} has no trials to collect again: there is nothing to resume.`
    );
  }, 90_000);

  it('--resume records the trials it collects as the run recorded its own (ADR 0023)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cases = ['record-a', 'record-b', 'record-c', 'record-d'];
    const lost = cases.filter((id) => shardOf(id, 2) === 1);
    expect(lost.length).toBeGreaterThan(0);
    const f = await fixture({
      redact: false,
      cases,
      extra: {
        client: 'shard-test/client/batch',
        variants: [{ name: 'only' }],
      },
    });
    // `--record`, not the config's `record`: only run.json keeps it.
    const partial = await runEval({
      configPath: path.join(path.dirname(f.outputDir), 'eval.json'),
      rootDir: path.dirname(f.outputDir),
      outputDir: f.outputDir,
      runner: 'fork/runner/children',
      runnerOptions: { shards: '2', fail: '1' },
      record: 'screen',
    });
    const runId = path.basename(partial.outputDir);
    const stored = () =>
      f.readJson<{ record?: string }>(path.join(partial.outputDir, 'run.json'));
    expect((await stored()).record).toBe('screen');

    const resumed = await f.resume(runId, { shards: '2' });

    const { cases: results } = await f.readJson<{
      cases: Array<{ id: string; response?: { response?: string } }>;
    }>(path.join(resumed.outputDir, 'results.json'));
    expect(results).toHaveLength(cases.length);
    for (const result of results)
      expect(result.response?.response).toBe('record screen then');
    expect((await stored()).record).toBe('screen');
  }, 90_000);

  it('--resume collects an infrastructure failure a retry can help, and keeps one it cannot (ADR 0010)', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const f = await fixture({
      redact: false,
      cases: ['alpha', 'flaky-once', 'truncated'],
      extra: { variants: [{ name: 'baseline' }] },
    });
    const marker = path.join(path.dirname(f.outputDir), 'flaky-once.marker');
    vi.stubEnv('SHARD_TEST_FLAKY_ONCE', marker);

    const first = await f.run({ shards: '1' });
    const runId = path.basename(first.outputDir);
    // Both failures are incomplete cases, neither passed nor failed. Every
    // shard came back, so the run collected everything it could.
    expect(first.summary.metrics).toMatchObject({
      total: 1,
      passed: 1,
      failed: 0,
      incomplete: 2,
    });
    const trial = (name: string) =>
      f.readJson<{ ending: unknown; infrastructureError: boolean }>(
        path.join(first.outputDir, 'transcripts', 'baseline', name, '0.json')
      );
    expect(await trial('flaky-once')).toMatchObject({
      infrastructureError: true,
      ending: { kind: 'infrastructure', broke: 'network', retryable: true },
    });
    expect(await trial('truncated')).toMatchObject({
      infrastructureError: true,
      ending: { kind: 'infrastructure', broke: 'setup', retryable: false },
    });
    log.mockClear();

    const resumed = await f.resume(runId, { shards: '1' });

    // Only the network failure ran again, and passed this time.
    const collected = log.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => / collected$/.test(line));
    expect(collected).toHaveLength(1);
    expect(collected[0]).toContain(' flaky-once ');
    expect(resumed.summary.metrics).toMatchObject({
      total: 2,
      passed: 2,
      incomplete: 1,
    });
    // What remains needs a fix, not another resume.
    await expect(f.resume(runId, { shards: '1' })).rejects.toThrow(
      `Run ${runId} has no trials to collect again: there is nothing to resume. 1 trials ended in infrastructure failures a retry can't help: fix the eval, the case or the setup, and run it again.`
    );
  }, 90_000);

  it("fails a trial on a worker that called a tool its read-only server didn't list", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const f = await fixture({
      redact: false,
      cases: ['alpha', 'unlisted-write'],
      extra: {
        servers: { docs: readyStdioServer() },
        variants: [{ name: 'baseline' }],
      },
    });
    const result = await f.run({ shards: '1' });
    expect(result.summary.metrics).toMatchObject({ passed: 1, incomplete: 1 });
    const trial = await f.readJson<{ ending: unknown; error?: string }>(
      path.join(
        result.outputDir,
        'transcripts',
        'baseline',
        'unlisted-write',
        '0.json'
      )
    );
    expect(trial).toMatchObject({
      ending: { kind: 'infrastructure', broke: 'setup', retryable: false },
    });
    expect(trial.error).toMatch(/^The client called docs\.save/);
  }, 60_000);

  it('--resume refuses to collect in the local runner', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const f = await fixture({ redact: false });
    const partial = await f.run({ shards: '2', fail: '1' });
    const runId = path.basename(partial.outputDir);

    await expect(f.resume(runId, undefined, 'local')).rejects.toThrow(
      /^Run \S+ has \d+ trials? to collect, but a resume collects trials only in a runner with machines, and this one would run locally\. Name one with --runner, or run those cases again with mst run --case\.$/
    );
    // The partial run is left as it was.
    const run = await f.readJson<{ phases: unknown }>(
      path.join(partial.outputDir, 'run.json')
    );
    expect(run.phases).toMatchObject({ collect: 'partial' });
  }, 90_000);

  it.each([
    ['without --no-grade', undefined],
    ['with --no-grade', false as const],
  ])(
    '--resume %s leaves a run collected with --no-grade ungraded',
    async (_label, grade) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const f = await fixture({ redact: false });
      const partial = await f.run({ shards: '2', fail: '1' }, false);
      const runId = path.basename(partial.outputDir);

      const resumed = await f.resume(runId, { shards: '2' }, undefined, grade);

      expect(resumed.summary.graded).toBe(false);
      const run = await f.readJson<{ phases: unknown }>(
        path.join(resumed.outputDir, 'run.json')
      );
      // Graded later, with `mst grade` (and its --runner), not by the resume.
      expect(run.phases).toEqual({ collect: 'complete', grade: 'skipped' });
    },
    90_000
  );

  it('--resume --no-grade refuses a run that was graded, and leaves it as it was', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const f = await fixture({ redact: false });
    const partial = await f.run({ shards: '2', fail: '1' });
    const runId = path.basename(partial.outputDir);

    await expect(
      f.resume(runId, { shards: '2' }, undefined, false)
    ).rejects.toThrow(
      `Run ${runId} was started with grading, and --resume completes a run as it was started, so it grades the run again: drop --no-grade.`
    );
    const run = await f.readJson<{ phases: unknown }>(
      path.join(partial.outputDir, 'run.json')
    );
    expect(run.phases).toEqual({ collect: 'partial', grade: 'complete' });
  }, 90_000);

  it('keeps run-wide limits across shards', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const f = await fixture({
      extra: {
        model: 'claude-test',
        clientOptions: { delayMs: 300 },
        // One trial at a time on this provider, whatever the shard count.
        limits: { providers: { anthropic: 1 } },
      },
    });
    const log = path.join(path.dirname(f.outputDir), 'trials.log');
    vi.stubEnv('SHARD_TEST_LOG', log);

    const result = await f.run({ shards: '2' });

    expect(result.summary.metrics).toMatchObject({ passed: 8, total: 8 });
    const marks = (await fs.readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => {
        const [event, prompt, at] = line.split(' ');
        return { event, prompt: prompt!, at: Number(at) };
      })
      .sort((a, b) => a.at - b.at || (a.event === 'end' ? -1 : 1));
    let running = 0;
    let most = 0;
    for (const { event } of marks) {
      running += event === 'start' ? 1 : -1;
      most = Math.max(most, running);
    }
    expect(most).toBe(1);
    // Both shards ran trials; the limit only took turns between them.
    const shards = new Set(marks.map(({ prompt }) => shardOf(prompt, 2)));
    expect(shards).toEqual(new Set([0, 1]));
  }, 90_000);

  it("can't resume a run stored redacted, which can't be graded again", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const f = await fixture();
    const partial = await f.run({ shards: '2', fail: '1' });
    await expect(
      f.resume(path.basename(partial.outputDir), { shards: '2' })
    ).rejects.toThrow('stored redacted transcripts');
  }, 60_000);
});
