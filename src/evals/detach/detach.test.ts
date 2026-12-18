import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resetPluginsForTests } from '../../plugins/extensions.js';
import { fileRunStore } from '../runStore.js';
import { evalResultStore } from '../runEval.js';
import * as runEvalIO from '../runEval.js';
import { run as runCommand } from '../../cli/commands/run/index.js';
import { detach } from './launch.js';
import {
  coordinatorPaths,
  planCommands,
  readLine,
  runPlan,
  type CoordinatorChild,
} from './coordinate.js';
import type { RunStore } from '../runStore.js';
import {
  DetachPlanSchema,
  detachKeys,
  findDetachId,
  newDetachId,
  readStatus,
  shownState,
  writeStatus,
  type DetachPlan,
  type DetachStatus,
} from './status.js';
import {
  detachTestState,
  type DetachTestState,
} from '../../../tests/mocks/detachPlugin.js';

const mock = (name: string) =>
  fileURLToPath(new URL(`../../../tests/mocks/${name}`, import.meta.url));
const dirs: string[] = [];

afterEach(async () => {
  resetPluginsForTests();
  vi.restoreAllMocks();
  delete (globalThis as { __detachTest?: DetachTestState }).__detachTest;
  await Promise.all(
    dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-detach-test-'));
  dirs.push(dir);
  return dir;
}

function plan(overrides: Partial<DetachPlan> = {}): DetachPlan {
  return DetachPlanSchema.parse({
    format: 1,
    id: 'd20261020T120000Z-abc123',
    evalName: 'cowork',
    command: 'run',
    config: 'eval.json',
    runner: 'acme/runner/cloud-vm',
    runnerOptions: ['shards=20'],
    results: 'gs://bucket/evals',
    store: 'acme/credential-store/secrets',
    runArgs: ['--trials', '1'],
    noGrade: true,
    gradeRunner: true,
    resumes: 1,
    secrets: true,
    finish: ['delete-me'],
    createdAt: '2026-10-20T12:00:00.000Z',
    ...overrides,
  });
}

/** A fake `mst` that prints each command's scripted lines. */
function fakeMst(scripts: string[][]) {
  const calls: string[][] = [];
  let interrupted = 0;
  return {
    calls,
    interrupted: () => interrupted,
    mst(args: string[]): CoordinatorChild {
      calls.push(args);
      const lines = scripts.shift() ?? [];
      return {
        lines: (async function* () {
          for (const line of lines) {
            await new Promise((resolve) => setTimeout(resolve, 1));
            yield line;
          }
        })(),
        exit: Promise.resolve(0),
        interrupt: () => (interrupted += 1),
      };
    },
  };
}

describe('detached run status', () => {
  it('names a detached run by time and a random end, and finds it by that end', async () => {
    const id = newDetachId(new Date('2026-10-20T12:34:56.789Z'));
    expect(id).toMatch(/^d20261020T123456Z-[0-9a-f]{6}$/);
    const store = fileRunStore(await tempDir());
    const status: DetachStatus = {
      format: 1,
      id,
      evalName: 'cowork',
      command: 'run',
      state: 'running',
      machine: 'vm',
      runner: 'acme/runner/cloud-vm',
      createdAt: '2026-10-20T12:34:56.789Z',
      updatedAt: '2026-10-20T12:34:56.789Z',
      collected: 3,
      graded: 0,
      lines: [],
    };
    await writeStatus(store, status);
    expect(await findDetachId(store, 'cowork', id.slice(-6))).toBe(id);
    expect(await readStatus(store, 'cowork', id)).toEqual(status);
    await expect(findDetachId(store, 'cowork', 'ffffff')).rejects.toThrow(
      /No detached run of cowork matches "ffffff"/
    );
  });

  it('shows a running coordinator that stopped reporting as lost', () => {
    const status = {
      state: 'running',
      updatedAt: '2026-10-20T12:00:00.000Z',
    } as DetachStatus;
    expect(shownState(status, Date.parse('2026-10-20T12:04:00.000Z'))).toBe(
      'running'
    );
    expect(shownState(status, Date.parse('2026-10-20T12:06:00.000Z'))).toBe(
      'lost'
    );
    expect(
      shownState(
        { ...status, state: 'done' },
        Date.parse('2026-10-20T13:00:00.000Z')
      )
    ).toBe('done');
  });
});

describe('the coordinator', () => {
  const paths = coordinatorPaths(
    '/opt/mst/detached/d20261020T120000Z-abc123',
    plan()
  );

  it('runs from the work directory its runner installed MST in', () => {
    expect(paths).toMatchObject({
      workDir: '/opt/mst',
      config: '/opt/mst/detached/d20261020T120000Z-abc123/eval.json',
      outputDir: '/opt/mst/detached/d20261020T120000Z-abc123/results',
    });
  });

  it('collects without grading, then resumes and grades with the same runner and stores', () => {
    const commands = planCommands(plan(), paths, '/dev/shm/x/secrets.json');
    const shared = [
      '--config',
      paths.config,
      '--output-dir',
      paths.outputDir,
      '--root-dir',
      '/opt/mst',
      '--loaded-datasets',
      '/opt/mst/detached/d20261020T120000Z-abc123/datasets.json',
      '--secrets-file',
      '/dev/shm/x/secrets.json',
      '--results',
      'gs://bucket/evals',
      '--runner',
      'acme/runner/cloud-vm',
    ];
    expect(commands.run).toEqual([
      'run',
      ...shared,
      '--runner-option',
      'shards=20',
      '--store',
      'acme/credential-store/secrets',
      '--trials',
      '1',
      '--no-grade',
    ]);
    expect(commands.resume('/r/run1')).toEqual([
      'run',
      '--resume',
      '/r/run1',
      ...shared,
      '--runner-option',
      'shards=20',
      '--store',
      'acme/credential-store/secrets',
    ]);
    // Grading needs no connector sign-ins.
    expect(commands.grade('run1')).toEqual([
      'grade',
      'run1',
      ...shared,
      '--runner-option',
      'shards=20',
    ]);
    // `mst grade --detach --resume`: the coordinator's grade resumes too.
    const resumeGrade = planCommands(
      plan({ command: 'grade', run: 'run1.g3', runArgs: ['--resume'] }),
      paths,
      '/dev/shm/x/secrets.json'
    );
    expect(resumeGrade.grade('run1.g3')).toEqual([
      'grade',
      'run1.g3',
      ...shared,
      '--runner-option',
      'shards=20',
      '--resume',
    ]);
  });

  it('reads progress and the run from what MST prints', () => {
    expect(readLine('[mst] shard 3/20: glean case-1 #1 collected')).toEqual({
      collected: 'glean case-1 #1',
    });
    expect(
      readLine('[mst] grade shard 2/20: glean vs baseline case-1 graded')
    ).toEqual({ graded: 'glean vs baseline case-1' });
    expect(readLine('[mst] 2 trials are missing: the run is partial.')).toEqual(
      { partial: true }
    );
    expect(readLine('Output: /opt/mst/results/runs/r1')).toEqual({
      output: '/opt/mst/results/runs/r1',
    });
    expect(readLine('Eval complete: cowork')).toEqual({});
  });

  it('resumes a partial run once, grades it in the runner, then finishes its machine', async () => {
    const store = fileRunStore(await tempDir());
    const finished: string[][] = [];
    const log: string[] = [];
    const fake = fakeMst([
      [
        '[mst] shard 1/2: glean a #1 collected',
        // Saved again once measured, as a ChatGPT batch does: one trial.
        '[mst] shard 1/2: glean a #1 collected',
        '[mst] 1 trials are missing: the run is partial.',
        'Output: /opt/mst/results/runs/20261020T120100Z-aaaaaa',
      ],
      [
        '[mst] shard 1/1: glean b #1 collected',
        'Output: /opt/mst/results/runs/20261020T120100Z-aaaaaa',
      ],
      [
        '[mst] grade shard 1/2: glean vs baseline a graded',
        'Output: /opt/mst/results/runs/20261020T120100Z-aaaaaa.g1',
      ],
    ]);
    // Every status it saves, in order.
    const saved: DetachStatus[] = [];
    const statusKey = detachKeys('cowork', plan().id).status;
    const recording: RunStore = {
      location: store.location,
      get: (key) => store.get(key),
      list: (prefix, options) => store.list(prefix, options),
      put: async (key, body) => {
        if (key === statusKey)
          saved.push(JSON.parse(String(body)) as DetachStatus);
        await store.put(key, body);
      },
    };
    const status = await runPlan(plan(), paths, undefined, {
      store: recording,
      machine: 'vm-1',
      mst: fake.mst,
      log: (line) => log.push(line),
      readLog: async () => log.join('\n'),
      finish: async (argv) => void finished.push([...argv]),
      heartbeatMs: 5,
      logUploadMs: 5,
    });
    expect(fake.calls.map((args) => args.slice(0, 2))).toEqual([
      ['run', '--config'],
      ['run', '--resume'],
      ['grade', '20261020T120100Z-aaaaaa'],
    ]);
    // While it resumes, the run is missing what the collect left out.
    expect(saved.find((s) => s.phase === 'resume')).toMatchObject({
      state: 'running',
      missing: true,
    });
    expect(status).toMatchObject({
      state: 'done',
      runId: '20261020T120100Z-aaaaaa',
      gradedRunId: '20261020T120100Z-aaaaaa.g1',
      collected: 2,
      graded: 1,
      missing: false,
    });
    expect(await readStatus(store, 'cowork', plan().id)).toMatchObject({
      state: 'done',
    });
    expect(
      String(await store.get(`cowork/detached/${plan().id}/log.txt`))
    ).toContain('glean b #1 collected');
    expect(finished).toEqual([['delete-me']]);
  });

  it('fails when a command writes no run, and still finishes its machine', async () => {
    const store = fileRunStore(await tempDir());
    const finished: string[][] = [];
    const fake = fakeMst([['mst: the eval config is invalid']]);
    const status = await runPlan(plan(), paths, undefined, {
      store,
      machine: 'vm-1',
      mst: fake.mst,
      log: () => {},
      readLog: async () => '',
      finish: async (argv) => void finished.push([...argv]),
    });
    expect(status.state).toBe('failed');
    expect(status.error).toMatch(
      /mst run ended \(exit 0\) without writing a run/
    );
    expect(finished).toEqual([['delete-me']]);
  });

  it('stops the command under way when the run is cancelled', async () => {
    const store = fileRunStore(await tempDir());
    let release: () => void = () => {};
    const blocked = new Promise<void>((resolve) => (release = resolve));
    let interrupted = 0;
    const status = await runPlan(plan(), paths, undefined, {
      store,
      machine: 'vm-1',
      mst: () => ({
        lines: (async function* () {
          // Cancelled once the command is under way.
          await store.put(`cowork/detached/${plan().id}/cancel`, 'now');
          await blocked;
          yield 'Output: /opt/mst/results/runs/20261020T120100Z-aaaaaa';
        })(),
        exit: blocked.then(() => 130),
        interrupt: () => {
          interrupted += 1;
          release();
        },
      }),
      log: () => {},
      readLog: async () => '',
      finish: async () => {},
      heartbeatMs: 5,
    });
    expect(interrupted).toBe(1);
    // The run it had collected is kept; nothing more runs.
    expect(status).toMatchObject({
      state: 'cancelled',
      runId: '20261020T120100Z-aaaaaa',
    });
    expect(status.gradedRunId).toBeUndefined();
  });

  it('starts no command when the run was cancelled before it started', async () => {
    const store = fileRunStore(await tempDir());
    await store.put(`cowork/detached/${plan().id}/cancel`, 'now');
    const started: string[][] = [];
    const status = await runPlan(plan(), paths, undefined, {
      store,
      machine: 'vm-1',
      mst: (args) => {
        started.push(args);
        throw new Error('no command should start');
      },
      log: () => {},
      readLog: async () => '',
      finish: async () => {},
      // The step checks for itself; it needs no heartbeat.
      heartbeatMs: 60_000,
    });
    expect(started).toEqual([]);
    expect(status.state).toBe('cancelled');
    expect(status.error).toBeUndefined();
  });

  it('starts no command after a cancel the heartbeat saw while the step saved its status', async () => {
    const inner = fileRunStore(await tempDir());
    const keys = detachKeys('cowork', plan().id);
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    let held = false;
    // The collect step's status write waits until the heartbeat has seen the
    // cancel, which is written once that write starts: the heartbeat sees it
    // while no command runs.
    const store: RunStore = {
      location: inner.location,
      get: (key) => inner.get(key),
      list: (prefix, options) => inner.list(prefix, options),
      put: async (key, body) => {
        if (
          !held &&
          key === keys.status &&
          String(body).includes('"phase": "collect"')
        ) {
          held = true;
          await inner.put(keys.cancel, 'now');
          await released;
        }
        await inner.put(key, body);
      },
    };
    const started: string[][] = [];
    const status = await runPlan(plan(), paths, undefined, {
      store,
      machine: 'vm-1',
      mst: (args) => {
        started.push(args);
        throw new Error('no command should start');
      },
      log: (line) => {
        if (line.includes('cancel requested')) release();
      },
      readLog: async () => '',
      finish: async () => {},
      heartbeatMs: 1,
    });
    expect(held).toBe(true);
    expect(started).toEqual([]);
    expect(status.state).toBe('cancelled');
  });

  it('starts neither resume nor grade after a cancel between commands, and keeps what is missing', async () => {
    const store = fileRunStore(await tempDir());
    const calls: string[][] = [];
    const status = await runPlan(plan(), paths, undefined, {
      store,
      machine: 'vm-1',
      mst: (args) => {
        calls.push(args);
        return {
          lines: (async function* () {
            yield '[mst] 1 trials are missing: the run is partial.';
            yield 'Output: /opt/mst/results/runs/20261020T120100Z-aaaaaa';
            // Cancelled as the collect ends, before the resume.
            await store.put(`cowork/detached/${plan().id}/cancel`, 'now');
          })(),
          exit: Promise.resolve(0),
          interrupt: () => {},
        };
      },
      log: () => {},
      readLog: async () => '',
      finish: async () => {},
      heartbeatMs: 60_000,
    });
    expect(calls).toHaveLength(1);
    expect(status).toMatchObject({
      state: 'cancelled',
      runId: '20261020T120100Z-aaaaaa',
      missing: true,
    });
    expect(status.gradedRunId).toBeUndefined();
    expect(status.error).toBeUndefined();
  });
});

describe('--detach', () => {
  async function evalConfig(extra: Record<string, unknown> = {}) {
    const dir = await tempDir();
    const configPath = path.join(dir, 'eval.json');
    await fs.writeFile(
      path.join(dir, 'cases.json'),
      JSON.stringify({ name: 'cases', cases: [{ id: 'a', input: 'a' }] })
    );
    await fs.writeFile(
      configPath,
      JSON.stringify({
        name: 'detached',
        plugins: [mock('detachPlugin.ts')],
        client: 'api',
        datasets: ['./cases.json'],
        servers: {},
        ...extra,
      })
    );
    const secrets = path.join(dir, 'secrets.env');
    await fs.writeFile(secrets, 'JUDGE_KEY=k1\n');
    return { dir, configPath, secrets };
  }

  async function accountEvalConfig(extra: Record<string, unknown>) {
    const f = await evalConfig(extra);
    const plugin = path.join(f.dir, 'account-plugin.mjs');
    await fs.writeFile(
      plugin,
      `export default {
        meta: { name: 'account-config-test', namespace: 'account' },
        configs: {
          'first-party': {
            client: 'cowork', clientOptions: { mode: 'first-party' }
          },
          'third-party': {
            client: 'cowork', clientOptions: { mode: 'third-party' }
          }
        }
      };`
    );
    const written = JSON.parse(
      await fs.readFile(f.configPath, 'utf8')
    ) as Record<string, unknown>;
    await fs.writeFile(
      f.configPath,
      JSON.stringify({
        ...written,
        plugins: [mock('detachPlugin.ts'), plugin],
      })
    );
    return f;
  }

  const base = {
    command: 'run' as const,
    runner: 'detach/runner/remote',
    runnerOptions: ['zone=us-central1-a'],
    results: 'detach/result-store/memory',
    runArgs: ['--trials', '1'],
    noGrade: false,
    gradeRunner: true,
    log: () => {},
  };

  it('sends the coordinator machine its plan and eval config, and its secrets over the channel', async () => {
    const f = await evalConfig();
    const result = await detach({
      ...base,
      configPath: f.configPath,
      rootDir: f.dir,
      secretsFile: f.secrets,
    });
    const state = detachTestState();
    expect(result.machine).toBe(`coordinator-${result.id}`);
    expect(state.coordinatorOptions).toEqual({ zone: 'us-central1-a' });
    // So the machine can run the client's image (a ChatGPT eval's, say).
    expect(state.coordinatorClient).toBe('api');
    expect(state.remoteDir).toBe(`/opt/mst/detached/${result.id}`);
    expect(state.argv).toEqual([
      'node',
      '/opt/mst/node_modules/.bin/mst',
      'coordinate',
      '--bundle',
      `/opt/mst/detached/${result.id}`,
    ]);
    // Secrets go over stdin only: never in the bundle. So does the eval's
    // option key, kept here for the eval's next runs.
    const key = (
      await fs.readFile(
        path.join(f.dir, '.mcp-test-results', 'detached', 'option-key'),
        'utf8'
      )
    ).trim();
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(state.stdin).toEqual([
      `${JSON.stringify({ secrets: { JUDGE_KEY: 'k1' }, optionKey: key })}\n`,
    ]);
    for (const sent of state.sent.values()) expect(sent).not.toContain(key);
    expect([...state.sent.keys()].sort()).toEqual([
      'datasets.json',
      'detach.json',
      'eval.json',
    ]);
    // Loaded here: the coordinator machine needs no dataset credentials.
    const datasets = JSON.parse(state.sent.get('datasets.json')!) as Array<{
      cases: Array<{ id: string }>;
    }>;
    expect(datasets.map((d) => d.cases.map((c) => c.id))).toEqual([['a']]);
    expect(state.sent.get('detach.json')).not.toContain('k1');
    const sentPlan = DetachPlanSchema.parse(
      JSON.parse(state.sent.get('detach.json')!)
    );
    expect(sentPlan).toMatchObject({
      evalName: 'detached',
      runner: 'detach/runner/remote',
      noGrade: true,
      gradeRunner: true,
      resumes: 1,
      secrets: true,
      finish: ['delete-me'],
    });
    const status = JSON.parse(
      String(state.objects.get(`detached/detached/${result.id}/status.json`))
    ) as DetachStatus;
    expect(status).toMatchObject({
      state: 'starting',
      machine: result.machine,
    });
  });

  it.each([
    {
      name: 'direct mode without account runner configuration',
      config: { client: 'cowork', clientOptions: { mode: 'first-party' } },
    },
    {
      name: 'fully qualified built-in client',
      config: {
        client: 'mst/client/cowork',
        clientOptions: { mode: 'first-party' },
      },
    },
    {
      name: 'variant replacing third-party mode',
      config: {
        client: 'cowork',
        clientOptions: { mode: 'third-party' },
        variants: [
          { name: 'managed' },
          { name: 'account', clientOptions: { mode: 'first-party' } },
        ],
      },
    },
    {
      name: 'variant replacing another client',
      config: {
        client: 'api',
        variants: [
          {
            name: 'account',
            client: 'cowork',
            clientOptions: { mode: 'first-party' },
          },
        ],
      },
    },
    {
      name: 'variant inheriting account mode',
      config: {
        client: 'cowork',
        clientOptions: { mode: 'first-party' },
        variants: [{ name: 'inherited', model: 'claude-opus-4-6' }],
      },
    },
    {
      name: 'plugin shared account config',
      config: {
        client: undefined,
        extends: ['account/config/first-party'],
      },
    },
    {
      name: 'variant replacing a plugin shared third-party default',
      config: {
        client: undefined,
        extends: ['account/config/third-party'],
        variants: [{ name: 'account', clientOptions: { mode: 'first-party' } }],
      },
    },
  ])(
    'refuses $name before result, secret, dataset or coordinator I/O',
    async ({ config }) => {
      const f = await accountEvalConfig({
        ...config,
        // This path deliberately does not exist. Refusal must precede even
        // dataset path validation, not just dataset source loading.
        datasets: ['./unread-dataset.json'],
      });
      const resultStore = vi
        .spyOn(runEvalIO, 'evalResultStore')
        .mockRejectedValue(new Error('Unexpected result store I/O'));
      const secrets = vi
        .spyOn(runEvalIO, 'loadSecretsFile')
        .mockRejectedValue(new Error('Unexpected secrets I/O'));
      const datasets = vi
        .spyOn(runEvalIO, 'loadEvalDatasets')
        .mockRejectedValue(new Error('Unexpected dataset I/O'));
      const log = vi.fn();
      await expect(
        detach({
          ...base,
          configPath: f.configPath,
          rootDir: f.dir,
          secretsFile: path.join(f.dir, 'unread-secrets.env'),
          log,
        })
      ).rejects.toThrow(/--detach.*first-party Cowork.*attached/);
      // Exercise the CLI's public detach entry too, not only the launcher.
      await expect(
        runCommand({
          config: f.configPath,
          rootDir: f.dir,
          detach: true,
          runner: base.runner,
          runnerOption: base.runnerOptions,
          results: base.results,
          secretsFile: path.join(f.dir, 'unread-secrets.env'),
        })
      ).rejects.toThrow(/--detach.*first-party Cowork.*attached/);
      expect(resultStore).not.toHaveBeenCalled();
      expect(secrets).not.toHaveBeenCalled();
      expect(datasets).not.toHaveBeenCalled();
      expect(detachTestState().coordinatorOptions).toBeUndefined();
      expect(detachTestState().objects.size).toBe(0);
      expect(detachTestState().sent.size).toBe(0);
      expect(log).not.toHaveBeenCalled();
    }
  );

  it.each(['run', 'resume', 'grade'] as const)(
    'refuses account-mode %s with valid datasets before external I/O',
    async (operation) => {
      const f = await evalConfig({
        client: 'cowork',
        clientOptions: { mode: 'first-party' },
        concurrency: 1,
      });
      const resultStore = vi
        .spyOn(runEvalIO, 'evalResultStore')
        .mockRejectedValue(new Error('Unexpected result store I/O'));
      const secrets = vi
        .spyOn(runEvalIO, 'loadSecretsFile')
        .mockRejectedValue(new Error('Unexpected secrets I/O'));
      const datasets = vi
        .spyOn(runEvalIO, 'loadEvalDatasets')
        .mockRejectedValue(new Error('Unexpected dataset I/O'));
      await expect(
        detach({
          ...base,
          command: operation === 'grade' ? 'grade' : 'run',
          ...(operation === 'resume'
            ? { resume: true, run: 'existing-run' }
            : {}),
          configPath: f.configPath,
          rootDir: f.dir,
          secretsFile: f.secrets,
        })
      ).rejects.toThrow(/--detach.*first-party Cowork.*attached/);
      expect(resultStore).not.toHaveBeenCalled();
      expect(secrets).not.toHaveBeenCalled();
      expect(datasets).not.toHaveBeenCalled();
      expect(detachTestState().coordinatorOptions).toBeUndefined();
    }
  );

  it('detaches first-party Cowork when the runner says its coordinator holds the account', async () => {
    const f = await accountEvalConfig({
      client: 'cowork',
      clientOptions: { mode: 'first-party' },
      concurrency: 1,
    });
    await fs.writeFile(
      path.join(f.dir, 'cases.json'),
      JSON.stringify({
        name: 'cases',
        cases: [
          { id: 'a', input: 'a' },
          {
            id: 'account',
            input: 'b',
            clientOptions: { mode: 'first-party' },
          },
        ],
      })
    );
    await detach({
      ...base,
      runnerOptions: [...base.runnerOptions, 'holdsAccount=true'],
      configPath: f.configPath,
      rootDir: f.dir,
      secretsFile: f.secrets,
    });
    expect(detachTestState().coordinatorOptions).toMatchObject({
      holdsAccount: 'true',
    });
  });

  describe.each([
    {
      name: 'a case selecting first-party Cowork',
      config: {},
      evalCase: {
        client: 'cowork',
        clientOptions: { mode: 'first-party' },
      },
    },
    {
      name: 'a case selecting the fully qualified built-in client',
      config: {},
      evalCase: {
        client: 'mst/client/cowork',
        clientOptions: { mode: 'first-party' },
      },
    },
    {
      name: 'case options replacing the variant mode',
      config: {
        client: 'cowork',
        clientOptions: { mode: 'third-party' },
      },
      evalCase: { clientOptions: { mode: 'first-party' } },
    },
    {
      name: 'case options inheriting a later variant client',
      config: {
        variants: [
          { name: 'api' },
          {
            name: 'desktop',
            client: 'cowork',
            clientOptions: { mode: 'third-party' },
          },
        ],
      },
      evalCase: { clientOptions: { mode: 'first-party' } },
    },
    {
      name: 'case options replacing a plugin shared mode',
      config: {
        client: undefined,
        extends: ['account/config/third-party'],
      },
      evalCase: { clientOptions: { mode: 'first-party' } },
    },
  ])('$name', ({ config, evalCase }) => {
    it.each(['run', 'resume', 'grade'] as const)(
      'refuses %s immediately after loading datasets, before store, secret or coordinator I/O',
      async (operation) => {
        const f = await accountEvalConfig({ concurrency: 1, ...config });
        await fs.writeFile(
          path.join(f.dir, 'cases.json'),
          JSON.stringify({
            name: 'cases',
            cases: [
              { id: 'a', input: 'a' },
              { id: 'account', input: 'b', ...evalCase },
            ],
          })
        );
        const datasets = vi.spyOn(runEvalIO, 'loadEvalDatasets');
        const resultStore = vi.spyOn(runEvalIO, 'evalResultStore');
        const secrets = vi.spyOn(runEvalIO, 'loadSecretsFile');
        const log = vi.fn();
        await expect(
          detach({
            ...base,
            command: operation === 'grade' ? 'grade' : 'run',
            ...(operation === 'resume'
              ? { resume: true, run: 'existing-run' }
              : {}),
            configPath: f.configPath,
            rootDir: f.dir,
            secretsFile: f.secrets,
            log,
          })
        ).rejects.toThrow(/--detach.*first-party Cowork.*attached/);
        expect(datasets).toHaveBeenCalledOnce();
        expect(resultStore).not.toHaveBeenCalled();
        expect(secrets).not.toHaveBeenCalled();
        expect(detachTestState().coordinatorOptions).toBeUndefined();
        expect(detachTestState().objects.size).toBe(0);
        expect(detachTestState().sent.size).toBe(0);
        expect(detachTestState().stdin).toEqual([]);
        expect(log).not.toHaveBeenCalled();
      }
    );
  });

  it('checks case overrides in every loaded dataset through the CLI', async () => {
    const f = await evalConfig({
      concurrency: 1,
      datasets: ['./cases.json', './more-cases.json'],
    });
    await fs.writeFile(
      path.join(f.dir, 'more-cases.json'),
      JSON.stringify({
        name: 'more-cases',
        cases: [
          {
            id: 'account',
            input: 'b',
            client: 'cowork',
            clientOptions: { mode: 'first-party' },
          },
        ],
      })
    );
    const datasets = vi.spyOn(runEvalIO, 'loadEvalDatasets');
    const secrets = vi.spyOn(runEvalIO, 'loadSecretsFile');
    await expect(
      runCommand({
        config: f.configPath,
        rootDir: f.dir,
        detach: true,
        runner: base.runner,
        runnerOption: [...base.runnerOptions, 'shards=2'],
        results: base.results,
        secretsFile: f.secrets,
      })
    ).rejects.toThrow(/--detach.*first-party Cowork.*attached/);
    expect(datasets).toHaveBeenCalledOnce();
    expect(secrets).not.toHaveBeenCalled();
    expect(detachTestState().coordinatorOptions).toBeUndefined();
    expect(detachTestState().stdin).toEqual([]);
  });

  it.each([
    {
      name: 'a default third-party case client',
      config: {},
      evalCase: { client: 'cowork' },
    },
    {
      name: 'an explicit third-party case client',
      config: {},
      evalCase: {
        client: 'cowork',
        clientOptions: { mode: 'third-party' },
      },
    },
    {
      name: 'case options preserving the variant mode',
      config: {
        client: 'cowork',
        clientOptions: { mode: 'third-party' },
      },
      evalCase: { clientOptions: { mode: 'third-party' } },
    },
    {
      name: 'a client change discarding account-mode defaults',
      config: {
        client: 'cowork',
        clientOptions: { mode: 'first-party' },
        variants: [{ name: 'api', client: 'api' }],
      },
      evalCase: { client: 'cowork' },
    },
    {
      name: 'another case client, model and options',
      config: {},
      evalCase: {
        client: 'api',
        model: 'case-model',
        clientOptions: { provider: 'openai' },
      },
    },
  ])(
    'preserves $name in the coordinator bundle',
    async ({ config, evalCase }) => {
      const f = await evalConfig({ concurrency: 1, ...config });
      const loadedCase = { id: 'override', input: 'a', ...evalCase };
      await fs.writeFile(
        path.join(f.dir, 'cases.json'),
        JSON.stringify({ name: 'cases', cases: [loadedCase] })
      );
      const result = await detach({
        ...base,
        configPath: f.configPath,
        rootDir: f.dir,
      });
      expect(result.machine).toBe(`coordinator-${result.id}`);
      const datasets = JSON.parse(
        detachTestState().sent.get('datasets.json')!
      ) as Array<{ cases: Array<Record<string, unknown>> }>;
      expect(datasets[0]!.cases).toEqual([loadedCase]);
    }
  );

  it.each([
    { name: 'default third-party mode', config: { client: 'cowork' } },
    {
      name: 'explicit third-party mode',
      config: { client: 'cowork', clientOptions: { mode: 'third-party' } },
    },
    {
      name: 'third-party override of a shared account config',
      config: {
        extends: ['account/config/first-party'],
        client: 'cowork',
        clientOptions: { mode: 'third-party' },
      },
    },
    {
      name: 'another client replacing a shared account config',
      config: {
        extends: ['account/config/first-party'],
        client: 'api',
      },
    },
    {
      name: 'variants replacing every account-mode default',
      config: {
        client: 'cowork',
        clientOptions: { mode: 'first-party' },
        variants: [
          { name: 'managed', clientOptions: { mode: 'third-party' } },
          { name: 'api', client: 'api' },
        ],
      },
    },
  ])(
    'still detaches $name through the fake coordinator',
    async ({ config }) => {
      const f = await accountEvalConfig({ concurrency: 1, ...config });
      const result = await detach({
        ...base,
        configPath: f.configPath,
        rootDir: f.dir,
      });
      expect(result.machine).toBe(`coordinator-${result.id}`);
      expect(detachTestState().argv).toContain('coordinate');
      expect(detachTestState().sent.has('datasets.json')).toBe(true);
    }
  );

  it('sends the coordinator the models its mst.config.json files resolved', async () => {
    const f = await evalConfig({
      models: { judge: { anthropic: 'eval-judge' } },
    });
    await fs.writeFile(
      path.join(f.dir, 'mst.config.json'),
      JSON.stringify({
        models: {
          api: { openai: 'repo-api' },
          judge: { anthropic: 'repo-judge' },
        },
      })
    );
    await detach({
      ...base,
      configPath: f.configPath,
      rootDir: f.dir,
      secretsFile: f.secrets,
    });
    const sent = JSON.parse(detachTestState().sent.get('eval.json')!) as {
      models?: unknown;
    };
    // The eval config's entry over the repo file's, as a local run has them.
    expect(sent.models).toEqual({
      api: { openai: 'repo-api' },
      judge: { anthropic: 'eval-judge' },
    });
  });

  it("finds a coordinator's result store though a file dataset's relative path isn't on its machine", async () => {
    const f = await evalConfig();
    // The bundle's copy of the eval config, away from its ./cases.json.
    const bundle = await tempDir();
    const copied = path.join(bundle, 'eval.json');
    await fs.copyFile(f.configPath, copied);
    const options = {
      configPath: copied,
      rootDir: bundle,
      results: 'detach/result-store/memory',
    };
    await expect(evalResultStore(options)).rejects.toThrow(
      /Dataset path not found/
    );
    const { evalName, store } = await evalResultStore({
      ...options,
      skipDatasetValidation: true,
    });
    expect(evalName).toBe('detached');
    expect(store).toBeDefined();
  });

  it('deletes the coordinator machine when the coordinator never starts', async () => {
    const f = await evalConfig();
    detachTestState().reply = 'mst: unknown command coordinate\n';
    await expect(
      detach({ ...base, configPath: f.configPath, rootDir: f.dir })
    ).rejects.toThrow(/The coordinator didn't start on coordinator-/);
    expect(detachTestState().disposed).toBe(1);
  });

  it('refuses a run that would still depend on this machine', async () => {
    const f = await evalConfig();
    const run = (overrides: Record<string, unknown>) =>
      detach({
        ...base,
        configPath: f.configPath,
        rootDir: f.dir,
        ...overrides,
      });
    await expect(run({ runner: undefined })).rejects.toThrow(
      /--detach needs --runner/
    );
    await expect(run({ results: 'file:/tmp/x' })).rejects.toThrow(
      /a result store other machines reach, not file:\/tmp\/x/
    );
    await expect(run({ results: undefined })).rejects.toThrow(
      /--detach needs a result store/
    );
    await expect(run({ plugins: ['./local.js'] })).rejects.toThrow(
      /can't take --plugins/
    );
  });

  it('needs a shared credential store for connector servers', async () => {
    const f = await evalConfig({
      servers: {
        slack: { connector: 'detach/connector/slack' },
      },
    });
    const run = (store?: string) =>
      detach({
        ...base,
        configPath: f.configPath,
        rootDir: f.dir,
        ...(store ? { store } : {}),
      });
    await expect(run()).rejects.toThrow(
      /a credential store the coordinator machine reaches/
    );
    await expect(run('detach/credential-store/local')).rejects.toThrow(
      /detach\/credential-store\/local isn't one/
    );
  });
});
