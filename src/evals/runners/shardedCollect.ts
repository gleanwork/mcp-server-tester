/**
 * Collecting a run's trials in a runner (ADR 0004): split them into
 * shards by case, run the shards in parallel, and gather their results into
 * one set the run grades as it grades a batch's.
 */
import { createHash } from 'node:crypto';
import { settingsFor } from '../../plugins/settings.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import packageJson from '../../../package.json' with { type: 'json' };
import type {
  ClientBatchRequest,
  ClientRunResult,
  ShardOutcome,
  ShardSpec,
  ShardProgress,
} from '../evalFrameworkTypes.js';
import type { EvalConfig, EvalVariant } from '../evalConfig.js';
import type { ResolvedRunner } from './builtinRunners.js';
import { createLimiter, trialResources, type RunLimits } from './limiter.js';
import {
  readClientResult,
  writeShardBundle,
  type TrialKey,
} from './protocol.js';
import { ALL_ARTIFACTS } from '../allArtifacts.js';
import { afterCopyFailed, copyArtifacts } from '../trialArtifacts.js';
import { stableJson } from '../../skills/skillEntry.js';
import { canRetryAfterDesktopReset } from '../desktopResetRecovery.js';
import { isInfrastructure } from '../trialEnding.js';
import {
  acceptsDesktopContinuation,
  desktopContinuations,
  releasedAfterDesktopReset,
  type DesktopContinuationReservation,
} from './desktopContinuation.js';

/**
 * A trial's artifacts, where grading reads them: a worker names its copy
 * relative to the shard's results; that copy moves to `target` (when given),
 * or is read where it is. A move that fails makes the trial an
 * infrastructure failure, as the worker's copy failing does, unless the
 * attempt already was one.
 */
export async function placeArtifacts(
  result: ClientRunResult,
  resultsDir: string,
  target: (() => Promise<string>) | undefined
): Promise<ClientRunResult> {
  if (!result.artifacts || path.isAbsolute(result.artifacts.dir)) return result;
  const copy = {
    ...result.artifacts,
    dir: path.join(resultsDir, result.artifacts.dir),
  };
  if (!target) return { ...result, artifacts: copy };
  const { artifacts: _copy, ...rest } = result;
  const dir = await target();
  try {
    await copyArtifacts({ dir: copy.dir, include: ALL_ARTIFACTS }, dir);
    return { ...rest, artifacts: { dir, include: ALL_ARTIFACTS } };
  } catch (error) {
    const message = `Couldn't copy the trial's client artifacts: ${error instanceof Error ? error.message : String(error)}`;
    return { ...rest, ...afterCopyFailed(rest, message) };
  }
}

/**
 * A shard's outcome from `run` (its bundle, then its runner), even when
 * that throws. `runShard` promises its failures as its outcome; a bundle
 * that can't be written, or a runner (a plugin's) that rejects anyway,
 * fails only its own shard, so the run's other shards finish and keep what
 * they collected, rather than being closed mid-shard.
 */
export async function settledShardOutcome(
  shard: { index: number },
  signal: AbortSignal,
  run: () => Promise<ShardOutcome>
): Promise<ShardOutcome> {
  try {
    return await run();
  } catch (error) {
    return {
      ok: false,
      reason: `Shard ${shard.index + 1} failed: ${error instanceof Error ? error.message : String(error)}`,
      collected: 0,
      infra: 0,
      cancelled: signal.aborted,
    };
  }
}

/** The shard a case runs on: every variant and trial of a case share one. */
export function shardOf(caseId: string, count: number): number {
  return createHash('sha256').update(caseId).digest().readUInt32BE(0) % count;
}

/** One variant's requests (of one client), as the worker runs them in a batch. */
export interface RequestGroup {
  variant: EvalVariant;
  requests: ClientBatchRequest[];
}

/**
 * A variant's requests in one group per client and settings. A client that
 * runs a batch in one app runs it with one set of settings, and a local run
 * gives each case on a client other than its variant's a batch of its own, so
 * cases with different settings never share a batch.
 */
export function requestGroups(
  variant: EvalVariant,
  requests: ClientBatchRequest[]
): RequestGroup[] {
  const bySettings = new Map<string, ClientBatchRequest[]>();
  for (const request of requests) {
    const key = stableJson(request.config);
    bySettings.set(key, [...(bySettings.get(key) ?? []), request]);
  }
  return [...bySettings.values()].map((batch) => ({
    variant,
    requests: batch,
  }));
}

export interface CollectInRunnerOptions {
  runner: ResolvedRunner;
  runId: string;
  evalConfig: EvalConfig;
  /** Plugin specifiers the workers load. */
  plugins: string[];
  /** The coordinator's plugin packages among them, which workers must match. */
  pluginPackages?: Array<{ specifier: string; name: string; version: string }>;
  groups: RequestGroup[];
  /**
   * Where a trial's client artifacts go. A worker copies them beside its
   * result; they're moved here as the result is read, since the shards'
   * directories don't outlive the collection.
   */
  artifactsDir?: (key: TrialKey) => Promise<string>;
  /** The run's secrets, sent to each worker over its channel, never in a bundle. */
  secrets: Record<string, string>;
  /**
   * Connector servers' access tokens: the labels a worker asks for at its
   * start, and where fresh ones come from when it asks (start, or a token
   * about to expire). Refresh grants stay on this machine.
   */
  connectorTokens?: {
    labels: string[];
    tokens(
      labels: readonly string[]
    ): Promise<Record<string, { accessToken: string; expiresAt?: number }>>;
  };
  /** A private local directory for bundles and copied results. */
  workDir: string;
  /** The most trials at once across every shard, per provider and server. */
  limits?: RunLimits;
  signal: AbortSignal;
  /** Each result as it comes back, before the shards end. */
  onResult?: (key: TrialKey, result: ClientRunResult) => Promise<void>;
  log?: (line: string) => void;
}

/** What a shard ran on, as its worker said (`hello`), and how it ended. */
export interface ShardRecord {
  /** 1-based, as the run's log numbers shards. */
  shard: number;
  /** The worker's MST version. */
  mst?: string;
  /** The machine's image: `ref@id`, or what the worker reported. */
  image?: string;
  /**
   * The OS the worker ran on (`process.platform`), which decides how a
   * desktop client ran: Computer Use on `darwin`, the accessibility
   * automation on `linux`.
   */
  platform?: string;
  client?: string;
  ok: boolean;
  collected: number;
  reason?: string;
}

/** What the shards brought back. */
export interface GatheredResults {
  /** A trial's result; a trial whose shard ended without it is `missing`. */
  result(key: TrialKey): ClientRunResult;
  /** The trials with no result. */
  missing: TrialKey[];
  outcomes: ShardOutcome[];
  /** Each shard that had work, in shard order. */
  shards: ShardRecord[];
}

const keyString = (key: TrialKey) =>
  JSON.stringify([key.variant, key.caseId, key.trial]);

/** Runs every group's requests in the runner, `runner.shards` at a time. */
export async function collectInRunner(
  options: CollectInRunnerOptions
): Promise<GatheredResults> {
  const { runner } = options;
  const count = runner.shards;
  const log = options.log ?? (() => {});
  const results = new Map<string, ClientRunResult>();
  const expected: TrialKey[] = options.groups.flatMap((group) =>
    group.requests.map((request) => ({
      variant: group.variant.name,
      caseId: request.caseId,
      trial: request.trial,
    }))
  );
  const opened = await runner.definition.open(runner.options, {
    runId: options.runId,
    shards: count,
    keep: runner.keep,
    settings: settingsFor(options.evalConfig.settings, runner.name),
    ...(options.evalConfig.client ? { client: options.evalConfig.client } : {}),
  });
  const reasons = new Map<number, string>();
  const outcomes: ShardOutcome[] = [];
  const hellos = new Map<number, Extract<ShardProgress, { type: 'hello' }>>();
  // The shards that have work, by index.
  const shards = Array.from({ length: count }, (_, index) => ({
    index,
    batches: options.groups
      .map((group) => ({
        variant: group.variant,
        requests: group.requests.filter(
          (request) => shardOf(request.caseId, count) === index
        ),
      }))
      .filter((batch) => batch.requests.length > 0),
  })).filter((shard) => shard.batches.length > 0);
  const limiter = createLimiter(options.limits);
  const resources = new Map<string, string[]>();
  for (const group of options.groups)
    for (const request of group.requests)
      resources.set(
        keyString({
          variant: group.variant.name,
          caseId: request.caseId,
          trial: request.trial,
        }),
        trialResources(request.config.model, request.input.servers)
      );
  try {
    await Promise.all(
      shards.map(async ({ index, batches }) => {
        const root = path.join(options.workDir, `shard-${index}`);
        const acquired = new Set<string>();
        async function runAttempt(
          attemptDir: string,
          attemptBatches: RequestGroup[],
          continuation?: DesktopContinuationReservation
        ): Promise<ShardOutcome> {
          const bundleDir = path.join(attemptDir, 'bundle');
          const resultsDir = path.join(attemptDir, 'results');
          const expectedKeys = new Set(
            attemptBatches.flatMap(({ variant, requests }) =>
              requests.map(({ caseId, trial }) =>
                keyString({ variant: variant.name, caseId, trial })
              )
            )
          );
          const spec: ShardSpec = {
            runId: options.runId,
            index,
            count,
            work: 'collect',
            bundleDir,
            resultsDir,
          };
          if (continuation) desktopContinuations.set(spec, continuation);
          else acceptsDesktopContinuation.add(spec);
          const firstAttemptReasons = new Map<string, string>();
          if (continuation) {
            for (const key of expectedKeys) {
              const error = results.get(key)?.error;
              if (error) firstAttemptReasons.set(key, error);
            }
          }
          // Room this shard's trials hold under the limits, until they're done.
          // A shard that ended holds nothing: room it was still waiting for
          // goes straight back, or a sibling waiting on it would never run.
          const held = new Map<string, () => void>();
          let ended = false;
          const giveBack = (key: string) => {
            held.get(key)?.();
            held.delete(key);
          };
          // Read sequentially. A final result may add lifecycle or cleanup facts
          // to an early transcript at the same path.
          let reading = Promise.resolve();
          const seen = new Map<string, string>();
          // A read that fails doesn't stop the ones after it.
          const read = (relative: string) =>
            (reading = reading
              .catch(() => {})
              .then(async () => {
                // A copy can race the worker's next write; a file that isn't
                // here yet is read again after the shard's final copy.
                const file = await readClientResult(
                  path.join(resultsDir, relative)
                );
                const key = keyString(file.key);
                if (!expectedKeys.has(key)) return;
                const identity = JSON.stringify(file);
                if (seen.get(relative) === identity) return;
                seen.set(relative, identity);
                const result = await placeArtifacts(
                  file.result as unknown as ClientRunResult,
                  resultsDir,
                  options.artifactsDir
                    ? () => options.artifactsDir!(file.key)
                    : undefined
                );
                const firstAttemptReason = firstAttemptReasons.get(key);
                if (firstAttemptReason) {
                  const content = result.telemetry?.content;
                  result.telemetry = {
                    ...result.telemetry,
                    desktopResetContinuation: true,
                    content: {
                      ...(content && typeof content === 'object'
                        ? content
                        : {}),
                      desktopResetContinuation: { firstAttemptReason },
                    },
                  };
                }
                results.set(key, result);
                await options.onResult?.(file.key, result);
              }));
          const outcome = await settledShardOutcome(
            { index },
            options.signal,
            async () => {
              await writeShardBundle(bundleDir, {
                runId: options.runId,
                shard: { index, count },
                mst: packageJson.version,
                plugins: options.plugins,
                ...(options.pluginPackages?.length
                  ? { pluginPackages: options.pluginPackages }
                  : {}),
                evalConfig: options.evalConfig,
                tokenServers: options.connectorTokens?.labels ?? [],
                batches: attemptBatches,
              });
              return opened.runShard(
                spec,
                {
                  progress(event) {
                    if (event.type === 'hello') {
                      hellos.set(index, event);
                      log(
                        `shard ${index + 1}/${count}: ${event.client} on MST ${event.mst}${event.platform ? `, ${event.platform}` : ''}${event.image ? ` (${event.image})` : ''}`
                      );
                    } else if (event.type === 'trial') {
                      giveBack(keyString(event.key));
                      log(
                        `shard ${index + 1}/${count}: ${event.key.variant} ${event.key.caseId} #${event.key.trial + 1} ${event.status}`
                      );
                      read(event.path).catch(() => {});
                    }
                  },
                  async requestTokens({ servers }) {
                    return {
                      byServer:
                        (await options.connectorTokens?.tokens(servers)) ?? {},
                      env: options.secrets,
                    };
                  },
                  async acquire(key) {
                    const id = keyString(key);
                    acquired.add(id);
                    const release = await limiter.acquire(
                      resources.get(id) ?? []
                    );
                    if (ended) release();
                    else held.set(id, release);
                  },
                },
                options.signal
              );
            }
          );
          // A shard that ended gives back whatever its trials still held.
          ended = true;
          for (const key of [...held.keys()]) giveBack(key);
          await reading.catch(() => {});
          // Closing a session can add cleanup failures and lifecycle timings.
          // Re-read the final copy even if an early trial event saved this path.
          for (const relative of await resultFiles(resultsDir))
            await read(relative).catch(() => {});
          await reading.catch(() => {});
          return outcome;
        }

        let outcome = await runAttempt(root, batches);
        const reservation = releasedAfterDesktopReset.get(outcome);
        try {
          if (reservation && !outcome.cancelled && !options.signal.aborted) {
            const remaining = batches
              .map(({ variant, requests }) => ({
                variant,
                requests: requests.filter(({ caseId, trial }) => {
                  const key = keyString({
                    variant: variant.name,
                    caseId,
                    trial,
                  });
                  const result = results.get(key);
                  return (
                    result &&
                    !acquired.has(key) &&
                    canRetryAfterDesktopReset(result)
                  );
                }),
              }))
              .filter(({ requests }) => requests.length > 0);
            const size = remaining.reduce(
              (total, batch) => total + batch.requests.length,
              0
            );
            if (size > 0) {
              log(
                `shard ${index + 1}/${count}: retrying ${size} confirmed unsubmitted trial(s) in a fresh container after desktop reset recovery failed.`
              );
              const continued = await runAttempt(
                path.join(root, 'continuation'),
                remaining,
                reservation
              );
              const gathered = batches.flatMap(({ variant, requests }) =>
                requests
                  .map(({ caseId, trial }) =>
                    results.get(
                      keyString({ variant: variant.name, caseId, trial })
                    )
                  )
                  .filter((result) => result !== undefined)
              );
              const infra = gathered.filter(isInfrastructure).length;
              const reason = [outcome.reason, continued.reason]
                .filter(Boolean)
                .join(' Continuation: ');
              const note = [outcome.note, continued.note]
                .filter(Boolean)
                .join(' Continuation: ');
              outcome = {
                ok: outcome.ok && continued.ok,
                cancelled: outcome.cancelled || continued.cancelled,
                collected: gathered.length - infra,
                infra,
                ...(reason ? { reason } : {}),
                ...(note ? { note } : {}),
              };
            }
          }
        } finally {
          reservation?.release();
        }
        outcomes[index] = outcome;
        if (!outcome.ok)
          reasons.set(index, outcome.reason ?? 'it did not finish');
        log(
          `shard ${index + 1}/${count}: ${outcome.ok ? `done${outcome.note ? `, but ${outcome.note}` : ''}` : `stopped: ${outcome.reason}`}`
        );
      })
    );
  } finally {
    await opened.close();
  }

  const missing = expected.filter((key) => !results.has(keyString(key)));
  return {
    result(key) {
      const found = results.get(keyString(key));
      if (found) return found;
      const shard = shardOf(key.caseId, count);
      return {
        finalText: '',
        events: [],
        error: `Missing: shard ${shard + 1} ended before this trial came back (${reasons.get(shard) ?? 'no result'}).`,
        diagnostics: { failureKind: 'missing' },
      };
    },
    missing,
    outcomes: outcomes.filter(Boolean),
    shards: shards.map(({ index }) => {
      const hello = hellos.get(index);
      const outcome = outcomes[index];
      return {
        shard: index + 1,
        ...(hello ? { mst: hello.mst, client: hello.client } : {}),
        ...(hello?.image ? { image: hello.image } : {}),
        ...(hello?.platform ? { platform: hello.platform } : {}),
        ok: outcome?.ok ?? false,
        collected: outcome?.collected ?? 0,
        ...(outcome && !outcome.ok && outcome.reason
          ? { reason: outcome.reason }
          : {}),
      };
    }),
  };
}

/**
 * A variant's gathered results as a batch's trial queues: each case's
 * trials in order, a missing trial in its place.
 */
export function gatheredQueues(
  gathered: GatheredResults,
  variant: string,
  requests: readonly ClientBatchRequest[]
): Map<string, ClientRunResult[]> {
  const queues = new Map<string, ClientRunResult[]>();
  for (const request of requests) {
    const queue = queues.get(request.caseId) ?? [];
    queue.push(
      gathered.result({ variant, caseId: request.caseId, trial: request.trial })
    );
    queues.set(request.caseId, queue);
  }
  return queues;
}

/** `<batch>/<index>.json` files under `dir`. */
async function resultFiles(dir: string): Promise<string[]> {
  const entries = await fs
    .readdir(dir, { recursive: true })
    .catch(() => [] as string[]);
  return entries
    .map(String)
    .filter((name) => name.endsWith('.json') && !name.endsWith('.tmp'));
}
