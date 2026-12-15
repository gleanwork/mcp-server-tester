/**
 * Collecting a run's trials in a runner (ADR 0004): split them into
 * shards by case, run the shards in parallel (with `split=variant`, a round
 * per variant, one after another: ADR 0019), and gather their results into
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
  RunnerSplit,
  ShardOutcome,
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
import { isInfrastructure } from '../trialEnding.js';
import { isUnsentTrial } from './unsentTrials.js';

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
  /** With `split=variant`, the shard's round, 1-based (ADR 0019). */
  round?: number;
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
  /** Each shard that had work, in shard order (round by round). */
  shards: ShardRecord[];
  /**
   * Why the runner couldn't close after collecting, when it couldn't. The
   * trials that came back are still here: the run fails once it's saved.
   */
  closeFailure?: string;
}

const keyString = (key: TrialKey) =>
  JSON.stringify([key.variant, key.caseId, key.trial]);

/**
 * The rounds a run's groups are collected in, one after another (ADR 0019).
 * Split by case, every group is in one round. Split by variant, a round
 * holds one variant's groups with one set of settings, in the order the
 * groups come: a round's shards change a client's shared state once, and
 * no other round's shards run while they do.
 */
export function collectRounds(
  groups: readonly RequestGroup[],
  split: RunnerSplit
): RequestGroup[][] {
  const withWork = groups.filter((group) => group.requests.length > 0);
  if (split === 'case') return withWork.length ? [withWork] : [];
  const rounds = new Map<string, RequestGroup[]>();
  for (const group of withWork) {
    const key = stableJson([group.variant.name, group.requests[0]!.config]);
    rounds.set(key, [...(rounds.get(key) ?? []), group]);
  }
  return [...rounds.values()];
}

/** A round's groups as its shards' batches; only the shards with work. */
function shardsOf(
  groups: readonly RequestGroup[],
  count: number
): Array<{ index: number; batches: RequestGroup[] }> {
  return Array.from({ length: count }, (_, index) => ({
    index,
    batches: groups
      .map((group) => ({
        variant: group.variant,
        requests: group.requests.filter(
          (request) => shardOf(request.caseId, count) === index
        ),
      }))
      .filter((batch) => batch.requests.length > 0),
  })).filter((shard) => shard.batches.length > 0);
}

/**
 * Runs every group's requests in the runner, `runner.shards` at a time: all
 * at once, or with `split=variant` a round at a time (ADR 0019).
 */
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
    split: runner.split ?? 'case',
    settings: settingsFor(options.evalConfig.settings, runner.name),
    ...(options.evalConfig.client ? { client: options.evalConfig.client } : {}),
  });
  const rounds = collectRounds(options.groups, runner.split ?? 'case');
  const byRound = runner.split === 'variant';
  // Each trial's round (1-based; 0 when split by case), for the reason a
  // missing trial gives.
  const roundOf = new Map<string, number>();
  rounds.forEach((groups, r) => {
    for (const group of groups)
      for (const { caseId, trial } of group.requests)
        roundOf.set(
          keyString({ variant: group.variant.name, caseId, trial }),
          byRound ? r + 1 : 0
        );
  });
  // A round's shard, as `<round>:<index>`.
  const shardKey = (round: number, index: number) => `${round}:${index}`;
  const reasons = new Map<string, string>();
  const outcomes = new Map<string, ShardOutcome>();
  const hellos = new Map<string, Extract<ShardProgress, { type: 'hello' }>>();
  // The shards that had work, in the order they ran.
  const ran: Array<{ round: number; index: number }> = [];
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
  let closeFailure: string | undefined;
  try {
    for (const [r, groups] of rounds.entries()) {
      // A stopped run starts no other round; its trials stay missing.
      if (options.signal.aborted) break;
      const roundNumber = byRound ? r + 1 : 0;
      const round = byRound
        ? { index: roundNumber, count: rounds.length }
        : undefined;
      const shards = shardsOf(groups, count);
      if (round)
        log(
          `round ${round.index}/${round.count}: ${groups[0]!.variant.name}, ${groups.reduce((total, group) => total + group.requests.length, 0)} trial(s) on ${shards.length} shard(s)`
        );
      ran.push(...shards.map(({ index }) => ({ round: roundNumber, index })));
      await Promise.all(
        shards.map(async ({ index, batches }) => {
          const id = shardKey(roundNumber, index);
          const name = `${round ? `round ${round.index}/${round.count} ` : ''}shard ${index + 1}/${count}`;
          const root = path.join(
            options.workDir,
            ...(round ? [`round-${round.index}`] : []),
            `shard-${index}`
          );
          // Trials a worker asked to start: only those can have reached a client.
          const asked = new Set<string>();
          const runOnce = async (
            dir: string,
            attemptBatches: RequestGroup[],
            attempt?: number
          ): Promise<ShardOutcome> => {
            const bundleDir = path.join(dir, 'bundle');
            const resultsDir = path.join(dir, 'results');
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
                  results.set(keyString(file.key), result);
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
                  {
                    runId: options.runId,
                    index,
                    count,
                    work: 'collect',
                    bundleDir,
                    resultsDir,
                    ...(attempt ? { attempt } : {}),
                    ...(round ? { round } : {}),
                  },
                  {
                    progress(event) {
                      if (event.type === 'hello') {
                        hellos.set(id, event);
                        log(
                          `${name}: ${event.client} on MST ${event.mst}${event.platform ? `, ${event.platform}` : ''}${event.image ? ` (${event.image})` : ''}`
                        );
                      } else if (event.type === 'trial') {
                        giveBack(keyString(event.key));
                        log(
                          `${name}: ${event.key.variant} ${event.key.caseId} #${event.key.trial + 1} ${event.status}`
                        );
                        read(event.path).catch(() => {});
                      }
                    },
                    async requestTokens({ servers }) {
                      return {
                        byServer:
                          (await options.connectorTokens?.tokens(servers)) ??
                          {},
                        env: options.secrets,
                      };
                    },
                    async acquire(key) {
                      const id = keyString(key);
                      asked.add(id);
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
          };
          let outcome = await runOnce(root, batches);
          // A worker that started and then stopped (its machine or connection
          // lost) leaves no result for the trials it never asked to start.
          // A worker asks before every trial, so those weren't sent either.
          const workerDied = !outcome.ok && hellos.has(id);
          // Trials the shard never sent run once more, on a new machine (ADR 0018).
          const unsent =
            outcome.cancelled || options.signal.aborted
              ? []
              : batches
                  .map(({ variant, requests }) => ({
                    variant,
                    requests: requests.filter(({ caseId, trial }) => {
                      const id = keyString({
                        variant: variant.name,
                        caseId,
                        trial,
                      });
                      const result = results.get(id);
                      return (
                        !asked.has(id) &&
                        (result === undefined
                          ? workerDied
                          : isUnsentTrial(result))
                      );
                    }),
                  }))
                  .filter(({ requests }) => requests.length > 0);
          if (unsent.length) {
            const size = unsent.reduce(
              (total, { requests }) => total + requests.length,
              0
            );
            log(
              `${name}: ${size} trial(s) were never sent; running them on a new machine`
            );
            const rerun = await runOnce(path.join(root, 'rerun'), unsent, 2);
            const gathered = batches.flatMap(({ variant, requests }) =>
              requests.flatMap(({ caseId, trial }) => {
                const result = results.get(
                  keyString({ variant: variant.name, caseId, trial })
                );
                return result ? [result] : [];
              })
            );
            const infra = gathered.filter(isInfrastructure).length;
            const reason = [outcome.reason, rerun.reason]
              .filter(Boolean)
              .join(' Rerun: ');
            const note = [outcome.note, rerun.note]
              .filter(Boolean)
              .join(' Rerun: ');
            outcome = {
              ok: outcome.ok && rerun.ok,
              cancelled: rerun.cancelled,
              collected: gathered.length - infra,
              infra,
              ...(reason ? { reason } : {}),
              ...(note ? { note } : {}),
            };
          }
          outcomes.set(id, outcome);
          if (!outcome.ok)
            reasons.set(id, outcome.reason ?? 'it did not finish');
          log(
            `${name}: ${outcome.ok ? `done${outcome.note ? `, but ${outcome.note}` : ''}` : `stopped: ${outcome.reason}`}`
          );
        })
      );
      if (round) log(`round ${round.index}/${round.count}: done`);
    }
  } finally {
    try {
      await opened.close();
    } catch (error) {
      // A runner that can't release its machines or accounts must not cost
      // the run the trials that came back: the run fails after it's saved.
      closeFailure =
        (error instanceof Error ? error.message : String(error)) ||
        'it gave no reason.';
      log(`the runner couldn't close: ${closeFailure}`);
    }
  }

  const missing = expected.filter((key) => !results.has(keyString(key)));
  return {
    result(key) {
      const found = results.get(keyString(key));
      if (found) return found;
      const shard = shardOf(key.caseId, count);
      const round = roundOf.get(keyString(key)) ?? 0;
      const id = shardKey(round, shard);
      const where = `${round ? `round ${round} ` : ''}shard ${shard + 1}`;
      return {
        finalText: '',
        events: [],
        error: outcomes.has(id)
          ? `Missing: ${where} ended before this trial came back (${reasons.get(id) ?? 'no result'}).`
          : `Missing: the run stopped before ${where} started.`,
        diagnostics: { failureKind: 'missing' },
      };
    },
    missing,
    ...(closeFailure !== undefined ? { closeFailure } : {}),
    outcomes: ran.flatMap(({ round, index }) => {
      const outcome = outcomes.get(shardKey(round, index));
      return outcome ? [outcome] : [];
    }),
    shards: ran.map(({ round, index }) => {
      const hello = hellos.get(shardKey(round, index));
      const outcome = outcomes.get(shardKey(round, index));
      return {
        shard: index + 1,
        ...(round ? { round } : {}),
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
