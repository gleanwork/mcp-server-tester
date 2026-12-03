/**
 * The built-in `docker` runner (ADR 0004): each shard runs in a
 * container from MST's Linux Cowork image (docker/cowork-linux), or, for a
 * ChatGPT or Codex app eval, its Linux ChatGPT image (docker/chatgpt-linux), on a Docker
 * context. The channel is the Docker CLI: `docker exec` runs `mst collect`
 * as the desktop user, and `docker cp` moves the bundle and results: the
 * results in full the first time, then only the files that changed.
 *
 * Cowork's VM listens on a host-wide vsock port, so each Docker context runs
 * one Cowork container at a time; `contexts=a,b` spreads shards over several.
 * Grade containers share a context, as many at once as its memory allows
 * (dockerCapacity.ts). Cowork's inference token comes from MST's LLM gateway settings on this
 * machine and is kept fresh in the container's tmpfs, never in the image.
 *
 * A shard that needs no desktop, a grade shard or a collect shard whose
 * clients are all headless (`ClientDefinition.headless`, such as `codex-cli`),
 * runs in a container of the same image with no desktop: no VM devices, no
 * Cowork inference, and contexts shared, as nothing holds the vsock port.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import packageJson from '../../../package.json' with { type: 'json' };
import { resolveLLMEndpoint } from '../../llm/endpoint.js';
import { getClient } from '../builtinClients.js';
import { bareClientName } from '../clientNames.js';
import {
  chosenDesktopAutomation,
  DESKTOP_AUTOMATION_ENV,
} from '../desktopUi/automation.js';
import { machineRunner } from './channel.js';
import { readShardBundle } from './protocol.js';
import { mayRunAgain } from './unsentTrials.js';
import { stageInstalledPackage } from './installedPackage.js';
import {
  formatMemory,
  memoryArg,
  parseDockerInfo,
  parseMemory,
  planContext,
  type ContainerLimits,
  type ContextCapacity,
  type ContextPlan,
} from './dockerCapacity.js';
import {
  KEPT_SUFFIX,
  RUN_LABEL,
  claimContainer,
  contextArgs,
  dockerCommand,
  ownerLabelArgs,
  releaseContainer,
  sweepOrphanedContainers,
} from './dockerContainers.js';
import type {
  RunnerContext,
  RunnerDefinition,
  Machine,
  ShardSpec,
  ShardWork,
  WorkerChannel,
} from '../evalFrameworkTypes.js';

/** The image `mst runner setup docker` builds for this MST version. */
export const DEFAULT_COWORK_IMAGE = `mst-cowork-linux:${packageJson.version}`;
/** The image `mst runner setup docker` builds for a ChatGPT or Codex app eval. */
export const DEFAULT_CHATGPT_IMAGE = `mst-chatgpt-linux:${packageJson.version}`;

/** Which desktop a container runs: the eval's client picks it. */
export type DockerClient = 'cowork' | 'chatgpt';

/** A desktop shard's identity and channel, before the desktop starts. */
export interface DockerRuntimeContext {
  readonly channel: WorkerChannel;
  readonly signal: AbortSignal;
  readonly runId: string;
  /** Zero-based shard index. */
  readonly shardIndex: number;
  readonly shardCount: number;
  /**
   * The container's name, as `docker inspect` takes it: it carries the round
   * of a run split by variant (ADR 0019) and a retry's suffix, so don't
   * derive it from the shard.
   */
  readonly containerName: string;
  /** The eval's client, not its options or credentials. */
  readonly client?: string;
  readonly desktop: DockerClient;
}

/**
 * Runs before keeping/removing a container during normal disposal or
 * cooperative cancellation, with a fresh signal. Emergency termination can
 * remove the container without awaiting this async hook.
 */
export type DockerRuntimeCleanup = (
  context: DockerRuntimeContext
) => Promise<void>;

/** In-process only: these options are never serialized into runner metadata. */
export interface DockerRunnerOptions {
  /** Default `mst`: deliver and refresh MST's inference token. */
  readonly inference?: 'mst' | 'plugin';
  /**
   * Runs once after private directories exist, before desktop startup.
   * Send opaque data over channel stdin, never argv. Return cleanup even if
   * cancelled; if preparation throws, undo partial work before throwing.
   */
  readonly prepareRuntime?: (
    context: DockerRuntimeContext
  ) => Promise<DockerRuntimeCleanup>;
}

/** Clients that run in the ChatGPT image: its app's products (ADR 0011). */
const CHATGPT_IMAGE_CLIENTS = new Set(['chatgpt', 'codex-app']);

/**
 * The desktop an eval's client runs in a container: the ChatGPT app for
 * `chatgpt` and `codex-app`, by their full names too, else Cowork.
 */
export function dockerClient(client: string | undefined): DockerClient {
  return client !== undefined &&
    CHATGPT_IMAGE_CLIENTS.has(bareClientName(client))
    ? 'chatgpt'
    : 'cowork';
}

/** Inside the image (docker/cowork-linux/Dockerfile). */
const USER = 'mst';
/** Both images' entrypoint; its preparation protocol is opt-in. */
const DESKTOP_SESSION = '/opt/mst/bin/desktop-session';
const RUNTIME_PREPARATION_LABEL = 'io.glean.mst.runtime-preparation';
const RUNTIME_PREPARATION_VERSION = '1';
const RUNTIME_INITIALIZATION_TIMEOUT_MS = 60_000;
const WORK_DIR = '/home/mst/work';
/** The container's tmpfs, and the worker's tokens directory on it (MST_TOKENS_DIR). */
const RUN_DIR = '/run/mst';
const TOKENS_DIR = `${RUN_DIR}/tokens`;
const SESSION_DIR = '/run/mst/session';
/** Root-controlled ancestry, outside the desktop user's writable runtime. */
const STARTUP_EXIT_FILE = '/run/mst-root/startup-exit';
const TOKEN_FILE = '/run/mst/inference-token';
const DEFAULT_READY_TIMEOUT_S = 1200;
/** Shorter than the gateway token's life, and than MST's token cache. */
const TOKEN_REFRESH_MS = 4 * 60 * 1000;
/** Cleanup must finish even when the shard was cancelled. */
const RUNTIME_CLEANUP_TIMEOUT_MS = 30_000;

const DockerOptionsSchema = z
  .object({
    image: z.string().min(1).optional(),
    /** Docker contexts, comma-separated. Default: the current context. */
    contexts: z.string().min(1).optional(),
    /** How long a new container's desktop has to come up, in seconds. */
    readyTimeout: z.string().regex(/^\d+$/).optional(),
    /**
     * Each container's memory, in Docker's syntax (`8g`, `512m`). Default:
     * all a context can spare for a Cowork container, 2g for a grade one.
     */
    memory: z
      .string()
      .refine((value) => parseMemory(value) !== undefined, {
        message: 'memory must be a size such as 8g or 512m',
      })
      .optional(),
    /**
     * Each container's CPUs (`--cpus`), capped at the context's CPU count.
     * Default: no limit.
     */
    cpus: z
      .string()
      .regex(/^\d+(\.\d+)?$/, 'cpus must be a number such as 2 or 1.5')
      .refine((value) => Number(value) > 0, 'cpus must be more than 0')
      .optional(),
    /** `mst runner setup docker` only: the Claude Desktop package to install. */
    claudeDesktopVersion: z.string().min(1).optional(),
    /** `mst runner setup docker` only, for ChatGPT: the app version to install. */
    chatgptVersion: z
      .string()
      .regex(/^[0-9][0-9.]*$/)
      .optional(),
  })
  .strict();
type DockerOptions = z.infer<typeof DockerOptionsSchema>;

interface DockerResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs the Docker CLI on `context` (undefined: the current one). */
function docker(
  context: string | undefined,
  args: readonly string[],
  options: { input?: string; signal?: AbortSignal; echo?: boolean } = {}
): Promise<DockerResult> {
  return new Promise((resolve) => {
    const child = spawn(dockerCommand(), [...contextArgs(context), ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      signal: options.signal,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (options.echo) process.stderr.write(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
      if (options.echo) process.stderr.write(chunk);
    });
    child.on('error', (error) =>
      resolve({ code: -1, stdout, stderr: stderr + error.message })
    );
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(options.input ?? '');
  });
}

async function dockerOk(
  context: string | undefined,
  args: readonly string[],
  what: string,
  options: { input?: string; signal?: AbortSignal } = {}
): Promise<string> {
  const result = await docker(context, args, options);
  if (result.code !== 0)
    throw new Error(
      `${what} failed: ${(result.stderr || result.stdout).trim().split('\n').slice(-3).join(' ')}`
    );
  return result.stdout.trim();
}

/** The image's directory in this package: the Dockerfile and its files. */
export function coworkImageDirectory(): string {
  return imageDirectory('cowork');
}

export function imageDirectory(client: DockerClient): string {
  return path.dirname(
    createRequire(
      typeof __filename === 'string' ? __filename : import.meta.url
    ).resolve(`@gleanwork/mcp-server-tester/${client}-linux-image`)
  );
}

/** `--memory` and `--cpus`, for the limits that are set. */
function limitArgs(limits: ContainerLimits = {}): string[] {
  return [
    ...(limits.memory !== undefined
      ? ['--memory', memoryArg(limits.memory)]
      : []),
    ...(limits.cpus !== undefined ? ['--cpus', String(limits.cpus)] : []),
  ];
}

/**
 * `docker run` arguments for a ChatGPT shard's container. ChatGPT runs no VM:
 * no devices, Docker's default seccomp profile, and no new privileges.
 * `inference` holds no secret: where the token file is and, for a gateway,
 * its URL. The token arrives later, over `docker exec` stdin.
 */
export function chatgptDockerRunArgs(options: {
  name: string;
  image: string;
  runId: string;
  inference: Record<string, string>;
}): string[] {
  return [
    'run',
    '--detach',
    '--name',
    options.name,
    '--label',
    `${RUN_LABEL}=${options.runId}`,
    ...ownerLabelArgs(),
    '--security-opt',
    'no-new-privileges',
    // The session, profiles, the worker's tokens and the inference token: memory only.
    '--tmpfs',
    '/run/mst:mode=0755',
    '--shm-size',
    '1g',
    ...Object.entries(options.inference).flatMap(([key, value]) => [
      '--env',
      `${key}=${value}`,
    ]),
    options.image,
  ];
}

/** `docker run` arguments for a shard's container. */
export function dockerRunArgs(options: {
  name: string;
  image: string;
  runId: string;
  seccompProfile: string;
  inference?: { baseURL: string; authScheme: 'bearer' | 'x-api-key' };
  /** Forwarded to the container's desktop-ready helper when set. */
  warmVmTimeoutS?: string;
  /**
   * The desktop automation the coordinator's environment chose
   * (`MST_DESKTOP_AUTOMATION`, ADR 0017), forwarded so the container's
   * session and drivers run on it. Undefined: the client's default.
   */
  desktopAutomation?: string;
  /** The container's memory and CPUs. Default: no limits. */
  limits?: ContainerLimits;
}): string[] {
  const warm = options.warmVmTimeoutS;
  return [
    'run',
    '--detach',
    '--name',
    options.name,
    '--label',
    `${RUN_LABEL}=${options.runId}`,
    // Whose it is, so a later run can remove it if this process dies.
    ...ownerLabelArgs(),
    // Cowork's VM: KVM, its vsock and network devices, and the vsock socket
    // family Docker's default seccomp profile denies. Nothing privileged.
    '--device',
    '/dev/kvm',
    '--device',
    '/dev/vhost-vsock',
    '--device',
    '/dev/vhost-net',
    '--device',
    '/dev/net/tun',
    '--security-opt',
    `seccomp=${options.seccompProfile}`,
    // The session, the worker's tokens and the inference token: memory only.
    // Executable, unlike Docker's default tmpfs: a signed-in Claude Desktop
    // installs and runs Claude Code from the home directory on it, and on a
    // noexec mount reports "Claude Code's files are missing or damaged".
    '--tmpfs',
    '/run/mst:mode=0755,exec',
    '--shm-size',
    '1g',
    ...(options.inference
      ? [
          '--env',
          `MST_INFERENCE_GATEWAY_URL=${options.inference.baseURL}`,
          '--env',
          `MST_INFERENCE_AUTH_SCHEME=${options.inference.authScheme}`,
        ]
      : []),
    // The coordinator's Cowork VM warm-up budget; without it the container
    // falls back to its own default.
    ...(warm !== undefined && /^[1-9][0-9]*$/.test(warm)
      ? ['--env', `MST_COWORK_WARM_VM_TIMEOUT_S=${warm}`]
      : []),
    ...(options.desktopAutomation !== undefined
      ? ['--env', `${DESKTOP_AUTOMATION_ENV}=${options.desktopAutomation}`]
      : []),
    // Out of memory, the kernel kills a process in this container, not the
    // Docker daemon or another shard's.
    ...limitArgs(options.limits),
    options.image,
  ];
}

/**
 * `docker run` arguments for a shard's container with no desktop: a grade
 * shard's (ADR 0005), which starts no client, or a collect shard's whose
 * clients are headless. It needs no VM devices and no inference, and the
 * entrypoint only keeps the container up for the worker.
 */
export function headlessContainerRunArgs(options: {
  name: string;
  image: string;
  runId: string;
  limits?: ContainerLimits;
}): string[] {
  return [
    'run',
    '--detach',
    '--name',
    options.name,
    '--label',
    `${RUN_LABEL}=${options.runId}`,
    ...ownerLabelArgs(),
    '--tmpfs',
    '/run/mst:mode=0755',
    // A headless client may run Chromium (an Electron app with no window),
    // which needs more than Docker's 64 MB /dev/shm.
    '--shm-size',
    '1g',
    ...limitArgs(options.limits),
    '--entrypoint',
    '/usr/bin/tini',
    options.image,
    '--',
    'sleep',
    'infinity',
  ];
}

/**
 * What a grade container runs as root before its worker, if anything. The
 * ChatGPT image's HOME and TMPDIR are on the /run/mst tmpfs, which its desktop
 * session makes; a grade container starts no session, so it makes only them.
 */
export function gradeContainerPrepareArgs(
  name: string,
  client: DockerClient
): string[] {
  return client === 'chatgpt'
    ? ['exec', '-u', 'root', name, DESKTOP_SESSION, '--dirs-only']
    : [
        'exec',
        '-u',
        'root',
        name,
        'install',
        '-d',
        '-o',
        USER,
        '-g',
        USER,
        '-m',
        '0700',
        RUN_DIR,
        TOKENS_DIR,
      ];
}

/** A container name for a shard: Docker allows `[a-zA-Z0-9][a-zA-Z0-9_.-]`. */
export function containerName(
  runId: string,
  index: number,
  /** With `split=variant`, the shard's round (ADR 0019). */
  round?: number
): string {
  return `mst-${runId}${round ? `-r${round}` : ''}-${index + 1}`.replace(
    /[^a-zA-Z0-9_.-]/g,
    '-'
  );
}

/**
 * Docker contexts, each running up to `slots(context)` containers at once
 * (default one, and never fewer): a shard takes the context with the most
 * room, or waits for room on any.
 */
export function contextPool(
  contexts: readonly (string | undefined)[],
  slots: (context: string | undefined) => Promise<number> = async () => 1
) {
  type Entry = { context: string | undefined; free: number };
  let entries: Entry[] | undefined;
  let loading: Promise<Entry[]> | undefined;
  const load = () =>
    (loading ??= Promise.all(
      contexts.map(async (context) => ({
        context,
        free: Math.max(1, await slots(context).catch(() => 1)),
      }))
    ).then((loaded) => (entries = loaded)));
  const waiting: Array<(context: string | undefined) => void> = [];
  return {
    async acquire(signal: AbortSignal): Promise<string | undefined> {
      const loaded = await load();
      if (signal.aborted) throw new Error('The run was cancelled.');
      const roomiest = loaded.reduce<Entry | undefined>(
        (best, entry) => (entry.free > (best?.free ?? 0) ? entry : best),
        undefined
      );
      if (roomiest) {
        roomiest.free--;
        return roomiest.context;
      }
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          const index = waiting.indexOf(take);
          if (index >= 0) waiting.splice(index, 1);
          reject(new Error('The run was cancelled.'));
        };
        const take = (context: string | undefined) => {
          signal.removeEventListener('abort', onAbort);
          resolve(context);
        };
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
        waiting.push(take);
      });
    },
    release(context: string | undefined) {
      const next = waiting.shift();
      if (next) return next(context);
      const entry = entries?.find((candidate) => candidate.context === context);
      if (entry) entry.free++;
    },
  };
}

/**
 * Why a failed shard's container failed, when Docker knows: the kernel
 * killed one of its processes for memory.
 */
async function diagnoseContainer(
  dockerContext: string | undefined,
  name: string,
  work: ShardWork,
  limits: ContainerLimits,
  memorySet: boolean
): Promise<string | undefined> {
  const result = await docker(dockerContext, [
    'inspect',
    '--format',
    '{{.State.OOMKilled}}',
    name,
  ]);
  if (result.code !== 0 || result.stdout.trim() !== 'true') return undefined;
  const limit =
    limits.memory !== undefined
      ? ` (its limit: ${formatMemory(limits.memory)})`
      : '';
  const fix =
    work === 'grade'
      ? 'raise --runner-option memory (fewer grade containers then share a context)'
      : memorySet
        ? 'raise --runner-option memory, or give the Docker context more memory'
        : 'give the Docker context more memory';
  return `Container ${name} ran out of memory${limit}: ${fix}.`;
}

/**
 * ChatGPT's inference: MST's OpenAI gateway settings (`OPENAI_BASE_URL` with
 * `MST_LLM_AUTH_COMMAND` or a key), or `OPENAI_API_KEY` for the app to sign in
 * with. Either way the secret goes to the same tmpfs file.
 */
async function chatgptInference(): Promise<{
  environment: Record<string, string>;
  token: string;
}> {
  const endpoint = await resolveLLMEndpoint('openai');
  const token = endpoint.apiKey ?? endpoint.authToken;
  if (!token)
    throw new Error(
      'ChatGPT in a container needs inference: set OPENAI_BASE_URL with MST_LLM_AUTH_COMMAND (an LLM gateway), or OPENAI_API_KEY. See docs/llm-gateways.md.'
    );
  return {
    environment: endpoint.overridden
      ? {
          MST_CHATGPT_INFERENCE_BASE_URL: endpoint.baseURL,
          MST_CHATGPT_INFERENCE_TOKEN_FILE: TOKEN_FILE,
        }
      : { MST_CHATGPT_API_KEY_FILE: TOKEN_FILE },
    token,
  };
}

/** Cowork's inference: MST's Anthropic gateway settings, or an API key. */
async function inference(): Promise<{
  baseURL: string;
  authScheme: 'bearer' | 'x-api-key';
  token: string;
}> {
  const endpoint = await resolveLLMEndpoint('anthropic');
  const token = endpoint.authToken ?? endpoint.apiKey;
  if (!token)
    throw new Error(
      'Cowork in a container needs inference: set ANTHROPIC_BASE_URL with MST_LLM_AUTH_COMMAND or ANTHROPIC_AUTH_TOKEN (an LLM gateway), or ANTHROPIC_API_KEY. See docs/llm-gateways.md.'
    );
  return {
    baseURL: endpoint.baseURL,
    authScheme: endpoint.authToken ? 'bearer' : 'x-api-key',
    token,
  };
}

/** How long a new container has to let the desktop user write its token. */
const TOKEN_DELIVERY_TIMEOUT_MS = 60_000;
const TOKEN_DELIVERY_RETRY_MS = 500;

/**
 * Writes the inference token where the image's credential helper reads it.
 * Right after `docker run`, the entrypoint may not yet have given /run/mst
 * to the desktop user, so a denied write is retried for a minute rather than
 * losing the shard. Any other failure, such as a container that has exited,
 * is thrown at once, and `signal` stops the retries.
 */
export async function deliverToken(
  context: string | undefined,
  name: string,
  token: string,
  signal?: AbortSignal
): Promise<void> {
  const deadline = Date.now() + TOKEN_DELIVERY_TIMEOUT_MS;
  const cancelled = () => new Error('The run was cancelled.');
  for (;;) {
    if (signal?.aborted) throw cancelled();
    try {
      await dockerOk(
        context,
        [
          'exec',
          '-i',
          '-u',
          USER,
          name,
          'sh',
          '-c',
          `umask 077 && cat > ${TOKEN_FILE}.new && mv -f ${TOKEN_FILE}.new ${TOKEN_FILE}`,
        ],
        'Delivering the inference token',
        { input: token, ...(signal ? { signal } : {}) }
      );
      return;
    } catch (error) {
      if (signal?.aborted) throw cancelled();
      const denied =
        error instanceof Error && /Permission denied/.test(error.message);
      if (!denied || Date.now() >= deadline) throw error;
      try {
        await sleep(TOKEN_DELIVERY_RETRY_MS, undefined, { signal });
      } catch {
        throw cancelled();
      }
    }
  }
}

/** Waits for the image's desktop session to say it's ready (or failed). */
async function waitForDesktop(
  context: string | undefined,
  name: string,
  timeoutS: number,
  signal: AbortSignal,
  prepared = false
): Promise<void> {
  const deadline = Date.now() + timeoutS * 1000;
  const timeout = new AbortController();
  const waiting = AbortSignal.any([signal, timeout.signal]);
  let timer: NodeJS.Timeout | undefined;
  function armTimeout(): void {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      timeout.abort();
      return;
    }
    // Node timers overflow above 2^31-1 ms. Keep the full readiness budget,
    // but wake in safe chunks, including while a Docker command is blocked.
    timer = setTimeout(armTimeout, Math.min(remaining, 2 ** 31 - 1));
    timer.unref();
  }
  try {
    armTimeout();
    while (Date.now() < deadline) {
      if (signal.aborted) throw new Error('The run was cancelled.');
      const state = await docker(
        context,
        [
          'exec',
          name,
          'sh',
          '-c',
          `${prepared ? `if [ -e ${STARTUP_EXIT_FILE} ]; then printf 'exited:'; cat ${STARTUP_EXIT_FILE}; elif ` : 'if '}[ -e ${SESSION_DIR}/ready ]; then echo ready; elif [ -e ${SESSION_DIR}/failed ]; then echo failed; else echo starting; fi`,
        ],
        { signal: waiting }
      );
      signal.throwIfAborted();
      if (waiting.aborted) break;
      const status = state.stdout.trim();
      const exited = prepared ? /^exited:(\d{1,3})$/.exec(status) : null;
      if (exited) {
        throw new Error(
          `The desktop in container ${name} didn't come up: prepared desktop session exited with status ${exited[1]} (private diagnostics: ${SESSION_DIR}/startup.log).`
        );
      }
      if (status === 'ready') return;
      if (status === 'failed' || state.code !== 0) {
        // A plugin may put secrets in desktop output too. Never copy its raw
        // logs or Docker stderr into shard metadata, even on a startup failure.
        if (prepared)
          throw new Error(
            `The desktop in container ${name} didn't come up during prepared startup (private diagnostics: ${SESSION_DIR}/startup.log and restart.log).`
          );
        const why =
          status === 'failed'
            ? (
                await docker(
                  context,
                  [
                    'exec',
                    name,
                    'tail',
                    '-n',
                    '3',
                    `${SESSION_DIR}/restart.log`,
                  ],
                  { signal: waiting }
                )
              ).stdout
            : (
                await docker(context, ['logs', '--tail', '5', name], {
                  signal: waiting,
                })
              ).stderr || state.stderr;
        throw new Error(
          `The desktop in container ${name} didn't come up: ${why.trim().replace(/\s+/g, ' ')}`
        );
      }
      await sleep(
        Math.min(3000, Math.max(0, deadline - Date.now())),
        undefined,
        { signal: waiting }
      );
    }
  } catch (error) {
    if (signal.aborted) throw new Error('The run was cancelled.');
    if (!waiting.aborted) throw error;
  } finally {
    clearTimeout(timer);
  }
  throw new Error(
    `The desktop in container ${name} wasn't ready within ${timeoutS} s (--runner-option readyTimeout).`
  );
}

/** How `docker cp` says a path isn't in the container. */
const MISSING_PATH = 'Could not find the file';

/**
 * How long copying a shard's results back may take. The copy runs after every
 * trial and once more when the shard ends, and the shard waits for it: a
 * context whose connection is gone but still accepts (an SSH or IAP tunnel
 * whose far side died) would otherwise hold the shard, and the run, forever.
 */
const RESULTS_COPY_TIMEOUT_MS = 5 * 60_000;

/** The channel to a container: the Docker CLI on its context. */
export function containerChannel(
  context: string | undefined,
  name: string,
  { copyTimeoutMs = RESULTS_COPY_TIMEOUT_MS }: { copyTimeoutMs?: number } = {}
): WorkerChannel {
  const syncs = new Map<string, DirectorySync>();
  return {
    exec(argv, { stdin, signal }) {
      const child = spawn(
        dockerCommand(),
        [
          ...(context ? ['--context', context] : []),
          'exec',
          '-i',
          '-u',
          USER,
          '-w',
          WORK_DIR,
          name,
          ...argv,
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] }
      );
      const kill = () => {
        child.kill('SIGKILL');
        // Killing `docker exec` leaves its process running in the container.
        // Bounded, as the results copy is: the context may be the reason.
        void docker(context, ['exec', name, 'pkill', '-f', 'mst collect'], {
          signal: AbortSignal.timeout(RUNTIME_CLEANUP_TIMEOUT_MS),
        });
      };
      if (signal.aborted) kill();
      else signal.addEventListener('abort', kill, { once: true });
      child.stdin.on('error', () => {});
      void (async () => {
        try {
          for await (const line of stdin) child.stdin.write(line);
        } catch {
          // Input belongs to the caller; never log opaque runtime data.
          child.kill('SIGKILL');
        } finally {
          child.stdin.end();
        }
      })();
      return {
        stdout: child.stdout,
        stderr: child.stderr,
        exit: new Promise<number>((resolve) => {
          child.on('error', () => {
            signal.removeEventListener('abort', kill);
            resolve(-1);
          });
          child.on('close', (code) => {
            signal.removeEventListener('abort', kill);
            resolve(code ?? -1);
          });
        }),
      };
    },
    async put(localDir, remoteDir) {
      await dockerOk(
        context,
        ['cp', `${localDir}/.`, `${name}:${remoteDir}`],
        'Copying the bundle'
      );
      // `docker cp` writes as root; the worker runs as the desktop user.
      await dockerOk(
        context,
        [
          'exec',
          '-u',
          'root',
          name,
          'chown',
          '-R',
          `${USER}:${USER}`,
          remoteDir,
        ],
        'Handing the bundle to the desktop user'
      );
    },
    async get(remoteDir, localDir) {
      await fs.mkdir(localDir, { recursive: true });
      const key = `${remoteDir}\0${localDir}`;
      let sync = syncs.get(key);
      if (!sync) syncs.set(key, (sync = { ready: false, queue: undefined }));
      // One copy of a directory at a time: two would race for its marker.
      // A copy that doesn't finish is like one that fails: it rejects, and
      // the trials that didn't come back are missing, for --resume. Its
      // deadline starts when it runs, not while it waits for the copy before.
      const run = () =>
        syncDirectory(
          context,
          name,
          remoteDir,
          localDir,
          sync,
          AbortSignal.timeout(copyTimeoutMs)
        );
      await (sync.queue = (sync.queue ?? Promise.resolve()).then(run, run));
    },
  };
}

/**
 * What a container channel knows about a directory it copies back: the
 * marker, in the container, of its last copy that succeeded. A marker is a
 * file whose modification time, by the container's clock, is a second
 * before the copy started; the files whose status changed after it are
 * the ones to copy next time.
 */
interface DirectorySync {
  /** The marker of the last copy that succeeded: none, a full copy is next. */
  done?: 'a' | 'b';
  /** The directory in the container for markers and staged files exists. */
  ready: boolean;
  queue: Promise<void> | undefined;
}

/**
 * Copies `remoteDir` in container `name` into `localDir`: in full the first
 * time, and after that only the files that changed since the last copy that
 * succeeded. A worker saves its results as it goes, and a full copy for each
 * moves the whole directory each time.
 *
 * Nothing to copy yet is fine: the trials are missing, not the run. A copy
 * that fails leaves the marker where it was, so the next copy takes what
 * this one missed, and rejects: a daemon or container out of reach is the
 * caller's to retry.
 */
async function syncDirectory(
  context: string | undefined,
  name: string,
  remoteDir: string,
  localDir: string,
  sync: DirectorySync,
  signal: AbortSignal
): Promise<void> {
  const state = `/tmp/mst-get-${createHash('sha256').update(`${remoteDir}\0${localDir}`).digest('hex').slice(0, 16)}`;
  const stage = `${state}/stage`;
  const marker = (which: 'a' | 'b') => `${state}/${which}`;
  const inContainer = (args: readonly string[], workDir?: string) =>
    docker(
      context,
      [
        'exec',
        '-u',
        'root',
        ...(workDir ? ['-w', workDir] : []),
        name,
        ...args,
      ],
      { signal }
    );
  const next = sync.done === 'a' ? 'b' : 'a';
  if (!sync.ready)
    sync.ready = (await inContainer(['mkdir', '-p', stage])).code === 0;
  // Made before anything is copied, and a second early: a file that changes
  // in the clock tick the marker is made in is copied twice, never missed.
  const marked =
    sync.ready &&
    (await inContainer(['touch', '-d', '1 second ago', marker(next)])).code ===
      0;
  // Undefined: nothing was staged, so the copy is a full one.
  let copied: boolean | undefined;
  // Why the copy failed, when it did.
  let failed: DockerResult | undefined;
  const copyOut = async (from: string) => {
    const result = await docker(
      context,
      ['cp', `${name}:${from}/.`, localDir],
      {
        signal,
      }
    );
    if (result.code !== 0) failed = result;
    return result.code === 0;
  };
  // An empty stage: a file left from an earlier copy could be older than
  // the one here.
  if (
    marked &&
    sync.done &&
    (await inContainer(['find', stage, '-mindepth', '1', '-delete'])).code === 0
  ) {
    // Stage what changed (files, and directories still empty), then copy
    // the stage. A worker's half-written `.tmp` file is renamed away before
    // it could be copied; the file it becomes is copied next time.
    const parent = path.posix.dirname(remoteDir);
    const base = path.posix.basename(remoteDir);
    const staged = await inContainer(
      [
        'find',
        base,
        '-mindepth',
        '1',
        '-cnewer',
        marker(sync.done),
        '(',
        '-type',
        'f',
        '!',
        '-name',
        '*.tmp',
        '-o',
        '-type',
        'd',
        '-empty',
        ')',
        '-print',
        '-exec',
        'cp',
        '-pr',
        '--parents',
        '-t',
        stage,
        '{}',
        '+',
      ],
      parent
    );
    if (staged.code === 0 && !staged.stdout.trim()) copied = true;
    else if (staged.code === 0) {
      // A copy of the stage that fails is tried again next time, from the
      // same marker: a channel that dropped would fail a full copy too.
      copied = await copyOut(`${stage}/${base}`);
    }
  }
  // The first copy, or one whose changes couldn't be staged: all of it.
  if (copied === undefined) {
    copied = await copyOut(remoteDir);
    if (failed?.stderr.includes(MISSING_PATH)) return;
  }
  if (copied && marked) sync.done = next;
  if (failed)
    throw new Error(
      `Copying the results back failed: ${(failed.stderr || failed.stdout).trim().split('\n').slice(-3).join(' ')}`
    );
}

/** Keep both failures visible; never report a failed removal as success. */
function combinedFailure(first: unknown, second: unknown): Error {
  const message = (error: unknown) =>
    error instanceof Error ? error.message : String(error);
  return new AggregateError(
    [first, second],
    `${message(first)} ${message(second)}`
  );
}

async function removeAfterFailure(
  remove: () => Promise<void>,
  failure: unknown
): Promise<never> {
  try {
    await remove();
  } catch (error) {
    throw combinedFailure(failure, error);
  }
  throw failure;
}

/** Cleanup has its own deadline, never the already-aborted shard signal. */
async function cleanupRuntime(
  cleanup: DockerRuntimeCleanup,
  context: (signal: AbortSignal) => DockerRuntimeContext,
  name: string
): Promise<void> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      Promise.resolve().then(() => cleanup(context(controller.signal))),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error('Runtime cleanup timed out.'));
          controller.abort();
        }, RUNTIME_CLEANUP_TIMEOUT_MS);
      }),
    ]);
  } catch (cause) {
    // Do not expose opaque plugin data in run metadata or logs.
    throw new Error(
      `Runtime cleanup ${timedOut ? 'timed out after 30 s' : 'failed'} for container ${name}; it cannot be kept.`,
      {
        cause,
      }
    );
  } finally {
    clearTimeout(timer);
  }
}

function contextsOf(options: DockerOptions): Array<string | undefined> {
  const named = (options.contexts ?? '')
    .split(',')
    .map((context) => context.trim())
    .filter(Boolean);
  return named.length ? named : [undefined];
}

function openDocker(
  options: DockerOptions,
  context: RunnerContext,
  runtime: DockerRunnerOptions = {}
): ReturnType<typeof machineRunner> {
  const deferredDesktop =
    runtime.prepareRuntime !== undefined || runtime.inference === 'plugin';
  const client = dockerClient(context.client);
  const image =
    options.image ??
    (client === 'chatgpt' ? DEFAULT_CHATGPT_IMAGE : DEFAULT_COWORK_IMAGE);
  const readyTimeoutS = Number(options.readyTimeout ?? DEFAULT_READY_TIMEOUT_S);
  const requested: ContainerLimits = {
    ...(options.memory ? { memory: parseMemory(options.memory) } : {}),
    ...(options.cpus ? { cpus: Number(options.cpus) } : {}),
  };
  // Once per context: its size. Once per context and work: the plan, logged.
  const capacities = new Map<string, Promise<ContextCapacity | undefined>>();
  const capacityOf = (dockerContext: string | undefined) => {
    const id = dockerContext ?? '';
    if (!capacities.has(id))
      capacities.set(
        id,
        docker(dockerContext, [
          'info',
          '--format',
          '{{.MemTotal}} {{.NCPU}}',
        ]).then((result) =>
          result.code === 0 ? parseDockerInfo(result.stdout) : undefined
        )
      );
    return capacities.get(id)!;
  };
  const plans = new Map<string, Promise<ContextPlan>>();
  const planOf = (work: ShardWork, dockerContext: string | undefined) => {
    const id = `${work}:${dockerContext ?? ''}`;
    if (!plans.has(id))
      plans.set(
        id,
        capacityOf(dockerContext).then((capacity) => {
          const plan = planContext(work, capacity, requested);
          console.error(
            `[mst] ${dockerContext ?? 'The current Docker context'} ${plan.note}`
          );
          return plan;
        })
      );
    return plans.get(id)!;
  };
  const diagnose =
    (
      dockerContext: string | undefined,
      name: string,
      work: ShardWork,
      limits: ContainerLimits
    ) =>
    () =>
      diagnoseContainer(
        dockerContext,
        name,
        work,
        limits,
        requested.memory !== undefined
      );
  // Cowork's VM takes a host-wide vsock port: one container per context.
  // ChatGPT has no VM, so every shard can share a context.
  const contexts = contextsOf(options);
  const pool = contextPool(
    client === 'chatgpt'
      ? Array.from(
          { length: Math.max(1, context.shards) },
          () => contexts
        ).flat()
      : contexts
  );
  // Grade containers: as many as fit.
  const gradePool = contextPool(
    contexts,
    async (dockerContext) => (await planOf('grade', dockerContext)).slots
  );
  const seccompProfile = path.join(coworkImageDirectory(), 'seccomp.json');
  // Both clients keep their secret in the same tmpfs file, refreshed alike.
  const credential = async () => {
    if (client === 'chatgpt') return chatgptInference();
    const cowork = await inference();
    return { cowork, token: cowork.token };
  };
  // Once per context: containers an earlier run on this machine left behind.
  const swept = new Map<string, Promise<void>>();
  const sweep = (dockerContext: string | undefined) => {
    const id = dockerContext ?? '';
    if (!swept.has(id))
      swept.set(
        id,
        sweepOrphanedContainers(dockerContext, (args) =>
          docker(dockerContext, args)
        ).then(({ removed, unowned }) => {
          for (const name of removed)
            console.error(
              `[mst] removed container ${name}: the run that started it is gone`
            );
          if (unowned.length)
            console.error(
              `[mst] ${unowned.length} MST container(s) without an owner (an older MST's) on ${dockerContext ?? 'the current context'}: ${unowned.join(', ')}. Remove them with \`docker${dockerContext ? ` --context ${dockerContext}` : ''} rm -f <name>\` if no run uses them.`
            );
        })
      );
    return swept.get(id)!;
  };
  // Shards (`runId:index`) whose container still holds its host: one that
  // couldn't be stopped or removed gets no second run on a new container.
  const unreleased = new Set<string>();

  async function provision(
    shard: ShardSpec,
    signal: AbortSignal
  ): Promise<Machine> {
    if (shard.work === 'grade') {
      // No VM, so no host-wide vsock port: grade shards share contexts.
      const dockerContext = await gradePool.acquire(signal);
      const name = containerName(shard.runId, shard.index);
      try {
        const { limits } = await planOf('grade', dockerContext);
        const machine = await headlessMachine(
          dockerContext,
          name,
          image,
          shard.runId,
          limits,
          sweep,
          signal,
          client
        );
        return {
          ...machine,
          diagnose: diagnose(dockerContext, name, 'grade', limits),
          async dispose(options) {
            try {
              await machine.dispose(options);
            } finally {
              gradePool.release(dockerContext);
            }
          },
        };
      } catch (error) {
        gradePool.release(dockerContext);
        throw error;
      }
    }
    if (await shardIsHeadless(shard.bundleDir))
      return headlessMachine(
        // No VM, so no host-wide vsock port: these shards share contexts.
        contexts[shard.index % contexts.length],
        containerName(shard.runId, shard.index, shard.round?.index),
        image,
        shard.runId,
        {},
        sweep,
        signal,
        client
      );
    const baseName = containerName(
      shard.runId,
      shard.index,
      shard.round?.index
    );
    const shardKey = `${shard.runId}:${shard.round?.index ?? 0}:${shard.index}`;
    const retry = (shard.attempt ?? 1) > 1;
    if (retry && unreleased.has(shardKey))
      throw new Error(
        `Container ${baseName} couldn't be stopped or removed, so it may still hold its Docker host: not running the shard's unsent trials on a new one.`
      );
    const dockerContext = await pool.acquire(signal);
    const name = retry ? `${baseName}-retry` : baseName;
    let refresh: NodeJS.Timeout | undefined;
    // Aborted when the container goes, so a refresh in flight stops too.
    const container = new AbortController();
    const stopRefresh = () => {
      clearInterval(refresh);
      container.abort();
    };
    let claimed = false;
    const remove = async (check = deferredDesktop) => {
      stopRefresh();
      if (deferredDesktop && !claimed) return;
      if (check)
        await dockerOk(
          dockerContext,
          ['rm', '--force', name],
          `Removing container ${name}`
        );
      else await docker(dockerContext, ['rm', '--force', name]);
      // A failed removal stays guarded for exit cleanup and the next sweep.
      releaseContainer(dockerContext, name);
    };
    const channel = containerChannel(dockerContext, name);
    const runtimeContext = (signal: AbortSignal): DockerRuntimeContext => ({
      channel,
      signal,
      runId: shard.runId,
      shardIndex: shard.index,
      shardCount: shard.count,
      containerName: name,
      ...(context.client ? { client: context.client } : {}),
      desktop: client,
    });
    let cleanup: DockerRuntimeCleanup | undefined;
    let cleaning: Promise<void> | undefined;
    const cleanRuntime = () =>
      (cleaning ??= cleanup
        ? cleanupRuntime(cleanup, runtimeContext, name)
        : Promise.resolve());
    let disposing: Promise<void> | undefined;
    let limits: ContainerLimits | undefined;
    try {
      await sweep(dockerContext);
      // A Cowork container is alone on its context and sized to it; ChatGPT
      // containers share one, unlimited.
      limits =
        client === 'chatgpt'
          ? {}
          : (await planOf('collect', dockerContext)).limits;
      const secret =
        runtime.inference === 'plugin' ? undefined : await credential();
      const digest = await dockerOk(
        dockerContext,
        ['image', 'inspect', '--format', '{{.Id}}', image],
        `Finding image ${image} (build it with \`mst runner setup docker\`)`
      );
      if (deferredDesktop) {
        // Never execute an unknown --prepare/--dirs-only: old images ignore
        // arguments and start a blocking desktop instead.
        const capability = await docker(
          dockerContext,
          [
            'image',
            'inspect',
            '--format',
            `{{index .Config.Labels "${RUNTIME_PREPARATION_LABEL}"}}`,
            image,
          ],
          { signal }
        );
        if (signal.aborted) throw new Error('The run was cancelled.');
        if (
          capability.code !== 0 ||
          capability.stdout.trim() !== RUNTIME_PREPARATION_VERSION
        )
          throw new Error(
            `Image ${image} must advertise runtime preparation protocol ${RUNTIME_PREPARATION_VERSION} (${RUNTIME_PREPARATION_LABEL}=${RUNTIME_PREPARATION_VERSION}). Rebuild the stock image with \`mst runner setup docker\` on this context, or upgrade the custom image; see docs/evaluation-framework.md#plugins.`
          );
      }
      // Guarded from here: removed at exit even if this run never disposes it.
      claimContainer(dockerContext, name);
      claimed = true;
      const runArgs =
        client === 'cowork'
          ? dockerRunArgs({
              name,
              image,
              runId: shard.runId,
              seccompProfile,
              inference:
                secret && 'cowork' in secret ? secret.cowork : undefined,
              warmVmTimeoutS: process.env.MST_COWORK_WARM_VM_TIMEOUT_S,
              // Checked here, so a value MST doesn't know fails before a
              // container starts.
              desktopAutomation: chosenDesktopAutomation(process.env),
              limits,
            })
          : chatgptDockerRunArgs({
              name,
              image,
              runId: shard.runId,
              inference:
                secret && 'environment' in secret ? secret.environment : {},
            });
      if (deferredDesktop) {
        // Retain the normal labels, devices and limits, but do not start X,
        // the app, or a VM until the plugin has prepared the runtime.
        runArgs.splice(runArgs.length - 1, 0, '--entrypoint', '/usr/bin/tini');
        runArgs.push('--', 'sleep', 'infinity');
      }
      await dockerOk(dockerContext, runArgs, `Starting container ${name}`, {
        signal,
      });
      if (deferredDesktop) {
        const initializing = AbortSignal.any([
          signal,
          AbortSignal.timeout(RUNTIME_INITIALIZATION_TIMEOUT_MS),
        ]);
        try {
          await dockerOk(
            dockerContext,
            ['exec', '-u', 'root', name, DESKTOP_SESSION, '--prepare'],
            'Initializing the private directories and base settings',
            { signal: initializing }
          );
          await dockerOk(
            dockerContext,
            ['exec', '-u', USER, name, 'mkdir', '-p', WORK_DIR],
            'Creating the work directory',
            { signal: initializing }
          );
        } catch (cause) {
          if (signal.aborted) throw new Error('The run was cancelled.');
          throw new Error(
            `Runtime initialization ${initializing.aborted ? 'timed out after 60 s' : 'failed'} for container ${name}.`,
            { cause }
          );
        }
      }
      if (secret) {
        await deliverToken(
          dockerContext,
          name,
          secret.token,
          AbortSignal.any([signal, container.signal])
        );
        refresh = setInterval(() => {
          void credential()
            .then((fresh) =>
              deliverToken(
                dockerContext,
                name,
                fresh.token,
                AbortSignal.any([signal, container.signal])
              )
            )
            .catch(() => {
              // The next refresh tries again; the token still has time.
            });
        }, TOKEN_REFRESH_MS);
        refresh.unref();
      }
      if (runtime.prepareRuntime) {
        signal.throwIfAborted();
        try {
          cleanup = await runtime.prepareRuntime(runtimeContext(signal));
        } catch (cause) {
          // Opaque plugin data may be in its error; do not log it.
          throw new Error(`Runtime preparation failed for container ${name}.`, {
            cause,
          });
        }
      }
      if (deferredDesktop) {
        signal.throwIfAborted();
        const started = await docker(
          dockerContext,
          [
            'exec',
            '--detach',
            '-u',
            'root',
            name,
            DESKTOP_SESSION,
            '--start-prepared',
          ],
          {
            signal: AbortSignal.any([
              signal,
              AbortSignal.timeout(RUNTIME_INITIALIZATION_TIMEOUT_MS),
            ]),
          }
        );
        if (signal.aborted) throw new Error('The run was cancelled.');
        if (started.code !== 0)
          throw new Error(
            `Starting the prepared desktop in container ${name} failed.`
          );
      }
      await waitForDesktop(
        dockerContext,
        name,
        readyTimeoutS,
        signal,
        deferredDesktop
      );
      if (!deferredDesktop)
        await dockerOk(
          dockerContext,
          ['exec', '-u', USER, name, 'mkdir', '-p', WORK_DIR],
          'Creating the work directory'
        );
      return {
        id: name,
        image: { ref: image, digest },
        workDir: WORK_DIR,
        channel,
        diagnose: diagnose(dockerContext, name, 'collect', limits),
        async dispose({ keep }) {
          return (disposing ??= (async () => {
            // The shard's results are copied back before its machine goes.
            // Trials it never sent run next on a new container (ADR 0018),
            // including those a worker that died never reached.
            const rerun =
              !retry && !signal.aborted && (await mayRunAgain(shard));
            try {
              stopRefresh();
              try {
                await cleanRuntime();
              } catch (error) {
                // A container whose cleanup failed is never kept.
                await removeAfterFailure(remove, error);
              }
              if (keep) {
                // Renamed so no later run's sweep removes it.
                const kept = `${name}${KEPT_SUFFIX}`;
                const renamed =
                  (await docker(dockerContext, ['rename', name, kept])).code ===
                  0;
                if (deferredDesktop && !renamed)
                  await removeAfterFailure(
                    remove,
                    new Error(
                      `Couldn't keep container ${name}: renaming failed.`
                    )
                  );
                releaseContainer(dockerContext, name);
                const keptName = renamed ? kept : name;
                if (rerun) {
                  // Retain the filesystem, but release Cowork's host-wide
                  // vsock port before the shard's rerun needs a context.
                  await dockerOk(
                    dockerContext,
                    ['stop', '--time', '10', keptName],
                    `Stopping retained container ${keptName}`,
                    { signal: AbortSignal.timeout(30_000) }
                  );
                  console.error(`[mst] kept stopped container ${keptName}`);
                } else {
                  console.error(
                    `[mst] kept container ${keptName}: docker ${dockerContext ? `--context ${dockerContext} ` : ''}exec -it -u ${USER} ${keptName} bash`
                  );
                }
              } else await remove(rerun ? true : undefined);
            } catch (error) {
              if (rerun) unreleased.add(shardKey);
              throw error;
            } finally {
              pool.release(dockerContext);
            }
          })());
        },
      };
    } catch (error) {
      stopRefresh();
      let failure = error;
      try {
        await cleanRuntime();
      } catch (cleanupError) {
        failure = combinedFailure(failure, cleanupError);
      }
      // Diagnose after cleanup, never hold a cancelled runtime for a probe.
      const cause =
        limits && (!deferredDesktop || claimed) && !signal.aborted
          ? await diagnose(dockerContext, name, 'collect', limits)().catch(
              () => undefined
            )
          : undefined;
      if (cause)
        failure = new Error(
          `${cause} ${failure instanceof Error ? failure.message : String(failure)}`
        );
      try {
        return await removeAfterFailure(remove, failure);
      } finally {
        pool.release(dockerContext);
      }
    }
  }
  return machineRunner(context, provision);
}

/**
 * Whether every client a collect shard runs is headless, so its container
 * needs no desktop. A client that can't be looked up gets the desktop, as
 * before.
 */
export async function shardIsHeadless(bundleDir: string): Promise<boolean> {
  let types: Set<string>;
  try {
    const bundle = await readShardBundle(bundleDir);
    types = new Set(
      bundle.batches.flatMap((batch) =>
        batch.requests.map((request) => request.config.type)
      )
    );
  } catch {
    return false;
  }
  if (!types.size) return false;
  try {
    return [...types].every((type) => getClient(type).headless === true);
  } catch {
    return false;
  }
}

/**
 * A shard's machine with no desktop: a container of the image whose worker
 * runs `mst grade-shard` (ADR 0005) or a headless client's `mst collect`.
 */
async function headlessMachine(
  dockerContext: string | undefined,
  name: string,
  image: string,
  runId: string,
  limits: ContainerLimits,
  sweep: (dockerContext: string | undefined) => Promise<void>,
  signal: AbortSignal,
  client: DockerClient = 'cowork'
): Promise<Machine> {
  const remove = async () => {
    await docker(dockerContext, ['rm', '--force', name]);
    releaseContainer(dockerContext, name);
  };
  try {
    await sweep(dockerContext);
    const digest = await dockerOk(
      dockerContext,
      ['image', 'inspect', '--format', '{{.Id}}', image],
      `Finding image ${image} (build it with \`mst runner setup docker\`)`
    );
    claimContainer(dockerContext, name);
    await dockerOk(
      dockerContext,
      headlessContainerRunArgs({ name, image, runId, limits }),
      `Starting container ${name}`,
      { signal }
    );
    // The desktop session gives the worker its private tmpfs directories;
    // without one, they're made here, as root (the tmpfs itself too, so the
    // worker can remove its tokens directory when it ends).
    await dockerOk(
      dockerContext,
      gradeContainerPrepareArgs(name, client),
      'Creating the private directories'
    );
    await dockerOk(
      dockerContext,
      ['exec', '-u', USER, name, 'mkdir', '-p', WORK_DIR],
      'Creating the work directory'
    );
    return {
      id: name,
      image: { ref: image, digest },
      workDir: WORK_DIR,
      channel: containerChannel(dockerContext, name),
      async dispose({ keep }) {
        if (!keep) return remove();
        const kept = `${name}${KEPT_SUFFIX}`;
        const renamed =
          (await docker(dockerContext, ['rename', name, kept])).code === 0;
        releaseContainer(dockerContext, name);
        console.error(
          `[mst] kept container ${renamed ? kept : name}: docker ${dockerContext ? `--context ${dockerContext} ` : ''}exec -it -u ${USER} ${renamed ? kept : name} bash`
        );
      },
    };
  } catch (error) {
    await remove();
    throw error;
  }
}

/**
 * `npm pack` arguments. Source trees keep their lifecycle scripts. Installed
 * packages are staged without pack hooks first: npm 10 does not suppress
 * prepare with --ignore-scripts alone.
 */
export function npmPackArgs(
  destination: string,
  { ignoreScripts }: { ignoreScripts: boolean }
): string[] {
  return [
    'pack',
    '--silent',
    ...(ignoreScripts ? ['--ignore-scripts'] : []),
    '--pack-destination',
    destination,
  ];
}

/**
 * The environment for MST's own npm commands. An npm command that runs MST
 * with `--dry-run` (`npm publish --dry-run` runs the tests) passes it on as
 * `npm_config_dry_run`, and `npm pack` would then exit 0 and write nothing.
 */
function npmEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (/^npm_config_dry[-_]run$/i.test(key)) delete env[key];
  return env;
}

/** `npm pack`s the package in `dir` into `destination`. `MST_NPM` names another npm CLI. */
async function npmPack(
  dir: string,
  destination: string,
  { ignoreScripts = false }: { ignoreScripts?: boolean } = {}
): Promise<void> {
  const packed = await new Promise<number>((resolve) => {
    const child = spawn(
      process.env.MST_NPM || 'npm',
      npmPackArgs(destination, { ignoreScripts }),
      { cwd: dir, env: npmEnv(), stdio: ['ignore', 'ignore', 'inherit'] }
    );
    child.on('error', () => resolve(-1));
    child.on('close', (code) => resolve(code ?? -1));
  });
  if (packed !== 0) throw new Error(`npm pack failed in ${dir}.`);
}

async function setupDocker(
  options: DockerOptions,
  log: (line: string) => void,
  plugins: ReadonlyArray<{ name: string; version: string; dir: string }>,
  client: DockerClient
): Promise<void> {
  const image =
    options.image ??
    (client === 'chatgpt' ? DEFAULT_CHATGPT_IMAGE : DEFAULT_COWORK_IMAGE);
  const source = imageDirectory(client);
  const build = await fs.mkdtemp(
    path.join(os.tmpdir(), `mst-${client}-image-`)
  );
  try {
    await fs.cp(source, build, { recursive: true });
    const packages = path.join(build, 'mst-package');
    await fs.mkdir(packages, { recursive: true });
    // The worker runs this MST, packed from where it runs: a source checkout
    // or an installed package. Installing the published version instead
    // would let the worker drift from the coordinator.
    const root = path.resolve(source, '../..');
    // Node resolves the image export to its real package location, including
    // linked checkouts. Installed Git dependencies may retain source but lack
    // build dependencies; source archives lack .git but still need a build.
    const sourceTree =
      !root.split(path.sep).includes('node_modules') &&
      existsSync(path.join(root, 'src', 'cli', 'index.ts'));
    log(`Packing MST from ${root}…`);
    if (sourceTree) {
      await npmPack(root, packages);
    } else {
      // Keep the source staging outside Docker's build context. Neither it
      // nor any local dependencies or credentials belong in the image.
      const staged = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-repack-'));
      try {
        await stageInstalledPackage(root, staged);
        await npmPack(staged, packages, { ignoreScripts: true });
      } finally {
        await fs.rm(staged, { recursive: true, force: true });
      }
    }
    // The eval's plugins, packed from where this machine has them, so a
    // private or linked package needs no registry: the image installs them
    // (and their dependencies) in MST_PLUGIN_DIR.
    const pluginPackages = path.join(build, 'plugins');
    await fs.mkdir(pluginPackages, { recursive: true });
    for (const plugin of plugins) {
      log(`Packing plugin ${plugin.name}@${plugin.version}…`);
      await npmPack(plugin.dir, pluginPackages);
    }
    for (const dockerContext of contextsOf(options)) {
      log(`Building ${image}${dockerContext ? ` on ${dockerContext}` : ''}…`);
      const result = await docker(
        dockerContext,
        [
          'build',
          '--tag',
          image,
          ...(client === 'cowork' && options.claudeDesktopVersion
            ? [
                '--build-arg',
                `CLAUDE_DESKTOP_VERSION=${options.claudeDesktopVersion}`,
              ]
            : []),
          ...(client === 'chatgpt' && options.chatgptVersion
            ? ['--build-arg', `CHATGPT_VERSION=${options.chatgptVersion}`]
            : []),
          build,
        ],
        { echo: true }
      );
      // The build's last lines say why (a failed step, or the daemon
      // connection dropping): a detached run or a plugin deciding whether to
      // retry sees only this error, not the echoed output.
      if (result.code !== 0) {
        const cause = (result.stderr || result.stdout)
          .trim()
          .split('\n')
          .slice(-3)
          .join(' ');
        throw new Error(
          `Building ${image}${dockerContext ? ` on ${dockerContext}` : ''} failed${cause ? `: ${cause}` : '.'}`
        );
      }
    }
    log(`Built ${image}. Run with --runner docker.`);
  } finally {
    await fs.rm(build, { recursive: true, force: true });
  }
}

/**
 * A Docker runner with optional in-process desktop runtime preparation.
 * Grade and headless shards never invoke runtime hooks or deliver inference.
 */
export function createDockerRunner(
  runtime: DockerRunnerOptions = {}
): RunnerDefinition {
  return {
    schema: DockerOptionsSchema,
    os: 'linux',
    description:
      "Run shards in containers from MST's Linux Claude Desktop image (one Claude Desktop container per Docker context at a time, grade containers as many as fit) or, for a ChatGPT or Codex app eval, its Linux ChatGPT image.",
    async open(options, context) {
      return openDocker(options as DockerOptions, context, runtime);
    },
    async setup(options, { log, plugins = [], client }) {
      await setupDocker(
        options as DockerOptions,
        log,
        plugins,
        dockerClient(client)
      );
    },
  };
}

/** The default runner keeps its existing immediate desktop startup. */
export const dockerRunner: RunnerDefinition = createDockerRunner();
