import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import packageJson from '../../../package.json' with { type: 'json' };
import { forkRunner } from '../../../tests/mocks/forkRunner.js';
import { startReadinessHttpServer } from '../../../tests/mocks/readyServers.js';
import { machineRunner, runShardOverChannel } from './channel.js';
import { collectShard } from './collect.js';
import {
  parseCoordinatorMessage,
  parseWorkerMessage,
  readClientResult,
  writeShardBundle,
  type ShardTokens,
} from './protocol.js';
import type { EvalConfig, EvalVariant } from '../evalConfig.js';
import type { MCPConfig } from '../../config/mcpConfig.js';
import type {
  RunnerContext,
  Machine,
  ShardEvents,
  ShardProgress,
  ShardSpec,
  WorkerChannel,
} from '../evalFrameworkTypes.js';

const PLUGIN = fileURLToPath(
  new URL('../../../tests/mocks/shardTestPlugin.ts', import.meta.url)
);
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-shard-'));
  dirs.push(dir);
  return dir;
}

interface RequestSpec {
  caseId: string;
  prompt: string;
  delayMs?: number;
}

/** A shard with a `probe` batch (run per case) and, optionally, a `batch` one. */
async function shardIn(
  root: string,
  probe: RequestSpec[],
  batch: RequestSpec[] = [],
  servers: MCPConfig[] = [],
  // The config's and the `candidate` variant's settings beyond their names.
  settings: {
    evalConfig?: Partial<EvalConfig>;
    candidate?: Partial<EvalVariant>;
  } = {}
): Promise<ShardSpec> {
  const bundleDir = path.join(root, 'bundle');
  const request = (type: string) => (spec: RequestSpec) => ({
    caseId: spec.caseId,
    trial: 0,
    config: { type, delayMs: spec.delayMs ?? 0 },
    input: { prompt: spec.prompt, servers, env: { SECRET: 'leak' } },
  });
  await writeShardBundle(bundleDir, {
    runId: 'run-1',
    shard: { index: 0, count: 1 },
    mst: packageJson.version,
    plugins: [PLUGIN],
    evalConfig: { ...settings.evalConfig, name: 'shard-test' } as EvalConfig,
    tokenServers: ['acme'],
    batches: [
      {
        variant: { name: 'baseline' },
        requests: probe.map(request('shard-test/client/probe')),
      },
      ...(batch.length
        ? [
            {
              variant: { ...settings.candidate, name: 'candidate' },
              requests: batch.map(request('shard-test/client/batch')),
            },
          ]
        : []),
    ],
  });
  return {
    runId: 'run-1',
    index: 0,
    count: 1,
    work: 'collect',
    bundleDir,
    resultsDir: path.join(root, 'results'),
  };
}

/** Events that record what the shard reported and hand out `tokens` in turn. */
function recorder(tokens: Array<() => ShardTokens>) {
  const progress: ShardProgress[] = [];
  const reasons: string[] = [];
  const events: ShardEvents = {
    progress: (event) => progress.push(event),
    async requestTokens({ reason }) {
      reasons.push(reason);
      return (tokens[reasons.length - 1] ?? tokens.at(-1)!)();
    },
  };
  return { events, progress, reasons };
}

const context = (keep: RunnerContext['keep'] = 'never'): RunnerContext => ({
  runId: 'run-1',
  shards: 1,
  keep,
});

describe('a shard in a child-process environment', () => {
  // The secrets file a coordinator sends: a short key, a credential, and a
  // setting that is not a secret.
  const secretsFile = {
    API_KEY: 'key-1',
    ACME_API_KEY: 'acme-key-0123456789',
    ACME_INSTANCE: 'acme-prod',
    ACME_SESSION: 'session-credential-0123',
  };
  // Its credential is in the secrets file under a name that doesn't say it
  // is one: a secret by use.
  // It serves tools, so MST's readiness check on the worker passes.
  let session: { url: string; close: () => Promise<void> };
  beforeAll(async () => {
    session = await startReadinessHttpServer();
  });
  afterAll(() => session.close());
  const sessionServer = (): MCPConfig => ({
    transport: 'http',
    label: 'session',
    serverUrl: session.url,
    auth: { accessTokenEnv: 'ACME_SESSION' },
  });

  it.each([
    { failClose: false, missingArtifacts: false, explicitEnding: false },
    { failClose: true, missingArtifacts: false, explicitEnding: false },
    { failClose: false, missingArtifacts: true, explicitEnding: false },
    { failClose: true, missingArtifacts: true, explicitEnding: false },
    // A client that typed its attempt a trial: MST's failure after it
    // still makes the attempt an infrastructure failure, not a failed trial.
    { failClose: false, missingArtifacts: false, explicitEnding: true },
    { failClose: true, missingArtifacts: false, explicitEnding: true },
    { failClose: false, missingArtifacts: true, explicitEnding: true },
    { failClose: true, missingArtifacts: true, explicitEnding: true },
  ])(
    'finalizes session cleanup without recopying temporary artifacts: %s',
    async ({ failClose, missingArtifacts, explicitEnding }) => {
      const root = await tempDir();
      const artifactDirectory = path.join(root, 'temporary-evidence');
      if (!missingArtifacts) {
        await fs.mkdir(artifactDirectory);
        await fs.writeFile(
          path.join(artifactDirectory, 'evidence.txt'),
          'captured before close'
        );
      }
      const bundleDir = path.join(root, 'bundle');
      await writeShardBundle(bundleDir, {
        runId: 'run-1',
        shard: { index: 0, count: 1 },
        mst: packageJson.version,
        plugins: [PLUGIN],
        evalConfig: { name: 'lifecycle', datasets: [] },
        tokenServers: [],
        batches: [
          {
            variant: { name: 'baseline' },
            requests: [
              {
                caseId: 'one',
                trial: 3,
                config: {
                  type: 'shard-test/client/lifecycle',
                  artifactDirectory,
                  failClose,
                  explicitEnding,
                },
                input: { prompt: 'one', servers: [] },
              },
            ],
          },
        ],
      });
      const shard: ShardSpec = {
        runId: 'run-1',
        index: 0,
        count: 1,
        work: 'collect',
        bundleDir,
        resultsDir: path.join(root, 'results'),
      };
      const { events } = recorder([() => ({ byServer: {} })]);
      const env = forkRunner(context(), root, {
        MST_TOKENS_DIR: path.join(root, 'tokens'),
      });
      const outcome = await env.runShard(
        shard,
        events,
        new AbortController().signal
      );
      const infrastructure = failClose || missingArtifacts;
      expect(outcome).toMatchObject({
        ok: true,
        collected: infrastructure ? 0 : 1,
        infra: infrastructure ? 1 : 0,
      });
      const result = await readClientResult(
        path.join(shard.resultsDir, '0/0.json')
      );
      expect(result.key).toEqual({
        variant: 'baseline',
        caseId: 'one',
        trial: 3,
      });
      expect(result.result.telemetry).toMatchObject({
        batchLifecycle: { closed: true },
      });
      if (infrastructure) {
        // The first of MST's failures stands, in ending and kind: the
        // worker's early save copies artifacts during the batch, before the
        // desktop's cleanup.
        expect(result.result.ending).toEqual({
          kind: 'infrastructure',
          broke: missingArtifacts ? 'collection' : 'client-app',
          retryable: true,
          reason: expect.stringContaining(
            missingArtifacts ? "Couldn't copy" : 'cleanup failed'
          ),
        });
        expect(result.result).toMatchObject({
          diagnostics: {
            failureKind: missingArtifacts ? 'artifacts' : 'cleanup',
          },
        });
        if (failClose) expect(result.result.error).toContain('cleanup failed');
      } else {
        expect(result.result.ending).toEqual(
          explicitEnding ? { kind: 'trial' } : undefined
        );
      }
      if (missingArtifacts) {
        expect(result.result.error).toContain("Couldn't copy");
        expect(result.result.artifacts).toBeUndefined();
      } else {
        expect(
          await fs.readFile(
            path.join(shard.resultsDir, '0/0.artifacts/evidence.txt'),
            'utf8'
          )
        ).toBe('captured before close');
        await expect(fs.stat(artifactDirectory)).rejects.toThrow();
      }
      if (failClose) expect(result.result.error).toContain('cleanup failed');
    }
  );

  it.each([false, true])(
    'saves artifact-free cleanup failures and correct counters (lifecycle: %s)',
    async (lifecycle) => {
      const root = await tempDir();
      const bundleDir = path.join(root, 'bundle');
      await writeShardBundle(bundleDir, {
        runId: 'run-1',
        shard: { index: 0, count: 1 },
        mst: packageJson.version,
        plugins: [PLUGIN],
        evalConfig: { name: 'cleanup', datasets: [] },
        tokenServers: [],
        batches: [
          {
            variant: { name: 'baseline' },
            requests: [
              {
                caseId: 'one',
                trial: 0,
                config: {
                  type: 'shard-test/client/lifecycle',
                  withoutLifecycle: !lifecycle,
                  failClose: true,
                },
                input: { prompt: 'ok', servers: [] },
              },
            ],
          },
        ],
      });
      const shard: ShardSpec = {
        runId: 'run-1',
        index: 0,
        count: 1,
        work: 'collect',
        bundleDir,
        resultsDir: path.join(root, 'results'),
      };
      // No token or secret text, and no artifacts: redaction and save both
      // retain the live result unless the early cache takes snapshots.
      const { events, progress } = recorder([() => ({ byServer: {} })]);
      const env = forkRunner(context(), root, {
        MST_TOKENS_DIR: path.join(root, 'tokens'),
      });
      const outcome = await env.runShard(
        shard,
        events,
        new AbortController().signal
      );
      const { result } = await readClientResult(
        path.join(shard.resultsDir, '0/0.json')
      );
      expect(result).toMatchObject({
        finalText: 'ok',
        events: [],
        error: 'cleanup failed',
        diagnostics: { failureKind: 'cleanup' },
        telemetry: {
          batchFailure: { kind: 'cleanup_failed', error: 'cleanup failed' },
        },
      });
      expect(result.artifacts).toBeUndefined();
      if (lifecycle)
        expect(result.telemetry).toMatchObject({
          batchLifecycle: { closed: true },
        });
      else expect(result.telemetry).not.toHaveProperty('batchLifecycle');
      expect(
        progress
          .filter((event) => event.type === 'trial')
          .map((event) => event.status)
      ).toEqual(['collected', 'infra']);
      expect(outcome).toMatchObject({ ok: true, collected: 0, infra: 1 });
    }
  );

  it("gives a client its variant's Cowork settings over the config's", async () => {
    const root = await tempDir();
    const shard = await shardIn(
      root,
      [],
      [{ caseId: 'a', prompt: 'cowork-setup' }],
      [],
      {
        evalConfig: {
          coworkSetup: {
            toolSearch: true,
            disabledBuiltinTools: ['WebSearch'],
          },
        },
        candidate: { coworkSetup: { toolSearch: false } },
      }
    );
    const { events } = recorder([() => ({ byServer: {}, env: {} })]);
    const outcome = await forkRunner(context(), root, {}).runShard(
      shard,
      events,
      new AbortController().signal
    );

    expect(outcome).toMatchObject({ ok: true, collected: 1 });
    const a = await readClientResult(path.join(shard.resultsDir, '1/0.json'));
    expect(JSON.parse(a.result.finalText)).toMatchObject({
      toolSearch: false,
      disabledBuiltinTools: ['WebSearch'],
    });
  });

  it('runs end to end, renewing a token mid-trial', async () => {
    const root = await tempDir();
    const tokensDir = path.join(root, 'tokens');
    const shard = await shardIn(
      root,
      [
        // Long enough for the first token to be renewed while it runs.
        { caseId: 'a', prompt: 'a', delayMs: 2500 },
        { caseId: 'flaky', prompt: 'flaky' },
        { caseId: 'thrown', prompt: 'thrown' },
      ],
      [{ caseId: 'b', prompt: 'b' }],
      [sessionServer()]
    );
    const { events, progress, reasons } = recorder([
      () => ({
        byServer: {
          acme: { accessToken: 'token-1', expiresAt: Date.now() + 2000 },
        },
        env: secretsFile,
      }),
      () => ({
        byServer: {
          acme: { accessToken: 'token-2', expiresAt: Date.now() + 3_600_000 },
        },
        env: secretsFile,
      }),
    ]);
    const runner = forkRunner(context(), root, {
      MST_TOKENS_DIR: tokensDir,
      MST_HEARTBEAT_MS: '200',
      // Ask again 1.5 s before expiry: about 0.5 s into case a.
      MST_TOKEN_RENEW_MS: '1500',
    });

    const outcome = await runner.runShard(
      shard,
      events,
      new AbortController().signal
    );

    expect(outcome).toEqual({
      ok: true,
      collected: 2,
      infra: 2,
      cancelled: false,
    });
    expect(reasons).toEqual(['start', 'expiring']);
    const a = await readClientResult(path.join(shard.resultsDir, '0/0.json'));
    expect(a.key).toEqual({ variant: 'baseline', caseId: 'a', trial: 0 });
    // The tokens, reversed: the client read both, the second after renewal.
    expect(a.result.finalText).toBe('a: 1-nekot then 2-nekot; key 1-yek');
    // An error never carries a token, nor does the ending's reason.
    const flaky = await readClientResult(
      path.join(shard.resultsDir, '0/1.json')
    );
    // Nor a secrets file credential; a setting beside it stays.
    const flakyMessage =
      'ECONNRESET while using [REDACTED] for acme-prod with [REDACTED] via [REDACTED]';
    expect(flaky.result).toMatchObject({
      error: flakyMessage,
      ending: {
        kind: 'infrastructure',
        broke: 'network',
        reason: flakyMessage,
      },
    });
    expect(JSON.stringify(flaky)).not.toContain('acme-key-');
    expect(JSON.stringify(flaky)).not.toContain('session-credential-');
    expect(JSON.stringify(flaky)).not.toContain('token-');
    // A client that threw a network error: typed by its code, then redacted.
    const thrown = await readClientResult(
      path.join(shard.resultsDir, '0/2.json')
    );
    expect(thrown.result).toMatchObject({
      error: 'read ECONNRESET while using [REDACTED]',
      ending: {
        kind: 'infrastructure',
        broke: 'network',
        retryable: true,
        reason: 'read ECONNRESET while using [REDACTED]',
      },
    });
    expect(JSON.stringify(thrown)).not.toContain('token-');
    // The batch client's result, reported as it finished.
    const b = await readClientResult(path.join(shard.resultsDir, '1/0.json'));
    expect(b.key).toEqual({ variant: 'candidate', caseId: 'b', trial: 0 });
    expect(b.result.finalText).toBe('b: 2-nekot then 2-nekot; key 1-yek');

    // The worker says which OS it runs on: it decides how a desktop client runs.
    expect(progress[0]).toEqual({
      type: 'hello',
      mst: packageJson.version,
      platform: process.platform,
      client: 'shard-test/client/probe',
    });
    expect(
      progress
        .filter((event) => event.type === 'trial')
        .map((event) => event.type === 'trial' && event.status)
    ).toEqual(['collected', 'infra', 'infra', 'collected']);
    expect(progress.some((event) => event.type === 'heartbeat')).toBe(true);
    // Tokens are gone, the bundle never held the secrets, the machine is deleted.
    await expect(fs.stat(tokensDir)).rejects.toThrow();
    expect(
      await fs.readFile(path.join(shard.bundleDir, 'bundle.json'), 'utf8')
    ).not.toContain('leak');
    expect(runner.disposed).toEqual([false]);
  }, 30_000);

  it('stops after the trial in flight when cancelled, and keeps a failed machine', async () => {
    const root = await tempDir();
    const shard = await shardIn(
      root,
      ['a', 'b', 'c', 'd'].map((id) => ({
        caseId: id,
        prompt: id,
        delayMs: 700,
      }))
    );
    const controller = new AbortController();
    const { events, progress } = recorder([() => ({ byServer: {} })]);
    const wrapped: ShardEvents = {
      ...events,
      progress(event) {
        events.progress(event);
        if (event.type === 'trial') controller.abort();
      },
    };
    const runner = forkRunner(context('failed'), root, {
      MST_TOKENS_DIR: path.join(root, 'tokens'),
    });

    const outcome = await runner.runShard(shard, wrapped, controller.signal);

    expect(outcome).toMatchObject({
      ok: false,
      cancelled: true,
      reason: 'The shard was cancelled.',
    });
    expect(outcome.collected).toBeGreaterThanOrEqual(1);
    expect(outcome.collected).toBeLessThan(4);
    expect(progress.filter((event) => event.type === 'trial').length).toBe(
      outcome.collected
    );
    await expect(
      fs.stat(path.join(shard.resultsDir, '0/3.json'))
    ).rejects.toThrow();
    expect(runner.disposed).toEqual([true]);
  }, 30_000);
});

/** A channel whose worker prints `stdout` and then waits to be killed. */
function scriptedChannel(stdout: string[]): {
  channel: WorkerChannel;
  sent: string[];
} {
  const sent: string[] = [];
  const channel: WorkerChannel = {
    exec(_argv, { stdin, signal }) {
      void (async () => {
        for await (const line of stdin) sent.push(line);
      })();
      const killed = new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true })
      );
      return {
        stdout: (async function* () {
          for (const line of stdout) yield `${line}\n`;
          await killed;
        })(),
        stderr: (async function* () {})(),
        exit: killed.then(() => 137),
      };
    },
    async put() {},
    async get() {},
  };
  return { channel, sent };
}

const spec: ShardSpec = {
  runId: 'run-1',
  index: 0,
  count: 1,
  work: 'collect',
  bundleDir: '/nowhere',
  resultsDir: '/nowhere',
};
const quiet: ShardEvents = {
  progress() {},
  async requestTokens() {
    return { byServer: {} };
  },
};

describe('runShardOverChannel', () => {
  it('starts mst grade-shard for a grade shard, copies back after each graded result, and reads its counts', async () => {
    const argvs: string[][] = [];
    let copies = 0;
    const { channel } = scriptedChannel([
      JSON.stringify({
        type: 'hello',
        protocol: 'mst.shard/v1',
        mst: packageJson.version,
        client: { name: 'grade' },
      }),
      JSON.stringify({
        type: 'graded',
        key: { kind: 'trial', variant: 'v', caseId: 'c', trial: 0 },
        status: 'graded',
        path: '0.json',
      }),
      JSON.stringify({
        type: 'graded',
        key: { kind: 'pairwise', candidate: 'v', caseId: 'c' },
        status: 'failed',
        path: '1.json',
      }),
      JSON.stringify({
        type: 'done',
        graded: 1,
        failed: 1,
        cancelled: false,
        cleanup: 'ok',
      }),
    ]);
    const exec = channel.exec.bind(channel);
    channel.exec = (argv, io) => {
      argvs.push(argv);
      return exec(argv, io);
    };
    channel.get = async () => {
      copies++;
    };
    const progress: string[] = [];
    const outcome = await runShardOverChannel(
      channel,
      { ...spec, work: 'grade' },
      { ...quiet, progress: (event) => progress.push(event.type) },
      new AbortController().signal,
      { cancelGraceMs: 10 }
    );
    expect(argvs[0]?.slice(0, 2)).toEqual(['mst', 'grade-shard']);
    expect(outcome).toMatchObject({ ok: true, graded: 1, failed: 1 });
    expect(progress).toEqual(['hello', 'graded', 'graded']);
    // After each graded result, and once at the end.
    expect(copies).toBe(3);
  });

  it('fails a worker on another MST version at hello, and cancels it, without waiting to recover results', async () => {
    const { channel, sent } = scriptedChannel([
      JSON.stringify({
        type: 'hello',
        protocol: 'mst.shard/v1',
        mst: '0.0.1',
        client: { name: 'cowork' },
      }),
    ]);
    let copies = 0;
    channel.get = async () => {
      copies++;
    };
    // The default timings: a recovery would wait 90 s, past the test's timeout.
    const outcome = await runShardOverChannel(
      channel,
      spec,
      quiet,
      new AbortController().signal
    );
    expect(copies).toBe(1);
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toBe(
      `The worker runs MST 0.0.1, but this run uses ${packageJson.version}: install the same version in the worker's image.`
    );
    expect(sent.map((line) => parseCoordinatorMessage(line).type)).toEqual([
      'cancel',
    ]);
  });

  it('ends a worker that said done but stays alive, without failing it', async () => {
    const { channel } = scriptedChannel([
      JSON.stringify({
        type: 'done',
        collected: 3,
        infra: 0,
        cancelled: false,
        cleanup: 'ok',
      }),
    ]);
    const outcome = await runShardOverChannel(
      channel,
      spec,
      quiet,
      new AbortController().signal,
      { cancelGraceMs: 100, silenceMs: 50 }
    );
    expect(outcome).toEqual({
      ok: true,
      collected: 3,
      infra: 0,
      cancelled: false,
    });
  });

  it('sends the worker heartbeats, and fails a worker that goes silent', async () => {
    const { channel, sent } = scriptedChannel([]);
    const outcome = await runShardOverChannel(
      channel,
      spec,
      quiet,
      new AbortController().signal,
      { silenceMs: 100, heartbeatMs: 20 }
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain('its channel may be gone');
    expect(
      sent.filter((line) => parseCoordinatorMessage(line).type === 'heartbeat')
        .length
    ).toBeGreaterThan(1);
  });

  it('skips stray lines, and fails on a message outside the protocol', async () => {
    const { channel } = scriptedChannel([
      'a stray log line',
      JSON.stringify({ type: 'trial', key: 'nope' }),
    ]);
    // A worker that broke the protocol has nothing more to send: no wait.
    const outcome = await runShardOverChannel(
      channel,
      spec,
      quiet,
      new AbortController().signal
    );
    expect(outcome.reason).toContain("isn't mst.shard/v1");
  });
});

describe('collectShard', () => {
  it('refuses a server label that would write outside the tokens directory', async () => {
    const root = await tempDir();
    const shard = await shardIn(root, [{ caseId: 'a', prompt: 'a' }]);
    let reply: ((line: string) => void) | undefined;
    const input = (async function* () {
      yield await new Promise<string>((resolve) => (reply = resolve));
    })();
    const run = collectShard({
      bundleDir: shard.bundleDir,
      resultsDir: shard.resultsDir,
      input,
      write: (line) => {
        if (line.includes('"need-tokens"'))
          reply?.(
            JSON.stringify({
              type: 'tokens',
              byServer: { '../escape': { accessToken: 'x' } },
            })
          );
      },
      env: { MST_TOKENS_DIR: path.join(root, 'tokens') },
    });
    await expect(run).rejects.toThrow('"../escape" can\'t name a token file.');
    await expect(fs.stat(path.join(root, 'escape'))).rejects.toThrow();
  });

  it('stops waiting for a grant once the coordinator goes silent, leaving the later trials unsent', async () => {
    const root = await tempDir();
    const shard = await shardIn(
      root,
      [],
      ['a', 'b', 'c'].map((caseId) => ({ caseId, prompt: caseId }))
    );
    // The coordinator's lines: it grants the first trial, then nothing
    // reaches the worker, as when a `docker exec` stdin stream stalls.
    const queue: string[] = [];
    let wake: (() => void) | undefined;
    const input = (async function* () {
      for (;;) {
        while (queue.length) yield queue.shift()!;
        await new Promise<void>((resolve) => (wake = resolve));
      }
    })();
    const push = (message: object) => {
      queue.push(JSON.stringify(message));
      wake?.();
    };
    const trials: Array<{ caseId: string; status: string; path: string }> = [];
    const telemetryStatus = (telemetry: unknown) =>
      (telemetry as { caseExecution?: { status?: string } } | undefined)
        ?.caseExecution?.status;
    let acquires = 0;
    const code = await collectShard({
      bundleDir: shard.bundleDir,
      resultsDir: shard.resultsDir,
      input,
      write: (line) => {
        const message = parseWorkerMessage(line.trim());
        if (message.type === 'need-tokens')
          push({ type: 'tokens', byServer: { acme: { accessToken: 't' } } });
        if (message.type === 'acquire' && acquires++ === 0)
          push({ type: 'granted', key: message.key });
        if (message.type === 'trial')
          trials.push({ ...message, caseId: message.key.caseId });
      },
      env: {
        MST_TOKENS_DIR: path.join(root, 'tokens'),
        MST_HEARTBEAT_MS: '20',
        MST_COORDINATOR_SILENCE_MS: '200',
      },
    });
    expect(code).toBe(0);
    const last = new Map(trials.map((trial) => [trial.caseId, trial]));
    expect(last.get('a')?.status).toBe('collected');
    const c = await readClientResult(
      path.join(shard.resultsDir, last.get('c')!.path)
    );
    expect(c.result.error).toContain('The coordinator sent nothing for 0 s');
    expect(telemetryStatus(c.result.telemetry)).toBe('not-submitted');
  });
});

describe('runShardOverChannel failures before the worker speaks', () => {
  it("reports a bundle it couldn't stage as the shard's outcome", async () => {
    const { channel } = scriptedChannel([]);
    let launched = false;
    channel.put = async () => {
      throw new Error('scp: connection reset');
    };
    const exec = channel.exec.bind(channel);
    channel.exec = (argv, io) => {
      launched = true;
      return exec(argv, io);
    };
    expect(
      await runShardOverChannel(
        channel,
        spec,
        quiet,
        new AbortController().signal
      )
    ).toEqual({
      ok: false,
      reason:
        "Couldn't copy the shard's bundle to its machine: scp: connection reset",
      collected: 0,
      infra: 0,
      cancelled: false,
    });
    expect(launched).toBe(false);
  });

  it("reports a worker it couldn't start as the shard's outcome", async () => {
    const { channel } = scriptedChannel([]);
    channel.exec = () => {
      throw new Error('docker exec: container is not running');
    };
    expect(
      await runShardOverChannel(
        channel,
        spec,
        quiet,
        new AbortController().signal
      )
    ).toEqual({
      ok: false,
      reason:
        "Couldn't start the worker on the shard's machine: docker exec: container is not running",
      collected: 0,
      infra: 0,
      cancelled: false,
    });
  });
});

/** A channel whose worker prints `stdout` and exits with `code` on its own. */
function exitingChannel(stdout: string[], code: number): WorkerChannel {
  return {
    exec(_argv, { stdin }) {
      void (async () => {
        for await (const _line of stdin);
      })();
      return {
        stdout: (async function* () {
          for (const line of stdout) yield `${line}\n`;
        })(),
        stderr: (async function* () {})(),
        exit: Promise.resolve(code),
      };
    },
    async put() {},
    async get() {},
  };
}

/**
 * Makes `channel`'s copies fail `failures` times, as a Docker daemon out of
 * reach does, then bring back `files`. Each copy is recorded.
 */
function losing(channel: WorkerChannel, failures: number, files: string[]) {
  const copies: Array<{ at: number; ok: boolean }> = [];
  channel.get = async (_remoteDir, localDir) => {
    const ok = copies.filter((copy) => !copy.ok).length >= failures;
    copies.push({ at: Date.now(), ok });
    if (!ok) throw new Error('Cannot connect to the Docker daemon');
    for (const file of files) {
      await fs.mkdir(path.dirname(path.join(localDir, file)), {
        recursive: true,
      });
      await fs.writeFile(path.join(localDir, file), '{}');
    }
  };
  return copies;
}

const hello = JSON.stringify({
  type: 'hello',
  protocol: 'mst.shard/v1',
  mst: packageJson.version,
  client: { name: 'cowork' },
});

describe('runShardOverChannel after a worker ends without done', () => {
  // The worker gives up on a silent coordinator within silenceMs and a
  // heartbeat, and has written what it didn't send by the next one.
  const timing = { silenceMs: 50, heartbeatMs: 10, cancelGraceMs: 10 };
  const settleMs = timing.silenceMs + 2 * timing.heartbeatMs;
  // Two results and a file of a trial's artifacts, which isn't one.
  const files = ['0/0.json', '0/1.json', '0/0.artifacts/session.json'];

  it.each([
    {
      ending: 'goes silent',
      channel: () => scriptedChannel([hello]).channel,
      reason: 'The worker sent nothing for 0 s; its channel may be gone.',
    },
    {
      ending: 'exits while its channel is down',
      channel: () => exitingChannel([hello], 1),
      reason: 'The worker exited (code 1) before it finished.',
    },
  ])(
    'copies its results back once it should have written them, retrying until a copy works: a worker that $ending',
    async ({ channel: make, reason }) => {
      const root = await tempDir();
      const channel = make();
      const copies = losing(channel, 3, files);
      const outcome = await runShardOverChannel(
        channel,
        { ...spec, resultsDir: path.join(root, 'results') },
        quiet,
        new AbortController().signal,
        { ...timing, recoverMs: 5_000 }
      );
      expect(outcome).toMatchObject({
        ok: false,
        reason: `${reason} 2 more result(s) came back from its machine afterwards.`,
      });
      // The final copy, then three tries from when the worker should have
      // written its results, the last of which works. No more after it.
      expect(copies.map((copy) => copy.ok)).toEqual([
        false,
        false,
        false,
        true,
      ]);
      expect(copies[1]!.at - copies[0]!.at).toBeGreaterThanOrEqual(
        settleMs - 5
      );
    }
  );

  it("gives up after the recovery window, leaving the shard's trials missing", async () => {
    const root = await tempDir();
    const resultsDir = path.join(root, 'results');
    const { channel } = scriptedChannel([hello]);
    const copies = losing(channel, Infinity, files);
    const started = Date.now();
    const outcome = await runShardOverChannel(
      channel,
      { ...spec, resultsDir },
      quiet,
      new AbortController().signal,
      { ...timing, recoverMs: 100 }
    );
    expect(outcome.reason).toBe(
      'The worker sent nothing for 0 s; its channel may be gone.'
    );
    expect(copies.length).toBeGreaterThan(2);
    expect(copies.every((copy) => !copy.ok)).toBe(true);
    // Silence, the wait for the worker, then the window: no longer.
    expect(copies.at(-1)!.at - started).toBeLessThan(
      timing.silenceMs + settleMs + 100 + 1_000
    );
    await expect(fs.readdir(resultsDir)).rejects.toThrow();
  });

  it('stops waiting when the run is cancelled during the wait', async () => {
    const controller = new AbortController();
    const { channel } = scriptedChannel([hello]);
    const copies = losing(channel, Infinity, files);
    const get = channel.get;
    // Cancelled while the coordinator waits for the worker to give up.
    channel.get = async (remoteDir, localDir) => {
      setTimeout(() => controller.abort(), 20);
      return get(remoteDir, localDir);
    };
    const started = Date.now();
    const outcome = await runShardOverChannel(
      channel,
      spec,
      quiet,
      controller.signal,
      // A worker that would take 10 s to give up, and a 5-minute window.
      { silenceMs: 50, heartbeatMs: 5_000 }
    );
    expect(outcome.reason).toBe(
      'The worker sent nothing for 0 s; its channel may be gone.'
    );
    expect(copies).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('copies once from a cancelled shard, a finished one, and a worker that exited over a channel that copies', async () => {
    // The default timing: any wait would outlast the test.
    const cancelled = new AbortController();
    cancelled.abort();
    const done = JSON.stringify({
      type: 'done',
      collected: 2,
      infra: 0,
      cancelled: false,
      cleanup: 'ok',
    });
    for (const { channel, signal, failures, outcome } of [
      {
        channel: scriptedChannel([hello]).channel,
        signal: cancelled.signal,
        failures: Infinity,
        outcome: { cancelled: true, reason: 'The shard was cancelled.' },
      },
      // A copy that fails after `done` isn't retried.
      {
        channel: scriptedChannel([hello, done]).channel,
        signal: new AbortController().signal,
        failures: Infinity,
        outcome: { ok: true, collected: 2 },
      },
      {
        channel: exitingChannel([hello], 1),
        signal: new AbortController().signal,
        failures: 0,
        outcome: {
          ok: false,
          reason: 'The worker exited (code 1) before it finished.',
        },
      },
    ]) {
      const copies = losing(channel, failures, []);
      expect(
        await runShardOverChannel(channel, spec, quiet, signal, {
          cancelGraceMs: 10,
        })
      ).toMatchObject(outcome);
      expect(copies).toHaveLength(1);
    }
  });
});

describe('machineRunner', () => {
  it('disposes of a machine only after its results are recovered', async () => {
    const order: string[] = [];
    const { channel } = scriptedChannel([hello]);
    const copies = losing(channel, 2, []);
    const get = channel.get;
    channel.get = async (remoteDir, localDir) => {
      try {
        await get(remoteDir, localDir);
        order.push('copied');
      } catch (error) {
        order.push('copy failed');
        throw error;
      }
    };
    await machineRunner(
      context(),
      async () => ({
        id: 'machine-1',
        channel,
        async dispose() {
          order.push('disposed');
        },
      }),
      { silenceMs: 50, heartbeatMs: 5, recoverMs: 5_000 }
    ).runShard(spec, quiet, new AbortController().signal);
    expect(copies).toHaveLength(3);
    expect(order).toEqual(['copy failed', 'copy failed', 'copied', 'disposed']);
  });

  it("folds a machine it couldn't delete into the shard's outcome, keeping a good shard good", async () => {
    const finish = (stdout: string[], keep: 'never' | 'failed') =>
      machineRunner(
        { ...context(), keep },
        async () => ({
          id: 'machine-1',
          channel: scriptedChannel(stdout).channel,
          async dispose() {
            throw new Error('docker rm: device or resource busy');
          },
        }),
        { silenceMs: 50, heartbeatMs: 5, cancelGraceMs: 10 }
      ).runShard(spec, quiet, new AbortController().signal);
    const done = JSON.stringify({
      type: 'done',
      collected: 2,
      infra: 0,
      cancelled: false,
      cleanup: 'ok',
    });
    expect(await finish([done], 'never')).toEqual({
      ok: true,
      collected: 2,
      infra: 0,
      cancelled: false,
      note: "Couldn't delete the shard's machine: docker rm: device or resource busy",
    });
    // A failed shard's machine is kept for inspection: releasing it failed.
    expect(await finish([], 'failed')).toMatchObject({
      ok: false,
      reason: expect.stringMatching(
        /^The worker sent nothing for 0 s.* Couldn't release the shard's machine: docker rm: device or resource busy$/
      ),
    });
  });

  it("reports a machine it couldn't create as the shard's outcome", async () => {
    const runner = machineRunner(context(), async () => {
      throw new Error('no capacity in us-west1-b');
    });
    expect(
      await runner.runShard(spec, quiet, new AbortController().signal)
    ).toEqual({
      ok: false,
      reason:
        "Couldn't create a machine for shard 1: no capacity in us-west1-b",
      collected: 0,
      infra: 0,
      cancelled: false,
    });
  });

  it("puts what a failed shard's machine knows before the shard's reason", async () => {
    const diagnosed: string[] = [];
    const run = (diagnose: () => Promise<string | undefined>) =>
      machineRunner(
        context(),
        async () => ({
          id: 'machine-1',
          channel: scriptedChannel([]).channel,
          async diagnose() {
            diagnosed.push('asked');
            return diagnose();
          },
          async dispose() {
            diagnosed.push('disposed');
          },
        }),
        { silenceMs: 50, heartbeatMs: 5 }
      ).runShard(spec, quiet, new AbortController().signal);
    const outcome = await run(async () => 'It ran out of memory.');
    expect(outcome.reason).toMatch(
      /^It ran out of memory\. The worker sent nothing for 0 s/
    );
    // Asked while the machine is still there to ask.
    expect(diagnosed).toEqual(['asked', 'disposed']);
    // Nothing known, or no answer: the shard's own reason.
    for (const diagnose of [
      async () => undefined,
      async () => Promise.reject(new Error('gone')),
    ])
      expect((await run(diagnose)).reason).toMatch(/^The worker sent nothing/);
  });

  it('notes what the machine knows about a finished shard with infrastructure failures', async () => {
    let asked = 0;
    const finish = (infra: number) =>
      machineRunner(
        context(),
        async () => ({
          id: 'machine-1',
          channel: scriptedChannel([
            JSON.stringify({
              type: 'done',
              collected: 2,
              infra,
              cancelled: false,
              cleanup: 'ok',
            }),
          ]).channel,
          async diagnose() {
            asked++;
            return 'It ran out of memory.';
          },
          async dispose() {},
        }),
        { cancelGraceMs: 10 }
      ).runShard(spec, quiet, new AbortController().signal);
    expect(await finish(1)).toMatchObject({
      ok: true,
      note: 'It ran out of memory.',
    });
    expect(asked).toBe(1);
    // A clean shard isn't asked.
    expect(await finish(0)).not.toHaveProperty('note');
    expect(asked).toBe(1);
  });

  it("keeps the shard's outcome when a diagnosis throws before it returns a promise", async () => {
    const run = (stdout: string[]) =>
      machineRunner(
        context(),
        async () => ({
          id: 'machine-1',
          channel: scriptedChannel(stdout).channel,
          // A plugin's non-async diagnose that throws synchronously.
          diagnose: (() => {
            throw new Error('sync');
          }) as unknown as Machine['diagnose'],
          async dispose() {},
        }),
        { silenceMs: 50, heartbeatMs: 5, cancelGraceMs: 10 }
      ).runShard(spec, quiet, new AbortController().signal);
    expect(
      await run([
        JSON.stringify({
          type: 'done',
          collected: 2,
          infra: 1,
          cancelled: false,
          cleanup: 'ok',
        }),
      ])
    ).toEqual({ ok: true, collected: 2, infra: 1, cancelled: false });
    expect((await run([])).reason).toMatch(/^The worker sent nothing/);
  });
});
