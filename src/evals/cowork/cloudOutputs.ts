/**
 * The files a first-party (claude.ai) Cowork task wrote. They stay in the
 * task's cloud VM, so MST reads each one claude.ai serves and saves it as
 * `outputs/` in the session folder, where a local session keeps its own, for
 * the trial's artifacts and its judges.
 *
 * claude.ai lists no session's files, so the paths come from the task: the
 * files it sent the user (`SendUserFile`), the ones its tools wrote, and any
 * other output path its events name. A file claude.ai refuses to serve is
 * rebuilt from the task's Write and Edit results when they hold its text.
 *
 * What the task delivered outside the folder goes in `outputs/` too, as ACE
 * exports it: files it sent from elsewhere in its sandbox under their file
 * name, published Artifacts under `claude-artifacts/<url id>/`, Claude Docs
 * docs it created as `claude-docs/<url id>/<title>.html`, and the widgets it
 * drew as `claude-widgets/<title>.html`.
 */
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import type { CloudSessionEvent } from './claudeAi.js';
import {
  CLAUDE_ARTIFACT_URL,
  CLAUDE_DOCS_DIR,
  INLINE_WIDGETS_DIR,
  MalformedMarkupError,
  PUBLISHED_ARTIFACTS_DIR,
  claudeDocPage,
  cloudCreatedDocs,
  cloudPublishedArtifacts,
  cloudRebuiltFiles,
  cloudSentFiles,
  cloudShownWidgets,
  collidesWith,
  inlineWidgetPage,
  isSafeRelativePath,
  safeFileStem,
  type CloudArtifactRead,
  type CloudDocRead,
} from './cloudDeliverables.js';
import { describeError } from '../../utils/describeError.js';

/** The cloud folder Cowork keeps a task's output files in. */
const CLOUD_OUTPUTS_ROOT = '/mnt/user-data/outputs/';
/** Largest file MST saves; its base64 copy fits one cloud-control frame. */
export const MAX_CLOUD_OUTPUT_BYTES = 10 * 1024 * 1024;
/** Most files MST reads per task. */
const MAX_CLOUD_OUTPUT_FILES = 50;
/** Most bytes MST saves per task. */
const MAX_CLOUD_OUTPUT_TOTAL_BYTES = 100 * 1024 * 1024;
/** Most files MST saves per task, deliverables included. */
const MAX_CLOUD_SAVED_FILES = 200;
/** Waits before each retry of a read that failed transiently. */
let retryDelaysMs: readonly number[] = [1_000, 3_000];

/** Test seam: retry waits, so tests need not sleep through real backoff. */
export function setCloudOutputRetryDelaysForTests(
  delays: readonly number[]
): () => void {
  const previous = retryDelaysMs;
  retryDelaysMs = delays;
  return () => {
    retryDelaysMs = previous;
  };
}

/** What claude.ai answered for one output path. */
export type CloudFileRead =
  | { status: 'saved'; content: string }
  | { status: 'missing' | 'not_a_file' | 'too_large' };

/**
 * Where the task named a path: a file it sent the user, a file one of its
 * tools wrote, or a path its events mention elsewhere.
 */
export type CloudOutputSource = 'sent' | 'written' | 'mentioned';

/**
 * One output path in `outputs.json`. `rebuilt` is a file claude.ai refused
 * (`refused`), saved from the task's Write and Edit results instead.
 */
export interface CloudOutputRecord {
  path: string;
  source: CloudOutputSource;
  status:
    | 'saved'
    | 'rebuilt'
    | 'missing'
    | 'not_a_file'
    | 'too_large'
    | 'error';
  bytes?: number;
  refused?: 'too_large' | 'error';
  error?: string;
}

/**
 * One deliverable in `outputs.json`: a file sent from outside the outputs
 * folder, a published Artifact, a created doc or a drawn widget. `files` are
 * the names it was saved under in `outputs/`.
 */
interface CloudDeliverableRecord {
  kind: 'sent' | 'artifact' | 'doc' | 'widget';
  status: 'saved' | 'error';
  path?: string;
  url?: string;
  artifactId?: string;
  title?: string;
  publishedVersion?: string;
  servedVersion?: string;
  sessionRevision?: number;
  servedRevision?: number;
  files?: string[];
  error?: string;
}

/** Reads claude.ai serves for deliverables outside the task's sandbox. */
export interface CloudDeliverableReaders {
  /** The cloud session the task ran in, which an Artifact must name. */
  sessionId: string;
  artifact?(ref: {
    url: string;
    artifactId: string;
  }): Promise<CloudArtifactRead>;
  doc?(ref: { url: string; artifactId: string }): Promise<CloudDocRead>;
}

/** Tools whose input names a file they wrote. */
const WRITING_TOOLS: Readonly<Record<string, readonly string[]>> = {
  Write: ['file_path'],
  Edit: ['file_path'],
  MultiEdit: ['file_path'],
  NotebookEdit: ['notebook_path'],
};

/**
 * The output file a path names, relative to the outputs folder, or undefined
 * when it names none (a folder, a path outside it, or one that climbs out).
 */
export function cloudOutputName(path: string): string | undefined {
  if (!path.startsWith(CLOUD_OUTPUTS_ROOT) || path.length > 512) return;
  const name = path.slice(CLOUD_OUTPUTS_ROOT.length);
  // eslint-disable-next-line no-control-regex
  if (!name || name.endsWith('/') || /[\u0000-\u001f\\]/.test(name)) return;
  const parts = name.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..'))
    return;
  return posix.normalize(name) === name ? name : undefined;
}

function toolUses(
  events: readonly CloudSessionEvent[]
): { name: string; input: Record<string, unknown> }[] {
  return events.flatMap(({ payload }) => {
    const message = payload?.type === 'assistant' ? payload.message : null;
    const content =
      message && typeof message === 'object'
        ? (message as { content?: unknown }).content
        : undefined;
    if (!Array.isArray(content)) return [];
    return content.flatMap((block: unknown) => {
      const use = block as { type?: unknown; name?: unknown; input?: unknown };
      return use?.type === 'tool_use' &&
        typeof use.name === 'string' &&
        use.input &&
        typeof use.input === 'object'
        ? [{ name: use.name, input: use.input as Record<string, unknown> }]
        : [];
    });
  });
}

/**
 * An output path named in free text (a command, a tool result, the answer)
 * runs to its extension: `…/outputs/Q3 report.docx` in
 * `"…/outputs/Q3 report.docx → file_uuid: …"`. Each extension boundary is a
 * candidate (up to three), so `notes.v2.md` is found too. A span ends where
 * the next output path starts.
 */
const MENTION =
  /\/mnt\/user-data\/outputs\/(?:(?!\/mnt\/user-data\/outputs\/)[^"'`\\\n\r\t<>|*?]){1,240}/g;
const EXTENSION_END = /\.[A-Za-z0-9]{1,8}(?![A-Za-z0-9])/g;

function mentionedPaths(text: string): string[] {
  const paths: string[] = [];
  for (const [span] of text.matchAll(MENTION))
    for (const end of [...span.matchAll(EXTENSION_END)].slice(0, 3))
      paths.push(span.slice(0, end.index + end[0].length));
  return paths;
}

/**
 * The output paths a task names, in the order it named them: the files it
 * sent the user, then the files its tools wrote, then the ones its events
 * mention elsewhere.
 */
export function cloudOutputPaths(
  events: readonly CloudSessionEvent[]
): { path: string; source: CloudOutputSource }[] {
  const found = new Map<string, CloudOutputSource>();
  const add = (path: unknown, source: CloudOutputSource) => {
    if (
      typeof path === 'string' &&
      !found.has(path) &&
      cloudOutputName(path) !== undefined
    )
      found.set(path, source);
  };
  const uses = toolUses(events);
  for (const { name, input } of uses)
    if (name === 'SendUserFile' && Array.isArray(input.files))
      for (const file of input.files) add(file, 'sent');
  for (const { name, input } of uses)
    for (const key of WRITING_TOOLS[name] ?? []) add(input[key], 'written');
  for (const { payload } of events)
    if (payload)
      for (const path of mentionedPaths(JSON.stringify(payload)))
        add(path, 'mentioned');
  return [...found].map(([path, source]) => ({ path, source }));
}

/** True once the task's last turn ended: a result after its last reply. */
export function cloudTaskFinished(
  events: readonly CloudSessionEvent[]
): boolean {
  const types = events.map(({ payload }) => payload?.type);
  return types.lastIndexOf('result') > types.lastIndexOf('assistant');
}

async function readWithRetries(
  read: (path: string) => Promise<CloudFileRead>,
  path: string
): Promise<CloudFileRead | { status: 'error'; error: string }> {
  let error: unknown;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    if (attempt > 0)
      await new Promise((resolve) =>
        setTimeout(resolve, retryDelaysMs[attempt - 1])
      );
    try {
      return await read(path);
    } catch (caught) {
      error = caught;
    }
  }
  return { status: 'error', error: describeError(error).slice(0, 500) };
}

/** The files saved so far, in a staging folder that becomes `outputs/`. */
class Staging {
  readonly names: string[] = [];
  #contents = new Map<string, Buffer>();
  #total = 0;

  constructor(readonly dir: string) {}

  /** Why `bytes` more in `count` files can't be saved, or undefined. */
  refusal(bytes: number, count = 1): string | undefined {
    if (this.names.length + count > MAX_CLOUD_SAVED_FILES)
      return `MST saves at most ${MAX_CLOUD_SAVED_FILES} files per task.`;
    if (this.#total + bytes > MAX_CLOUD_OUTPUT_TOTAL_BYTES)
      return `MST saves at most ${MAX_CLOUD_OUTPUT_TOTAL_BYTES / 1024 / 1024} MiB of output files per task.`;
    return;
  }

  /** The saved name `name` matches case-insensitively, if any. */
  taken(name: string): string | undefined {
    const folded = name.toLowerCase();
    return this.names.find((saved) => saved.toLowerCase() === folded);
  }

  contentOf(name: string): Buffer | undefined {
    return this.#contents.get(name);
  }

  /**
   * Saves `files` together, or none of them: why they could not be written,
   * or undefined. Callers check first that no name is already saved.
   */
  async add(
    ...files: { name: string; bytes: Buffer }[]
  ): Promise<string | undefined> {
    const written: string[] = [];
    try {
      for (const { name, bytes } of files) {
        const target = join(this.dir, name);
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        written.push(target);
        await writeFile(target, bytes, { mode: 0o600 });
      }
    } catch (error) {
      for (const target of written)
        await rm(target, { force: true }).catch(() => undefined);
      return `MST could not write it: ${describeError(error).slice(0, 500)}`;
    }
    for (const { name, bytes } of files) {
      this.names.push(name);
      this.#contents.set(name, bytes);
      this.#total += bytes.length;
    }
    return;
  }
}

/**
 * Saves the task's output files as `outputs/` in `sessionDir`, replacing any
 * earlier copy, and records them in `outputs.json`. A path claude.ai can't
 * serve is recorded, not fatal: the answer is still the trial's evidence. A
 * mention that names no file is left out; it was a guess from free text.
 *
 * Only a refused file (too large, or a read that kept failing) is rebuilt
 * from Write and Edit results: a path claude.ai says is absent or a folder
 * is no file of the task's. Artifacts and docs are read only with `readers`.
 */
export async function saveCloudOutputs(
  sessionDir: string,
  events: readonly CloudSessionEvent[],
  read: (path: string) => Promise<CloudFileRead>,
  readers?: CloudDeliverableReaders
): Promise<CloudOutputRecord[]> {
  const paths = cloudOutputPaths(events);
  const rebuilt = cloudRebuiltFiles(events);
  const records: CloudOutputRecord[] = [];
  const staging = new Staging(join(sessionDir, 'outputs.partial'));
  await rm(staging.dir, { recursive: true, force: true });
  for (const [index, { path, source }] of paths.entries()) {
    if (index >= MAX_CLOUD_OUTPUT_FILES) {
      records.push({
        path,
        source,
        status: 'error',
        error: `MST reads at most ${MAX_CLOUD_OUTPUT_FILES} output files per task.`,
      });
      continue;
    }
    const result = await readWithRetries(read, path);
    const text =
      result.status === 'too_large' || result.status === 'error'
        ? rebuilt.get(path)
        : undefined;
    if (typeof text === 'string') {
      const bytes = Buffer.from(text);
      const refusal =
        bytes.length > MAX_CLOUD_OUTPUT_BYTES
          ? `MST saves files of at most ${MAX_CLOUD_OUTPUT_BYTES} bytes.`
          : staging.refusal(bytes.length);
      const failure = refusal
        ? undefined
        : await staging.add({ name: cloudOutputName(path)!, bytes });
      if (refusal) records.push({ path, source, ...result });
      else if (failure)
        records.push({
          path,
          source,
          status: 'error',
          bytes: bytes.length,
          error: failure,
        });
      else {
        records.push({
          path,
          source,
          status: 'rebuilt',
          bytes: bytes.length,
          refused: result.status as 'too_large' | 'error',
          ...('error' in result ? { error: result.error } : {}),
        });
      }
      continue;
    }
    if (result.status !== 'saved') {
      if (
        source !== 'mentioned' ||
        (result.status !== 'missing' && result.status !== 'not_a_file')
      )
        records.push({ path, source, ...result });
      continue;
    }
    const bytes = Buffer.from(result.content, 'base64');
    if (bytes.length > MAX_CLOUD_OUTPUT_BYTES) {
      records.push({ path, source, status: 'too_large', bytes: bytes.length });
      continue;
    }
    const refusal =
      staging.refusal(bytes.length) ??
      (await staging.add({ name: cloudOutputName(path)!, bytes }));
    if (refusal) {
      records.push({
        path,
        source,
        status: 'error',
        bytes: bytes.length,
        error: refusal,
      });
      continue;
    }
    records.push({ path, source, status: 'saved', bytes: bytes.length });
  }
  const deliverables = [
    ...(await saveSentFiles(staging, events)),
    ...(await saveFrames(staging, events, readers)),
    ...(await saveWidgets(staging, events)),
  ];
  const outputs = join(sessionDir, 'outputs');
  await rm(outputs, { recursive: true, force: true });
  if (staging.names.length) await rename(staging.dir, outputs);
  else await rm(staging.dir, { recursive: true, force: true });
  const manifest = join(sessionDir, 'outputs.json');
  await writeFile(
    `${manifest}.tmp`,
    `${JSON.stringify(
      {
        root: CLOUD_OUTPUTS_ROOT,
        files: records,
        ...(deliverables.length ? { deliverables } : {}),
      },
      null,
      2
    )}\n`,
    { mode: 0o600 }
  );
  await rename(`${manifest}.tmp`, manifest);
  return records;
}

/** The deliverables folders, which no sent file may be named. */
const DELIVERABLE_DIRS = [
  PUBLISHED_ARTIFACTS_DIR,
  CLAUDE_DOCS_DIR,
  INLINE_WIDGETS_DIR,
];

/**
 * Saves each file sent from outside the outputs folder under its file name,
 * from its Write and Edit results. claude.ai serves no file outside the
 * folder, so the text must match the size SendUserFile reported.
 */
async function saveSentFiles(
  staging: Staging,
  events: readonly CloudSessionEvent[]
): Promise<CloudDeliverableRecord[]> {
  const records: CloudDeliverableRecord[] = [];
  for (const file of cloudSentFiles(
    events,
    (path) => cloudOutputName(path) !== undefined
  )) {
    const name = posix.basename(file.path);
    const content =
      file.text === undefined ? undefined : Buffer.from(file.text);
    const folders = new Set(
      [
        ...DELIVERABLE_DIRS,
        ...staging.names.flatMap((saved) =>
          saved.includes('/') ? [saved.slice(0, saved.indexOf('/'))] : []
        ),
      ].map((folder) => folder.toLowerCase())
    );
    const taken = staging.taken(name);
    let error: string | undefined;
    if (!isSafeRelativePath(name)) error = 'Its file name is unsafe.';
    else if (folders.has(name.toLowerCase()))
      error = 'A saved folder has its name.';
    else if (content === undefined)
      error = 'Its content is not in the Write/Edit results.';
    else if (file.size === undefined)
      error =
        'SendUserFile reported no size to check its Write/Edit results against.';
    else if (content.length !== file.size)
      error = `Its Write/Edit results rebuild ${content.length} bytes, not the ${file.size} sent.`;
    else if (taken !== undefined) {
      if (!staging.contentOf(taken)?.equals(content))
        error = `${taken} is already saved.`;
    } else error = staging.refusal(content.length);
    if (!error && taken === undefined)
      error = await staging.add({ name, bytes: content! });
    records.push({
      kind: 'sent',
      path: file.path,
      ...(error
        ? { status: 'error', error }
        : { status: 'saved', files: [taken ?? name] }),
    });
  }
  return records;
}

/** Why a read Artifact can't be saved as the task's, or undefined. */
function artifactProblem(
  sessionId: string,
  result: CloudArtifactRead
): string | undefined {
  if (result.status !== 'ok') return result.reason;
  if (!result.coworkSessions.includes(sessionId))
    return "claude.ai does not list this session among the Artifact's Cowork editors.";
  if (!result.files.length) return 'The Artifact serves no files.';
  for (const file of result.files) {
    if (!isSafeRelativePath(file.path))
      return `The Artifact serves an unsafe path: ${file.path}`;
    if (typeof file.content !== 'string')
      return `The Artifact's ${file.path} was not readable (${file.reason ?? 'no content'}).`;
  }
  return;
}

async function readSafely<T extends { status: string }>(
  read: () => Promise<T>
): Promise<T | { status: 'error'; reason: string }> {
  try {
    return await read();
  } catch (error) {
    return { status: 'error', reason: describeError(error).slice(0, 500) };
  }
}

/**
 * Saves the task's published Artifacts and the Claude Docs docs it created.
 * A doc is also an owned Artifact; it is saved once, as a page.
 */
async function saveFrames(
  staging: Staging,
  events: readonly CloudSessionEvent[],
  readers: CloudDeliverableReaders | undefined
): Promise<CloudDeliverableRecord[]> {
  const records: CloudDeliverableRecord[] = [];
  const docs = cloudCreatedDocs(events);
  const docIds = new Set(docs.map(({ artifactId }) => artifactId));
  const artifacts = cloudPublishedArtifacts(events).filter(
    ({ artifactId }) => !docIds.has(artifactId)
  );
  if (readers?.artifact)
    for (const artifact of artifacts) {
      const { url, artifactId } = artifact;
      const result = await readSafely(() =>
        readers.artifact!({ url, artifactId })
      );
      const record: CloudDeliverableRecord = {
        kind: 'artifact',
        status: 'error',
        ...artifact,
      };
      records.push(record);
      let error = artifactProblem(readers.sessionId, result);
      if (!error && result.status === 'ok') {
        const urlId = CLAUDE_ARTIFACT_URL.exec(url)![1];
        const files = result.files.map(({ path, content }) => ({
          name: `${PUBLISHED_ARTIFACTS_DIR}/${urlId}/${path}`,
          bytes: Buffer.from(content!, 'base64'),
        }));
        error = files.some(({ name }) => collidesWith(name, staging.names))
          ? 'Its served file names collide with saved outputs.'
          : files.some(({ name }, index) =>
                collidesWith(
                  name,
                  files.slice(0, index).map((file) => file.name)
                )
              )
            ? 'Its served file names collide with each other.'
            : (staging.refusal(
                files.reduce((sum, { bytes }) => sum + bytes.length, 0),
                files.length
              ) ?? (await staging.add(...files)));
        if (!error) {
          Object.assign(record, {
            status: 'saved',
            servedVersion: result.servedVersion,
            files: files.map(({ name }) => name).sort(),
          });
          continue;
        }
      }
      record.error = error;
    }
  if (readers?.doc)
    for (const doc of docs) {
      const { url, artifactId, title = '' } = doc;
      const result = await readSafely(() => readers.doc!({ url, artifactId }));
      const record: CloudDeliverableRecord = {
        kind: 'doc',
        status: 'error',
        ...doc,
      };
      records.push(record);
      const urlId = CLAUDE_ARTIFACT_URL.exec(url)![1];
      const name = `${CLAUDE_DOCS_DIR}/${urlId}/${safeFileStem(title, 'doc')}.html`;
      let error: string | undefined;
      let page: Buffer | undefined;
      if (result.status !== 'ok') error = result.reason;
      else if (
        doc.sessionRevision !== undefined &&
        result.rev < doc.sessionRevision
      )
        error = `claude.ai serves revision ${result.rev}, older than the session's revision ${doc.sessionRevision}.`;
      else if (collidesWith(name, staging.names))
        error = 'The doc file name collides with saved outputs.';
      else
        try {
          page = Buffer.from(claudeDocPage(title, result.doc));
          error =
            staging.refusal(page.length) ??
            (await staging.add({ name, bytes: page }));
        } catch (caught) {
          // Any failure is this doc's: the trial's other outputs still save.
          error =
            caught instanceof MalformedMarkupError
              ? `claude.ai served doc markup that is not well-formed: ${caught.message}`
              : `MST could not render the doc: ${describeError(caught).slice(0, 500)}`;
        }
      if (!error && page && result.status === 'ok') {
        Object.assign(record, {
          status: 'saved',
          servedRevision: result.rev,
          files: [name],
        });
      } else record.error = error;
    }
  return records;
}

/** Saves each widget the task drew as a page named after its title. */
async function saveWidgets(
  staging: Staging,
  events: readonly CloudSessionEvent[]
): Promise<CloudDeliverableRecord[]> {
  const records: CloudDeliverableRecord[] = [];
  const blocked = staging.taken(INLINE_WIDGETS_DIR) !== undefined;
  for (const { title, code } of cloudShownWidgets(events)) {
    const stem = safeFileStem(title, 'widget');
    let name = `${INLINE_WIDGETS_DIR}/${stem}.html`;
    const page = Buffer.from(inlineWidgetPage(title, code));
    let error: string | undefined;
    if (blocked) error = `A saved output is named ${INLINE_WIDGETS_DIR}.`;
    else {
      for (let copy = 2; collidesWith(name, staging.names); copy++)
        name = `${INLINE_WIDGETS_DIR}/${stem}-${copy}.html`;
      error =
        staging.refusal(page.length) ??
        (await staging.add({ name, bytes: page }));
    }
    records.push({
      kind: 'widget',
      ...(title ? { title } : {}),
      ...(error
        ? { status: 'error', error }
        : { status: 'saved', files: [name] }),
    });
  }
  return records;
}
