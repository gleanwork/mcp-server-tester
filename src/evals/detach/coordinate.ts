/**
 * The coordinator machine's side of a detached run (ADR 0007): `mst
 * coordinate --bundle <dir>` takes the run's secrets over stdin, starts the
 * coordinator as a process of its own session, so it outlives the channel,
 * and returns. The coordinator then runs the same commands a user would
 * type: `mst run`, `mst run --resume` while the run is partial, and
 * `mst grade --runner`, keeping its status in the result store.
 */
import { spawn as spawnProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { evalResultStore } from '../runEval.js';
import type { RunStore } from '../runStore.js';
import {
  DetachPlanSchema,
  detachKeys,
  writeStatus,
  type DetachPlan,
  type DetachStatus,
} from './status.js';

/** The bundle's plan file, and its datasets as loaded where the run started. */
export const PLAN_FILE = 'detach.json';
export const DATASETS_FILE = 'datasets.json';

const HEARTBEAT_MS = 30_000;
const LOG_UPLOAD_MS = 60_000;
const STATUS_LINES = 20;

async function readPlan(bundleDir: string): Promise<DetachPlan> {
  return DetachPlanSchema.parse(
    JSON.parse(await fs.readFile(path.join(bundleDir, PLAN_FILE), 'utf8'))
  );
}

/** Where things are on the coordinator machine, from the bundle's place. */
export function coordinatorPaths(bundleDir: string, plan: DetachPlan) {
  const bundle = path.resolve(bundleDir);
  return {
    bundle,
    // `<workDir>/detached/<id>`: plugins resolve from the work directory.
    workDir: path.resolve(bundle, '..', '..'),
    config: path.join(bundle, plan.config),
    datasets: path.join(bundle, DATASETS_FILE),
    outputDir: path.join(bundle, 'results'),
    log: path.join(bundle, 'coordinator.log'),
  };
}

/** Each command's flags for the run's runner and stores. */
function sharedArgs(
  plan: DetachPlan,
  paths: ReturnType<typeof coordinatorPaths>,
  secretsFile: string | undefined
): string[] {
  return [
    '--config',
    paths.config,
    '--output-dir',
    paths.outputDir,
    '--root-dir',
    paths.workDir,
    // Loaded where the run started: this machine has no dataset credentials.
    '--loaded-datasets',
    paths.datasets,
    ...(secretsFile ? ['--secrets-file', secretsFile] : []),
    ...(plan.results ? ['--results', plan.results] : []),
    '--runner',
    plan.runner,
  ];
}

function runnerOptionArgs(options: readonly string[]): string[] {
  return options.flatMap((option) => ['--runner-option', option]);
}

/** The commands a plan runs, as MST arguments. */
export function planCommands(
  plan: DetachPlan,
  paths: ReturnType<typeof coordinatorPaths>,
  secretsFile: string | undefined
) {
  const shared = sharedArgs(plan, paths, secretsFile);
  const store = plan.store ? ['--store', plan.store] : [];
  return {
    run: [
      'run',
      ...shared,
      ...runnerOptionArgs(plan.runnerOptions),
      ...store,
      ...plan.runArgs,
      ...(plan.noGrade ? ['--no-grade'] : []),
    ],
    resume: (runDir: string) => [
      'run',
      '--resume',
      runDir,
      ...shared,
      ...runnerOptionArgs(plan.runnerOptions),
      ...store,
    ],
    grade: (run: string) => [
      'grade',
      run,
      ...shared,
      ...runnerOptionArgs(plan.gradeRunnerOptions ?? plan.runnerOptions),
      // `mst grade --detach`'s own flags (`--no-report`, `--resume`).
      ...(plan.command === 'grade' ? plan.runArgs : []),
    ],
  };
}

/** What a command printed that the coordinator acts on. */
export function readLine(line: string): {
  /** The trial collected (`<variant> <case> #<n>`). */
  collected?: string;
  /** The verdict graded (`<what> <case>`). */
  graded?: string;
  output?: string;
  partial?: true;
} {
  // The key leaves out the shard: a trial sent again to another machine is
  // still the one trial.
  const collected = /^\[mst\] shard \d+\/\d+: (.*) collected$/.exec(line);
  if (collected) return { collected: collected[1]! };
  const graded = /^\[mst\] grade shard \d+\/\d+: (.*) graded$/.exec(line);
  if (graded) return { graded: graded[1]! };
  if (/trials? (?:is|are) missing: the run is partial/.test(line))
    return { partial: true };
  const output = /^Output: (.+)$/.exec(line);
  if (output) return { output: output[1]!.trim() };
  return {};
}

/** A running MST command, as the coordinator sees it. */
export interface CoordinatorChild {
  lines: AsyncIterable<string>;
  exit: Promise<number>;
  /** Asks it to stop as Ctrl-C does: it ends its shards and keeps its transcripts. */
  interrupt(): void;
}

export interface CoordinatorDeps {
  store: RunStore;
  /** Runs `mst <args>`. */
  mst(args: string[]): CoordinatorChild;
  /** Appends a line to the coordinator's log. */
  log(line: string): void;
  /** The log so far, for the store. */
  readLog(): Promise<string>;
  /** Runs the plan's `finish` command. */
  finish(argv: readonly string[]): Promise<void>;
  machine: string;
  heartbeatMs?: number;
  logUploadMs?: number;
  now?: () => Date;
}

/**
 * Runs a plan to its end and returns its final status. Never throws: a
 * failure is the status's `failed` state.
 */
export async function runPlan(
  plan: DetachPlan,
  paths: ReturnType<typeof coordinatorPaths>,
  secretsFile: string | undefined,
  deps: CoordinatorDeps
): Promise<DetachStatus> {
  const now = deps.now ?? (() => new Date());
  const keys = detachKeys(plan.evalName, plan.id);
  const commands = planCommands(plan, paths, secretsFile);
  const status: DetachStatus = {
    format: 1,
    id: plan.id,
    evalName: plan.evalName,
    command: plan.command,
    state: 'running',
    machine: deps.machine,
    runner: plan.runner,
    createdAt: plan.createdAt,
    updatedAt: now().toISOString(),
    collected: 0,
    graded: 0,
    lines: [],
  };
  // A trial can be reported more than once: a ChatGPT batch saves a trial,
  // then saves it again once it's measured. Each counts once.
  const collected = new Set<string>();
  const graded = new Set<string>();
  const save = async () => {
    status.updatedAt = now().toISOString();
    await writeStatus(deps.store, status).catch((error: unknown) =>
      deps.log(`[mst coordinate] couldn't write the status: ${String(error)}`)
    );
  };
  const uploadLog = async () => {
    await deps.store
      .put(keys.log, await deps.readLog())
      .catch((error: unknown) =>
        deps.log(`[mst coordinate] couldn't upload the log: ${String(error)}`)
      );
  };
  let current: CoordinatorChild | undefined;
  let cancelled = false;
  /** Notes a requested cancel, and stops the command under way, if any. */
  const checkCancel = async () => {
    const requested = await deps.store.get(keys.cancel).catch(() => null);
    // Read after the await: another check may have seen it meanwhile.
    if (cancelled || !requested) return;
    cancelled = true;
    deps.log('[mst coordinate] cancel requested: stopping the run');
    current?.interrupt();
  };
  const heartbeat = setInterval(() => {
    void (async () => {
      await checkCancel();
      await save();
    })();
  }, deps.heartbeatMs ?? HEARTBEAT_MS);
  const logs = setInterval(
    () => void uploadLog(),
    deps.logUploadMs ?? LOG_UPLOAD_MS
  );

  /** Runs one command; its output, and whether it said the run is partial. */
  const step = async (
    phase: NonNullable<DetachStatus['phase']>,
    args: string[]
  ) => {
    status.phase = phase;
    await save();
    // A cancel the heartbeat saw while no command ran had nothing to stop:
    // don't start one. Nothing awaits between this check and `current`, so a
    // later cancel finds the command to stop.
    await checkCancel();
    if (cancelled) throw new Error('cancelled');
    deps.log(`[mst coordinate] mst ${args.join(' ')}`);
    current = deps.mst(args);
    let output: string | undefined;
    let partial = false;
    for await (const line of current.lines) {
      deps.log(line);
      status.lines = [...status.lines, line].slice(-STATUS_LINES);
      const read = readLine(line);
      if (read.collected) {
        collected.add(read.collected);
        status.collected = collected.size;
      }
      if (read.graded) {
        graded.add(read.graded);
        status.graded = graded.size;
      }
      if (read.partial) partial = true;
      if (read.output) output = read.output;
    }
    const code = await current.exit;
    current = undefined;
    // `mst run` exits 1 when a case failed; only a run with no output failed.
    if (!output)
      throw new Error(
        cancelled
          ? 'cancelled'
          : `mst ${args[0]} ended (exit ${code}) without writing a run`
      );
    return { output, partial };
  };

  try {
    if (plan.command === 'grade') {
      const graded = await step('grade', commands.grade(plan.run ?? ''));
      status.gradedRunId = path.basename(graded.output);
    } else {
      const first = plan.resume
        ? await step('resume', commands.resume(plan.run ?? ''))
        : await step('collect', commands.run);
      const runDir = first.output;
      let { partial } = first;
      status.runId = path.basename(runDir);
      // After each command, so a later step that throws (cancelled, or
      // failed) leaves what the run is missing.
      status.missing = partial;
      for (let attempt = 0; partial && attempt < plan.resumes; attempt++) {
        if (cancelled) break;
        ({ partial } = await step('resume', commands.resume(runDir)));
        status.missing = partial;
      }
      if (plan.gradeRunner && !cancelled) {
        const graded = await step('grade', commands.grade(status.runId));
        status.gradedRunId = path.basename(graded.output);
      }
    }
    status.state = cancelled ? 'cancelled' : 'done';
  } catch (error) {
    status.state = cancelled ? 'cancelled' : 'failed';
    if (!cancelled)
      status.error = error instanceof Error ? error.message : String(error);
  } finally {
    clearInterval(heartbeat);
    clearInterval(logs);
  }
  status.phase = undefined;
  status.endedAt = now().toISOString();
  deps.log(`[mst coordinate] ${status.state}`);
  await save();
  await uploadLog();
  if (plan.finish?.length)
    await deps
      .finish(plan.finish)
      .catch((error: unknown) =>
        deps.log(`[mst coordinate] finish failed: ${String(error)}`)
      );
  return status;
}

/** The lines a stream writes, as they come. */
async function* textLines(
  stream: NodeJS.ReadableStream
): AsyncIterable<string> {
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of lines) yield line;
}

/** Merges two line streams. */
async function* merge(
  a: AsyncIterable<string>,
  b: AsyncIterable<string>
): AsyncIterable<string> {
  const queue: string[] = [];
  let open = 2;
  let wake: (() => void) | undefined;
  const pump = async (source: AsyncIterable<string>) => {
    for await (const line of source) {
      queue.push(line);
      wake?.();
    }
    open -= 1;
    wake?.();
  };
  void pump(a);
  void pump(b);
  for (;;) {
    while (queue.length) yield queue.shift()!;
    if (open === 0) return;
    await new Promise<void>((resolve) => (wake = resolve));
    wake = undefined;
  }
}

/**
 * `mst coordinate --bundle <dir>`: reads `{"secrets": {...}}` from stdin,
 * keeps the secrets in a private file in memory-backed storage, starts the
 * coordinator in its own session, prints `{"type":"started"}` and exits.
 */
export async function startCoordinator(options: {
  bundleDir: string;
  input: AsyncIterable<string>;
  write: (line: string) => void;
}): Promise<void> {
  const plan = await readPlan(options.bundleDir);
  const paths = coordinatorPaths(options.bundleDir, plan);
  let secretsFile: string | undefined;
  let optionKeyFile: string | undefined;
  let privateDir: string | undefined;
  // /dev/shm is RAM: the secrets never reach a disk.
  const privateFile = async (name: string, content: string) => {
    if (!privateDir) {
      const base = existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir();
      privateDir = await fs.mkdtemp(path.join(base, 'mst-detach-'));
      await fs.chmod(privateDir, 0o700);
    }
    const file = path.join(privateDir, name);
    await fs.writeFile(file, content, { mode: 0o600 });
    return file;
  };
  let badOptionKey = false;
  let pid: number | undefined;
  try {
    for await (const line of options.input) {
      const message = JSON.parse(line) as {
        secrets?: Record<string, string>;
        optionKey?: unknown;
      };
      if (plan.secrets && message.secrets)
        secretsFile = await privateFile(
          'secrets.json',
          JSON.stringify(message.secrets)
        );
      // The key the run started with hashes its client options, so they
      // compare with the eval's other runs. Not a secret the workers get.
      if (
        typeof message.optionKey === 'string' &&
        OPTION_KEY_HEX.test(message.optionKey)
      )
        optionKeyFile = await privateFile('option-key', message.optionKey);
      else if (message.optionKey !== undefined) badOptionKey = true;
      break;
    }
    const log = await fs.open(paths.log, 'a', 0o600);
    if (badOptionKey)
      await log.write(
        "[mst] The option key sent isn't one: this run hashes its client options under a key of its own, so its history starts a new era.\n"
      );
    const child = spawnProcess(
      process.execPath,
      [
        process.argv[1]!,
        'coordinate',
        '--bundle',
        paths.bundle,
        '--daemon',
        ...(secretsFile ? ['--secrets', secretsFile] : []),
        ...(optionKeyFile ? ['--option-key', optionKeyFile] : []),
      ],
      {
        cwd: paths.workDir,
        detached: true,
        stdio: ['ignore', log.fd, log.fd],
      }
    );
    child.unref();
    pid = child.pid;
    await log.close();
  } catch (error) {
    // No coordinator started to remove them.
    if (privateDir && pid === undefined)
      await fs.rm(privateDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  options.write(`${JSON.stringify({ type: 'started', pid })}\n`);
}

const OPTION_KEY_HEX = /^[0-9a-f]{64}$/;

/**
 * Removes the private directory `startCoordinator` put a file in. Only one
 * it made (`mst-detach-…`), so a path given by hand never takes its
 * directory with it.
 */
async function removePrivateDir(file: string | undefined): Promise<void> {
  if (!file) return;
  const dir = path.dirname(file);
  if (!path.basename(dir).startsWith('mst-detach-')) return;
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
}

/** The coordinator itself (`mst coordinate --daemon`), started by `startCoordinator`. */
export async function runCoordinatorDaemon(options: {
  bundleDir: string;
  secretsFile?: string;
  /** The option key the run started with (`startCoordinator`). */
  optionKeyFile?: string;
}): Promise<number> {
  try {
    return await coordinate(options);
  } finally {
    // However it ends, the secrets and the key go with it.
    await removePrivateDir(options.secretsFile);
    await removePrivateDir(options.optionKeyFile);
  }
}

async function coordinate(options: {
  bundleDir: string;
  secretsFile?: string;
  optionKeyFile?: string;
}): Promise<number> {
  const plan = await readPlan(options.bundleDir);
  const paths = coordinatorPaths(options.bundleDir, plan);
  const secrets: Record<string, string> = options.secretsFile
    ? (JSON.parse(await fs.readFile(options.secretsFile, 'utf8')) as Record<
        string,
        string
      >)
    : {};
  // Only this machine's mst gets it, not the secrets file its workers get.
  const optionKeyEnv: Record<string, string> = options.optionKeyFile
    ? {
        MST_OPTION_KEY: (
          await fs.readFile(options.optionKeyFile, 'utf8')
        ).trim(),
      }
    : {};
  const { store } = await evalResultStore({
    configPath: paths.config,
    rootDir: paths.workDir,
    ...(plan.results ? { results: plan.results } : {}),
    // The bundle ships the datasets as loaded; a `file` dataset's relative
    // path names a file on the machine the run started from.
    skipDatasetValidation: true,
  });
  if (!store) throw new Error('A detached run needs a result store.');
  const log = (line: string) => process.stdout.write(`${line}\n`);
  let interrupted: (() => void) | undefined;
  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const)
    process.on(signal, () => interrupted?.());
  const status = await runPlan(plan, paths, options.secretsFile, {
    store,
    machine: os.hostname(),
    log,
    readLog: () => fs.readFile(paths.log, 'utf8').catch(() => ''),
    mst(args) {
      const child = spawnProcess(
        process.execPath,
        [process.argv[1]!, ...args],
        {
          cwd: paths.workDir,
          // The secrets file's values, as a laptop's environment would hold
          // them. The bundled eval config holds the launching machine's
          // models, so this machine's own user file adds none (ADR 0015).
          env: {
            ...process.env,
            ...secrets,
            ...optionKeyEnv,
            MST_USER_CONFIG: '',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      interrupted = () => child.kill('SIGINT');
      return {
        lines: merge(textLines(child.stdout), textLines(child.stderr)),
        exit: new Promise((resolve) =>
          child.on('close', (code) => resolve(code ?? 1))
        ),
        interrupt: () => child.kill('SIGINT'),
      };
    },
    finish: (argv) =>
      new Promise((resolve, reject) => {
        const child = spawnProcess(argv[0]!, argv.slice(1), {
          stdio: 'inherit',
        });
        child.on('error', reject);
        child.on('close', (code) =>
          code === 0 ? resolve() : reject(new Error(`exit ${code}`))
        );
      }),
  });
  return status.state === 'done' ? 0 : 1;
}
