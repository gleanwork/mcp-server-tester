/**
 * Reads a first-party Cowork task's published Artifacts and Claude Docs docs
 * from claude.ai, in a background tab of the signed-in Chrome.
 *
 * Neither is in the task's sandbox. An Artifact page learns its served
 * version and file list from `api/frame/<id>` and serves each file in a
 * sandboxed `<id>.frame.claudeusercontent.com` frame, so MST reads every
 * served file from an isolated world in that frame. A doc's viewer serves no
 * text: the page reads the doc over claude.ai's frame sync socket, whose
 * reply carries the whole doc as markup with its revision.
 *
 * The tab is closed after each read. A read that fails reports why instead
 * of throwing, so one failed deliverable can't cost the task's others.
 */
import {
  CLAUDE_ARTIFACT_ID,
  CLAUDE_ARTIFACT_URL,
  type CloudArtifactRead,
  type CloudDocRead,
} from './cloudDeliverables.js';
import { MAX_CLOUD_OUTPUT_BYTES } from './cloudOutputs.js';
import { describeError } from '../../utils/describeError.js';

/** Most files MST reads from one Artifact. */
const MAX_ARTIFACT_FILES = 200;
/** Most of an Artifact's Cowork editors the cloud-control answer carries. */
const MAX_COWORK_EDITORS = 1000;
/**
 * Most bytes MST reads from one Artifact, and the longest doc markup: their
 * base64 fits one cloud-control frame.
 */
const MAX_FRAME_READ_BYTES = MAX_CLOUD_OUTPUT_BYTES;
/** Longest one Artifact or doc read may take. */
const CLAUDE_FRAME_READ_MS = 60_000;
/** Time a loaded doc page gets to open (or reopen) its sync socket. */
const DOC_SOCKET_GRACE_MS = 15_000;
/** Chrome closes a tab locally; a few seconds is ample before giving up. */
const CLOSE_TAB_MS = 5_000;
const POLL_MS = 250;
const FRAME_ORIGIN = /^https:\/\/[0-9a-f-]+\.frame\.claudeusercontent\.com$/;
const DOC_SYNC_URL = 'wss://claude.ai/api/frame/sync';

/** A published Artifact or doc, by its link and its artifact-service ID. */
export interface ClaudeFrameRef {
  url: string;
  artifactId: string;
}

interface DevtoolsMessage {
  id?: number;
  method?: string;
  sessionId?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message?: string };
}

/** One browser-level DevTools connection with flattened target sessions. */
class BrowserSession {
  #socket: WebSocket;
  #nextId = 0;
  #pending = new Map<
    number,
    {
      resolve(value: Record<string, unknown>): void;
      reject(error: Error): void;
    }
  >();
  #listeners = new Set<(message: DevtoolsMessage) => void>();
  #closed: Promise<never>;

  private constructor(socket: WebSocket) {
    this.#socket = socket;
    this.#closed = new Promise<never>((_, reject) => {
      socket.addEventListener('error', () =>
        reject(new Error('Chrome DevTools socket failed'))
      );
      socket.addEventListener('close', () =>
        reject(new Error('Chrome DevTools socket closed'))
      );
    });
    this.#closed.catch(() => undefined);
    socket.addEventListener('message', (event) => {
      let message: DevtoolsMessage;
      try {
        message = JSON.parse(String(event.data)) as DevtoolsMessage;
      } catch {
        return;
      }
      const waiter =
        message.id === undefined ? undefined : this.#pending.get(message.id);
      if (waiter) {
        this.#pending.delete(message.id!);
        if (message.error)
          waiter.reject(new Error(message.error.message ?? 'DevTools error'));
        else waiter.resolve(message.result ?? {});
        return;
      }
      for (const listener of this.#listeners) listener(message);
    });
  }

  static async open(port: number, deadline: number): Promise<BrowserSession> {
    let url: unknown;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.timeout(5_000),
      });
      url = ((await response.json()) as { webSocketDebuggerUrl?: unknown })
        .webSocketDebuggerUrl;
    } catch {
      throw new Error(`No Chrome is listening on DevTools port ${port}.`);
    }
    if (
      typeof url !== 'string' ||
      !/^ws:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(url)
    )
      throw new Error(
        `The Chrome on DevTools port ${port} names no local browser socket.`
      );
    const socket = new WebSocket(url);
    const session = new BrowserSession(socket);
    try {
      await withDeadline(
        Promise.race([
          new Promise<void>((resolve) =>
            socket.addEventListener('open', () => resolve(), { once: true })
          ),
          session.#closed,
        ]),
        deadline,
        'Chrome DevTools socket did not open'
      );
    } catch (error) {
      socket.close();
      throw error;
    }
    return session;
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string
  ): Promise<Record<string, unknown>> {
    const id = ++this.#nextId;
    const response = new Promise<Record<string, unknown>>((resolve, reject) =>
      this.#pending.set(id, { resolve, reject })
    );
    this.#socket.send(
      JSON.stringify({
        id,
        method,
        params,
        ...(sessionId ? { sessionId } : {}),
      })
    );
    return Promise.race([response, this.#closed]);
  }

  listen(listener: (message: DevtoolsMessage) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  close(): void {
    this.#socket.close();
  }
}

function remaining(deadline: number, what: string): number {
  const left = deadline - Date.now();
  if (left <= 0) throw new Error(`${what} timed out`);
  return left;
}

async function withDeadline<T>(
  promise: Promise<T>,
  deadline: number,
  what = 'claude.ai read'
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${what} timed out`)),
          remaining(deadline, what)
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs in an isolated world of the Artifact frame, so the Artifact's own
 * scripts can't replace `fetch`. Stops at the byte cap rather than returning
 * part of a file. Plain JavaScript: it is sent as source text.
 */
const ARTIFACT_FRAME_PROGRAM = `async ({ version, paths, maxBytes }) => {
  const files = [];
  let total = 0;
  for (const path of paths) {
    const url = new URL('/_f/' + version + '/' + path.split('/').map(encodeURIComponent).join('/'), location.origin);
    const response = await fetch(url, { credentials: 'include', cache: 'no-store' });
    if (response.status !== 200) {
      files.push({ path, reason: 'HTTP ' + response.status });
      continue;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (total + bytes.length > maxBytes) {
      files.push({ path, reason: 'the Artifact is larger than ' + maxBytes + ' bytes' });
      continue;
    }
    total += bytes.length;
    let binary = '';
    for (let index = 0; index < bytes.length; index += 0x8000)
      binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
    files.push({ path, content: btoa(binary) });
  }
  return files;
}`;

async function withBackgroundTab<T>(
  port: number,
  timeoutMs: number,
  read: (browser: BrowserSession, page: string, deadline: number) => Promise<T>
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  const browser = await BrowserSession.open(port, deadline);
  try {
    const { targetId } = await withDeadline(
      browser.send('Target.createTarget', {
        url: 'about:blank',
        background: true,
      }),
      deadline
    );
    try {
      const { sessionId } = await withDeadline(
        browser.send('Target.attachToTarget', { targetId, flatten: true }),
        deadline
      );
      return await read(browser, String(sessionId), deadline);
    } finally {
      // Best effort and bounded: a close Chrome never answers must not cost
      // the read already finished.
      await withDeadline(
        browser.send('Target.closeTarget', { targetId }),
        Date.now() + CLOSE_TAB_MS
      ).catch(() => undefined);
    }
  } finally {
    browser.close();
  }
}

function requireRef(ref: ClaudeFrameRef): void {
  if (
    !CLAUDE_ARTIFACT_URL.test(ref.url) ||
    !CLAUDE_ARTIFACT_ID.test(ref.artifactId)
  )
    throw new Error(
      'An Artifact read needs a claude.ai/artifact link and a UUID artifact ID.'
    );
}

const AUTO_ATTACH = {
  autoAttach: true,
  waitForDebuggerOnStart: false,
  flatten: true,
};

/** A published Artifact's served files, as its page shows them. */
export async function readCloudArtifact(
  port: number,
  ref: ClaudeFrameRef,
  timeoutMs = CLAUDE_FRAME_READ_MS
): Promise<CloudArtifactRead> {
  requireRef(ref);
  try {
    return await withBackgroundTab(
      port,
      timeoutMs,
      async (browser, page, deadline) => {
        const metadataRequests = new Set<unknown>();
        const frames = new Map<string, string>();
        let metadata: Record<string, unknown> | undefined;
        let metadataError: string | undefined;
        const stop = browser.listen(({ method, sessionId, params = {} }) => {
          const info = params.targetInfo as
            | { type?: unknown; targetId?: unknown }
            | undefined;
          if (
            method === 'Target.attachedToTarget' &&
            info?.type === 'iframe' &&
            typeof params.sessionId === 'string'
          ) {
            frames.set(params.sessionId, String(info.targetId));
            browser
              .send('Target.setAutoAttach', AUTO_ATTACH, params.sessionId)
              .catch(() => undefined);
          }
          if (sessionId !== page) return;
          const response = params.response as
            | { url?: unknown; status?: unknown }
            | undefined;
          if (
            method === 'Network.responseReceived' &&
            typeof response?.url === 'string' &&
            response.url.startsWith(
              `https://claude.ai/api/frame/${ref.artifactId}?`
            )
          ) {
            if (response.status === 200) metadataRequests.add(params.requestId);
            else
              metadataError = `the Artifact's metadata returned HTTP ${String(response.status)}`;
          }
          if (
            method === 'Network.loadingFinished' &&
            metadataRequests.delete(params.requestId)
          )
            browser
              .send(
                'Network.getResponseBody',
                { requestId: params.requestId },
                page
              )
              .then(({ body, base64Encoded }) => {
                const text =
                  base64Encoded === true
                    ? Buffer.from(String(body), 'base64').toString('utf8')
                    : String(body);
                const parsed: unknown = JSON.parse(text);
                if (parsed && typeof parsed === 'object')
                  metadata = parsed as Record<string, unknown>;
                else metadataError = "the Artifact's metadata is malformed";
              })
              .catch(() => {
                metadataError = "the Artifact's metadata is unreadable";
              });
        });
        try {
          await withDeadline(
            browser.send('Network.enable', {}, page),
            deadline
          );
          await withDeadline(
            browser.send('Target.setAutoAttach', AUTO_ATTACH, page),
            deadline
          );
          await withDeadline(
            browser.send('Page.navigate', { url: ref.url }, page),
            deadline
          );
          while (!metadata) {
            if (metadataError) throw new Error(metadataError);
            remaining(deadline, 'claude.ai read');
            await sleep(POLL_MS);
          }
          const { ver: version, files, title, last_edit: lastEdit } = metadata;
          const paths = Array.isArray(files)
            ? files.map((file) => (file as { path?: unknown } | null)?.path)
            : undefined;
          if (
            typeof version !== 'string' ||
            !/^[0-9A-Za-z-]+$/.test(version) ||
            !paths?.every((path): path is string => typeof path === 'string')
          )
            throw new Error("the Artifact's metadata is malformed");
          if (paths.length > MAX_ARTIFACT_FILES)
            throw new Error(
              `the Artifact serves ${paths.length} files; MST reads at most ${MAX_ARTIFACT_FILES}`
            );
          let frame: { sessionId: string; frameId: string } | undefined;
          while (!frame) {
            for (const [sessionId, frameId] of frames) {
              const href = await withDeadline(
                browser.send(
                  'Runtime.evaluate',
                  { expression: 'location.href', returnByValue: true },
                  sessionId
                ),
                deadline
              ).then(
                (result) => {
                  const value = (result.result as { value?: unknown })?.value;
                  return typeof value === 'string' ? value : '';
                },
                () => ''
              );
              const parsed = URL.canParse(href) ? new URL(href) : undefined;
              if (
                parsed &&
                FRAME_ORIGIN.test(parsed.origin) &&
                parsed.hostname.startsWith(`${ref.artifactId}.`) &&
                parsed.pathname.startsWith(`/_f/${version}/`)
              ) {
                frame = { sessionId, frameId };
                break;
              }
            }
            if (!frame) {
              remaining(deadline, 'claude.ai read');
              await sleep(POLL_MS);
            }
          }
          const world = await withDeadline(
            browser.send(
              'Page.createIsolatedWorld',
              { frameId: frame.frameId, worldName: 'mst-artifact-read' },
              frame.sessionId
            ),
            deadline
          );
          const evaluated = await withDeadline(
            browser.send(
              'Runtime.evaluate',
              {
                expression: `(${ARTIFACT_FRAME_PROGRAM})(${JSON.stringify({ version, paths, maxBytes: MAX_FRAME_READ_BYTES })})`,
                contextId: world.executionContextId,
                awaitPromise: true,
                returnByValue: true,
              },
              frame.sessionId
            ),
            deadline
          );
          const exception = evaluated.exceptionDetails as
            | { text?: string }
            | undefined;
          const value = (evaluated.result as { value?: unknown } | undefined)
            ?.value;
          if (exception || !Array.isArray(value))
            throw new Error(
              `the Artifact frame read failed: ${exception?.text ?? 'no result'}`
            );
          // claude.ai lists a Cowork session that published under `chat`
          // (Dec 2026); earlier, under `cowork`.
          const edits = (lastEdit ?? {}) as {
            cowork?: unknown;
            chat?: unknown;
          };
          const editors = [edits.cowork, edits.chat].flatMap(
            (ids): unknown[] => (Array.isArray(ids) ? (ids as unknown[]) : [])
          );
          return {
            status: 'ok',
            ...(typeof title === 'string'
              ? { title: title.slice(0, 1024) }
              : {}),
            servedVersion: version,
            // As many as the cloud-control answer carries; a session ID is
            // far shorter than 256 characters.
            coworkSessions: editors
              .filter(
                (id): id is string => typeof id === 'string' && id.length <= 256
              )
              .slice(0, MAX_COWORK_EDITORS),
            files: value as {
              path: string;
              content?: string;
              reason?: string;
            }[],
          };
        } finally {
          stop();
        }
      }
    );
  } catch (error) {
    return { status: 'error', reason: describeError(error).slice(0, 500) };
  }
}

type SyncReply = { body?: { data?: Record<string, unknown> } };

/**
 * A doc reply that only patches markup the page already has: its root names
 * the revision it starts from, or it elides blocks as a `gap`.
 */
const PARTIAL_DOC = /^<doc\b[^>]*\ssinceRev=|<gap[\s/>]/;

/**
 * The doc in one sync socket frame, when the frame is the server's complete
 * reply for this doc: the page's first frame (`phase: "first"`, Dec 2026) or
 * a command's reply. A partial reply is not the doc.
 */
function docSnapshot(
  payloadData: unknown,
  artifactId: string
): { rev: number; doc: string } | undefined {
  let frame: unknown;
  try {
    frame = JSON.parse(String(payloadData));
  } catch {
    return;
  }
  const { slug, payload } = (frame ?? {}) as {
    slug?: unknown;
    payload?: {
      phase?: unknown;
      first?: { reply?: SyncReply };
      body?: SyncReply;
    };
  };
  const data =
    payload?.phase === 'first'
      ? payload.first?.reply?.body?.data
      : payload?.body?.body?.data;
  if (
    slug !== artifactId ||
    data?.complete !== true ||
    typeof data.doc !== 'string' ||
    PARTIAL_DOC.test(data.doc) ||
    typeof data.rev !== 'number' ||
    !Number.isInteger(data.rev)
  )
    return;
  return { rev: data.rev, doc: data.doc };
}

/**
 * A Claude Docs doc's markup and revision. Fails a doc whose page can't load,
 * or that has had no open sync socket for a while after loading, instead of
 * waiting out the whole read.
 */
export async function readCloudDoc(
  port: number,
  ref: ClaudeFrameRef,
  timeoutMs = CLAUDE_FRAME_READ_MS
): Promise<CloudDocRead> {
  requireRef(ref);
  try {
    return await withBackgroundTab(
      port,
      timeoutMs,
      async (browser, page, deadline) => {
        const syncSockets = new Set<unknown>();
        const openSockets = new Set<unknown>();
        let snapshot: { rev: number; doc: string } | undefined;
        let pageError: string | undefined;
        let loaded = false;
        const stop = browser.listen(({ method, sessionId, params = {} }) => {
          if (sessionId !== page) return;
          const response = params.response as
            | { url?: unknown; status?: unknown; payloadData?: unknown }
            | undefined;
          if (
            method === 'Network.responseReceived' &&
            params.type === 'Document' &&
            response?.url === ref.url &&
            typeof response.status === 'number' &&
            response.status >= 400
          )
            pageError = `the doc page returned HTTP ${response.status}`;
          if (method === 'Page.loadEventFired') loaded = true;
          if (
            method === 'Network.webSocketCreated' &&
            typeof params.url === 'string' &&
            params.url.startsWith(DOC_SYNC_URL)
          ) {
            syncSockets.add(params.requestId);
            openSockets.add(params.requestId);
          }
          if (method === 'Network.webSocketClosed')
            openSockets.delete(params.requestId);
          if (
            method === 'Network.webSocketFrameReceived' &&
            syncSockets.has(params.requestId)
          )
            snapshot ??= docSnapshot(response?.payloadData, ref.artifactId);
        });
        try {
          await withDeadline(
            browser.send('Network.enable', {}, page),
            deadline
          );
          await withDeadline(browser.send('Page.enable', {}, page), deadline);
          const navigation = await withDeadline(
            browser.send('Page.navigate', { url: ref.url }, page),
            deadline
          );
          if (typeof navigation.errorText === 'string' && navigation.errorText)
            throw new Error(
              `the doc page did not load: ${navigation.errorText}`
            );
          let socketlessSince: number | undefined;
          while (!snapshot) {
            if (pageError) throw new Error(pageError);
            if (loaded && !openSockets.size) {
              socketlessSince ??= Date.now();
              if (Date.now() - socketlessSince >= DOC_SOCKET_GRACE_MS)
                throw new Error(
                  'the doc page has no open claude.ai sync socket to read the doc over'
                );
            } else socketlessSince = undefined;
            remaining(deadline, 'claude.ai read');
            await sleep(POLL_MS);
          }
          if (snapshot.doc.length > MAX_FRAME_READ_BYTES)
            throw new Error(
              `the doc is larger than ${MAX_FRAME_READ_BYTES} characters`
            );
          return { status: 'ok', rev: snapshot.rev, doc: snapshot.doc };
        } finally {
          stop();
        }
      }
    );
  } catch (error) {
    return { status: 'error', reason: describeError(error).slice(0, 500) };
  }
}
