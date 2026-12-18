import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readCloudArtifact, readCloudDoc } from './claudeAiFrames.js';
import { CoworkCloudArtifactReadSchema } from './cloudControlProtocol.js';

const PORT = 9333;
const ID = '0b4c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d';
const LINK = 'https://claude.ai/artifact/AbCdEfGhIj12';
const REF = { url: LINK, artifactId: ID };
const FRAME = `https://${ID}.frame.claudeusercontent.com`;

interface Sent {
  id: number;
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

/**
 * A browser-level DevTools socket. `script` answers each command, or returns
 * `undefined` to leave it unanswered; `emit` sends an event.
 */
class FakeBrowser {
  static last: FakeBrowser | undefined;
  static script: (browser: FakeBrowser, sent: Sent) => unknown;
  static failOpen = false;
  sent: Sent[] = [];
  closed = false;
  #listeners = new Map<string, ((event: { data?: unknown }) => void)[]>();

  constructor(readonly url: string) {
    FakeBrowser.last = this;
    setTimeout(() => this.#fire(FakeBrowser.failOpen ? 'error' : 'open', {}));
  }

  addEventListener(
    type: string,
    listener: (event: { data?: unknown }) => void
  ) {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
  }

  send(data: string) {
    const sent = JSON.parse(data) as Sent;
    this.sent.push(sent);
    void Promise.resolve(FakeBrowser.script(this, sent)).then((reply) => {
      if (reply === undefined) return;
      if (reply instanceof Error)
        this.#fire('message', {
          data: JSON.stringify({
            id: sent.id,
            error: { message: reply.message },
          }),
        });
      else
        this.#fire('message', {
          data: JSON.stringify({ id: sent.id, result: reply }),
        });
    });
  }

  emit(method: string, params: Record<string, unknown>, sessionId?: string) {
    this.#fire('message', {
      data: JSON.stringify({
        method,
        params,
        ...(sessionId ? { sessionId } : {}),
      }),
    });
  }

  raw(data: string) {
    this.#fire('message', { data });
  }

  close() {
    this.closed = true;
  }

  drop() {
    this.#fire('close', {});
  }

  #fire(type: string, event: { data?: unknown }) {
    for (const listener of this.#listeners.get(type) ?? []) listener(event);
  }
}

let version: unknown;
function stubVersion(
  url: unknown = `ws://127.0.0.1:${PORT}/devtools/browser/b`
) {
  version = url;
}

/** The commands every read starts with, and the tab's close. */
function tabCommands(sent: Sent): unknown {
  switch (sent.method) {
    case 'Target.createTarget':
      return { targetId: 'tab' };
    case 'Target.attachToTarget':
      return { sessionId: 'page' };
    case 'Target.closeTarget':
    case 'Network.enable':
    case 'Page.enable':
    case 'Target.setAutoAttach':
      return {};
  }
  return;
}

/** Serves an Artifact page the way claude.ai does. */
function artifactPage(options: {
  metadata?: unknown;
  metadataStatus?: number;
  bodyBase64?: boolean;
  bodyFails?: boolean;
  files?: Record<string, { status: number; body?: string }>;
  frameHref?: string;
  frameFails?: boolean;
  exception?: boolean;
}) {
  const metadata = options.metadata ?? {
    ver: 'v7',
    title: 'Dashboard',
    files: [{ path: 'index.html' }, { path: 'assets/app 1.js' }],
    // claude.ai has listed a Cowork session under both.
    last_edit: { cowork: ['cse_task', 7], chat: ['cse_published'] },
  };
  return (browser: FakeBrowser, sent: Sent): unknown => {
    // A frame that refuses auto-attach is still read.
    if (sent.method === 'Target.setAutoAttach' && sent.sessionId === 'frame')
      return new Error('Not allowed');
    const tab = tabCommands(sent);
    if (tab) return tab;
    if (sent.method === 'Page.navigate') {
      setTimeout(() => {
        browser.raw('not json');
        browser.emit('Target.attachedToTarget', {
          sessionId: 'frame',
          targetInfo: { type: 'iframe', targetId: 'frame-1' },
        });
        browser.emit('Target.attachedToTarget', {
          sessionId: 'worker',
          targetInfo: { type: 'worker', targetId: 'w' },
        });
        // Another page's metadata, and the page's other requests, are ignored.
        browser.emit(
          'Network.responseReceived',
          {
            requestId: 'x',
            response: {
              url: `https://claude.ai/api/frame/${ID}?a=1`,
              status: 200,
            },
          },
          'elsewhere'
        );
        browser.emit(
          'Network.responseReceived',
          {
            requestId: 'y',
            response: { url: 'https://claude.ai/api/bootstrap', status: 200 },
          },
          'page'
        );
        browser.emit(
          'Network.responseReceived',
          {
            requestId: 'meta',
            response: {
              url: `https://claude.ai/api/frame/${ID}?rendering_mode=full`,
              status: options.metadataStatus ?? 200,
            },
          },
          'page'
        );
        browser.emit('Network.loadingFinished', { requestId: 'y' }, 'page');
        browser.emit('Network.loadingFinished', { requestId: 'meta' }, 'page');
      }, 5);
      return { frameId: 'main' };
    }
    if (sent.method === 'Network.getResponseBody') {
      if (options.bodyFails)
        return new Error('No resource with given identifier');
      const text = JSON.stringify(metadata);
      return options.bodyBase64
        ? { body: Buffer.from(text).toString('base64'), base64Encoded: true }
        : { body: text, base64Encoded: false };
    }
    if (
      sent.method === 'Runtime.evaluate' &&
      sent.params.contextId === undefined
    ) {
      if (options.frameFails) return new Error('Target closed');
      return {
        result: { value: options.frameHref ?? `${FRAME}/_f/v7/index.html` },
      };
    }
    if (sent.method === 'Page.createIsolatedWorld')
      return { executionContextId: 3 };
    if (sent.method === 'Runtime.evaluate') {
      if (options.exception) return { exceptionDetails: { text: 'Uncaught' } };
      const served = options.files ?? {
        '/_f/v7/index.html': { status: 200, body: '<html>hi</html>' },
        '/_f/v7/assets/app%201.js': { status: 200, body: 'go()' },
      };
      const location = { origin: FRAME };
      const fetch = async (url: URL) => {
        const file = served[url.pathname] ?? { status: 404 };
        return new Response(file.body ?? '', { status: file.status });
      };
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const run = new Function(
        'location',
        'fetch',
        `return ${String(sent.params.expression)}`
      ) as (location: unknown, fetch: unknown) => Promise<unknown>;
      return run(location, fetch).then((value) => ({ result: { value } }));
    }
    return new Error(`unexpected ${sent.method}`);
  };
}

describe('claude.ai frame reads', () => {
  beforeEach(() => {
    FakeBrowser.last = undefined;
    FakeBrowser.failOpen = false;
    stubVersion();
    vi.stubGlobal('WebSocket', FakeBrowser);
    vi.stubGlobal('fetch', async (input: string) => {
      if (input !== `http://127.0.0.1:${PORT}/json/version`)
        throw new TypeError('fetch failed');
      return new Response(JSON.stringify({ webSocketDebuggerUrl: version }));
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads an Artifact's served files in its frame, then closes the tab", async () => {
    FakeBrowser.script = artifactPage({});
    await expect(readCloudArtifact(PORT, REF)).resolves.toEqual({
      status: 'ok',
      title: 'Dashboard',
      servedVersion: 'v7',
      coworkSessions: ['cse_task', 'cse_published'],
      files: [
        {
          path: 'index.html',
          content: Buffer.from('<html>hi</html>').toString('base64'),
        },
        {
          path: 'assets/app 1.js',
          content: Buffer.from('go()').toString('base64'),
        },
      ],
    });
    const browser = FakeBrowser.last!;
    expect(browser.url).toBe(`ws://127.0.0.1:${PORT}/devtools/browser/b`);
    expect(browser.sent.map(({ method }) => method)).toContain(
      'Target.closeTarget'
    );
    expect(
      browser.sent.find(({ method }) => method === 'Page.navigate')
    ).toMatchObject({
      params: { url: LINK },
      sessionId: 'page',
    });
    // Frames the page attaches get auto-attach too, for nested frames.
    expect(
      browser.sent.filter(
        ({ method, sessionId }) =>
          method === 'Target.setAutoAttach' && sessionId === 'frame'
      )
    ).toHaveLength(1);
    expect(browser.closed).toBe(true);
  });

  it('reports unreadable files, a byte cap and odd metadata per file', async () => {
    FakeBrowser.script = artifactPage({
      bodyBase64: true,
      metadata: {
        ver: 'v7',
        files: [{ path: 'a.html' }, { path: 'gone.css' }],
        last_edit: {},
      },
      files: {
        '/_f/v7/a.html': {
          status: 200,
          body: 'x'.repeat(10 * 1024 * 1024 + 1),
        },
      },
    });
    await expect(readCloudArtifact(PORT, REF)).resolves.toEqual({
      status: 'ok',
      servedVersion: 'v7',
      coworkSessions: [],
      files: [
        {
          path: 'a.html',
          reason: 'the Artifact is larger than 10485760 bytes',
        },
        { path: 'gone.css', reason: 'HTTP 404' },
      ],
    });
  });

  it('lists at most as many Cowork editors as the cloud-control answer carries', async () => {
    const many = Array.from({ length: 1001 }, (_, i) => `cse_${i}`);
    FakeBrowser.script = artifactPage({
      metadata: {
        ver: 'v7',
        files: [{ path: 'index.html' }],
        last_edit: { cowork: ['x'.repeat(257)], chat: many },
      },
    });
    const read = await readCloudArtifact(PORT, REF);
    expect(read).toMatchObject({
      status: 'ok',
      coworkSessions: many.slice(0, 1000),
    });
    expect(CoworkCloudArtifactReadSchema.safeParse(read).success).toBe(true);
  });

  it.each([
    [{ metadataStatus: 403 }, "the Artifact's metadata returned HTTP 403"],
    [{ bodyFails: true }, "the Artifact's metadata is unreadable"],
    [{ metadata: 'text' }, "the Artifact's metadata is malformed"],
    [
      { metadata: { ver: '../x', files: [] } },
      "the Artifact's metadata is malformed",
    ],
    [
      { metadata: { ver: 'v7', files: [{ path: 7 }] } },
      "the Artifact's metadata is malformed",
    ],
    [
      { metadata: { ver: 'v7', files: 'x' } },
      "the Artifact's metadata is malformed",
    ],
    [
      {
        metadata: {
          ver: 'v7',
          files: Array.from({ length: 201 }, (_, i) => ({ path: `${i}` })),
        },
      },
      'the Artifact serves 201 files; MST reads at most 200',
    ],
    [{ exception: true }, 'the Artifact frame read failed: Uncaught'],
  ])('fails an Artifact read on %j', async (options, reason) => {
    FakeBrowser.script = artifactPage(options);
    await expect(readCloudArtifact(PORT, REF)).resolves.toEqual({
      status: 'error',
      reason,
    });
    expect(FakeBrowser.last!.sent.map(({ method }) => method)).toContain(
      'Target.closeTarget'
    );
  });

  it('times out waiting for a frame of the served version', async () => {
    for (const options of [
      { frameHref: `${FRAME}/_f/v6/index.html` },
      { frameHref: 'about:blank' },
      { frameHref: `https://evil.test/_f/v7/` },
      { frameFails: true },
    ]) {
      FakeBrowser.script = artifactPage(options);
      await expect(readCloudArtifact(PORT, REF, 600)).resolves.toEqual({
        status: 'error',
        reason: 'claude.ai read timed out',
      });
    }
  });

  it('times out when the metadata never comes, and when Chrome never answers', async () => {
    FakeBrowser.script = (_, sent) =>
      sent.method === 'Page.navigate' ? {} : tabCommands(sent);
    await expect(readCloudArtifact(PORT, REF, 400)).resolves.toEqual({
      status: 'error',
      reason: 'claude.ai read timed out',
    });
    // Even the close goes unanswered; the read still ends.
    FakeBrowser.script = (_, sent) =>
      sent.method === 'Target.createTarget' ? { targetId: 'tab' } : undefined;
    await expect(readCloudArtifact(PORT, REF, 300)).resolves.toEqual({
      status: 'error',
      reason: 'claude.ai read timed out',
    });
  }, 15_000);

  it('fails without a local Chrome, and when its socket fails or drops', async () => {
    stubVersion('wss://remote.test/devtools/browser/b');
    await expect(readCloudArtifact(PORT, REF)).resolves.toEqual({
      status: 'error',
      reason: `The Chrome on DevTools port ${PORT} names no local browser socket.`,
    });
    await expect(readCloudDoc(PORT + 1, REF)).resolves.toEqual({
      status: 'error',
      reason: `No Chrome is listening on DevTools port ${PORT + 1}.`,
    });
    stubVersion();
    FakeBrowser.failOpen = true;
    await expect(readCloudArtifact(PORT, REF)).resolves.toEqual({
      status: 'error',
      reason: 'Chrome DevTools socket failed',
    });
    FakeBrowser.failOpen = false;
    FakeBrowser.script = (browser, sent) => {
      if (sent.method === 'Target.attachToTarget') browser.drop();
      return tabCommands(sent) && sent.method !== 'Target.attachToTarget'
        ? tabCommands(sent)
        : undefined;
    };
    await expect(readCloudArtifact(PORT, REF)).resolves.toEqual({
      status: 'error',
      reason: 'Chrome DevTools socket closed',
    });
  });

  it('refuses a malformed reference', async () => {
    await expect(
      readCloudArtifact(PORT, {
        url: 'https://claude.ai/chat/x',
        artifactId: ID,
      })
    ).rejects.toThrow(
      'An Artifact read needs a claude.ai/artifact link and a UUID artifact ID.'
    );
    await expect(
      readCloudDoc(PORT, { url: LINK, artifactId: 'x' })
    ).rejects.toThrow('UUID artifact ID');
  });

  /** Serves a doc page: its sync socket replies with `frames`. */
  function docPage(options: {
    frames?: unknown[];
    status?: number;
    errorText?: string;
    socket?: boolean;
    closeSocket?: boolean;
  }) {
    return (browser: FakeBrowser, sent: Sent): unknown => {
      const tab = tabCommands(sent);
      if (tab) return tab;
      if (sent.method !== 'Page.navigate')
        return new Error(`unexpected ${sent.method}`);
      if (options.errorText) return { errorText: options.errorText };
      setTimeout(() => {
        browser.emit(
          'Network.responseReceived',
          {
            type: 'Document',
            response: { url: LINK, status: options.status ?? 200 },
          },
          'page'
        );
        browser.emit(
          'Network.webSocketCreated',
          { requestId: 'other', url: 'wss://claude.ai/other' },
          'page'
        );
        if (options.socket !== false)
          browser.emit(
            'Network.webSocketCreated',
            { requestId: 'sync', url: 'wss://claude.ai/api/frame/sync?v=1' },
            'page'
          );
        browser.emit('Page.loadEventFired', {}, 'page');
        browser.emit(
          'Network.webSocketFrameReceived',
          { requestId: 'sync', response: {} },
          'elsewhere'
        );
        browser.emit(
          'Network.webSocketFrameReceived',
          {
            requestId: 'other',
            response: { payloadData: snapshot(ID, 9, '<p>other</p>') },
          },
          'page'
        );
        if (options.closeSocket)
          browser.emit(
            'Network.webSocketClosed',
            { requestId: 'sync' },
            'page'
          );
        for (const payloadData of options.frames ?? [])
          browser.emit(
            'Network.webSocketFrameReceived',
            { requestId: 'sync', response: { payloadData } },
            'page'
          );
      }, 5);
      return { frameId: 'main' };
    };
  }
  const snapshot = (
    slug: string,
    rev: unknown,
    doc: unknown,
    complete: unknown = true
  ) =>
    JSON.stringify({
      slug,
      payload: { body: { body: { data: { complete, doc, rev } } } },
    });

  it("reads a doc from the page's first frame and skips partial replies", async () => {
    // As claude.ai's sync socket sent them (Dec 2026): the page's first frame
    // holds the doc; a later command reply patches it since a revision.
    const first = (doc: string, phase = 'first') =>
      JSON.stringify({
        slug: ID,
        payload: {
          phase,
          first: {
            reply: { body: { data: { rev: 4, doc, complete: true } } },
          },
        },
      });
    FakeBrowser.script = docPage({
      frames: [
        JSON.stringify({ slug: ID, payload: { phase: 'first' } }),
        first('<doc>stale</doc>', 'snapshot'),
        first('<doc node="n" rev="4" sinceRev="4" complete="1"></doc>'),
        snapshot(ID, 4, '<doc rev="4"><gap blocks="8"/></doc>'),
        first('<doc rev="4" complete="1"><p><t>Plan</t></p></doc>'),
      ],
    });
    await expect(readCloudDoc(PORT, REF)).resolves.toEqual({
      status: 'ok',
      rev: 4,
      doc: '<doc rev="4" complete="1"><p><t>Plan</t></p></doc>',
    });
  });

  it("reads a doc's complete snapshot from its sync socket", async () => {
    FakeBrowser.script = docPage({
      frames: [
        'not json',
        'null',
        snapshot('other', 1, '<p>x</p>'),
        snapshot(ID, 1, '<p>partial</p>', false),
        snapshot(ID, 1.5, '<p>x</p>'),
        snapshot(ID, 2, 7),
        snapshot(ID, 3, '<p>Plan</p>'),
        snapshot(ID, 4, '<p>later</p>'),
      ],
    });
    await expect(readCloudDoc(PORT, REF)).resolves.toEqual({
      status: 'ok',
      rev: 3,
      doc: '<p>Plan</p>',
    });
    expect(FakeBrowser.last!.sent.map(({ method }) => method)).toEqual([
      'Target.createTarget',
      'Target.attachToTarget',
      'Network.enable',
      'Page.enable',
      'Page.navigate',
      'Target.closeTarget',
    ]);
  });

  it('fails a doc that is too large, unreachable or never synced', async () => {
    FakeBrowser.script = docPage({
      frames: [snapshot(ID, 1, 'x'.repeat(10 * 1024 * 1024 + 1))],
    });
    await expect(readCloudDoc(PORT, REF)).resolves.toEqual({
      status: 'error',
      reason: 'the doc is larger than 10485760 characters',
    });
    FakeBrowser.script = docPage({ status: 404 });
    await expect(readCloudDoc(PORT, REF)).resolves.toEqual({
      status: 'error',
      reason: 'the doc page returned HTTP 404',
    });
    FakeBrowser.script = docPage({ errorText: 'net::ERR_ABORTED' });
    await expect(readCloudDoc(PORT, REF)).resolves.toEqual({
      status: 'error',
      reason: 'the doc page did not load: net::ERR_ABORTED',
    });
    FakeBrowser.script = docPage({});
    await expect(readCloudDoc(PORT, REF, 400)).resolves.toEqual({
      status: 'error',
      reason: 'claude.ai read timed out',
    });
  });

  it('fails a loaded doc page that keeps no sync socket open', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      for (const options of [{ socket: false }, { closeSocket: true }]) {
        FakeBrowser.script = docPage(options);
        const read = readCloudDoc(PORT, REF);
        await vi.advanceTimersByTimeAsync(16_000);
        await expect(read).resolves.toEqual({
          status: 'error',
          reason:
            'the doc page has no open claude.ai sync socket to read the doc over',
        });
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
