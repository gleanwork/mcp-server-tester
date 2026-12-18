import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { stableJson } from '../../skills/skillEntry.js';
import { describeError } from '../../utils/describeError.js';
import { claimDesktopLease } from '../desktopBatch.js';
import { variantEvalConfig } from '../evalConfig.js';
import type { ShardBundle } from '../runners/protocol.js';
import { coworkDesktopLease } from './desktopLease.js';
import {
  claudeAiDebugPort,
  claudeAiPaths,
  cloudConnectorIO,
  cloudInitialMessage,
  cloudTrialMetadata,
  fetchCloudEvents,
  fetchCloudFile,
  listCloudSessions,
} from './claudeAi.js';
import { readCloudArtifact, readCloudDoc } from './claudeAiFrames.js';
import {
  cloudCreatedDocs,
  cloudPublishedArtifacts,
} from './cloudDeliverables.js';
import {
  assertFirstPartyServers,
  bindFirstPartyServers,
  isFirstPartyCowork,
} from './firstParty.js';
import {
  CloudConnectorsSchema,
  configureCloudConnectors,
  UNBOUND_TASK_GRACE_MS,
  verifyCloudConnectorEvents,
  type CloudPermissionState,
} from './claudeAiConnectors.js';
import {
  COWORK_CLOUD_CONTROL_MAX_FRAME_BYTES,
  COWORK_CLOUD_CONTROL_PROTOCOL,
  CoworkCloudControlRequestSchema,
  type CoworkAccountIdentity,
  type CoworkCloudControlRequest,
  type CoworkCloudControlResponse,
  type CoworkCloudPreparation,
} from './cloudControlProtocol.js';
import { isStoredPrompt } from './storedPrompt.js';

/** Submissions the source authorizes per trial: the trial and one retry. */
const ATTEMPTS_PER_TRIAL = 2;
/** Recent sessions read per shard holding the account, beside a base. */
const SESSIONS_BASE = 10;

/** A read of a session the source didn't list to this shard, or another's. */
class UnreadableSessionError extends Error {
  constructor() {
    super('Session is not source-observed or owned by this controller.');
  }
}
const SESSIONS_PER_SHARD = 2;

interface CoworkAccountAuthority {
  /** Nonsecret credential-source assertion, checked against source Chrome. */
  sourceIdentity: CoworkAccountIdentity;
  authorization: {
    attached: true;
    dedicatedAccount: true;
    designatedSourceHost: true;
    /**
     * The source host is a detached run's coordinator machine, which holds
     * the account itself (`RunnerDefinition.coordinatorHoldsAccount`), not
     * an attached Mac. It may then be Linux.
     */
    coordinatorHost?: true;
  };
  env?: NodeJS.ProcessEnv;
}

/** An attached Mac, or a detached run's Linux coordinator that holds the account. */
function checkSourceHost(
  authorization: CoworkAccountAuthority['authorization']
): void {
  if (process.platform === 'darwin') return;
  if (process.platform === 'linux' && authorization.coordinatorHost === true)
    return;
  throw new Error(
    "Cowork account control requires an attached macOS source host, or a detached run's Linux coordinator that holds the account."
  );
}
export interface CoworkAccountControlOptions extends CoworkAccountAuthority {
  /** Actual coordinator bundle, not a worker-supplied configuration. */
  bundle: ShardBundle;
}
export type CoworkAccountPoolOptions = CoworkAccountAuthority;
export interface CoworkAccountControl {
  dispatch(request: unknown): Promise<CoworkCloudControlResponse>;
  /** Lost relay never implies completion. Releases only a provably unused lease. */
  disconnect(): Promise<void>;
  /**
   * After `disconnect`, once the caller has destroyed the shard's machine
   * (its desktop and staged account session are gone, so it can submit
   * nothing more): settles what the lost shard left and gives the account
   * back, so the run's other shards go on. Throws, still retaining, when its
   * task can't be proved complete. Pool shards only.
   */
  fence?(): Promise<void>;
  /** An account transaction requires verified restoration before lease release. */
  close(): Promise<void>;
}
/**
 * One source account shared by a run's shards (ADR 0019). The pool holds
 * the source lease; each shard attaches with its own bundle. The shards that
 * hold the account at once share one connector configuration: the first to
 * prepare a batch applies it, later ones with the same settings join it, and
 * the last to restore puts the account back. A shard whose relay is lost
 * while it holds the account keeps holding it, so nothing restores, until
 * it is fenced (its machine destroyed, its task settled) or the existing
 * Cowork recovery has run.
 */
export interface CoworkAccountPool {
  /** A controller for one shard, authorized by its actual bundle. */
  attach(bundle: ShardBundle): CoworkAccountControl;
  /**
   * After every attached shard closed or disconnected: releases the lease,
   * or keeps it, and the recovery journal, when a shard's relay was lost or
   * the journal remains.
   */
  close(): Promise<void>;
}

interface AuthorizedBatch {
  requests: ShardBundle['batches'][number]['requests'];
  servers: ShardBundle['batches'][number]['requests'][number]['input']['servers'];
  connectors: z.output<typeof CloudConnectorsSchema> | undefined;
  writes: Record<string, 'unguarded' | 'live'> | undefined;
  model: string | undefined;
  /** What shards that hold the account at once must share. */
  key: string;
}

/** A bundle's batches as the source authorizes them, or why not. */
function authorizedBatches(bundle: ShardBundle): AuthorizedBatch[] {
  const batches = bundle.batches
    .filter((batch) => batch.requests.length > 0)
    .map((batch) => {
      const first = batch.requests[0]!;
      if (
        !isFirstPartyCowork(first.config) ||
        batch.requests.some(
          (request) =>
            !isDeepStrictEqual(request.config, first.config) ||
            !isDeepStrictEqual(request.input.servers, first.input.servers)
        )
      )
        throw new Error(
          'Account control requires homogeneous first-party Cowork batches.'
        );
      const evalConfig = variantEvalConfig(bundle.evalConfig, batch.variant);
      if (
        evalConfig.simulateWrites ||
        evalConfig.tools ||
        batch.variant?.tools ||
        first.config.computerUseModel ||
        first.config.appVersion
      )
        throw new Error(
          'Linux account control does not support simulated writes, tool metadata, appVersion or computerUseModel.'
        );
      const connectors =
        first.config.connectors === undefined
          ? undefined
          : CloudConnectorsSchema.parse(first.config.connectors);
      assertFirstPartyServers(first.input.servers, connectors);
      const writes =
        evalConfig.writes === undefined
          ? undefined
          : z
              .record(z.string(), z.enum(['unguarded', 'live']))
              .parse(evalConfig.writes);
      const model =
        first.config.model === undefined
          ? undefined
          : z.string().parse(first.config.model);
      return {
        requests: batch.requests,
        servers: first.input.servers,
        connectors,
        writes,
        model,
        key: stableJson({
          servers: first.input.servers,
          connectors: connectors ?? null,
          writes: writes ?? null,
          model: model ?? null,
        }),
      };
    });
  if (!batches.length)
    throw new Error('Account control requires a nonempty collect bundle.');
  return batches;
}

/** Source-host only. No credentials leave Chrome or enter this interface. */
export async function createCoworkAccountPool(
  options: CoworkAccountPoolOptions
): Promise<CoworkAccountPool> {
  return (await openPool(options)).pool;
}

async function openPool(options: CoworkAccountPoolOptions): Promise<{
  pool: CoworkAccountPool;
  /** A lost one-shard relay: release the lease now, kept if anything is held. */
  abandon(): Promise<void>;
}> {
  checkSourceHost(options.authorization);
  if (
    options.authorization.attached !== true ||
    options.authorization.dedicatedAccount !== true ||
    options.authorization.designatedSourceHost !== true
  )
    throw new Error(
      'Cowork account control requires attached shards, a dedicated account and one designated source host.'
    );
  const identity = z
    .object({ accountId: z.string().min(1), organizationId: z.string().min(1) })
    .strict()
    .parse(options.sourceIdentity);
  const port = claudeAiDebugPort(options.env ?? process.env);
  const io = cloudConnectorIO(() => port);
  const journal = claudeAiPaths().journal;
  const lease = await claimDesktopLease({
    name: 'cowork',
    lease: coworkDesktopLease('', 'darwin'),
  });
  let leaseClosed = false;
  // Sticky once a transaction or journal uncertainty is observed, even if the
  // journal later disappears. Absence alone cannot make a dispatched write safe.
  let retainSourceState = false;
  async function release(keep: boolean): Promise<void> {
    if (leaseClosed) return;
    leaseClosed = true;
    await lease.release(keep);
  }
  async function journalExists(): Promise<boolean> {
    try {
      await readFile(journal, 'utf8');
      retainSourceState = true;
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      retainSourceState = true;
      throw error;
    }
  }
  function sameIdentity(
    state: Pick<CloudPermissionState, 'accountId' | 'organizationId'>
  ): void {
    if (
      state.accountId !== identity.accountId ||
      state.organizationId !== identity.organizationId
    )
      throw new Error(
        'Source account or organization does not match the authorized staged session.'
      );
  }
  try {
    if (await journalExists())
      throw new Error(
        'Existing source connector recovery journal blocks a new account controller. Use existing Cowork recovery first.'
      );
    sameIdentity(await io.read());
  } catch (error) {
    await release(
      retainSourceState || (await journalExists().catch(() => true))
    );
    throw error;
  }
  // Every shard's calls, one at a time: they share the account and journal.
  let changes = Promise.resolve();
  function exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = changes.then(operation);
    changes = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }
  let poolClosed = false;
  // Shards lost or failed while holding source state: nothing restores until
  // each is fenced.
  const retaining = new Set<number>();
  // A restore left the account part-way: nothing restores again.
  let restoreFailed = false;
  const retained = () => retaining.size > 0 || restoreFailed;
  // The configuration the holding shards share, while any holds it.
  let shared:
    | {
        key: string;
        configuration: Awaited<ReturnType<typeof configureCloudConnectors>>;
        prepared: CoworkCloudPreparation;
        holders: Set<number>;
      }
    | undefined;
  // Every session bound to a task, by the shard that bound it.
  const boundBy = new Map<string, number>();
  const since = Date.now();
  let nextShard = 0;
  let runId: string | undefined;
  const sessionLimit = (named: boolean) =>
    named
      ? SESSIONS_BASE +
        SESSIONS_PER_SHARD * Math.max(1, shared?.holders.size ?? 1)
      : SESSIONS_BASE;

  function attach(input: ShardBundle): CoworkAccountControl {
    if (poolClosed) throw new Error('Account pool is closed.');
    // Snapshot host authority before any await; callers cannot later widen it.
    const bundle = structuredClone(input);
    if (runId !== undefined && bundle.runId !== runId)
      throw new Error("Account pool shards must be one run's.");
    const batches = authorizedBatches(bundle);
    // Shards at once can share the account only with one set of settings
    // each: a round's (ADR 0019).
    const named = bundle.shard.count > 1;
    if (named && new Set(batches.map((batch) => batch.key)).size > 1)
      throw new Error(
        'Account control runs more than one shard only a round at a time: every batch of a shard must have the same settings (--runner-option split=variant).'
      );
    runId = bundle.runId;
    const shardId = nextShard++;
    let lost = false;
    let closed = false;
    let holds = false;
    let nextBatch = 0;
    let taskNumber = 0;
    // The current batch's prompts and how many more submissions each may have.
    // Trials of a case share a prompt, so this is a count, not an order.
    let promptBudget = new Map<string, number>();
    let currentTask:
      | {
          /** Beside other shards' tasks, this one's journal ID. */
          id?: string;
          prompt: string;
          startedAt: number;
          sessionId?: string;
        }
      | undefined;
    const readableSessions = new Set<string>();
    // The worker's native-session ledger is not source authorization. Never
    // accept a previously submitted session for a fresh permission-owned task.
    const submittedSessions = new Set<string>();

    /** Proves this shard's task complete (`settle`: ending it first). */
    async function finishTask(settle: boolean): Promise<void> {
      const { configuration } = shared!;
      // One shard: every pending task is its own.
      if (!named)
        return settle
          ? configuration.settleTask()
          : configuration.confirmTaskComplete();
      if (!currentTask) return;
      return settle
        ? configuration.settleTask(currentTask.id)
        : configuration.confirmTaskComplete(currentTask.id);
    }
    /** Gives the account back: the last holder restores it. */
    async function leave(): Promise<void> {
      if (!holds || !shared) return;
      if (named) await finishTask(true);
      if (shared.holders.size <= 1) {
        try {
          await shared.configuration.restore();
        } catch (error) {
          // No shard joins an account its restore left part-way.
          restoreFailed = true;
          throw error;
        }
        // A verified restore settles what the transaction left uncertain: a
        // later round's shard that never prepares retains nothing.
        retainSourceState = false;
        shared = undefined;
      } else shared.holders.delete(shardId);
      holds = false;
      currentTask = undefined;
    }
    function requireReadable(sessionId: string): void {
      // Listed before another shard bound it is not this shard's either.
      if (
        !readableSessions.has(sessionId) ||
        (boundBy.get(sessionId) ?? shardId) !== shardId
      )
        throw new UnreadableSessionError();
    }
    function requireHeld(
      message = 'No prepared account transaction.'
    ): NonNullable<typeof shared> {
      if (!holds || !shared) throw new Error(message);
      return shared;
    }

    async function execute(
      request: CoworkCloudControlRequest
    ): Promise<unknown> {
      if (lost || closed || poolClosed)
        throw new Error('Account controller is disconnected or closed.');
      sameIdentity(await io.read());
      switch (request.method) {
        case 'prepare': {
          if (holds)
            throw new Error(
              'Restore the previous batch before preparing another.'
            );
          const batch = batches[nextBatch];
          if (!batch) throw new Error('No authorized batch remains.');
          if (shared) {
            if (retained())
              throw new Error(
                "A lost shard's source recovery state is retained; no shard prepares again before Cowork recovery."
              );
            if (shared.key !== batch.key)
              throw new Error(
                'Another shard holds the account with other settings; run one round at a time (--runner-option split=variant).'
              );
            shared.holders.add(shardId);
          } else {
            if (retained() || (await journalExists()))
              throw new Error(
                'Restore the previous batch before preparing another.'
              );
            let serverLabels: Record<string, string> = {};
            let remoteServerNames: string[] = [];
            let effectiveConnectors = batch.connectors ?? {};
            const configuration = await configureCloudConnectors(
              {
                ...io,
                async read() {
                  // configureCloudConnectors reads through this IO only after
                  // publishing a journal (or while recovering one).
                  retainSourceState = true;
                  return io.read();
                },
                async patch(identity, patch, expected) {
                  retainSourceState = true;
                  return io.patch(identity, patch, expected);
                },
                async inspect() {
                  const snapshot = await io.inspect();
                  sameIdentity(snapshot);
                  remoteServerNames = snapshot.servers.map(
                    (server) => server.nativeName
                  );
                  return snapshot;
                },
              },
              (snapshot) => {
                const binding = bindFirstPartyServers(
                  snapshot,
                  batch.servers,
                  batch.connectors,
                  batch.writes
                );
                serverLabels = binding.labels;
                effectiveConnectors = binding.config;
                return binding.config;
              },
              journal
            );
            shared = {
              key: batch.key,
              configuration,
              prepared: {
                plan: configuration.plan,
                serverLabels,
                remoteServerNames,
                requestedConnectors: batch.connectors,
                effectiveConnectors,
                servers: batch.servers,
                writes: batch.writes,
                model: batch.model,
              },
              holders: new Set([shardId]),
            };
          }
          holds = true;
          promptBudget = new Map();
          for (const { input } of batch.requests)
            promptBudget.set(
              input.prompt,
              (promptBudget.get(input.prompt) ?? 0) + ATTEMPTS_PER_TRIAL
            );
          currentTask = undefined;
          return shared.prepared;
        }
        case 'beginTask': {
          const { configuration } = requireHeld(
            'Prepare the authorized batch first.'
          );
          const budget = promptBudget.get(request.prompt) ?? 0;
          if (budget < 1)
            throw new Error(
              'Prompt is not a remaining source-authorized trial or retry.'
            );
          await finishTask(false);
          // A prewarmed session with setup-only events is still eligible, but a
          // prior submitted prompt cannot be rebound inside the clock tolerance.
          const limit = sessionLimit(named);
          for (const session of (await listCloudSessions(port, limit)).slice(
            0,
            limit
          )) {
            if (!/^cse_[0-9A-Za-z_]+$/.test(session.id)) continue;
            const activity = Date.parse(
              session.last_event_at ?? session.created_at ?? ''
            );
            // Only provably old history is unrelated. Recent or undated
            // sessions still require a complete read before a new submission.
            if (Number.isFinite(activity) && activity < since - 5_000) continue;
            if (
              cloudInitialMessage(await fetchCloudEvents(port, session.id)) !==
              undefined
            )
              submittedSessions.add(session.id);
          }
          sameIdentity(await io.read());
          const startedAt = Date.now();
          const id = named
            ? `s${bundle.shard.index + 1}.${shardId}.${++taskNumber}`
            : undefined;
          await configuration.beginTask(request.prompt, id);
          currentTask = {
            ...(id ? { id } : {}),
            prompt: request.prompt,
            startedAt,
          };
          promptBudget.set(request.prompt, budget - 1);
          return null;
        }
        case 'bindTask': {
          const { configuration } = requireHeld(
            'No unbound source-owned task.'
          );
          if (!currentTask || currentTask.sessionId)
            throw new Error('No unbound source-owned task.');
          if (
            submittedSessions.has(request.sessionId) ||
            boundBy.has(request.sessionId)
          )
            throw new Error(
              'An already submitted source session cannot own a new task.'
            );
          const events = await fetchCloudEvents(port, request.sessionId);
          const metadata = cloudTrialMetadata(
            { id: request.sessionId },
            events,
            currentTask.startedAt
          );
          // Claude stores the prompt without its surrounding whitespace.
          if (
            !metadata ||
            !isStoredPrompt(cloudInitialMessage(events), currentTask.prompt)
          )
            throw new Error(
              'Source cloud evidence does not bind this prompt and start time.'
            );
          // Recheck identity after source reads, before durable task binding.
          sameIdentity(await io.read());
          await configuration.bindTask(request.sessionId, currentTask.id);
          currentTask.sessionId = request.sessionId;
          boundBy.set(request.sessionId, shardId);
          submittedSessions.add(request.sessionId);
          readableSessions.add(request.sessionId);
          return null;
        }
        case 'confirmTaskComplete':
          requireHeld();
          await finishTask(false);
          return null;
        case 'settleTask':
          requireHeld();
          await finishTask(true);
          return null;
        case 'verify': {
          const { configuration } = requireHeld(
            'No source-bound transcript to verify.'
          );
          if (!currentTask?.sessionId)
            throw new Error('No source-bound transcript to verify.');
          await finishTask(false);
          await configuration.verify();
          const events = await fetchCloudEvents(port, currentTask.sessionId);
          sameIdentity(await io.read());
          return verifyCloudConnectorEvents(configuration.plan, events);
        }
        case 'restore':
          requireHeld();
          await leave();
          nextBatch++;
          return null;
        case 'listSessions': {
          const limit = sessionLimit(named);
          // The current task's session, and the unbound ones active since it
          // began: one may be its own. A bound session is never another
          // task's to read, this shard's earlier ones included, so none takes
          // the place of the task's own new session.
          const from = currentTask?.startedAt ?? since;
          let sessions = (await listCloudSessions(port, limit))
            .slice(0, limit)
            .filter(
              (session) =>
                /^cse_[0-9A-Za-z_]+$/.test(session.id) &&
                (session.id === currentTask?.sessionId ||
                  (!boundBy.has(session.id) &&
                    Date.parse(
                      session.last_event_at ?? session.created_at ?? ''
                    ) >=
                      from - 5_000))
            );
          // The worker takes at most SESSIONS_BASE, the newest: this shard's
          // own task, then the rest in claude.ai's order.
          let others =
            SESSIONS_BASE -
            (sessions.some(({ id }) => id === currentTask?.sessionId) ? 1 : 0);
          sessions = sessions.filter(
            ({ id }) => id === currentTask?.sessionId || others-- > 0
          );
          readableSessions.clear();
          for (const session of sessions) readableSessions.add(session.id);
          if (currentTask?.sessionId)
            readableSessions.add(currentTask.sessionId);
          return sessions;
        }
        case 'events':
          requireReadable(request.sessionId);
          return fetchCloudEvents(port, request.sessionId);
        case 'file':
          requireReadable(request.sessionId);
          return fetchCloudFile(port, request.sessionId, request.path);
        case 'artifact':
        case 'doc': {
          // Only what the session's own events published or created: the
          // signed-in account can open every Artifact and doc it owns.
          requireReadable(request.sessionId);
          const { sessionId, url, artifactId } = request;
          const events = await fetchCloudEvents(port, sessionId);
          const refs =
            request.method === 'artifact'
              ? cloudPublishedArtifacts(events)
              : cloudCreatedDocs(events);
          if (
            !refs.some(
              (ref) => ref.url === url && ref.artifactId === artifactId
            )
          )
            throw new Error(
              `Cloud task ${sessionId} has no ${request.method === 'artifact' ? 'published Artifact' : 'created doc'} ${url}.`
            );
          return request.method === 'artifact'
            ? readCloudArtifact(port, { url, artifactId })
            : readCloudDoc(port, { url, artifactId });
        }
      }
    }
    return {
      async dispatch(value) {
        return exclusive(async () => {
          let id = 1;
          let method = 'request';
          try {
            if (
              Buffer.byteLength(JSON.stringify(value) ?? '') + 1 >
              COWORK_CLOUD_CONTROL_MAX_FRAME_BYTES
            )
              throw new Error('Oversized request.');
            const request = CoworkCloudControlRequestSchema.parse(value);
            id = request.id;
            method = request.method;
            const result = await execute(request);
            const response: CoworkCloudControlResponse = {
              protocol: COWORK_CLOUD_CONTROL_PROTOCOL,
              id,
              ok: true,
              result,
            };
            if (
              Buffer.byteLength(JSON.stringify(response)) + 1 >
              COWORK_CLOUD_CONTROL_MAX_FRAME_BYTES
            )
              throw new Error('Oversized response.');
            // A direct in-process relay must not receive mutable controller state.
            return structuredClone(response);
          } catch (error) {
            // An expected refusal, not a source failure: a worker's session
            // list can name one a sibling shard has bound since.
            if (error instanceof UnreadableSessionError)
              return {
                protocol: COWORK_CLOUD_CONTROL_PROTOCOL,
                id,
                ok: false as const,
                error: error.message,
              };
            // The worker's reply stays generic: it gets no source-side detail.
            // The operator of this source host does, on its own stderr;
            // otherwise a failed call leaves nothing to diagnose it from.
            process.stderr.write(
              `[mst:cowork] source ${method} failed${named ? ` (shard ${bundle.shard.index + 1})` : ''}: ${describeError(error).slice(0, 2000)}\n`
            );
            return {
              protocol: COWORK_CLOUD_CONTROL_PROTOCOL,
              id,
              ok: false as const,
              error: `Cowork source ${method} failed; no task completion or account cleanup is implied. Inspect retained source recovery state.`,
            };
          }
        });
      },
      async disconnect() {
        lost = true;
        await exclusive(async () => {
          if (closed) return;
          // Dispatch may still be publishing a journal. Decide only after it
          // settles, never by worker/VM death or attempted automatic
          // restoration. A lost holder keeps holding: nothing restores. One
          // shard owns the whole source state, journal uncertainty too.
          const retain =
            holds ||
            currentTask !== undefined ||
            (!named &&
              (retainSourceState || (await journalExists().catch(() => true))));
          if (retain) retaining.add(shardId);
          else closed = true;
        });
      },
      async fence() {
        // Outside the queue, so the other shards' calls don't wait on it: an
        // unbound task's session takes up to this long to show on claude.ai.
        const unbound =
          currentTask && !currentTask.sessionId
            ? currentTask.startedAt
            : undefined;
        if (unbound !== undefined) {
          const wait = unbound + UNBOUND_TASK_GRACE_MS - Date.now();
          if (wait > 0)
            await new Promise((resolve) => setTimeout(resolve, wait));
        }
        await exclusive(async () => {
          if (closed) return;
          if (!lost)
            throw new Error(
              'Only a disconnected shard is fenced; close a connected one.'
            );
          if (holds && shared) {
            // Ends the task from claude.ai if it still runs, then proves it
            // complete: no desktop is left to end it.
            await finishTask(true);
            currentTask = undefined;
            await leave();
          }
          retaining.delete(shardId);
          closed = true;
        });
      },
      async close() {
        return exclusive(async () => {
          if (closed) return;
          if (lost)
            throw new Error(
              `Cowork relay was lost; source lease and recovery journal retained at ${journal}.`
            );
          try {
            await leave();
            if (!shared && (await journalExists()))
              throw new Error('Source recovery journal remains.');
            if (lost)
              throw new Error(
                'Relay was lost during source cleanup; retaining the source lease.'
              );
            closed = true;
          } catch (error) {
            lost = true;
            retaining.add(shardId);
            throw error;
          }
        });
      },
    };
  }

  const pool: CoworkAccountPool = {
    attach,
    async close() {
      return exclusive(async () => {
        if (poolClosed) return;
        poolClosed = true;
        const keep =
          retained() ||
          shared !== undefined ||
          (await journalExists().catch(() => true));
        await release(keep);
        if (keep)
          throw new Error(
            `Source lease and recovery journal retained at ${journal}.`
          );
      });
    },
  };
  return {
    pool,
    async abandon() {
      await exclusive(async () => {
        if (poolClosed) return;
        const keep =
          retainSourceState ||
          retained() ||
          shared !== undefined ||
          (await journalExists().catch(() => true));
        await release(keep);
        if (!keep) poolClosed = true;
      });
    },
  };
}

/**
 * One attached shard's controller, holding the source lease itself: a run of
 * one shard. Shards run at once share a pool (`createCoworkAccountPool`).
 */
export async function createCoworkAccountControl(
  options: CoworkAccountControlOptions
): Promise<CoworkAccountControl> {
  checkSourceHost(options.authorization);
  if (
    options.authorization.attached !== true ||
    options.authorization.dedicatedAccount !== true ||
    options.authorization.designatedSourceHost !== true ||
    options.bundle.shard.count !== 1 ||
    options.bundle.shard.index !== 0
  )
    throw new Error(
      'Cowork account control requires one attached shard, a dedicated account and one designated source host.'
    );
  // Snapshotted and checked before the lease, as attaching checks it again:
  // the caller can't change it while the pool opens.
  const bundle = structuredClone(options.bundle);
  authorizedBatches(structuredClone(bundle));
  const opened = await openPool(options);
  const { pool } = opened;
  let control: CoworkAccountControl;
  try {
    control = pool.attach(bundle);
  } catch (error) {
    await pool.close().catch(() => {});
    throw error;
  }
  return {
    dispatch: (request) => control.dispatch(request),
    async disconnect() {
      await control.disconnect();
      await opened.abandon();
    },
    async close() {
      try {
        await control.close();
      } catch (error) {
        await pool.close().catch(() => {});
        throw error;
      }
      await pool.close();
    },
  };
}
