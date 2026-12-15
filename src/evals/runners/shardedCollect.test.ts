import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  collectInRunner,
  collectRounds,
  placeArtifacts,
  requestGroups,
  shardOf,
} from './shardedCollect.js';
import type { ClientRunResult } from '../evalFrameworkTypes.js';
import { SHARD_PROTOCOL, readShardBundle } from './protocol.js';
import { batchFailure } from '../prepareClientBatch.js';
import { infrastructureEnding } from '../trialEnding.js';
import type { ResolvedRunner } from './builtinRunners.js';
import type { EvalConfig } from '../evalConfig.js';
import type {
  Machine,
  Runner,
  ShardSpec,
  WorkerChannel,
} from '../evalFrameworkTypes.js';
import { machineRunner } from './channel.js';
import packageJson from '../../../package.json' with { type: 'json' };
import type { CollectInRunnerOptions } from './shardedCollect.js';

describe('requestGroups', () => {
  const request = (caseId: string, config: Record<string, unknown>) => ({
    caseId,
    trial: 0,
    input: {} as never,
    config: { type: 'cowork', ...config },
  });

  it('puts requests with different client settings in different batches', () => {
    const variant = { name: 'v' };
    const groups = requestGroups(variant, [
      request('a', { model: 'm' }),
      request('b', { model: 'm', timeout: 1000 }),
      request('c', { model: 'm' }),
      { ...request('d', {}), config: { type: 'api', model: 'm' } },
      // The same settings as b, written in another order.
      {
        ...request('e', {}),
        config: { timeout: 1000, model: 'm', type: 'cowork' },
      },
    ]);
    expect(groups.map((group) => group.requests.map((r) => r.caseId))).toEqual([
      ['a', 'c'],
      ['b', 'e'],
      ['d'],
    ]);
    expect(groups.every((group) => group.variant === variant)).toBe(true);
  });
});

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

function fakeRunner(runShard: Runner['runShard'], shards = 1): ResolvedRunner {
  return {
    name: 'test/runner/fake',
    shards,
    keep: 'never',
    options: {},
    definition: {
      schema: z.object({}),
      async open() {
        return { runShard, async close() {} };
      },
    },
  };
}

async function collect(
  runner: ResolvedRunner,
  caseIds: string[],
  onResult?: CollectInRunnerOptions['onResult'],
  log?: string[]
) {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-gather-'));
  dirs.push(workDir);
  return collectInRunner({
    runner,
    runId: 'run-1',
    evalConfig: { name: 'gather' } as EvalConfig,
    plugins: [],
    onResult,
    ...(log ? { log: (line: string) => log.push(line) } : {}),
    groups: [
      {
        variant: { name: 'baseline' },
        requests: caseIds.map((caseId) => ({
          caseId,
          trial: 0,
          config: { type: 'api' },
          input: { prompt: caseId, servers: [] },
        })),
      },
    ],
    secrets: {},
    workDir,
    signal: new AbortController().signal,
  });
}

const ok = { ok: true, collected: 1, infra: 0, cancelled: false };

describe('shardOf', () => {
  it('puts a case on the same shard every time, within range', () => {
    for (const id of ['a', 'e2e-0011', 'case with spaces'])
      for (const count of [1, 2, 5]) {
        const shard = shardOf(id, count);
        expect(shard).toBe(shardOf(id, count));
        expect(shard).toBeGreaterThanOrEqual(0);
        expect(shard).toBeLessThan(count);
      }
  });
});

describe('placeArtifacts', () => {
  it("makes a trial whose worker copy it can't move an infrastructure failure, and keeps one the client already had", async () => {
    const resultsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-place-'));
    dirs.push(resultsDir);
    const target = async () => path.join(resultsDir, 'run', 'artifacts');
    const missing = { dir: '0/0.artifacts', include: ['**'] };
    const trial = await placeArtifacts(
      {
        finalText: 'a correct answer',
        events: [],
        ending: { kind: 'trial' },
        artifacts: missing,
      } as ClientRunResult,
      resultsDir,
      target
    );
    expect(trial.error).toContain("Couldn't copy the trial's client artifacts");
    expect(trial.ending).toEqual({
      kind: 'infrastructure',
      broke: 'collection',
      retryable: true,
      reason: trial.error,
    });
    expect(trial.artifacts).toBeUndefined();
    const deadline = {
      kind: 'infrastructure' as const,
      broke: 'deadline' as const,
      retryable: true,
      reason: 'Timed out.',
    };
    const timedOut = await placeArtifacts(
      {
        finalText: '',
        events: [],
        error: 'timed out',
        ending: deadline,
        artifacts: missing,
      } as ClientRunResult,
      resultsDir,
      target
    );
    expect(timedOut.ending).toBe(deadline);
  });
});

describe('collectInRunner', () => {
  it("opens the runner with the eval's client, so it can pick that client's image", async () => {
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-gather-'));
    dirs.push(workDir);
    let client: string | undefined;
    const env = fakeRunner(async () => ok);
    const open = env.definition.open;
    env.definition.open = async (options, context) => {
      client = context.client;
      return open(options, context);
    };
    await collectInRunner({
      runner: env,
      runId: 'run-1',
      evalConfig: { name: 'gather', client: 'chatgpt' } as EvalConfig,
      plugins: [],
      groups: [],
      secrets: {},
      workDir,
      signal: new AbortController().signal,
    });
    expect(client).toBe('chatgpt');
  });

  it("records the OS each shard's worker ran on, not the coordinator's", async () => {
    const gathered = await collect(
      fakeRunner(async (_shard, events) => {
        events.progress({
          type: 'hello',
          mst: '9.9.9',
          platform: process.platform === 'linux' ? 'darwin' : 'linux',
          client: 'cowork',
        });
        return { ...ok, collected: 0 };
      }),
      ['a']
    );
    expect(gathered.shards).toEqual([
      {
        shard: 1,
        mst: '9.9.9',
        platform: process.platform === 'linux' ? 'darwin' : 'linux',
        client: 'cowork',
        ok: true,
        collected: 0,
      },
    ]);
  });

  it('contains a runner that throws to its shard: the other shards finish, keep their results, and close once', async () => {
    // 'a' hashes to shard 1, 'c' to shard 2 (shardOf).
    const order: string[] = [];
    let releaseHealthy!: () => void;
    const healthyMayFinish = new Promise<void>((resolve) => {
      releaseHealthy = resolve;
    });
    const env = fakeRunner(async (shard, events) => {
      if (shard.index === 0) {
        order.push('shard-1 threw');
        // Let the healthy sibling finish only after the throw has propagated.
        setTimeout(releaseHealthy, 20);
        throw new Error('the machine API returned 503');
      }
      await healthyMayFinish;
      await fs.mkdir(path.join(shard.resultsDir, '0'), { recursive: true });
      await fs.writeFile(
        path.join(shard.resultsDir, '0/0.json'),
        JSON.stringify({
          format: SHARD_PROTOCOL,
          kind: 'client-result',
          key: { variant: 'baseline', caseId: 'c', trial: 0 },
          result: { finalText: 'from the healthy shard', events: [] },
        })
      );
      events.progress({
        type: 'trial',
        key: { variant: 'baseline', caseId: 'c', trial: 0 },
        status: 'collected',
        path: '0/0.json',
      });
      order.push('shard-2 finished');
      return ok;
    }, 2);
    const open = env.definition.open;
    env.definition.open = async (options, context) => {
      const opened = await open(options, context);
      return {
        ...opened,
        async close() {
          order.push('closed');
        },
      };
    };
    const gathered = await collect(env, ['a', 'c']);
    expect(order).toEqual(['shard-1 threw', 'shard-2 finished', 'closed']);
    expect(gathered.outcomes[0]).toEqual({
      ok: false,
      reason: 'Shard 1 failed: the machine API returned 503',
      collected: 0,
      infra: 0,
      cancelled: false,
    });
    expect(gathered.outcomes[1]).toEqual(ok);
    expect(
      gathered.result({ variant: 'baseline', caseId: 'c', trial: 0 })
    ).toMatchObject({ finalText: 'from the healthy shard' });
    expect(gathered.missing).toEqual([
      { variant: 'baseline', caseId: 'a', trial: 0 },
    ]);
    expect(
      gathered.result({ variant: 'baseline', caseId: 'a', trial: 0 }).error
    ).toContain('the machine API returned 503');
  });

  it("fails only the shard whose bundle can't be written; the other shard runs", async () => {
    // 'a' hashes to shard 1, 'c' to shard 2. Shard 1's directory is a file.
    const ran: number[] = [];
    const env = fakeRunner(async (shard) => {
      ran.push(shard.index);
      return ok;
    }, 2);
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-gather-'));
    dirs.push(workDir);
    await fs.writeFile(path.join(workDir, 'shard-0'), 'not a directory');
    const gathered = await collectInRunner({
      runner: env,
      runId: 'run-1',
      evalConfig: { name: 'gather' } as EvalConfig,
      plugins: [],
      groups: [
        {
          variant: { name: 'baseline' },
          requests: ['a', 'c'].map((caseId) => ({
            caseId,
            trial: 0,
            config: { type: 'api' },
            input: { prompt: caseId, servers: [] },
          })),
        },
      ],
      secrets: {},
      workDir,
      signal: new AbortController().signal,
    });
    expect(ran).toEqual([1]);
    expect(gathered.outcomes[0]).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^Shard 1 failed: /),
    });
    expect(gathered.outcomes[1]).toEqual(ok);
    // The fake writes no results, so both are missing; only 'a' for the
    // bundle.
    expect(
      gathered.result({ variant: 'baseline', caseId: 'a', trial: 0 }).error
    ).toMatch(/shard 1 ended before this trial came back \(Shard 1 failed: /);
    expect(
      gathered.result({ variant: 'baseline', caseId: 'c', trial: 0 }).error
    ).toMatch(/shard 2 ended before this trial came back \(no result\)/);
  });

  it('gives back room a shard was still waiting for when it ended, so a sibling can take it', async () => {
    // One slot for the shared server. Shard 1 ('a') queues for it behind
    // shard 2 ('c' #1), then throws; shard 2's second trial needs the slot.
    const order: string[] = [];
    let healthyAcquired!: () => void;
    const healthyHasRoom = new Promise<void>((resolve) => {
      healthyAcquired = resolve;
    });
    let failedEnded!: () => void;
    const failedShardEnded = new Promise<void>((resolve) => {
      failedEnded = resolve;
    });
    const key = (caseId: string, trial = 0) => ({
      variant: 'baseline',
      caseId,
      trial,
    });
    const env = fakeRunner(async (shard, events) => {
      if (shard.index === 0) {
        await healthyHasRoom;
        void events.acquire!(key('a')).then(() => order.push('a got room'));
        order.push('shard 1 waits for room, then throws');
        throw new Error('channel gone while waiting for room');
      }
      await events.acquire!(key('c'));
      order.push('c #1 has room');
      healthyAcquired();
      await failedShardEnded;
      events.progress({
        type: 'trial',
        key: key('c'),
        status: 'collected',
        path: '0/0.json',
      });
      await events.acquire!(key('c', 1));
      order.push('c #2 has room');
      return { ...ok, collected: 2 };
    }, 2);
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-gather-'));
    dirs.push(workDir);
    const server = {
      transport: 'http' as const,
      label: 'shared',
      serverUrl: 'https://example.invalid/mcp',
    };
    let hangGuard: NodeJS.Timeout | undefined;
    const gathered = await Promise.race([
      collectInRunner({
        runner: env,
        runId: 'run-1',
        evalConfig: { name: 'gather' } as EvalConfig,
        plugins: [],
        limits: { servers: { shared: 1 } },
        groups: [
          {
            variant: { name: 'baseline' },
            requests: [key('a'), key('c'), key('c', 1)].map(
              ({ caseId, trial }) => ({
                caseId,
                trial,
                config: { type: 'api' },
                input: { prompt: caseId, servers: [server] },
              })
            ),
          },
        ],
        secrets: {},
        workDir,
        signal: new AbortController().signal,
        log(line) {
          if (line.startsWith('shard 1/2: stopped:')) failedEnded();
        },
      }),
      new Promise<'hung'>((resolve) => {
        hangGuard = setTimeout(() => resolve('hung'), 2000);
      }),
    ]);
    clearTimeout(hangGuard);
    expect(gathered).not.toBe('hung');
    expect(order).toEqual([
      'c #1 has room',
      'shard 1 waits for room, then throws',
      'a got room',
      'c #2 has room',
    ]);
  });

  it('finds a result announced before its file was copied back', async () => {
    const gathered = await collect(
      fakeRunner(async (shard, events) => {
        // Announced first; the file only lands with the final copy.
        events.progress({
          type: 'trial',
          key: { variant: 'baseline', caseId: 'a', trial: 0 },
          status: 'collected',
          path: '0/0.json',
        });
        await fs.mkdir(path.join(shard.resultsDir, '0'), { recursive: true });
        await fs.writeFile(
          path.join(shard.resultsDir, '0/0.json'),
          JSON.stringify({
            format: SHARD_PROTOCOL,
            kind: 'client-result',
            key: { variant: 'baseline', caseId: 'a', trial: 0 },
            result: { finalText: 'from the worker', events: [] },
          })
        );
        return ok;
      }),
      ['a']
    );
    expect(gathered.missing).toEqual([]);
    expect(
      gathered.result({ variant: 'baseline', caseId: 'a', trial: 0 })
    ).toMatchObject({ finalText: 'from the worker' });
  });

  it('replaces an early result with cleanup facts in the final worker copy', async () => {
    let resolveEarly!: () => void;
    const early = new Promise<void>((resolve) => {
      resolveEarly = resolve;
    });
    const errors: Array<string | undefined> = [];
    const key = { variant: 'baseline', caseId: 'a', trial: 0 };
    const gathered = await collect(
      fakeRunner(async (shard, events) => {
        const file = path.join(shard.resultsDir, '0/0.json');
        await fs.mkdir(path.dirname(file), { recursive: true });
        const initial = {
          format: SHARD_PROTOCOL,
          kind: 'client-result',
          key,
          result: { finalText: 'answer', events: [] },
        };
        await fs.writeFile(file, JSON.stringify(initial));
        events.progress({
          type: 'trial',
          key,
          status: 'collected',
          path: '0/0.json',
        });
        await early;
        await fs.writeFile(
          file,
          JSON.stringify({
            ...initial,
            result: {
              ...initial.result,
              error: 'cleanup failed',
              diagnostics: { failureKind: 'cleanup' },
              telemetry: { batchLifecycle: { closed: true } },
            },
          })
        );
        return { ...ok, collected: 0, infra: 1 };
      }),
      ['a'],
      async (_key, result) => {
        errors.push(result.error);
        resolveEarly();
      }
    );
    expect(errors).toEqual([undefined, 'cleanup failed']);
    expect(gathered.result(key)).toMatchObject({
      error: 'cleanup failed',
      diagnostics: { failureKind: 'cleanup' },
      telemetry: { batchLifecycle: { closed: true } },
    });
  });

  it("marks a failed shard's trials missing, with why", async () => {
    const gathered = await collect(
      fakeRunner(async () => ({
        ok: false,
        reason: 'the VM was preempted',
        collected: 0,
        infra: 0,
        cancelled: false,
      })),
      ['a']
    );
    const key = { variant: 'baseline', caseId: 'a', trial: 0 };
    expect(gathered.missing).toEqual([key]);
    expect(gathered.result(key)).toEqual({
      finalText: '',
      events: [],
      error:
        'Missing: shard 1 ended before this trial came back (the VM was preempted).',
      diagnostics: { failureKind: 'missing' },
    });
  });
  describe('a shard whose trials were never sent (ADR 0018)', () => {
    const unsent = batchFailure('cowork', "the desktop didn't come back");
    /** Writes each of the bundle's requests the result `answer` gives it. */
    async function answer(
      shard: ShardSpec,
      events: Parameters<Runner['runShard']>[1],
      reply: (caseId: string) => {
        /** None: the worker died before it saved one. */
        result?: ClientRunResult;
        acquire?: boolean;
      }
    ) {
      const bundle = await readShardBundle(shard.bundleDir);
      for (const [b, batch] of bundle.batches.entries())
        for (const [i, request] of batch.requests.entries()) {
          const key = {
            variant: batch.variant.name,
            caseId: request.caseId,
            trial: request.trial,
          };
          const { result, acquire } = reply(request.caseId);
          if (acquire) await events.acquire?.(key);
          if (!result) continue;
          const relative = `${b}/${i}.json`;
          await fs.mkdir(path.join(shard.resultsDir, String(b)), {
            recursive: true,
          });
          await fs.writeFile(
            path.join(shard.resultsDir, relative),
            JSON.stringify({
              format: SHARD_PROTOCOL,
              kind: 'client-result',
              key,
              result,
            })
          );
          events.progress({
            type: 'trial',
            key,
            status: result.error ? 'infra' : 'collected',
            path: relative,
          });
        }
      return bundle.batches.flatMap((batch) =>
        batch.requests.map((request) => request.caseId)
      );
    }

    it('runs them once more on a new machine, but not one a worker asked to start or a server stopped', async () => {
      const runs: Array<{ attempt?: number; cases: string[] }> = [];
      const answered = (caseId: string) => ({
        result: { finalText: `answered ${caseId}`, events: [] },
        acquire: true,
      });
      const log: string[] = [];
      const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-gather-'));
      dirs.push(workDir);
      const gathered = await collectInRunner({
        runner: fakeRunner(async (shard, events) => {
          if (shard.attempt === 2) {
            runs.push({
              attempt: shard.attempt,
              cases: await answer(shard, events, answered),
            });
            return { ...ok, collected: 2 };
          }
          runs.push({
            cases: await answer(shard, events, (caseId) =>
              caseId === 'a'
                ? answered(caseId)
                : caseId === 'b'
                  ? // Asked to start: it may have reached the client.
                    { result: unsent, acquire: true }
                  : caseId === 'e'
                    ? {
                        result: {
                          ...unsent,
                          diagnostics: undefined,
                          ending: infrastructureEnding('setup', 'not ready'),
                        },
                      }
                    : { result: unsent }
            ),
          });
          // The worker died after it recorded them.
          return {
            ok: false,
            reason: 'the worker exited (code 1)',
            collected: 1,
            infra: 4,
            cancelled: false,
          };
        }),
        runId: 'run-1',
        evalConfig: { name: 'gather' } as EvalConfig,
        plugins: [],
        groups: [
          {
            variant: { name: 'baseline' },
            requests: ['a', 'b', 'c', 'd', 'e'].map((caseId) => ({
              caseId,
              trial: 0,
              config: { type: 'api' },
              input: { prompt: caseId, servers: [] },
            })),
          },
        ],
        secrets: {},
        workDir,
        signal: new AbortController().signal,
        log: (line) => log.push(line),
      });
      expect(runs).toEqual([
        { cases: ['a', 'b', 'c', 'd', 'e'] },
        { attempt: 2, cases: ['c', 'd'] },
      ]);
      const result = (caseId: string) =>
        gathered.result({ variant: 'baseline', caseId, trial: 0 });
      expect(result('c').finalText).toBe('answered c');
      expect(result('d').finalText).toBe('answered d');
      expect(result('b').diagnostics).toEqual({ failureKind: 'not-submitted' });
      expect(result('e').ending).toMatchObject({ broke: 'setup' });
      expect(gathered.outcomes[0]).toMatchObject({
        ok: false,
        collected: 3,
        infra: 2,
        reason: 'the worker exited (code 1)',
      });
      expect(log).toContain(
        'shard 1/1: 2 trial(s) were never sent; running them on a new machine'
      );
    });

    it('runs the trials a worker that died never asked to start on a new machine', async () => {
      const runs: Array<{ attempt?: number; cases: string[] }> = [];
      const log: string[] = [];
      const gathered = await collect(
        fakeRunner(async (shard, events) => {
          events.progress({
            type: 'hello',
            mst: '9.9.9',
            client: 'cowork',
          });
          if (shard.attempt === 2) {
            runs.push({
              attempt: 2,
              cases: await answer(shard, events, (caseId) => ({
                result: { finalText: `answered ${caseId}`, events: [] },
                acquire: true,
              })),
            });
            return { ...ok, collected: 2 };
          }
          runs.push({
            cases: await answer(shard, events, (caseId) =>
              caseId === 'a'
                ? {
                    result: { finalText: 'answered a', events: [] },
                    acquire: true,
                  }
                : // In flight when the machine went: it may have reached the client.
                  caseId === 'b'
                  ? { acquire: true }
                  : {}
            ),
          });
          return {
            ok: false,
            reason: 'The worker exited (code 255) before it finished.',
            collected: 1,
            infra: 0,
            cancelled: false,
          };
        }),
        ['a', 'b', 'c', 'd'],
        undefined,
        log
      );
      expect(runs).toEqual([
        { cases: ['a', 'b', 'c', 'd'] },
        { attempt: 2, cases: ['c', 'd'] },
      ]);
      const result = (caseId: string) =>
        gathered.result({ variant: 'baseline', caseId, trial: 0 });
      expect(result('c').finalText).toBe('answered c');
      expect(result('d').finalText).toBe('answered d');
      expect(result('b').diagnostics).toEqual({ failureKind: 'missing' });
      expect(log).toContain(
        'shard 1/1: 2 trial(s) were never sent; running them on a new machine'
      );
    });

    it("doesn't run a shard again whose worker never started", async () => {
      let calls = 0;
      const gathered = await collect(
        fakeRunner(async () => {
          calls += 1;
          return {
            ok: false,
            reason: "The shard's machine couldn't be created.",
            collected: 0,
            infra: 0,
            cancelled: false,
          };
        }),
        ['a']
      );
      expect(calls).toBe(1);
      expect(
        gathered.result({ variant: 'baseline', caseId: 'a', trial: 0 })
          .diagnostics
      ).toEqual({ failureKind: 'missing' });
    });

    it("runs them once more only once, and joins both runs' reasons and notes", async () => {
      const attempts: Array<number | undefined> = [];
      const gathered = await collect(
        fakeRunner(async (shard, events) => {
          attempts.push(shard.attempt);
          await answer(shard, events, () => ({ result: unsent }));
          return shard.attempt === 2
            ? {
                ok: false,
                reason: 'the second container stopped',
                note: 'second note',
                collected: 0,
                infra: 1,
                cancelled: false,
              }
            : { ...ok, note: 'first note', collected: 0, infra: 1 };
        }),
        ['a']
      );
      expect(attempts).toEqual([undefined, 2]);
      expect(
        gathered.result({ variant: 'baseline', caseId: 'a', trial: 0 })
          .diagnostics
      ).toEqual({ failureKind: 'not-submitted' });
      expect(gathered.outcomes[0]).toMatchObject({
        ok: false,
        reason: 'the second container stopped',
        note: 'first note Rerun: second note',
      });
    });

    it("runs them once more when they come back from a worker whose channel was lost, and keeps the worker's other results", async () => {
      const key = (caseId: string) => ({
        variant: 'baseline',
        caseId,
        trial: 0,
      });
      const line = (message: object) => `${JSON.stringify(message)}\n`;
      const hello = line({
        type: 'hello',
        protocol: SHARD_PROTOCOL,
        mst: packageJson.version,
        client: { name: 'cowork' },
      });
      // What the first worker wrote after it stopped hearing from this side:
      // the trial it finished, the one waiting for room (asked to start, so
      // it may have been sent), and the two it never asked to start.
      const stopped =
        'The coordinator sent nothing for 60 s; its channel may be gone.';
      const firstRun: Record<string, ClientRunResult> = {
        a: { finalText: 'answered a', events: [] },
        b: {
          finalText: '',
          events: [],
          error: `The cowork case failed: ${stopped}`,
          diagnostics: { failureKind: 'process' },
          telemetry: {
            caseExecution: { status: 'failed', continuation: 'blocked' },
          },
        },
        c: {
          ...batchFailure('cowork', stopped),
          error: `Not submitted because the cowork batch stopped: ${stopped}`,
        },
        d: {
          ...batchFailure('cowork', stopped),
          error: `Not submitted because the cowork batch stopped: ${stopped}`,
        },
      };
      const machines: Array<{ attempt?: number; cases: string[] }> = [];
      /**
       * A machine whose worker writes `reply`'s results into `remote`. The
       * first one's channel drops after it asks to start `a` and `b`: its
       * copies fail twice, and its worker is never heard from again.
       */
      const machine = async (shard: ShardSpec): Promise<Machine> => {
        const remote = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-remote-'));
        dirs.push(remote);
        let bundleDir = '';
        let failures = shard.attempt === 2 ? 0 : 2;
        const channel: WorkerChannel = {
          exec(_argv, { stdin, signal }) {
            void (async () => {
              for await (const _line of stdin);
            })();
            const killed = new Promise<void>((resolve) =>
              signal.addEventListener('abort', () => resolve(), { once: true })
            );
            const stdout = (async function* () {
              const bundle = await readShardBundle(bundleDir);
              const requests = bundle.batches[0]!.requests;
              const cases = requests.map((request) => request.caseId);
              machines.push({ attempt: shard.attempt, cases });
              await fs.mkdir(path.join(remote, '0'), { recursive: true });
              const write = (index: number, result: ClientRunResult) =>
                fs.writeFile(
                  path.join(remote, `0/${index}.json`),
                  JSON.stringify({
                    format: SHARD_PROTOCOL,
                    kind: 'client-result',
                    key: key(cases[index]!),
                    result,
                  })
                );
              yield hello;
              if (shard.attempt === 2) {
                for (const [index, caseId] of cases.entries()) {
                  yield line({ type: 'acquire', key: key(caseId) });
                  await write(index, {
                    finalText: `answered ${caseId} again`,
                    events: [],
                  });
                  yield line({
                    type: 'trial',
                    key: key(caseId),
                    status: 'collected',
                    path: `0/${index}.json`,
                  });
                }
                yield line({
                  type: 'done',
                  collected: cases.length,
                  infra: 0,
                  cancelled: false,
                  cleanup: 'ok',
                });
              } else {
                yield line({ type: 'acquire', key: key('a') });
                yield line({ type: 'acquire', key: key('b') });
                for (const [index, caseId] of cases.entries())
                  await write(index, firstRun[caseId]!);
              }
              await killed;
            })();
            return {
              stdout,
              stderr: (async function* () {})(),
              exit: killed.then(() => 137),
            };
          },
          async put(localDir) {
            bundleDir = localDir;
          },
          async get(_remoteDir, localDir) {
            if (failures-- > 0)
              throw new Error('Cannot connect to the Docker daemon');
            await fs.cp(remote, localDir, { recursive: true });
          },
        };
        return {
          id: `machine-${shard.attempt ?? 1}`,
          channel,
          dispose: async () => {},
        };
      };
      const runner = machineRunner(
        { runId: 'run-1', shards: 1, keep: 'never' },
        machine,
        { silenceMs: 50, heartbeatMs: 5, cancelGraceMs: 10, recoverMs: 5_000 }
      );
      const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-gather-'));
      dirs.push(workDir);
      const gathered = await collectInRunner({
        runner: fakeRunner(runner.runShard),
        runId: 'run-1',
        evalConfig: { name: 'gather' } as EvalConfig,
        plugins: [],
        groups: [
          {
            variant: { name: 'baseline' },
            requests: ['a', 'b', 'c', 'd'].map((caseId) => ({
              caseId,
              trial: 0,
              config: { type: 'cowork' },
              input: { prompt: caseId, servers: [] },
            })),
          },
        ],
        secrets: {},
        workDir,
        signal: new AbortController().signal,
      });
      expect(machines).toEqual([
        { attempt: undefined, cases: ['a', 'b', 'c', 'd'] },
        { attempt: 2, cases: ['c', 'd'] },
      ]);
      expect(gathered.missing).toEqual([]);
      const result = (caseId: string) => gathered.result(key(caseId));
      expect(result('a').finalText).toBe('answered a');
      expect(result('b').error).toBe(`The cowork case failed: ${stopped}`);
      expect(result('c').finalText).toBe('answered c again');
      expect(result('d').finalText).toBe('answered d again');
      expect(gathered.outcomes[0]).toMatchObject({
        ok: false,
        collected: 3,
        infra: 1,
        reason:
          'The worker sent nothing for 0 s; its channel may be gone. 4 more result(s) came back from its machine afterwards.',
      });
    });

    it('does not run them again when the shard was cancelled', async () => {
      let calls = 0;
      await collect(
        fakeRunner(async (shard, events) => {
          calls += 1;
          await answer(shard, events, () => ({ result: unsent }));
          return { ...ok, collected: 0, infra: 1, cancelled: true };
        }),
        ['a']
      );
      expect(calls).toBe(1);
    });
  });
});

describe('split=variant (ADR 0019)', () => {
  const request = (caseId: string, config = { type: 'api' }) => ({
    caseId,
    trial: 0,
    config,
    input: { prompt: caseId, servers: [] },
  });
  const group = (
    variant: string,
    caseIds: string[],
    config?: { type: string; model?: string }
  ) => ({
    variant: { name: variant },
    requests: caseIds.map((caseId) => request(caseId, config)),
  });

  it('puts every group in one round split by case, and a round per variant and settings split by variant', () => {
    const groups = [
      group('v1', ['a', 'b']),
      group('v2', ['a', 'b']),
      // v1's second dataset, with v1's settings: the same round.
      group('v1', ['c']),
      group('v1', ['d'], { type: 'api', model: 'other' }),
      group('v3', []),
    ];
    expect(collectRounds(groups, 'case')).toEqual([groups.slice(0, 4)]);
    expect(
      collectRounds(groups, 'variant').map((round) =>
        round.map((g) => `${g.variant.name}:${g.requests.length}`)
      )
    ).toEqual([['v1:2', 'v1:1'], ['v2:2'], ['v1:1']]);
    expect(collectRounds([], 'variant')).toEqual([]);
  });

  it("runs a round's shards in parallel, and the next round only after every one of them ended", async () => {
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-rounds-'));
    dirs.push(workDir);
    const caseIds = ['a', 'b', 'c', 'd', 'e', 'f'];
    const shards = 3;
    let running = 0;
    let most = 0;
    const order: string[] = [];
    let split: string | undefined;
    const runner = fakeRunner(async (shard, events) => {
      running++;
      most = Math.max(most, running);
      const bundle = await readShardBundle(shard.bundleDir);
      const variants = [
        ...new Set(bundle.batches.map((batch) => batch.variant.name)),
      ];
      order.push(
        `start ${shard.round?.index}:${shard.index} ${variants.join(',')}`
      );
      // Every shard of a round is running before any of them ends.
      await new Promise((resolve) => setTimeout(resolve, 20));
      for (const [b, batch] of bundle.batches.entries())
        for (const [r, req] of batch.requests.entries()) {
          const key = {
            variant: batch.variant.name,
            caseId: req.caseId,
            trial: req.trial,
          };
          const relative = `${b}/${r}.json`;
          await fs.mkdir(path.join(shard.resultsDir, String(b)), {
            recursive: true,
          });
          await fs.writeFile(
            path.join(shard.resultsDir, relative),
            JSON.stringify({
              format: SHARD_PROTOCOL,
              kind: 'client-result',
              key,
              result: { finalText: `${key.variant} ${key.caseId}`, events: [] },
            })
          );
          events.progress({
            type: 'trial',
            key,
            status: 'collected',
            path: relative,
          });
        }
      order.push(`end ${shard.round?.index}:${shard.index}`);
      running--;
      return ok;
    }, shards);
    runner.split = 'variant';
    const open = runner.definition.open;
    runner.definition.open = async (options, context) => {
      split = context.split;
      return open(options, context);
    };
    const lines: string[] = [];
    const gathered = await collectInRunner({
      runner,
      runId: 'run-1',
      evalConfig: { name: 'rounds' } as EvalConfig,
      plugins: [],
      groups: [group('v1', caseIds), group('v2', caseIds)],
      secrets: {},
      workDir,
      signal: new AbortController().signal,
      log: (line) => lines.push(line),
    });

    expect(split).toBe('variant');
    const used = new Set(caseIds.map((id) => shardOf(id, shards))).size;
    expect(most).toBe(used);
    // Every round-1 shard ended before any round-2 shard started.
    const lastEnd1 = order.reduce(
      (last, line, at) => (line.startsWith('end 1:') ? at : last),
      -1
    );
    const firstStart2 = order.findIndex((line) => line.startsWith('start 2:'));
    expect(lastEnd1).toBeLessThan(firstStart2);
    expect(order.filter((line) => line.startsWith('start 1:'))).toEqual(
      expect.arrayContaining([expect.stringMatching(/ v1$/)])
    );
    expect(
      order
        .filter((line) => line.startsWith('start'))
        .every((line) =>
          line.startsWith('start 1:')
            ? line.endsWith(' v1')
            : line.endsWith(' v2')
        )
    ).toBe(true);
    // One run's results: both variants of every case.
    expect(gathered.missing).toEqual([]);
    expect(
      gathered.result({ variant: 'v2', caseId: 'f', trial: 0 })
    ).toMatchObject({ finalText: 'v2 f' });
    expect(
      gathered.shards.map(({ round, shard }) => `${round}:${shard}`)
    ).toEqual([
      ...[...new Set(caseIds.map((id) => shardOf(id, shards)))]
        .sort()
        .map((index) => `1:${index + 1}`),
      ...[...new Set(caseIds.map((id) => shardOf(id, shards)))]
        .sort()
        .map((index) => `2:${index + 1}`),
    ]);
    expect(lines).toContain('round 1/2: v1, 6 trial(s) on 3 shard(s)');
    expect(lines.some((line) => line.startsWith('round 2/2 shard '))).toBe(
      true
    );
  });

  it('starts no round after the run is stopped, and says so for its trials', async () => {
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-rounds-'));
    dirs.push(workDir);
    const controller = new AbortController();
    const rounds: number[] = [];
    const runner = fakeRunner(async (shard) => {
      rounds.push(shard.round!.index);
      controller.abort();
      return { ...ok, collected: 0, cancelled: true };
    });
    runner.split = 'variant';
    const gathered = await collectInRunner({
      runner,
      runId: 'run-1',
      evalConfig: { name: 'rounds' } as EvalConfig,
      plugins: [],
      groups: [group('v1', ['a']), group('v2', ['a'])],
      secrets: {},
      workDir,
      signal: controller.signal,
    });
    expect(rounds).toEqual([1]);
    expect(gathered.shards.map(({ round }) => round)).toEqual([1]);
    expect(
      gathered.result({ variant: 'v2', caseId: 'a', trial: 0 }).error
    ).toBe('Missing: the run stopped before round 2 shard 1 started.');
    expect(
      gathered.result({ variant: 'v1', caseId: 'a', trial: 0 }).error
    ).toBe(
      'Missing: round 1 shard 1 ended before this trial came back (no result).'
    );
  });

  it('gives no round to a shard split by case', async () => {
    let round: ShardSpec['round'];
    await collect(
      fakeRunner(async (shard) => {
        round = shard.round;
        return ok;
      }),
      ['a']
    );
    expect(round).toBeUndefined();
  });
});
