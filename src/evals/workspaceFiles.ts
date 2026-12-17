/**
 * The files an agent created or changed in its working folder during one
 * trial, and its client's native session log, kept with the trial's client
 * artifacts so judges read them (evaluation-framework.md, "Client
 * artifacts"). It's how ACE keeps a ChatGPT Work turn's files: before the
 * prompt is sent, MST hashes every file in the folder; after the turn, it
 * copies each file that's new or whose hash changed to `outputs/`, at its
 * path in the folder. `outputs.json` lists them, and says when the folder's files are
 * unknown (`"enumeration": "unavailable"`, with a `reason`): MST had no
 * folder or no baseline of it, or the folder or its changes are over the
 * limits. Then no file is kept, so no one takes a folder MST couldn't read
 * for one the agent left empty.
 *
 * The agent owns the folder, so MST trusts none of it. It never follows a
 * symbolic link, reads only regular files, opens each without following a
 * link at its name, and leaves out hidden names and everything under them
 * (`.git/`, say), as the artifact copy does (trialArtifacts.ts). Each copy,
 * and the native log, has the trial's known credentials replaced, as the
 * transcript does. A file the agent changes while MST reads it is kept as
 * MST read it.
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  rename,
  rm,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ARTIFACT_LIMITS } from './allArtifacts.js';
import { redactClientSecretBytes } from './clientSecrets.js';
import type { ClientArtifacts } from './evalFrameworkTypes.js';
import type { ArtifactLimits, KeptRolloutTrace } from './rolloutTraceCopy.js';

/** Where the trial's artifacts keep the files the agent created or changed. */
const WORKSPACE_OUTPUTS_DIR = 'outputs';
/** Their list, and whether the folder's files are known. */
const WORKSPACE_MANIFEST = 'outputs.json';
/** The client's native session log, as the client wrote it for the trial. */
const NATIVE_SESSION_FILE = 'native-session.jsonl';

export const WORKSPACE_LIMITS = {
  /** Files a baseline hashes, as ACE limits it. */
  snapshotFiles: 2000,
  /** Directories a baseline walks. */
  snapshotDirectories: 1024,
  /**
   * Directories below the folder. The files are kept under `outputs/`, one
   * directory deeper than in the folder, and the artifact copy allows
   * `ARTIFACT_LIMITS.depth` (trialArtifacts.ts).
   */
  depth: ARTIFACT_LIMITS.depth - 1,
  /** Files kept: the judge sandbox's limit. */
  files: 1024,
  /** Bytes in one file kept, and in the native log. */
  fileBytes: ARTIFACT_LIMITS.fileBytes,
  /** Bytes kept in all, the native log included: the judge sandbox's limit. */
  totalBytes: 32 * 1024 * 1024,
} as const;

export type WorkspaceLimits = {
  readonly [K in keyof typeof WORKSPACE_LIMITS]: number;
};

/**
 * A folder's files before the prompt was sent, by their path in it (with
 * `/`), each with its SHA-256; or why MST has no such list.
 */
export type WorkspaceBaseline =
  | { readonly root: string; readonly files: ReadonlyMap<string, string> }
  | { readonly unavailable: string };

/** One file in `outputs.json`, as kept (after credentials were replaced). */
interface WorkspaceFile {
  readonly path: string;
  readonly change: 'added' | 'modified';
  readonly bytes: number;
  readonly sha256: string;
}

/** `outputs.json`. */
interface WorkspaceManifest {
  readonly enumeration: 'workspace_snapshot' | 'unavailable';
  readonly reason?: string;
  readonly files: readonly WorkspaceFile[];
}

/** What {@link keepTrialFiles} kept, and its `telemetry.workspaceFiles`. */
export interface KeptTrialFiles {
  /** A directory of the trial's alone (`temporary`). */
  readonly artifacts: ClientArtifacts;
  readonly manifest: WorkspaceManifest;
  /** Bytes and entries in `artifacts.dir`, as the artifact copy counts them. */
  readonly used: { readonly bytes: number; readonly entries: number };
  readonly telemetry: {
    readonly enumeration: WorkspaceManifest['enumeration'];
    readonly files: number;
    readonly bytes: number;
    readonly reason?: string;
    readonly nativeSession:
      | { readonly bytes: number }
      | { readonly notKept: string };
  };
}

class Unavailable extends Error {}

const digest = (data: Buffer) =>
  createHash('sha256').update(data).digest('hex');

/** `file`'s handle, if it's a regular file whose name isn't a link. */
async function openFile(file: string): Promise<FileHandle | undefined> {
  // Non-blocking, so a FIFO put where a file was can't stall the open.
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  ).catch(() => undefined);
  if (!handle || (await handle.stat()).isFile()) return handle;
  await handle.close();
  return undefined;
}

async function hashFile(file: string): Promise<string | undefined> {
  const handle = await openFile(file);
  if (!handle) return undefined;
  try {
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false }))
      hash.update(chunk as Buffer);
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

/** `file`'s bytes, up to `max`; fails over it, naming it `name`. */
async function readFile(
  file: string,
  name: string,
  max: number
): Promise<Buffer | undefined> {
  const handle = await openFile(file);
  if (!handle) return undefined;
  try {
    const size = (await handle.stat()).size;
    if (size > max) throw new Unavailable(`${name} is over ${max} bytes`);
    const data = Buffer.alloc(size);
    const { bytesRead } = await handle.read(data, 0, size, 0);
    return data.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function listFiles(
  root: string,
  limits: WorkspaceLimits
): Promise<string[]> {
  const files: string[] = [];
  let directories = 0;
  async function walk(dir: string, prefix: string, depth: number) {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (depth >= limits.depth)
          throw new Unavailable(
            `the folder is more than ${limits.depth} directories deep`
          );
        if (++directories > limits.snapshotDirectories)
          throw new Unavailable(
            `the folder has more than ${limits.snapshotDirectories} directories`
          );
        await walk(path.join(dir, entry.name), relative, depth + 1);
      } else if (entry.isFile()) {
        if (files.length >= limits.snapshotFiles)
          throw new Unavailable(
            `the folder has more than ${limits.snapshotFiles} files`
          );
        files.push(relative);
      }
    }
  }
  await walk(root, '', 0);
  return files;
}

const codeOf = (error: unknown) =>
  error instanceof Error && 'code' in error ? String(error.code) : 'error';

const unavailableReason = (error: unknown) =>
  error instanceof Unavailable
    ? error.message
    : `MST couldn't read the folder (${codeOf(error)})`;

/**
 * The files in `root` and their hashes, before the trial's prompt is sent.
 * Never fails: a folder MST can't list, or one over the limits, is
 * `unavailable`, and the trial keeps no files.
 */
export async function snapshotWorkspace(
  root: string | undefined,
  limits: WorkspaceLimits = WORKSPACE_LIMITS
): Promise<WorkspaceBaseline> {
  if (root === undefined)
    return { unavailable: 'the client reported no working folder' };
  try {
    const files = new Map<string, string>();
    for (const relative of await listFiles(root, limits)) {
      const sha256 = await hashFile(path.join(root, relative));
      if (sha256 !== undefined) files.set(relative, sha256);
    }
    return { root, files };
  } catch (error) {
    return { unavailable: unavailableReason(error) };
  }
}

/** The files new or changed since `baseline`, as kept, by their path. */
async function changedFiles(
  baseline: { root: string; files: ReadonlyMap<string, string> },
  secrets: readonly string[],
  limits: WorkspaceLimits,
  budget: number
): Promise<Array<WorkspaceFile & { content: Buffer }>> {
  const kept: Array<WorkspaceFile & { content: Buffer }> = [];
  let total = 0;
  for (const relative of await listFiles(baseline.root, limits)) {
    const before = baseline.files.get(relative);
    const file = path.join(baseline.root, relative);
    if (before !== undefined && (await hashFile(file)) === before) continue;
    const read = await readFile(file, relative, limits.fileBytes);
    if (!read || (before !== undefined && digest(read) === before)) continue;
    if (kept.length >= limits.files)
      throw new Unavailable(
        `the agent created or changed more than ${limits.files} files`
      );
    const content = redactClientSecretBytes(read, secrets);
    // A credential's replacement can be longer than the credential.
    if (content.length > limits.fileBytes)
      throw new Unavailable(
        `${relative} is over ${limits.fileBytes} bytes once credentials are replaced`
      );
    total += content.length;
    if (total > budget)
      throw new Unavailable(
        `the files the agent created or changed are over ${budget} bytes`
      );
    kept.push({
      path: relative,
      change: before === undefined ? 'added' : 'modified',
      bytes: content.length,
      sha256: digest(content),
      content,
    });
  }
  return kept;
}

/**
 * Keep the trial's files, in a directory of its own: what the agent created
 * or changed since `baseline` under `outputs/`, their list in
 * `outputs.json`, and `nativeSession` (the client's native log of the
 * trial) as `native-session.jsonl`. Over a limit, the native log isn't kept
 * (`telemetry.nativeSession.notKept` says why) and the files are
 * `unavailable`; neither fails the trial. Call it after the turn, before
 * the folder is removed.
 */
export async function keepTrialFiles(options: {
  readonly baseline: WorkspaceBaseline;
  readonly nativeSession?: Buffer | string;
  readonly secrets?: readonly string[];
  readonly limits?: WorkspaceLimits;
}): Promise<KeptTrialFiles> {
  const limits = options.limits ?? WORKSPACE_LIMITS;
  const secrets = options.secrets ?? [];
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mst-trial-files-'));
  try {
    let native: Buffer | undefined;
    let nativeSession: KeptTrialFiles['telemetry']['nativeSession'] = {
      notKept: 'The client reported no native session log for the trial.',
    };
    if (options.nativeSession !== undefined) {
      const raw = Buffer.from(options.nativeSession);
      const redacted = redactClientSecretBytes(raw, secrets);
      if (redacted.length > Math.min(limits.fileBytes, limits.totalBytes))
        nativeSession = {
          notKept: `The native session log is over ${Math.min(limits.fileBytes, limits.totalBytes)} bytes.`,
        };
      else {
        native = redacted;
        nativeSession = { bytes: redacted.length };
      }
    }
    let manifest: WorkspaceManifest;
    let files: Array<WorkspaceFile & { content: Buffer }> = [];
    if ('unavailable' in options.baseline)
      manifest = {
        enumeration: 'unavailable',
        reason: options.baseline.unavailable,
        files: [],
      };
    else {
      try {
        files = await changedFiles(
          options.baseline,
          secrets,
          limits,
          limits.totalBytes - (native?.length ?? 0)
        );
        manifest = {
          enumeration: 'workspace_snapshot',
          files: files.map(({ content: _, ...file }) => file),
        };
      } catch (error) {
        files = [];
        manifest = {
          enumeration: 'unavailable',
          reason: unavailableReason(error),
          files: [],
        };
      }
    }
    let bytes = 0;
    let entries = 0;
    const made = new Set<string>();
    for (const file of files) {
      const target = path.join(
        dir,
        WORKSPACE_OUTPUTS_DIR,
        ...file.path.split('/')
      );
      // Each directory on the way, `outputs/` included, is an entry.
      for (
        let parent = path.dirname(target);
        parent.length > dir.length && !made.has(parent);
        parent = path.dirname(parent)
      ) {
        made.add(parent);
        entries++;
      }
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, file.content, { mode: 0o600 });
      bytes += file.content.length;
      entries++;
    }
    if (native) {
      await writeFile(path.join(dir, NATIVE_SESSION_FILE), native, {
        mode: 0o600,
      });
      bytes += native.length;
      entries++;
    }
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    await writeFile(path.join(dir, WORKSPACE_MANIFEST), manifestText, {
      mode: 0o600,
    });
    bytes += Buffer.byteLength(manifestText);
    entries++;
    return {
      artifacts: {
        dir,
        include: [
          WORKSPACE_MANIFEST,
          ...(files.length ? [WORKSPACE_OUTPUTS_DIR] : []),
          ...(native ? [NATIVE_SESSION_FILE] : []),
        ],
        temporary: true,
      },
      manifest,
      used: { bytes, entries },
      telemetry: {
        enumeration: manifest.enumeration,
        files: manifest.files.length,
        bytes: manifest.files.reduce((sum, file) => sum + file.bytes, 0),
        ...(manifest.reason ? { reason: manifest.reason } : {}),
        nativeSession,
      },
    };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

/** The artifact limits left for a rollout trace kept beside `kept`. */
export function limitsBeside(kept: KeptTrialFiles): ArtifactLimits {
  return {
    ...ARTIFACT_LIMITS,
    totalBytes: Math.max(0, ARTIFACT_LIMITS.totalBytes - kept.used.bytes),
    // The trace's own directory is one more.
    entries: Math.max(0, ARTIFACT_LIMITS.entries - kept.used.entries - 1),
  };
}

/**
 * One set of client artifacts: `kept`'s, with what `other` (another
 * temporary directory, such as a rollout trace's copy) includes moved into
 * it. `other`'s directory is removed.
 */
export async function withArtifacts(
  kept: ClientArtifacts,
  other: ClientArtifacts | undefined
): Promise<ClientArtifacts> {
  if (!other) return kept;
  try {
    for (const entry of other.include) {
      const from = path.join(other.dir, entry);
      const to = path.join(kept.dir, entry);
      await mkdir(path.dirname(to), { recursive: true });
      // Both are under the OS's temporary directory, so on one file system.
      await rename(from, to);
    }
  } finally {
    await rm(other.dir, { recursive: true, force: true });
  }
  return {
    ...kept,
    include: [...new Set([...kept.include, ...other.include])],
  };
}

/** What a trial keeps of its files and its rollout trace. */
interface KeptTrialEvidence {
  /** Absent when MST kept nothing (a full disk, say). */
  readonly artifacts?: ClientArtifacts;
  readonly workspaceFiles: KeptTrialFiles['telemetry'];
  readonly rolloutTrace?: KeptRolloutTrace['telemetry'];
}

/** `telemetry.workspaceFiles` when MST couldn't keep the files at all. */
function filesNotKept(error: unknown): KeptTrialFiles['telemetry'] {
  const reason = `MST couldn't keep the trial's files (${codeOf(error)})`;
  return {
    enumeration: 'unavailable',
    files: 0,
    bytes: 0,
    reason,
    nativeSession: { notKept: `${reason}.` },
  };
}

/**
 * The trial's files ({@link keepTrialFiles}) and, in the same directory,
 * what `keepTrace` keeps of its rollout trace in the limits they leave.
 * Never fails, so a finished turn keeps its transcript and result: when MST
 * can't keep the files (a full disk, say), `workspaceFiles` is
 * `unavailable` with why, and the trace, if kept, is the trial's only
 * artifacts; when it can't put the two together, neither is kept and both
 * telemetries say why.
 */
export async function keepTrialEvidence(
  options: Parameters<typeof keepTrialFiles>[0] & {
    readonly keepTrace?: (
      limits: ArtifactLimits
    ) => Promise<KeptRolloutTrace | undefined>;
  }
): Promise<KeptTrialEvidence> {
  const { keepTrace, ...keep } = options;
  let files: KeptTrialFiles;
  try {
    files = await keepTrialFiles(keep);
  } catch (error) {
    const trace = await keepTrace?.(ARTIFACT_LIMITS);
    return {
      ...(trace?.artifacts ? { artifacts: trace.artifacts } : {}),
      workspaceFiles: filesNotKept(error),
      ...(trace ? { rolloutTrace: trace.telemetry } : {}),
    };
  }
  const trace = await keepTrace?.(limitsBeside(files));
  try {
    return {
      artifacts: await withArtifacts(files.artifacts, trace?.artifacts),
      workspaceFiles: files.telemetry,
      ...(trace ? { rolloutTrace: trace.telemetry } : {}),
    };
  } catch (error) {
    await rm(files.artifacts.dir, { recursive: true, force: true });
    const workspaceFiles = filesNotKept(error);
    return {
      workspaceFiles,
      ...(trace
        ? {
            rolloutTrace: {
              ...(trace.telemetry.bundles !== undefined
                ? { bundles: trace.telemetry.bundles }
                : {}),
              notKept: `${workspaceFiles.reason}.`,
            },
          }
        : {}),
    };
  }
}
