/**
 * The coordinator side of a shard (ADR 0004): stage the bundle on a machine,
 * start `mst collect` over its channel, answer the worker's messages, and
 * copy its results back. `machineRunner` builds a whole runner from a
 * function that creates machines.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import packageJson from '../../../package.json' with { type: 'json' };
import { namedSecretValues, redactClientSecrets } from '../clientSecrets.js';
import type {
  Machine,
  Runner,
  RunnerContext,
  ShardEvents,
  ShardOutcome,
  ShardSpec,
  WorkerChannel,
} from '../evalFrameworkTypes.js';
import {
  encodeMessage,
  lines,
  parseWorkerMessage,
  type CoordinatorMessage,
} from './protocol.js';

export interface ShardChannelOptions {
  /** The command that runs MST on the machine. Default `['mst']`. */
  command?: readonly string[];
  /** Where the bundle and results go on the machine. Default `/mst`. */
  workDir?: string;
  /** How long the worker may stay silent before the shard fails. Default 60 s. */
  silenceMs?: number;
  /** How long a cancelled worker has to finish before it's killed. Default 30 s. */
  cancelGraceMs?: number;
  /** How often the coordinator tells the worker it's there. Default 15 s. */
  heartbeatMs?: number;
  /**
   * How long the coordinator keeps trying to copy back the results of a
   * worker that ended without `done`, from when that worker should have
   * recorded what it didn't send. 0 copies once. Default 5 min.
   */
  recoverMs?: number;
}

/** The first wait between recovery copies; later waits double. */
const FIRST_RETRY_MS = 1000;

/** A push-based async iterable: the worker's stdin. */
function inputQueue() {
  const pending: string[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  return {
    push(line: string) {
      if (closed) return;
      pending.push(line);
      wake?.();
    },
    close() {
      closed = true;
      wake?.();
    },
    async *[Symbol.asyncIterator](): AsyncGenerator<string> {
      for (;;) {
        while (pending.length) yield pending.shift()!;
        if (closed) return;
        await new Promise<void>((resolve) => (wake = resolve));
        wake = undefined;
      }
    },
  };
}

/**
 * The worker's results, copied back as they come, one copy at a time. A
 * result that arrives during a copy waits for the next one, which starts
 * when the current one ends, so a burst of results (a batch saving its
 * trials again as it finishes) costs one more copy, not one each.
 *
 * `after(then)` runs `then` once a copy that started after the call has
 * ended, in the order of the calls, so a result's file is here when its
 * progress is reported. A copy that fails is retried by the next one, and by
 * the shard's final copy, which runs after `settle()`.
 */
function resultCopies(
  copy: () => Promise<void>,
  onError: (error: unknown) => void
) {
  let running: Promise<void> | undefined;
  let waiting: Array<() => void> = [];
  const start = (): Promise<void> => {
    const covered = waiting;
    waiting = [];
    return Promise.resolve()
      .then(copy)
      .catch(() => {})
      .then(() => {
        for (const then of covered)
          try {
            then();
          } catch (error) {
            onError(error);
          }
        running = waiting.length ? start() : undefined;
      });
  };
  return {
    after(then: () => void) {
      waiting.push(then);
      running ??= start();
    },
    /** Waits for the copy in flight and the one queued after it. */
    async settle() {
      while (running) await running;
    },
  };
}

const STDERR_TAIL = 4096;

/** The hidden command a shard's work runs on its machine. */
const WORKER_COMMANDS = { collect: 'collect', grade: 'grade-shard' } as const;

/** Runs `shard` on the machine behind `channel`, start to finish. */
export async function runShardOverChannel(
  channel: WorkerChannel,
  shard: ShardSpec,
  events: ShardEvents,
  signal: AbortSignal,
  options: ShardChannelOptions = {}
): Promise<ShardOutcome> {
  const workDir = options.workDir ?? '/mst';
  const remoteBundle = path.posix.join(workDir, 'bundle');
  const remoteResults = path.posix.join(workDir, 'results');
  const silenceMs = options.silenceMs ?? 60_000;
  const cancelGraceMs = options.cancelGraceMs ?? 30_000;
  const outcome: ShardOutcome = {
    ok: false,
    collected: 0,
    infra: 0,
    cancelled: false,
  };
  let failure: string | undefined;
  let done = false;
  let cleanupFailed = false;
  // Tokens and secrets sent to the worker, kept out of the reason.
  const secrets: string[] = [];

  // Staging and launch fail as the shard's outcome, like everything after
  // them: a channel that rejects must not take the run's other shards down.
  try {
    await channel.put(shard.bundleDir, remoteBundle);
  } catch (error) {
    outcome.reason = `Couldn't copy the shard's bundle to its machine: ${error instanceof Error ? error.message : String(error)}`;
    outcome.cancelled = signal.aborted;
    return outcome;
  }
  const stdin = inputQueue();
  const send = (message: CoordinatorMessage) =>
    stdin.push(encodeMessage(message));
  const kill = new AbortController();
  let run: ReturnType<WorkerChannel['exec']>;
  try {
    run = channel.exec(
      [
        ...(options.command ?? ['mst']),
        WORKER_COMMANDS[shard.work],
        '--bundle',
        remoteBundle,
        '--results',
        remoteResults,
      ],
      { stdin, signal: kill.signal }
    );
  } catch (error) {
    stdin.close();
    outcome.reason = `Couldn't start the worker on the shard's machine: ${error instanceof Error ? error.message : String(error)}`;
    outcome.cancelled = signal.aborted;
    return outcome;
  }

  let stderr = '';
  const readingStderr = (async () => {
    for await (const chunk of run.stderr)
      stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL);
  })();

  let graceTimer: NodeJS.Timeout | undefined;
  const cancel = (reason: string) => {
    if (outcome.cancelled || done) return;
    outcome.cancelled = true;
    send({ type: 'cancel', reason });
    graceTimer = setTimeout(() => kill.abort(), cancelGraceMs);
  };
  const onAbort = () => cancel('The run was cancelled.');
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });

  let silence: NodeJS.Timeout | undefined;
  // The worker went quiet: its channel may be gone while it's still running.
  let silent = false;
  const fail = (reason: string) => {
    failure ??= reason;
    kill.abort();
  };
  const copies = resultCopies(
    () => channel.get(remoteResults, shard.resultsDir),
    (error) => fail(error instanceof Error ? error.message : String(error))
  );
  const listen = () => {
    clearTimeout(silence);
    // A worker that said `done` only has to exit.
    if (done) return;
    silence = setTimeout(() => {
      silent = true;
      fail(
        `The worker sent nothing for ${Math.round(silenceMs / 1000)} s; its channel may be gone.`
      );
    }, silenceMs);
  };

  // The worker's side of the silence check: a lost stdin stream would
  // otherwise leave it waiting for a grant forever.
  const heartbeat = setInterval(
    () => send({ type: 'heartbeat', at: new Date().toISOString() }),
    options.heartbeatMs ?? 15_000
  );
  try {
    listen();
    for await (const line of lines(run.stdout)) {
      listen();
      // Anything that isn't a protocol message (a stray log line) is skipped.
      if (!line.startsWith('{')) continue;
      const message = parseWorkerMessage(line);
      if (message.type === 'hello') {
        if (message.mst !== packageJson.version) {
          send({
            type: 'cancel',
            reason: `This run uses MST ${packageJson.version}.`,
          });
          fail(
            `The worker runs MST ${message.mst}, but this run uses ${packageJson.version}: install the same version in the worker's image.`
          );
          break;
        }
        events.progress({
          type: 'hello',
          mst: message.mst,
          ...(message.image ? { image: message.image } : {}),
          ...(message.platform ? { platform: message.platform } : {}),
          client: message.client.name,
        });
      } else if (message.type === 'need-tokens') {
        const tokens = await events.requestTokens({
          servers: message.servers,
          reason: message.reason,
        });
        for (const token of Object.values(tokens.byServer))
          secrets.push(token.accessToken);
        secrets.push(...namedSecretValues(tokens.env ?? {}));
        send({ type: 'tokens', ...tokens });
      } else if (message.type === 'acquire') {
        // Waiting for room mustn't stop the loop: heartbeats keep coming.
        const { key } = message;
        void Promise.resolve(events.acquire?.(key)).then(
          () => send({ type: 'granted', key }),
          (error: unknown) =>
            fail(error instanceof Error ? error.message : String(error))
        );
      } else if (message.type === 'trial' || message.type === 'graded') {
        // Copy as the results come, so a dropped channel loses little. The
        // loop doesn't wait for the copy: the worker's next lines must keep
        // the silence check quiet however long a copy takes. A copy that
        // fails (it can race the worker's next write) is retried by the next
        // one, and by the final copy.
        copies.after(() => events.progress(message));
      } else if (message.type === 'heartbeat') {
        events.progress(message);
      } else {
        done = true;
        if ('graded' in message) {
          outcome.graded = message.graded;
          outcome.failed = message.failed;
        } else {
          outcome.collected = message.collected;
          outcome.infra = message.infra;
        }
        outcome.cancelled ||= message.cancelled;
        cleanupFailed = message.cleanup === 'failed';
        stdin.close();
        clearTimeout(silence);
        // Something in the worker may keep it alive: it has had its say.
        clearTimeout(graceTimer);
        graceTimer = setTimeout(() => kill.abort(), cancelGraceMs);
      }
    }
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(silence);
    clearInterval(heartbeat);
    stdin.close();
    signal.removeEventListener('abort', onAbort);
  }
  const exitCode = await run.exit.catch(() => -1);
  clearTimeout(graceTimer);
  await readingStderr.catch(() => {});
  // The copies results asked for first, then one more for whatever is left.
  await copies.settle();
  const before = done ? 0 : await resultFileCount(shard.resultsDir);
  const copy = () =>
    channel.get(remoteResults, shard.resultsDir).then(
      () => true,
      () => false
    );
  const copied = await copy();
  // A worker that ended without `done` may still be on its machine, with
  // results its channel never brought back: the trial in flight, and each
  // trial it records as not sent once it stops hearing from this side
  // (ADR 0018). Only a worker that went silent, or a channel that no longer
  // copies, can mean that: a worker refused at `hello`, or one whose own exit
  // ended the shard over a channel that still copies, has nothing more to
  // write.
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const recoverMs = options.recoverMs ?? 300_000;
  if (
    !done &&
    !outcome.cancelled &&
    !signal.aborted &&
    recoverMs > 0 &&
    (silent || !copied)
  )
    await recoverResults(copy, signal, {
      // The worker checks once a heartbeat for a coordinator silent longer
      // than its silence window, and then records the trials it didn't
      // send: by the next heartbeat they're written.
      settleMs: silenceMs + 2 * heartbeatMs,
      recoverMs,
      retryMs: heartbeatMs,
    });
  const recovered = done
    ? 0
    : (await resultFileCount(shard.resultsDir)) - before;

  const detail = stderr.trim()
    ? ` Its last output: ${redactClientSecrets(stderr.trim(), secrets)}`
    : '';
  if (failure) outcome.reason = failure;
  else if (outcome.cancelled) outcome.reason = 'The shard was cancelled.';
  else if (!done)
    outcome.reason = `The worker exited (code ${exitCode}) before it finished.${detail}`;
  else if (cleanupFailed)
    outcome.reason = "The worker couldn't remove its tokens.";
  // After `done`, an exit forced by the grace period isn't a failure.
  else if (exitCode !== 0 && !kill.signal.aborted)
    outcome.reason = `The worker exited with code ${exitCode}.${detail}`;
  if (outcome.reason && recovered > 0)
    outcome.reason += ` ${recovered} more result(s) came back from its machine afterwards.`;
  outcome.ok = outcome.reason === undefined;
  return outcome;
}

/**
 * Copies back a stopped shard's results once its worker should have
 * written them (`settleMs`), until a copy works or `recoverMs` more has
 * passed, waiting longer between tries up to `retryMs`. A cancelled run
 * stops waiting. What doesn't come back is missing.
 */
async function recoverResults(
  copy: () => Promise<boolean>,
  signal: AbortSignal,
  timing: { settleMs: number; recoverMs: number; retryMs: number }
): Promise<void> {
  if (!(await pause(timing.settleMs, signal))) return;
  const deadline = Date.now() + timing.recoverMs;
  for (let attempt = 0; ; attempt++) {
    if (await copy()) return;
    const wait = Math.min(
      FIRST_RETRY_MS * 2 ** attempt,
      timing.retryMs,
      deadline - Date.now()
    );
    if (wait <= 0 || !(await pause(wait, signal))) return;
  }
}

/** Waits `ms`; false when `signal` aborts first. */
async function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  try {
    await delay(ms, undefined, { signal });
    return true;
  } catch {
    return false;
  }
}

/** The result files copied back so far: `.json` files outside artifacts. */
async function resultFileCount(dir: string): Promise<number> {
  const entries = await fs
    .readdir(dir, { recursive: true })
    .catch(() => [] as string[]);
  return entries
    .map(String)
    .filter(
      (name) => name.endsWith('.json') && !/\.artifacts([\\/]|$)/.test(name)
    ).length;
}

/**
 * A runner that creates a machine per shard with `provision` and runs
 * the shard over the machine's channel (ADR 0004). Each machine is deleted
 * when its shard ends, or kept as `context.keep` says.
 */
export function machineRunner(
  context: RunnerContext,
  provision: (shard: ShardSpec, signal: AbortSignal) => Promise<Machine>,
  options: Omit<ShardChannelOptions, 'workDir'> = {}
): Runner {
  const live = new Set<Machine>();
  return {
    // Its shards run over the machine's channel, whatever their work.
    work: ['collect', 'grade'],
    async runShard(shard, events, signal) {
      let machine: Machine;
      try {
        machine = await provision(shard, signal);
      } catch (error) {
        return {
          ok: false,
          reason: `Couldn't create a machine for shard ${shard.index + 1}: ${error instanceof Error ? error.message : String(error)}`,
          collected: 0,
          infra: 0,
          cancelled: signal.aborted,
        };
      }
      live.add(machine);
      // Never throws: a failure on the machine is the outcome.
      const outcome = await runOnMachine(
        machine,
        shard,
        events,
        signal,
        options
      );
      live.delete(machine);
      const keep =
        context.keep === 'always' || (context.keep === 'failed' && !outcome.ok);
      try {
        await machine.dispose({ keep });
      } catch (error) {
        // The shard's work is done and copied: a machine that stayed behind
        // is a note on a good shard, and more of a bad shard's reason.
        const left = `Couldn't ${keep ? 'release' : 'delete'} the shard's machine: ${error instanceof Error ? error.message : String(error)}`;
        if (outcome.ok)
          outcome.note = outcome.note ? `${outcome.note} ${left}` : left;
        else
          outcome.reason = outcome.reason ? `${outcome.reason} ${left}` : left;
      }
      return outcome;
    },
    async close() {
      const remaining = [...live];
      live.clear();
      await Promise.allSettled(
        remaining.map((machine) => machine.dispose({ keep: false }))
      );
    },
  };
}

/**
 * One shard on its machine: the worker over the machine's channel, then,
 * for a shard in trouble, what the machine knows about why. A throw from
 * either is the shard's outcome, as `Runner.runShard` promises.
 */
async function runOnMachine(
  machine: Machine,
  shard: ShardSpec,
  events: ShardEvents,
  signal: AbortSignal,
  options: Omit<ShardChannelOptions, 'workDir'>
): Promise<ShardOutcome> {
  let outcome: ShardOutcome;
  try {
    // The machine's image, for a worker that doesn't say (MST_IMAGE).
    const image = machine.image
      ? machine.image.digest
        ? `${machine.image.ref}@${machine.image.digest}`
        : machine.image.ref
      : undefined;
    outcome = await runShardOverChannel(
      machine.channel,
      shard,
      image
        ? {
            ...events,
            progress: (event) =>
              events.progress(
                event.type === 'hello' && !event.image
                  ? { ...event, image }
                  : event
              ),
          }
        : events,
      signal,
      {
        ...options,
        ...(machine.workDir ? { workDir: machine.workDir } : {}),
      }
    );
    const troubled = !outcome.ok
      ? !outcome.cancelled
      : outcome.infra > 0 || (outcome.failed ?? 0) > 0;
    // A diagnosis that fails, or throws before it returns a promise, says
    // nothing; it never replaces the outcome.
    const cause =
      troubled && machine.diagnose
        ? await Promise.resolve()
            .then(() => machine.diagnose!())
            .catch(() => undefined)
        : undefined;
    if (cause && outcome.ok) outcome.note = cause;
    else if (cause)
      outcome.reason = outcome.reason ? `${cause} ${outcome.reason}` : cause;
    return outcome;
  } catch (error) {
    return {
      ok: false,
      reason: `Shard ${shard.index + 1} failed on its machine: ${error instanceof Error ? error.message : String(error)}`,
      collected: 0,
      infra: 0,
      cancelled: signal.aborted,
    };
  }
}
