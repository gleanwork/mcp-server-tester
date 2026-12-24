import type * as ChildProcess from 'node:child_process';
import type * as FsPromises from 'node:fs/promises';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import type * as Os from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Socket } from 'node:net';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HttpMCPConfig } from '../../config/mcpConfig.js';
import { claimDesktopLease } from '../desktopBatch.js';
import { variantEvalConfig } from '../evalConfig.js';
import type { WorkerChannel } from '../evalFrameworkTypes.js';
import type { ShardBundle } from '../runners/protocol.js';
import { coworkDesktopLease } from './desktopLease.js';
import {
  createCoworkAccountControl,
  createCoworkAccountPool,
  type CoworkAccountControl,
} from './cloudControl.js';
import {
  COWORK_CLOUD_CONTROL_MAX_FRAME_BYTES,
  COWORK_CLOUD_CONTROL_PROTOCOL,
  type CoworkCloudControlCommand,
  type CoworkCloudControlResponse,
} from './cloudControlProtocol.js';
import type {
  CloudConnectorConfig,
  CloudConnectorTask,
} from './claudeAiConnectors.js';
import {
  claudeAiDebugPort,
  cloudAuditLines,
  cloudInitialMessage,
  cloudTrialMetadata,
  coworkClaudeAi,
  fetchCloudFile,
  mirrorCloudSessions,
  restoreClaudeAiConnectors,
  SETTLE_PROGRAM,
  setClaudePageRetryDelaysForTests,
  settleTask,
} from './claudeAi.js';

// Transient-refusal retries are real behavior; their waits are not.
let restoreRetryDelays: () => void;
beforeEach(() => {
  restoreRetryDelays = setClaudePageRetryDelaysForTests([1, 1, 1]);
});
afterEach(() => restoreRetryDelays());
import type { CoworkDesktop } from './desktop.js';
import { findMatchingClaudeSessions } from './sessions.js';
import type { ClaudeTranscript } from './transcript.js';

/**
 * Offline. The machine's boundaries are replaced: system commands
 * (`plutil`, `open`, `osascript`), the home directory (a temp dir), filesystem
 * faults on request, Chrome's DevTools HTTP endpoint and socket, and the
 * claude.ai API the page calls. The adapter's own page program runs unchanged
 * in a synthetic claude.ai page. No real account, browser or app is touched.
 */
const host = vi.hoisted(() => ({
  home: '',
  commands: [] as Array<{ file: string; args: string[] }>,
  /** `<operation> <absolute path>`: the error that operation fails with. */
  faults: new Map<string, NodeJS.ErrnoException>(),
  /** `<file> <args joined by spaces>`: the error that command fails with. */
  commandFaults: new Map<string, Error>(),
}));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof Os>();
  const homedir = () => {
    if (!host.home) throw new Error('The test home directory is not set.');
    return host.home;
  };
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof FsPromises>();
  const faulty =
    (operation: 'rm' | 'mkdir' | 'writeFile' | 'readFile') =>
    (path: unknown, ...rest: unknown[]) => {
      const fault = host.faults.get(`${operation} ${String(path)}`);
      if (fault) return Promise.reject(fault);
      return (actual[operation] as (...args: unknown[]) => Promise<unknown>)(
        path,
        ...rest
      );
    };
  return {
    ...actual,
    rm: faulty('rm'),
    mkdir: faulty('mkdir'),
    writeFile: faulty('writeFile'),
    readFile: faulty('readFile'),
  };
});

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof ChildProcess>();
  return {
    ...actual,
    execFile: vi.fn((file: string, args: string[], ...rest: unknown[]) => {
      const callback = rest.at(-1) as (
        error: Error | null,
        result?: { stdout: string; stderr: string }
      ) => void;
      host.commands.push({ file, args });
      const stdout = file === '/usr/bin/plutil' ? '1.2.3\n' : '';
      const fault = host.commandFaults.get(`${file} ${args.join(' ')}`);
      setImmediate(() =>
        fault ? callback(fault) : callback(null, { stdout, stderr: '' })
      );
      return {};
    }),
  };
});

describe('claude.ai session adapter', () => {
  it('validates the local Chrome debug port', () => {
    expect(claudeAiDebugPort({})).toBe(9222);
    expect(claudeAiDebugPort({ MST_CLAUDE_AI_DEBUG_PORT: '9334' })).toBe(9334);
    for (const value of ['0', '-1', '65536', 'abc', '1.5']) {
      expect(() =>
        claudeAiDebugPort({ MST_CLAUDE_AI_DEBUG_PORT: value })
      ).toThrow();
    }
  });

  it('binds only to the initial client prompt, not a tool result or subagent', () => {
    expect(
      cloudInitialMessage([
        {
          source: 'server',
          payload: {
            type: 'user',
            message: { role: 'user', content: 'not the prompt' },
          },
        },
        {
          source: 'client',
          payload: {
            type: 'user',
            shouldQuery: false,
            message: { role: 'user', content: 'tool response' },
          },
        },
        {
          source: 'client',
          payload: {
            type: 'user',
            parent_tool_use_id: 'child',
            message: { role: 'user', content: 'child prompt' },
          },
        },
        {
          source: 'client',
          payload: {
            type: 'user',
            message: {
              role: 'user',
              content: [
                { type: 'text', text: 'exact' },
                { type: 'image' },
                { type: 'text', text: 'prompt' },
              ],
            },
          },
        },
      ])
    ).toBe('exact\nprompt');
    expect(cloudInitialMessage([])).toBeUndefined();
  });

  it("reads unified Claude's prompt past the app's whole system-reminder blocks only", () => {
    const sent = (content: unknown[]) =>
      cloudInitialMessage([
        {
          source: 'client',
          payload: { type: 'user', message: { role: 'user', content } },
        },
      ]);
    const reminder =
      "<system-reminder>The user's timezone is UTC (UTC+00:00). Message sent at Tue 2026-12-08 22:15 local time.</system-reminder>";
    expect(
      sent([
        { type: 'text', text: reminder },
        { type: 'text', text: PROMPT },
      ])
    ).toBe(PROMPT);
    // A chat linked to a computer gets blocks of several reminders.
    expect(
      sent([
        { type: 'text', text: reminder },
        { type: 'text', text: `${reminder}\n${reminder}` },
        { type: 'text', text: PROMPT },
      ])
    ).toBe(PROMPT);
    // Text the user typed around a reminder is still the user's prompt.
    expect(sent([{ type: 'text', text: `${reminder} ${PROMPT}` }])).toBe(
      `${reminder} ${PROMPT}`
    );
    expect(sent([{ type: 'text', text: `${PROMPT}\n${reminder}` }])).toBe(
      `${PROMPT}\n${reminder}`
    );
    const between = `${reminder} ${PROMPT} ${reminder}`;
    expect(sent([{ type: 'text', text: between }])).toBe(between);
    // A plain string is never rewritten.
    expect(
      cloudInitialMessage([
        {
          source: 'client',
          payload: {
            type: 'user',
            message: { role: 'user', content: reminder },
          },
        },
      ])
    ).toBe(reminder);
  });

  it('binds a prewarmed session by its first submitted prompt, not VM creation time', () => {
    const session = {
      id: 'cse_draft',
      created_at: '2026-11-09T19:15:15Z',
      last_event_at: '2026-11-09T19:18:43Z',
    };
    const events = [
      {
        source: 'client',
        created_at: '2026-11-09T19:18:36Z',
        payload: {
          type: 'user',
          message: { role: 'user', content: 'smoke prompt' },
        },
      },
    ];
    expect(
      cloudTrialMetadata(session, events, Date.parse('2026-11-09T19:17:43Z'))
    ).toMatchObject({
      sessionId: 'cse_draft',
      cloudCreatedAt: '2026-11-09T19:15:15Z',
      createdAt: '2026-11-09T19:18:36Z',
      initialMessage: 'smoke prompt',
    });
    // An old conversation must not become a new trial because it was updated.
    expect(
      cloudTrialMetadata(session, events, Date.parse('2026-11-09T19:20:00Z'))
    ).toBeUndefined();
    expect(
      cloudTrialMetadata(session, [], Date.parse('2026-11-09T19:17:43Z'))
    ).toBeUndefined();
    expect(
      cloudTrialMetadata(
        session,
        [{ ...events[0], created_at: undefined }],
        Date.parse('2026-11-09T19:17:43Z')
      )
    ).toBeUndefined();
  });

  it('does not treat setup-only results as completion of the submitted prompt', () => {
    const setup = {
      source: 'client',
      payload: {
        type: 'user',
        uuid: 'setup',
        shouldQuery: false,
        message: { role: 'user', content: 'setup context' },
      },
    };
    const prompt = {
      source: 'client',
      payload: {
        type: 'user',
        uuid: 'prompt',
        message: { role: 'user', content: 'smoke prompt' },
      },
    };
    const warmup = {
      payload: {
        type: 'result',
        subtype: 'success',
        is_error: false,
        num_turns: 0,
        result: '',
        user_message_uuids: ['setup'],
      },
    };
    const completion = {
      payload: {
        type: 'result',
        subtype: 'success',
        is_error: false,
        num_turns: 1,
        result: 'MST_1P_SMOKE_OK',
        user_message_uuids: ['prompt'],
      },
    };
    const results = (events: Parameters<typeof cloudAuditLines>[0]) =>
      cloudAuditLines(events)
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((line) => line.type === 'result');
    expect(results([setup, prompt, warmup])).toEqual([]);
    expect(results([setup, prompt, warmup, completion])).toEqual([
      completion.payload,
    ]);
    const failure = {
      payload: {
        ...warmup.payload,
        is_error: true,
        subtype: 'error_during_execution',
      },
    };
    expect(results([setup, prompt, failure])).toEqual([]);
    const mixed = {
      payload: { ...warmup.payload, user_message_uuids: ['setup', 'prompt'] },
    };
    expect(results([setup, prompt, mixed])).toEqual([mixed.payload]);
    // Do not discard an uncorrelated result merely because it is empty.
    expect(results([warmup])).toEqual([warmup.payload]);
  });

  it('preserves audit payloads and uses the cloud receipt time only as a fallback', () => {
    const rows = cloudAuditLines([
      {
        created_at: '2026-11-09T00:00:00Z',
        payload: {
          type: 'assistant',
          message: { role: 'assistant', content: 'MST_1P_SMOKE_OK' },
        },
      },
      {
        created_at: 'later',
        payload: {
          type: 'result',
          timestamp: 'original',
          total_cost_usd: 0.01,
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
      { created_at: 'ignored' },
    ])
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      timestamp: '2026-11-09T00:00:00Z',
      message: { content: 'MST_1P_SMOKE_OK' },
    });
    expect(rows[1]).toMatchObject({
      timestamp: 'original',
      total_cost_usd: 0.01,
      usage: { input_tokens: 10, output_tokens: 5 },
    });
  });
});

// ---------------------------------------------------------------------------
// The lifecycle, through coworkClaudeAi's own contract.

const PORT = 9333;
const PROMPT = 'Find the Acme launch plan';
const SERVER: HttpMCPConfig = {
  transport: 'http',
  label: 'acme',
  serverUrl: 'https://mcp.acme.test/mcp',
};

interface AccountTool {
  name: string;
  enabled_key: string;
  always_approved_key: string;
  annotations?: { readOnlyHint?: boolean };
  effective_max_permission?: string | null;
}
interface AccountServer {
  uuid: string;
  name: string;
  url?: string;
  connection_state: string;
  tools?: AccountTool[];
  /** The tool inventory's HTTP status; 200 when unset. */
  toolsStatus?: number;
}
interface CloudEvent {
  source?: string;
  created_at: string;
  payload: Record<string, unknown>;
}
interface CloudSession {
  id: string;
  created_at: string;
  last_event_at?: string;
  events: CloudEvent[];
}
interface PageRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  credentials?: string;
  body?: unknown;
}

function tool(server: string, name: string, readOnly?: boolean): AccountTool {
  return {
    name,
    enabled_key: `${server}:${name}`,
    always_approved_key: `${server}:${name}:always`,
    ...(readOnly === undefined
      ? {}
      : { annotations: { readOnlyHint: readOnly } }),
  };
}

/** A claude.ai account as its web API answers the signed-in page. */
class ClaudeAccount {
  origin = 'https://claude.ai';
  cookie = 'theme=dark; lastActiveOrg=org-acme';
  accountId = 'account-acme';
  listStatus = 200;
  eventsStatus = 200;
  eventsStatusBySession = new Map<string, number>();
  bootstrapStatus = 200;
  /** Replaces fields of an event page: a server whose paging misbehaves. */
  eventPage?: (start: number, end: number) => Record<string, unknown>;
  patchStatus = 202;
  /** Runs after a PATCH is applied: another tab or person editing the account. */
  afterPatch?: () => void;
  requests: PageRequest[] = [];
  beforeRequest?: (request: PageRequest) => void;
  sessions: CloudSession[] = [];
  /** Session files by `<session id>:<path>`. */
  files = new Map<string, { status: number; body: unknown }>();
  /**
   * Unified Claude conversations, newest first. Each names the workspace
   * session that ran it; that session is left out of the Cowork list.
   */
  conversations: Array<{
    uuid: string;
    name?: string;
    created_at?: string;
    updated_at?: string;
    workspace_session_id?: string | null;
  }> = [];
  conversationsStatus = 200;
  /** Session ids `/v1/code/sessions` leaves out: chat-bound workspace sessions. */
  unlisted = new Set<string>();
  eventPageSize = 2;
  permissions: Record<string, boolean> = {
    'srv-search:search': false,
    'srv-mail:send_mail': true,
    'srv-mail:send_mail:always': true,
    'srv-wiki:stale_tool': true,
    'srv-archive:legacy': true,
    'unmanaged:tool': true,
  };
  readonly original = structuredClone(this.permissions);
  servers: AccountServer[] = [
    {
      uuid: 'srv-search',
      name: 'Acme Search',
      url: 'https://mcp.acme.test/mcp',
      connection_state: 'connected',
      tools: [
        tool('srv-search', 'search', true),
        tool('srv-search', 'create_doc', false),
      ],
    },
    {
      uuid: 'srv-mail',
      name: 'Acme Mail',
      url: 'https://mail.acme.test/mcp',
      connection_state: 'connected',
      tools: [tool('srv-mail', 'send_mail', false)],
    },
    {
      uuid: 'srv-wiki',
      name: 'Acme Wiki',
      url: 'https://wiki.acme.test/mcp',
      connection_state: 'connected',
      // Its tool was removed; the account still holds the old key.
      tools: [],
    },
    {
      uuid: 'srv-archive',
      name: 'Acme Archive',
      url: 'https://archive.acme.test/mcp',
      connection_state: 'disconnected',
    },
    {
      uuid: 'srv-calendar',
      name: 'Acme Calendar',
      url: 'https://calendar.acme.test/mcp',
      connection_state: 'connected',
      tools: [tool('srv-calendar', 'list_events')],
    },
  ];

  patches(): unknown[] {
    return this.requests
      .filter((request) => request.method === 'PATCH')
      .map((request) => request.body);
  }

  async handle(
    path: string,
    init: {
      method?: string;
      headers?: Record<string, string>;
      credentials?: string;
      body?: string;
    }
  ): Promise<Response> {
    const method = init.method ?? 'GET';
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    this.requests.push({
      method,
      path,
      headers: init.headers ?? {},
      credentials: init.credentials,
      ...(body === undefined ? {} : { body }),
    });
    this.beforeRequest?.(this.requests.at(-1)!);
    const url = new URL(path, 'https://claude.ai');
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), { status });
    if (method === 'PATCH' && url.pathname === '/api/account/settings') {
      if (this.patchStatus !== 202) return json({}, this.patchStatus);
      const patch = (body as { enabled_mcp_tools: Record<string, unknown> })
        .enabled_mcp_tools;
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete this.permissions[key];
        else this.permissions[key] = value as boolean;
      }
      this.afterPatch?.();
      return json({}, 202);
    }
    if (url.pathname === '/v1/code/sessions') {
      if (this.listStatus !== 200) return json({}, this.listStatus);
      const limit = Number(url.searchParams.get('limit'));
      return json({
        data: this.sessions
          .filter((s) => !this.unlisted.has(s.id))
          .slice(0, limit)
          .map(({ events: _, ...s }) => s),
      });
    }
    const file = /^\/v1\/code\/sessions\/([^/]+)\/file$/.exec(url.pathname);
    if (file) {
      const reply = this.files.get(
        `${decodeURIComponent(file[1]!)}:${url.searchParams.get('path')}`
      );
      return reply
        ? json(reply.body, reply.status)
        : json({ error: { reason: 'session_file_not_found' } }, 404);
    }
    if (url.pathname === '/api/organizations/org-acme/chat_conversations') {
      if (this.conversationsStatus !== 200)
        return json({}, this.conversationsStatus);
      const limit = Number(url.searchParams.get('limit'));
      return json(this.conversations.slice(0, limit));
    }
    const events = /^\/v1\/code\/sessions\/([^/]+)\/events$/.exec(url.pathname);
    if (events) {
      const session = this.sessions.find(
        (s) => s.id === decodeURIComponent(events[1]!)
      );
      if (!session) return json({}, 404);
      const status =
        this.eventsStatusBySession.get(session.id) ?? this.eventsStatus;
      if (status !== 200) return json({}, status);
      const start = Number(url.searchParams.get('cursor') ?? 0);
      const end =
        start +
        Math.min(this.eventPageSize, Number(url.searchParams.get('limit')));
      return json({
        data: session.events.slice(start, end),
        resume_cursor: end < session.events.length ? end : null,
        ...this.eventPage?.(start, end),
      });
    }
    if (url.pathname === '/api/bootstrap')
      return json(
        {
          account: {
            uuid: this.accountId,
            settings: { enabled_mcp_tools: structuredClone(this.permissions) },
          },
        },
        this.bootstrapStatus
      );
    const org = '/api/organizations/org-acme/mcp/';
    if (url.pathname === `${org}remote_servers_with_connection`)
      return json(
        this.servers.map(({ tools: _, toolsStatus: __, ...server }) => server)
      );
    const tools = new RegExp(`^${org}remote_servers/([^/]+)/tools$`).exec(
      url.pathname
    );
    const server = this.servers.find((s) => s.uuid === tools?.[1]);
    if (server)
      return server.toolsStatus && server.toolsStatus !== 200
        ? json({}, server.toolsStatus)
        : json({ tools: server.tools ?? [] });
    return json({ error: `unexpected ${method} ${path}` }, 404);
  }
}

/** Chrome's side of DevTools: its target list and each page socket. */
const devtools = {
  account: new ClaudeAccount(),
  listening: true,
  targets: [] as Array<{
    type: string;
    url: string;
    webSocketDebuggerUrl?: string;
  }>,
  sockets: [] as string[],
  /** claude.ai tabs MST opened. */
  opened: 0,
};

/** Evaluates `Runtime.evaluate` expressions in a synthetic claude.ai page. */
class FakeDevtoolsSocket {
  private readonly listeners = new Map<
    string,
    Array<(event: { data?: unknown }) => void>
  >();
  constructor(readonly url: string) {
    devtools.sockets.push(url);
    setImmediate(() => this.emit('open', {}));
  }
  addEventListener(
    type: string,
    listener: (event: { data?: unknown }) => void
  ) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  send(data: string) {
    const message = JSON.parse(data) as {
      id: number;
      method: string;
      params: {
        expression: string;
        awaitPromise: boolean;
        returnByValue: boolean;
      };
    };
    expect(message.method).toBe('Runtime.evaluate');
    expect(message.params).toMatchObject({
      awaitPromise: true,
      returnByValue: true,
    });
    void this.evaluate(message.params.expression).then((reply) =>
      this.emit('message', {
        data: JSON.stringify({ id: message.id, ...reply }),
      })
    );
  }
  close() {}
  private async evaluate(expression: string) {
    const account = devtools.account;
    const page = vm.createContext({
      location: { origin: account.origin },
      document: { cookie: account.cookie },
      fetch: (path: string, init?: Parameters<ClaudeAccount['handle']>[1]) =>
        account.handle(String(path), init ?? {}),
      AbortSignal,
      URLSearchParams,
    });
    try {
      const value: unknown = await vm.runInContext(expression, page);
      // returnByValue: the value crosses as JSON.
      return {
        result: {
          result: { type: 'object', value: JSON.parse(JSON.stringify(value)) },
        },
      };
    } catch (error) {
      return {
        result: {
          result: { type: 'undefined' },
          exceptionDetails: { text: String(error) },
        },
      };
    }
  }
  private emit(type: string, event: { data?: unknown }) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

async function chromeFetch(
  input: string | URL,
  init?: RequestInit
): Promise<Response> {
  const url = String(input);
  if (
    url === `http://127.0.0.1:${PORT}/json/new?https://claude.ai/new` &&
    init?.method === 'PUT'
  ) {
    if (!devtools.listening) throw new TypeError('fetch failed');
    const page = {
      type: 'page',
      url: 'https://claude.ai/new',
      webSocketDebuggerUrl: `ws://127.0.0.1:${PORT}/devtools/page/opened`,
    };
    devtools.targets.push(page);
    devtools.opened += 1;
    return new Response(JSON.stringify(page));
  }
  if (url !== `http://127.0.0.1:${PORT}/json/list`)
    throw new TypeError(`Unexpected request from MST to ${url}`);
  if (!devtools.listening) throw new TypeError('fetch failed');
  return new Response(JSON.stringify(devtools.targets));
}

/** Advances the adapter's sleeps while real I/O completes. */
async function drive<T>(promise: Promise<T>): Promise<T> {
  if (!vi.isFakeTimers()) return promise;
  let settled = false;
  promise.then(
    () => (settled = true),
    () => (settled = true)
  );
  while (!settled) {
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(100);
  }
  return promise;
}

async function eventually<T>(check: () => Promise<T>): Promise<T> {
  let last: unknown;
  // At least 200 steps and 10 s of real time: the mirror's file writes are
  // real I/O, which a loaded machine can hold for more than 200 steps.
  const deadline = Date.now() + 10_000;
  for (let step = 0; step < 200 || Date.now() < deadline; step++) {
    try {
      return await check();
    } catch (error) {
      last = error;
    }
    if (vi.isFakeTimers()) {
      await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(100);
    } else {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw last;
}

/** Lets the mirror run a few more polls. */
async function pollMirror(): Promise<void> {
  for (let step = 0; step < 60; step++) {
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(100);
  }
}

/**
 * Run the mirror's polls until `done` holds. Its file writes are real I/O, so
 * a loaded machine can need more than `pollMirror`'s fixed steps; the bound is
 * real time (only `setTimeout` is faked).
 */
async function pollMirrorUntil(
  done: () => boolean,
  what: string
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!done()) {
    if (Date.now() > deadline)
      throw new Error(`The mirror did not ${what} within 10 s.`);
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(100);
  }
}

function now(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

function promptEvents(
  init: { tools: string[]; mcp_servers?: unknown[] },
  work: Record<string, unknown>[] = []
): CloudEvent[] {
  return [
    {
      source: 'client',
      created_at: now(),
      payload: {
        type: 'user',
        uuid: 'prompt',
        message: { role: 'user', content: PROMPT },
      },
    },
    {
      source: 'server',
      created_at: now(),
      payload: { type: 'system', subtype: 'init', ...init },
    },
    ...work.map((payload) => ({
      source: 'server',
      created_at: now(),
      payload,
    })),
    {
      source: 'server',
      created_at: now(),
      payload: {
        type: 'result',
        subtype: 'success',
        is_error: false,
        num_turns: 1,
        result: 'Found it.',
        user_message_uuids: ['prompt'],
      },
    },
  ];
}

const SEARCH = 'mcp__Acme_Search__search';
const CREATE = 'mcp__Acme_Search__create_doc';
const SEND = 'mcp__Acme_Mail__send_mail';

function toolUse(id: string, name: string, input: unknown = {}) {
  return {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name, input }],
    },
  };
}
function toolResult(id: string, content: unknown) {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content }],
    },
  };
}

describe('coworkClaudeAi lifecycle (offline)', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let account: ClaudeAccount;
  let base: CoworkDesktop & {
    submit: ReturnType<typeof vi.fn>;
    handleHitl: ReturnType<typeof vi.fn>;
  };
  let open: Array<() => Promise<void>>;
  const env = {
    MST_CLAUDE_AI_DEBUG_PORT: String(PORT),
    MST_COWORK_APP_PATH: '/Applications/Acme Claude.app',
  };
  const journal = () =>
    join(host.home, '.mcp-server-tester', 'cowork-claude-ai-connectors.json');
  const sessionsDir = () =>
    join(host.home, '.mcp-server-tester', 'cowork-claude-ai');

  beforeEach(async () => {
    host.home = await mkdtemp(join(tmpdir(), 'mst-claude-ai-'));
    host.commands.length = 0;
    host.faults.clear();
    host.commandFaults.clear();
    account = new ClaudeAccount();
    devtools.account = account;
    devtools.listening = true;
    devtools.sockets.length = 0;
    devtools.opened = 0;
    devtools.targets = [
      { type: 'service_worker', url: 'https://claude.ai/sw.js' },
      {
        type: 'page',
        url: 'https://claude.ai/new',
        webSocketDebuggerUrl: `ws://127.0.0.1:${PORT}/devtools/page/acme`,
      },
    ];
    open = [];
    base = {
      dataDirectory: () => {
        throw new Error('The base desktop data directory must not be used.');
      },
      prepare: () => {
        throw new Error('The base desktop must not be prepared.');
      },
      recover: async () => undefined,
      submit: vi.fn(async () => ({
        status: 'submitted' as const,
        action_count: 2,
      })),
      handleHitl: vi.fn(async () => ({
        status: 'hitl_checked' as const,
        action_count: 1,
      })),
    };
    Object.defineProperty(process, 'platform', {
      ...platform,
      value: 'darwin',
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('fetch', chromeFetch);
    vi.stubGlobal('WebSocket', FakeDevtoolsSocket);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(async () => {
    for (const dispose of open) await drive(dispose()).catch(() => undefined);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    Object.defineProperty(process, 'platform', platform);
    await rm(host.home, { recursive: true, force: true });
    host.home = '';
  });

  function adapter(
    connectors?: CloudConnectorConfig,
    writes?: Record<string, 'unguarded' | 'live'>
  ) {
    return coworkClaudeAi(base, {
      servers: [SERVER],
      ...(connectors ? { connectors } : {}),
      ...(writes ? { writes } : {}),
    });
  }

  it("walks through the answer's files on the desktop it wraps", async () => {
    expect(adapter().walkthrough).toBeUndefined();
    const walkthrough = vi.fn(async () => ({ files: 1, pages: 2 }));
    base.walkthrough = walkthrough;
    const options = { deadlineAt: 1, env: {} };
    expect(await adapter().walkthrough!(options)).toEqual({
      files: 1,
      pages: 2,
    });
    expect(walkthrough).toHaveBeenCalledWith(options);
  });

  async function prepare(desktop: CoworkDesktop) {
    const session = await drive(
      desktop.prepare({
        evalConfig: { name: 'acme-1p', datasets: [], servers: [SERVER] },
        env,
      })
    );
    open.push(() => session.dispose());
    return session;
  }

  /** Puts a finished cloud task on the account and waits for its mirror. */
  async function finishTrial(
    desktop: CoworkDesktop,
    events: CloudEvent[],
    startedAtMs: number
  ): Promise<ClaudeTranscript> {
    account.sessions.unshift({
      id: 'cse_trial1',
      created_at: now(-60_000),
      last_event_at: now(),
      events,
    });
    return mirrored(desktop, startedAtMs);
  }

  /** The trial's session as Cowork's own session reader binds it. */
  async function mirrored(
    desktop: CoworkDesktop,
    startedAtMs: number
  ): Promise<ClaudeTranscript> {
    return eventually(async () => {
      const [transcript, ...more] = await findMatchingClaudeSessions({
        dataDir: desktop.dataDirectory({}),
        snapshot: new Map(),
        startedAtMs,
        exactPrompt: PROMPT,
      });
      expect(more).toEqual([]);
      expect(transcript?.isComplete).toBe(true);
      return transcript!;
    });
  }

  async function receipt(transcript: ClaudeTranscript) {
    return JSON.parse(
      await readFile(
        join(transcript.candidate.sessionDir, 'connector-policy.json'),
        'utf8'
      )
    ) as Record<string, unknown>;
  }

  it('binds the selected connector, blocks every other account tool, and restores the account exactly on dispose', async () => {
    const desktop = adapter();
    // The inventory is the account's, so it is unknown until prepare reads it.
    expect(desktop.mcpServerNames?.()).toEqual([]);
    expect(desktop.mcpServerLabels?.()).toEqual({});
    const session = await prepare(desktop);

    expect(session.app).toEqual({
      name: 'Claude',
      version: '1.2.3',
      source: 'installed',
    });
    expect(session.appPath).toBe('/Applications/Acme Claude.app');
    expect(host.commands[0]).toEqual({
      file: '/usr/bin/plutil',
      args: [
        '-extract',
        'CFBundleShortVersionString',
        'raw',
        '/Applications/Acme Claude.app/Contents/Info.plist',
      ],
    });
    expect(desktop.mcpServerNames?.()).toEqual([
      'Acme_Search',
      'Acme_Mail',
      'Acme_Wiki',
      'Acme_Archive',
      'Acme_Calendar',
    ]);
    expect(desktop.mcpServerLabels?.()).toEqual({ Acme_Search: 'acme' });
    // Read-only by default. Unselected connectors, stale keys of removed
    // tools, and disconnected connectors are all blocked.
    expect(account.permissions).toEqual({
      'srv-search:search': true,
      'srv-search:search:always': true,
      'srv-search:create_doc': false,
      'srv-search:create_doc:always': false,
      'srv-mail:send_mail': false,
      'srv-mail:send_mail:always': false,
      'srv-wiki:stale_tool': false,
      'srv-archive:legacy': false,
      'srv-calendar:list_events': false,
      'srv-calendar:list_events:always': false,
      'unmanaged:tool': true,
    });
    // The page program asks as the page's active organization, with cookies,
    // and never asks a disconnected connector for its tools.
    const reads = account.requests.filter((r) => r.method === 'GET');
    expect(
      reads.every(
        (r) =>
          r.credentials === 'include' &&
          r.headers['x-organization-uuid'] === 'org-acme'
      )
    ).toBe(true);
    expect(
      account.requests.some((r) => r.path.includes('srv-archive/tools'))
    ).toBe(false);
    expect(account.patches()).toHaveLength(1);
    expect(
      new Set(devtools.sockets).size === 1 &&
        devtools.sockets[0] === `ws://127.0.0.1:${PORT}/devtools/page/acme`
    ).toBe(true);
    // The journal records only what changed, so a crash can be undone.
    expect(JSON.parse(await readFile(journal(), 'utf8'))).toMatchObject({
      accountId: 'account-acme',
      organizationId: 'org-acme',
      original: {
        'srv-search:search': false,
        'srv-search:search:always': null,
        'srv-mail:send_mail': true,
      },
    });

    await drive(session.dispose());
    expect(account.permissions).toEqual(account.original);
    await expect(stat(journal())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('mirrors only a submitted task, across event pages, and stops mirroring on dispose', async () => {
    const desktop = adapter();
    const startedAtMs = Date.now();
    const session = await prepare(desktop);
    account.sessions.push(
      {
        id: 'cse_yesterday',
        created_at: now(-86_400_000),
        last_event_at: now(-86_400_000),
        events: [],
      },
      { id: 'cse_bad/../../id', created_at: now(), events: [] }
    );
    // A prewarmed VM: setup only, no submitted prompt yet.
    const prewarmed: CloudSession = {
      id: 'cse_trial1',
      created_at: now(-60_000),
      last_event_at: now(),
      events: [
        {
          source: 'client',
          created_at: now(),
          payload: {
            type: 'user',
            uuid: 'setup',
            shouldQuery: false,
            message: { role: 'user', content: 'workspace context' },
          },
        },
        {
          source: 'server',
          created_at: now(),
          payload: {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 0,
            result: '',
            user_message_uuids: ['setup'],
          },
        },
      ],
    };
    account.sessions.unshift(prewarmed);
    await pollMirror();
    expect(await readdir(desktop.dataDirectory({}))).toEqual([]);

    const submitting = desktop.submit(PROMPT, {
      deadlineAt: Date.now() + 60_000,
    });
    await drive(submitting);
    // The deep link opens a fresh Cowork task before the planner types.
    expect(host.commands.at(-1)).toEqual({
      file: '/usr/bin/open',
      args: ['claude://cowork/new'],
    });
    expect(base.submit).toHaveBeenCalledOnce();
    expect(base.submit).toHaveBeenCalledWith(PROMPT, {
      deadlineAt: expect.any(Number),
    });

    prewarmed.events.push(
      ...promptEvents({ tools: [SEARCH] }, [
        toolUse('call-1', SEARCH, { query: 'launch plan' }),
        toolResult('call-1', 'Acme launch plan v2'),
      ])
    );
    prewarmed.last_event_at = now();
    const transcript = await mirrored(desktop, startedAtMs);
    expect(transcript.candidate.id).toBe('local_cse_trial1');
    expect(transcript.binding).toEqual({ kind: 'exact-initial-prompt' });
    await desktop.bindSession!(transcript);
    expect(transcript.toolCalls).toMatchObject([
      {
        name: 'search',
        server: 'Acme_Search',
        arguments: { query: 'launch plan' },
      },
    ]);
    // All 7 events, fetched 2 per page, and the setup-only result dropped.
    const audit = (
      await readFile(
        join(transcript.candidate.sessionDir, 'audit.jsonl'),
        'utf8'
      )
    )
      .trim()
      .split('\n');
    expect(audit).toHaveLength(6);
    expect(account.requests.some((r) => r.path.includes('cursor=6'))).toBe(
      true
    );
    expect(
      account.requests.some((r) => r.path.includes('cse_yesterday/events'))
    ).toBe(false);
    expect(account.requests.some((r) => r.path.includes('cse_bad'))).toBe(
      false
    );
    expect(await readdir(desktop.dataDirectory({}))).toEqual([
      'local_cse_trial1',
      'local_cse_trial1.json',
    ]);

    await drive(session.dispose());
    const requests = account.requests.length;
    account.sessions.unshift({
      id: 'cse_after',
      created_at: now(),
      last_event_at: now(),
      events: promptEvents({ tools: [] }),
    });
    await pollMirror();
    expect(account.requests).toHaveLength(requests);
    expect(await readdir(desktop.dataDirectory({}))).not.toContain(
      'local_cse_after.json'
    );
  });

  it('records a passed policy receipt beside the mirrored session', async () => {
    const desktop = adapter();
    const startedAtMs = Date.now();
    await prepare(desktop);
    const transcript = await finishTrial(
      desktop,
      promptEvents({ tools: ['Read', SEARCH] }, [
        toolUse('call-1', SEARCH),
        toolResult('call-1', 'ok'),
      ]),
      startedAtMs
    );
    await drive(desktop.validateTranscript!(transcript));
    expect(await receipt(transcript)).toMatchObject({
      mode: 'first-party',
      serverLabels: { Acme_Search: 'acme' },
      effective: {
        default: 'block',
        failOnApproval: true,
        servers: { 'srv-search': { policy: 'read-only' } },
      },
      expectedAllowedTools: [SEARCH],
      expectedBlockedTools: ['mcp__Acme_Calendar__list_events', SEND, CREATE],
      automaticHitlEnabled: false,
      settingsVerified: true,
      verification: 'passed',
      observedAllowedTools: [SEARCH],
      catalogComplete: true,
      approvalRequests: 0,
    });
  });

  it('keeps a failed receipt when the task saw a blocked tool, even after the session is mirrored again', async () => {
    const desktop = adapter();
    const startedAtMs = Date.now();
    await prepare(desktop);
    const events = promptEvents(
      {
        tools: [SEARCH],
        mcp_servers: [{ name: 'Acme_Search', status: 'connected' }],
      },
      [
        toolUse('find', 'ToolSearch', { query: 'mail' }),
        toolResult('find', [{ type: 'tool_reference', tool_name: SEND }]),
      ]
    );
    const transcript = await finishTrial(desktop, events, startedAtMs);
    await expect(
      drive(desktop.validateTranscript!(transcript))
    ).rejects.toThrow(`Unexpected: ${SEND}`);
    const failed = await receipt(transcript);
    expect(failed).toMatchObject({
      mode: 'first-party',
      settingsVerified: true,
      verification: 'failed',
      error: expect.stringContaining(SEND),
    });
    // Cloud events keep arriving; the mirror rewrites the session, not the receipt.
    const auditPath = join(transcript.candidate.sessionDir, 'audit.jsonl');
    const before = await readFile(auditPath, 'utf8');
    account.sessions[0]!.events.push({
      source: 'server',
      created_at: now(),
      payload: {
        type: 'assistant',
        message: { role: 'assistant', content: 'late' },
      },
    });
    await eventually(async () =>
      expect(await readFile(auditPath, 'utf8')).not.toBe(before)
    );
    expect(await receipt(transcript)).toEqual(failed);
  });

  it('fails the trial when the account changed mid-run, and leaves the concurrent edit and its journal on dispose', async () => {
    const desktop = adapter();
    const startedAtMs = Date.now();
    const session = await prepare(desktop);
    const transcript = await finishTrial(
      desktop,
      promptEvents({ tools: [SEARCH] }),
      startedAtMs
    );
    // Someone enables the write tool in another tab.
    account.permissions['srv-search:create_doc'] = true;
    await expect(
      drive(desktop.validateTranscript!(transcript))
    ).rejects.toThrow('did not persist');
    expect(await receipt(transcript)).toMatchObject({
      settingsVerified: false,
      verification: 'failed',
      error: expect.stringContaining('did not persist'),
    });

    await expect(drive(session.dispose())).rejects.toThrow(
      `1 concurrent edits. Recovery journal retained at ${journal()}`
    );
    // The other person's value stays; MST's own changes are undone.
    expect(account.permissions).toEqual({
      ...account.original,
      'srv-search:create_doc': true,
    });
    await expect(stat(journal())).resolves.toBeDefined();
  });

  it('accepts a deferred connector inventory without counting its unloaded tools as missing', async () => {
    const desktop = adapter();
    const startedAtMs = Date.now();
    await prepare(desktop);
    const transcript = await finishTrial(
      desktop,
      promptEvents({
        tools: ['Read', 'ToolSearch'],
        mcp_servers: [{ name: 'Acme_Search', status: 'pending' }],
      }),
      startedAtMs
    );
    await drive(desktop.validateTranscript!(transcript));
    expect(await receipt(transcript)).toMatchObject({
      verification: 'passed',
      pendingServers: ['Acme_Search'],
      catalogComplete: false,
      unobservedAllowedTools: [SEARCH],
    });

    // A deferred inventory does not hide a blocked tool ToolSearch loads.
    account.sessions.length = 0;
    await rm(desktop.dataDirectory({}), { recursive: true });
    await mkdir(desktop.dataDirectory({}));
    const loaded = await finishTrial(
      desktop,
      promptEvents(
        {
          tools: ['ToolSearch'],
          mcp_servers: [{ name: 'Acme_Search', status: 'pending' }],
        },
        [
          toolUse('find', 'ToolSearch', { query: 'acme' }),
          toolResult('find', [
            { type: 'tool_reference', tool_name: SEARCH },
            { type: 'tool_reference', tool_name: CREATE },
          ]),
        ]
      ),
      startedAtMs
    );
    await expect(drive(desktop.validateTranscript!(loaded))).rejects.toThrow(
      `Unexpected: ${CREATE}`
    );
    expect(await receipt(loaded)).toMatchObject({ verification: 'failed' });
  });

  it('never hands an approval to automatic HITL under the default failOnApproval', async () => {
    const desktop = adapter();
    const options = { deadlineAt: Date.now() + 60_000 };
    // Not even before a session is prepared or after it is disposed.
    await expect(desktop.handleHitl(options)).resolves.toEqual({
      status: 'hitl_checked',
      action_count: 0,
    });
    const session = await prepare(desktop);
    await expect(desktop.handleHitl(options)).resolves.toEqual({
      status: 'hitl_checked',
      action_count: 0,
    });
    await drive(session.dispose());
    await expect(desktop.handleHitl(options)).resolves.toEqual({
      status: 'hitl_checked',
      action_count: 0,
    });
    expect(base.handleHitl).not.toHaveBeenCalled();
  });

  it('only answers questions and declines approval cards under the default failOnApproval', async () => {
    const desktop = adapter();
    const session = await prepare(desktop);
    const pendingQuestion = vi.fn(async () => undefined);
    const options = {
      deadlineAt: Date.now() + 60_000,
      approveWriteTools: true,
      pendingQuestion,
    };
    await desktop.handleHitl(options);
    expect(base.handleHitl).toHaveBeenCalledWith({
      ...options,
      approveWriteTools: false,
      questionsOnly: true,
      declineApprovals: true,
    });
    await drive(session.dispose());
  });

  it('uses automatic HITL only when the eval asks for approvals', async () => {
    const desktop = adapter({
      failOnApproval: false,
      servers: { acme: { policy: 'read-only', tools: { search: 'ask' } } },
    });
    const startedAtMs = Date.now();
    await prepare(desktop);
    expect(account.permissions).toMatchObject({
      'srv-search:search': true,
      'srv-search:search:always': false,
    });
    const options = { deadlineAt: Date.now() + 60_000, task: PROMPT };
    await expect(desktop.handleHitl(options)).resolves.toEqual({
      status: 'hitl_checked',
      action_count: 1,
    });
    expect(base.handleHitl).toHaveBeenCalledWith(options);
    const transcript = await finishTrial(
      desktop,
      promptEvents({ tools: [SEARCH] }),
      startedAtMs
    );
    await drive(desktop.validateTranscript!(transcript));
    expect(await receipt(transcript)).toMatchObject({
      automaticHitlEnabled: true,
      verification: 'passed',
    });
  });

  it('refuses a write-capable policy without a writes declaration before changing the account', async () => {
    const desktop = adapter({ servers: { acme: { policy: 'allow-all' } } });
    await expect(
      drive(
        desktop.prepare({
          evalConfig: { name: 'acme-1p', datasets: [], servers: [SERVER] },
          env,
        })
      )
    ).rejects.toThrow('Declare writes.acme');
    expect(account.patches()).toEqual([]);
    expect(account.permissions).toEqual(account.original);
    await expect(stat(journal())).rejects.toMatchObject({ code: 'ENOENT' });

    const declared = adapter(
      { servers: { acme: { policy: 'allow-all' } } },
      { acme: 'unguarded' }
    );
    const session = await prepare(declared);
    expect(account.permissions).toMatchObject({
      'srv-search:search:always': true,
      'srv-search:create_doc': true,
      'srv-search:create_doc:always': true,
      'srv-mail:send_mail': false,
    });
    await drive(session.dispose());
    expect(account.permissions).toEqual(account.original);
  });

  it('blocks every saved key of a connected connector whose inventory cannot be read, then restores it', async () => {
    account.servers.find((s) => s.uuid === 'srv-wiki')!.toolsStatus = 500;
    const session = await prepare(adapter());
    expect(account.permissions['srv-wiki:stale_tool']).toBe(false);
    await drive(session.dispose());
    expect(account.permissions).toEqual(account.original);
    await expect(stat(journal())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('restores the account when the session folder cannot be prepared', async () => {
    const fault = Object.assign(new Error('EACCES: permission denied'), {
      code: 'EACCES',
    });
    host.faults.set(`rm ${sessionsDir()}`, fault);
    const desktop = adapter({
      failOnApproval: false,
      servers: { acme: { policy: 'read-only', tools: { search: 'ask' } } },
    });
    await expect(
      drive(
        desktop.prepare({
          evalConfig: { name: 'acme-1p', datasets: [], servers: [SERVER] },
          env,
        })
      )
    ).rejects.toBe(fault);
    expect(account.patches()).toHaveLength(2);
    expect(account.permissions).toEqual(account.original);
    await expect(stat(journal())).rejects.toMatchObject({ code: 'ENOENT' });
    // No mirror was left polling the account, and no stale plan approves.
    const requests = account.requests.length;
    await pollMirror();
    expect(account.requests).toHaveLength(requests);
    await expect(
      desktop.handleHitl({ deadlineAt: Date.now() + 60_000 })
    ).resolves.toEqual({ status: 'hitl_checked', action_count: 0 });
    expect(base.handleHitl).not.toHaveBeenCalled();
  });

  it('reports both the setup failure and a failed restore, and keeps the journal', async () => {
    host.faults.set(
      `mkdir ${sessionsDir()}`,
      Object.assign(new Error('ENOSPC: no space left on device'), {
        code: 'ENOSPC',
      })
    );
    // The restore's write is refused.
    account.afterPatch = () => {
      account.patchStatus = 500;
    };
    const failure = await drive(
      adapter().prepare({
        evalConfig: { name: 'acme-1p', datasets: [], servers: [SERVER] },
        env,
      })
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    const errors = (failure as AggregateError).errors.map(String);
    expect(errors[0]).toContain('ENOSPC');
    expect(errors[1]).toContain('updating connector permissions failed (500)');
    expect((failure as Error).message).toContain(journal());
    expect((failure as Error).message).toContain('ENOSPC');
    expect((failure as Error).message).toContain(
      'updating connector permissions failed (500)'
    );
    await expect(stat(journal())).resolves.toBeDefined();
  });

  it.each(['identity', 'expected-value', 'bootstrap'] as const)(
    'marks only a proven page preflight %s rejection as not dispatched',
    async (rejection) => {
      let bootstraps = 0;
      account.beforeRequest = (request) => {
        if (request.path !== '/api/bootstrap' || ++bootstraps !== 2) return;
        // Inventory's bootstrap was first; this is PATCH's own preflight.
        if (rejection === 'identity') account.accountId = 'account-other';
        if (rejection === 'expected-value') {
          // A concurrent value that is neither MST's plan nor the original.
          account.permissions['srv-calendar:list_events'] = true;
        }
        if (rejection === 'bootstrap') account.bootstrapStatus = 503;
      };
      await expect(
        drive(
          adapter().prepare({
            evalConfig: { name: 'preflight', datasets: [], servers: [SERVER] },
            env,
          })
        )
      ).rejects.toThrow(
        rejection === 'identity'
          ? 'account_changed'
          : rejection === 'bootstrap'
            ? '503'
            : 'permissions_changed_concurrently'
      );
      // Recovery may retain a conflict/identity failure, but must not report an
      // unknown write: the trusted page proved fetch(PATCH) never ran.
      const retained = await readFile(journal(), 'utf8').catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return undefined;
          throw error;
        }
      );
      if (retained) expect(JSON.parse(retained).pendingWrite).toBeUndefined();
      expect(account.patches()).toEqual([]);
    }
  );

  it('treats a 4xx PATCH refusal as not applied, so recovery stays automatic', async () => {
    account.patchStatus = 403;
    await expect(
      drive(
        adapter().prepare({
          evalConfig: { name: 'refused', datasets: [], servers: [SERVER] },
          env,
        })
      )
    ).rejects.toThrow('HTTP 403');
    const retained = await readFile(journal(), 'utf8').catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      }
    );
    if (retained) expect(JSON.parse(retained).pendingWrite).toBeUndefined();
    // Nothing was applied; a later restore needs no manual resolution.
    expect(account.permissions).toEqual(account.original);
    account.patchStatus = 202;
    await expect(drive(restoreClaudeAiConnectors(env))).resolves.not.toThrow();
  });

  it('retries a transient claude.ai refusal instead of failing the run', async () => {
    let bootstraps = 0;
    account.beforeRequest = (request) => {
      if (request.path !== '/api/bootstrap') return;
      // One browser check, then claude.ai answers again.
      account.bootstrapStatus = ++bootstraps === 1 ? 403 : 200;
    };
    const prepared = await drive(
      adapter().prepare({
        evalConfig: { name: 'transient', datasets: [], servers: [SERVER] },
        env,
      })
    );
    expect(prepared).toBeDefined();
    expect(bootstraps).toBeGreaterThan(1);
  });

  it('retains an unknown permission write after a generic post-dispatch abort instead of accepting matching readback', async () => {
    account.afterPatch = () => {
      throw new Error('AbortError: response lost after dispatch');
    };
    await expect(
      drive(
        adapter().prepare({
          evalConfig: { name: 'unknown', datasets: [], servers: [SERVER] },
          env,
        })
      )
    ).rejects.toThrow('permission write outcome is unknown');
    expect(account.patches()).toHaveLength(1);
    expect(
      JSON.parse(await readFile(journal(), 'utf8')).pendingWrite.purpose
    ).toBe('configure');
    // Even restoring the old values by hand does not waive a delayed write.
    account.permissions = structuredClone(account.original);
    await expect(drive(restoreClaudeAiConnectors(env))).rejects.toThrow(
      'permission write outcome is unknown'
    );
    expect(account.patches()).toHaveLength(1);
  });

  it('undoes a crashed run from its journal before configuring the next one', async () => {
    account.permissions['srv-mail:send_mail'] = false;
    await mkdir(join(host.home, '.mcp-server-tester'), { recursive: true });
    await writeFile(
      journal(),
      JSON.stringify({
        version: 2,
        accountId: 'account-acme',
        organizationId: 'org-acme',
        original: { 'srv-mail:send_mail': true },
        applied: { 'srv-mail:send_mail': false },
      })
    );
    const session = await prepare(adapter());
    expect(account.patches()[0]).toEqual({
      enabled_mcp_tools: { 'srv-mail:send_mail': true },
    });
    await drive(session.dispose());
    expect(account.permissions).toEqual(account.original);
  });

  it('opens claude.ai in the source Chrome when it has no claude.ai tab, once', async () => {
    devtools.targets = [
      { type: 'service_worker', url: 'https://claude.ai/sw.js' },
      { type: 'page', url: 'chrome://newtab/' },
    ];
    const session = await prepare(adapter());
    expect(devtools.opened).toBe(1);
    expect(devtools.sockets.at(-1)).toBe(
      `ws://127.0.0.1:${PORT}/devtools/page/opened`
    );
    await drive(session.dispose());
    expect(devtools.opened).toBe(1);
  });

  it('fails with sign-in steps, without touching the account, when claude.ai cannot be read', async () => {
    const attempt = () =>
      drive(
        adapter().prepare({
          evalConfig: { name: 'acme-1p', datasets: [], servers: [SERVER] },
          env,
        })
      );
    account.listStatus = 401;
    await expect(attempt()).rejects.toThrow(
      /refused the Cowork session list \(HTTP 401\): sign in again\. Start Chrome/
    );
    account.listStatus = 200;
    account.origin = 'https://evil.test';
    await expect(attempt()).rejects.toThrow('wrong_origin');
    account.origin = 'https://claude.ai';
    devtools.targets = [
      {
        type: 'page',
        url: 'https://claude.ai/new',
        webSocketDebuggerUrl: `ws://192.0.2.1:${PORT}/devtools/page/acme`,
      },
    ];
    await expect(attempt()).rejects.toThrow(
      `No claude.ai page is open in the Chrome on port ${PORT}`
    );
    devtools.listening = false;
    await expect(attempt()).rejects.toThrow(
      `No Chrome is listening on DevTools port ${PORT}`
    );
    expect(
      devtools.sockets.every((url) => url.startsWith('ws://127.0.0.1'))
    ).toBe(true);
    expect(
      account.requests.filter(
        (r) =>
          r.path !== '/v1/code/sessions?tags=product%3Acowork-remote&limit=1'
      )
    ).toEqual([]);
    expect(host.commands).toEqual([]);
  });

  /** The trial's cloud task, already finished, on the account. */
  function addTrial(events: CloudEvent[]): CloudSession {
    const session = {
      id: 'cse_trial1',
      created_at: now(-60_000),
      last_event_at: now(),
      events,
    };
    account.sessions.unshift(session);
    return session;
  }

  async function unbound(desktop: CoworkDesktop, startedAtMs: number) {
    expect(await readdir(desktop.dataDirectory({}))).toEqual([]);
    expect(
      await findMatchingClaudeSessions({
        dataDir: desktop.dataDirectory({}),
        snapshot: new Map(),
        startedAtMs,
        exactPrompt: PROMPT,
      })
    ).toEqual([]);
  }

  it.each([
    {
      failure: 'Chrome closes',
      fail: () => {
        devtools.listening = false;
      },
      heal: () => {
        devtools.listening = true;
      },
      cause: `No Chrome is listening on DevTools port ${PORT}`,
    },
    {
      failure: 'claude.ai signs out',
      fail: () => {
        account.listStatus = 401;
      },
      heal: () => {
        account.listStatus = 200;
      },
      cause:
        'claude.ai refused the Cowork session list (HTTP 401): sign in again',
    },
    {
      failure: 'the event fetch fails',
      fail: () => {
        account.eventsStatus = 500;
      },
      heal: () => {
        account.eventsStatus = 200;
      },
      cause: 'claude.ai session cse_trial1 failed (500).',
    },
  ])(
    'names why it records nothing when $failure after prepare, and records once it recovers',
    async ({ fail, heal, cause }) => {
      const desktop = adapter();
      const startedAtMs = Date.now();
      const session = await prepare(desktop);
      expect(session.recordingError?.()).toBeUndefined();
      fail();
      addTrial(promptEvents({ tools: [SEARCH] }));
      await eventually(async () =>
        expect(session.recordingError?.()).toContain(cause)
      );
      await pollMirror();
      expect(session.recordingError?.()).toContain(cause);
      await unbound(desktop, startedAtMs);

      heal();
      const transcript = await mirrored(desktop, startedAtMs);
      expect(transcript.candidate.id).toBe('local_cse_trial1');
      await eventually(async () =>
        expect(session.recordingError?.()).toBeUndefined()
      );
      await drive(session.dispose());
      expect(account.permissions).toEqual(account.original);
    }
  );

  it('fails instead of recording part of a session past the 10,000-event cap', async () => {
    account.eventPageSize = 500;
    const desktop = adapter();
    const startedAtMs = Date.now();
    const session = await prepare(desktop);
    const steps = Array.from({ length: 9_998 }, (_, step) => ({
      type: 'assistant',
      message: { role: 'assistant', content: `step ${step}` },
    }));
    const events = promptEvents({ tools: [SEARCH] }, steps);
    expect(events).toHaveLength(10_001);
    addTrial(events);
    await eventually(async () =>
      expect(session.recordingError?.()).toBe(
        'claude.ai session cse_trial1 has more events than MST reads (50 pages of 200, 10,000 events). ' +
          'MST does not record part of a session. Shorten the case so the task stays under the limit.'
      )
    );
    await unbound(desktop, startedAtMs);
    // 50 pages of 200, and never the 51st.
    const pages = account.requests.filter((r) =>
      r.path.startsWith('/v1/code/sessions/cse_trial1/events?')
    );
    expect(pages.every((r) => r.path.includes('limit=200'))).toBe(true);
    expect(pages.some((r) => r.path.includes('cursor=9800'))).toBe(true);
    expect(pages.some((r) => r.path.includes('cursor=10000'))).toBe(false);

    // At the cap exactly, the whole session is recorded.
    events.splice(5, 1);
    const transcript = await mirrored(desktop, startedAtMs);
    const audit = await readFile(
      join(transcript.candidate.sessionDir, 'audit.jsonl'),
      'utf8'
    );
    expect(audit.trim().split('\n')).toHaveLength(10_000);
    await eventually(async () =>
      expect(session.recordingError?.()).toBeUndefined()
    );
  });

  it.each([
    {
      paging: 'repeats a cursor',
      page: (start: number, end: number) => ({
        resume_cursor: start === 0 ? end : start,
      }),
      cause:
        'claude.ai returned a repeated event page cursor for session cse_trial1.',
    },
    {
      paging: 'cycles back to an earlier cursor',
      page: (start: number, end: number) => ({
        resume_cursor: start === 0 ? end : 0,
      }),
      cause:
        'claude.ai returned a repeated event page cursor for session cse_trial1.',
    },
    {
      paging: 'returns a cursor that is not a string or number',
      page: (_start: number, end: number) => ({
        resume_cursor: { offset: end },
      }),
      cause:
        'claude.ai returned a malformed event page cursor for session cse_trial1.',
    },
    {
      paging: 'returns a page without a data array',
      page: () => ({ data: { events: [] } }),
      cause:
        'claude.ai returned an event page without a data array for session cse_trial1.',
    },
  ])('records nothing when claude.ai $paging', async ({ page, cause }) => {
    const desktop = adapter();
    const startedAtMs = Date.now();
    const session = await prepare(desktop);
    account.eventPage = page;
    addTrial(promptEvents({ tools: [SEARCH] }));
    await eventually(async () =>
      expect(session.recordingError?.()).toContain(cause)
    );
    expect(session.recordingError?.()).toContain(
      'MST does not record part of a session.'
    );
    await pollMirror();
    await unbound(desktop, startedAtMs);
  });

  /** Submit once, then bind the real mirror's unique exact-prompt candidate. */
  async function submitAndBind(desktop: CoworkDesktop, events: CloudEvent[]) {
    const startedAtMs = Date.now();
    await drive(desktop.submit(PROMPT, { deadlineAt: Date.now() + 60_000 }));
    addTrial(events);
    const transcript = await eventually(async () => {
      const matches = await findMatchingClaudeSessions({
        dataDir: desktop.dataDirectory({}),
        snapshot: new Map(),
        startedAtMs,
        exactPrompt: PROMPT,
      });
      expect(matches).toHaveLength(1);
      return matches[0]!;
    });
    await desktop.bindSession!(transcript);
    return transcript;
  }

  it('mirrors a unified Claude task that only its conversation lists, ahead of older Cowork tasks', async () => {
    const desktop = adapter();
    const startedAtMs = Date.now();
    const session = await prepare(desktop);
    // Ten older Cowork tasks fill a listing of ten on their own.
    for (let index = 0; index < 10; index++)
      account.sessions.push({
        id: `cse_older${index}`,
        created_at: now(-3_600_000),
        last_event_at: now(-3_600_000),
        events: [],
      });
    await drive(desktop.submit(PROMPT, { deadlineAt: Date.now() + 60_000 }));
    account.sessions.push({
      id: 'cse_unified1',
      created_at: now(-1_000),
      last_event_at: now(),
      events: promptEvents({ tools: [SEARCH] }),
    });
    account.unlisted.add('cse_unified1');
    account.conversations.unshift(
      {
        uuid: 'conv-plain',
        name: 'Plain chat',
        created_at: now(),
        updated_at: now(),
        workspace_session_id: null,
      },
      {
        uuid: 'conv-1',
        name: 'Launch plan',
        created_at: now(-1_000),
        updated_at: now(),
        workspace_session_id: 'cse_unified1',
      },
      {
        uuid: 'conv-old',
        name: 'Old',
        created_at: now(-3_600_000),
        updated_at: now(-3_600_000),
        workspace_session_id: 'cse_older0',
      }
    );
    const transcript = await mirrored(desktop, startedAtMs);
    expect(transcript.candidate.id).toBe('local_cse_unified1');
    expect(transcript.binding).toEqual({ kind: 'exact-initial-prompt' });
    await desktop.bindSession!(transcript);
    expect(transcript.toolCalls).toMatchObject([]);
    expect(
      account.requests.some((r) => r.path.includes('cse_older0/events'))
    ).toBe(false);
    await drive(session.dispose());
    expect(account.permissions).toEqual(account.original);
  });

  it('reports a failed conversation listing instead of missing unified tasks', async () => {
    const desktop = adapter();
    const startedAtMs = Date.now();
    const session = await prepare(desktop);
    account.conversationsStatus = 503;
    await drive(desktop.submit(PROMPT, { deadlineAt: Date.now() + 60_000 }));
    await pollMirrorUntil(
      () =>
        account.requests.some((request) =>
          request.path.includes('/chat_conversations?')
        ),
      'the conversation listing'
    );
    expect(session.recordingError?.()).toBe(
      'claude.ai the Cowork session list failed (503).'
    );
    account.conversationsStatus = 200;
    const transcript = await finishTrial(
      desktop,
      promptEvents({ tools: [SEARCH] }),
      startedAtMs
    );
    await desktop.bindSession!(transcript);
    await drive(session.dispose());
  });

  it.each(['list-error', 'omitted'] as const)(
    'keeps mirroring the bound task when the session list is %s, with task-specific diagnostics',
    async (mode) => {
      const desktop = adapter();
      const startedAtMs = Date.now();
      const session = await prepare(desktop);
      const events = promptEvents({ tools: [SEARCH] });
      const terminal = events.pop()!;
      const bound = await submitAndBind(desktop, events);
      expect(bound.isComplete).toBe(false);
      // A listed bound task remains readable even with stale list activity.
      account.sessions.find(
        (trial) => trial.id === 'cse_trial1'
      )!.last_event_at = now(-60_000);
      events.push({
        source: 'server',
        created_at: now(),
        payload: {
          type: 'assistant',
          message: { role: 'assistant', content: 'Bound task still running' },
        },
      });
      await eventually(async () =>
        expect(
          await readFile(
            join(bound.candidate.sessionDir, 'audit.jsonl'),
            'utf8'
          )
        ).toContain('Bound task still running')
      );
      if (mode === 'list-error') account.listStatus = 500;
      else {
        account.sessions.unshift(
          ...Array.from({ length: 10 }, (_, index) => ({
            id: `cse_newer_${index}`,
            created_at: now(),
            last_event_at: now(),
            events: [],
          }))
        );
        account.eventsStatusBySession.set('cse_newer_0', 502);
      }
      // Let the list lose the task before its result arrives. The synthetic
      // bound summary has no activity timestamp and must still be read.
      const requests = account.requests.length;
      await pollMirrorUntil(() => {
        const after = account.requests.slice(requests);
        const listed = after.findIndex(
          (request) =>
            new URL(request.path, 'https://claude.ai').pathname ===
            '/v1/code/sessions'
        );
        return (
          listed >= 0 &&
          after
            .slice(listed + 1)
            .some((request) =>
              request.path.startsWith('/v1/code/sessions/cse_trial1/events?')
            )
        );
      }, 'read the bound task after the list lost it');
      events.push(terminal);
      const completed = await mirrored(desktop, startedAtMs);
      expect(completed.candidate.id).toBe('local_cse_trial1');
      expect(session.recordingError?.()).toBeUndefined();

      // A bound-task fetch failure must win over list/unrelated errors, and
      // clearing it must return to a clean diagnostic without fixing the list.
      account.eventsStatusBySession.set('cse_trial1', 503);
      await eventually(async () =>
        expect(session.recordingError?.()).toBe(
          'claude.ai session cse_trial1 failed (503).'
        )
      );
      account.eventsStatusBySession.delete('cse_trial1');
      await eventually(async () =>
        expect(session.recordingError?.()).toBeUndefined()
      );
      await drive(session.dispose());
      expect(account.permissions).toEqual(account.original);
    }
  );

  it('retains an active task across timeout cleanup, reset and restart without restoring or submitting again', async () => {
    base.reset = vi.fn(async () => {});
    const desktop = adapter();
    const session = await prepare(desktop);
    const events = promptEvents({ tools: [SEARCH] });
    const terminal = events.pop()!;
    const bound = await submitAndBind(desktop, events);
    expect(bound.isComplete).toBe(false);
    expect(JSON.parse(await readFile(journal(), 'utf8'))).toMatchObject({
      pendingTask: { sessionId: 'cse_trial1', startedAt: expect.any(String) },
    });
    const commands = host.commands.length;
    const patches = account.patches().length;
    await expect(drive(session.dispose())).rejects.toThrow(
      'no terminal native result'
    );
    await expect(
      drive(desktop.reset!({ deadlineAt: Date.now() + 1_000 }))
    ).rejects.toThrow('no terminal native result');
    await expect(drive(session.restart!())).rejects.toThrow(
      'no terminal native result'
    );
    await expect(
      drive(desktop.submit('another task', { deadlineAt: Date.now() + 1_000 }))
    ).rejects.toThrow('no terminal native result');
    expect(base.reset).not.toHaveBeenCalled();
    expect(base.submit).toHaveBeenCalledOnce();
    expect(host.commands).toHaveLength(commands);
    expect(account.patches()).toHaveLength(patches);
    expect(account.permissions).not.toEqual(account.original);
    await expect(stat(journal())).resolves.toBeDefined();

    // Neither disappearance from the list nor a supplied completion flag proves it.
    account.listStatus = 500;
    await expect(
      drive(desktop.validateTranscript!({ ...bound, isComplete: true }))
    ).rejects.toThrow('no terminal native result');
    events.push(terminal);
    // The exact bound event reader works independently of listing/app state.
    await drive(session.dispose());
    expect(account.permissions).toEqual(account.original);
    await expect(stat(journal())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('persists unbound intent before submit, then binds the one session its prompt started after a rejected submission', async () => {
    base.reset = vi.fn(async () => {});
    base.submit.mockImplementationOnce(async () => {
      expect(JSON.parse(await readFile(journal(), 'utf8'))).toMatchObject({
        pendingTask: { startedAt: expect.any(String) },
      });
      throw new Error(
        'Computer Use permission rejected after possible dispatch'
      );
    });
    const desktop = adapter();
    const session = await prepare(desktop);
    await expect(
      drive(desktop.submit(PROMPT, { deadlineAt: Date.now() + 1_000 }))
    ).rejects.toThrow('permission rejected');
    addTrial(promptEvents({ tools: [SEARCH] }));
    await pollMirror();
    // The one session since holds its prompt: it is the task, and it ended.
    await drive(session.dispose());
    expect(base.submit).toHaveBeenCalledOnce();
    expect(account.permissions).toEqual(account.original);
    await expect(stat(journal())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a similar-prompt fallback instead of binding the wrong cloud task', async () => {
    const desktop = adapter();
    const session = await prepare(desktop);
    await drive(desktop.submit(PROMPT, { deadlineAt: Date.now() + 60_000 }));
    const events = promptEvents({ tools: [SEARCH] });
    events[0]!.payload.message = { role: 'user', content: `${PROMPT}!` };
    addTrial(events);
    const candidate = await eventually(async () => {
      const matches = await findMatchingClaudeSessions({
        dataDir: desktop.dataDirectory({}),
        snapshot: new Map(),
        startedAtMs: Date.now() - 10_000,
        exactPrompt: PROMPT,
      });
      expect(matches).toHaveLength(1);
      return matches[0]!;
    });
    expect(candidate.binding?.kind).toBe('only-new-session');
    await expect(desktop.bindSession!(candidate)).rejects.toThrow(
      'refusing to guess'
    );
    await expect(drive(session.dispose())).rejects.toThrow(/unbound/);
    expect(account.patches()).toHaveLength(1);
  });

  it.each(['success', 'cancelled'] as const)(
    'accepts a native %s result, clears the task before policy rejection, and permits a reset',
    async (terminal) => {
      base.reset = vi.fn(async () => {});
      const desktop = adapter();
      const session = await prepare(desktop);
      const events = promptEvents({ tools: [SEARCH, SEND] });
      if (terminal === 'cancelled')
        events.at(-1)!.payload = {
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          terminal_reason: 'cancelled',
        };
      const transcript = await submitAndBind(desktop, events);
      await expect(
        drive(desktop.validateTranscript!(transcript))
      ).rejects.toThrow('Unexpected:');
      expect(
        JSON.parse(await readFile(journal(), 'utf8')).pendingTask
      ).toBeUndefined();
      await drive(desktop.reset!({ deadlineAt: Date.now() + 1_000 }));
      expect(base.reset).toHaveBeenCalledOnce();
      await drive(session.dispose());
      expect(account.permissions).toEqual(account.original);
    }
  );

  it.each([false, true])(
    'does not accept a setup-only result (is_error: %s) as terminal evidence',
    async (isError) => {
      const desktop = adapter();
      const session = await prepare(desktop);
      const events = promptEvents({ tools: [SEARCH] });
      events.pop();
      events.unshift({
        source: 'client',
        created_at: now(),
        payload: {
          type: 'user',
          uuid: 'setup',
          shouldQuery: false,
          message: { role: 'user', content: 'setup' },
        },
      });
      events.push({
        source: 'server',
        created_at: now(),
        payload: {
          type: 'result',
          subtype: isError ? 'error_during_execution' : 'success',
          is_error: isError,
          num_turns: 0,
          result: '',
          user_message_uuids: ['setup'],
        },
      });
      await submitAndBind(desktop, events);
      await expect(drive(session.dispose())).rejects.toThrow(
        'no terminal native result'
      );
      expect(account.patches()).toHaveLength(1);
    }
  );

  it.each(['http', 'cap'] as const)(
    'isolates an unrelated pre-run %s failure from healthy recording and retains the actual trial error',
    async (failure) => {
      const desktop = adapter();
      const session = await prepare(desktop);
      const old = promptEvents({ tools: [] });
      for (const event of old) event.created_at = now(-60_000);
      if (failure === 'cap') {
        account.eventPageSize = 200;
        old.push(
          ...Array.from({ length: 10_001 }, () => ({
            source: 'server',
            created_at: now(-1_000),
            payload: { type: 'assistant' },
          }))
        );
      } else account.eventsStatusBySession.set('cse_unrelated', 500);
      const unrelated = {
        id: 'cse_unrelated',
        created_at: now(-60_000),
        last_event_at: now(-1_000),
        events: old,
      };
      account.sessions.push(unrelated);
      await eventually(async () =>
        expect(session.recordingError?.()).toContain('cse_unrelated')
      );
      const startedAtMs = Date.now();
      await drive(desktop.submit(PROMPT, { deadlineAt: Date.now() + 60_000 }));
      // Put the broken unrelated session first; it must not starve the trial.
      account.sessions.push({
        id: 'cse_trial1',
        created_at: now(),
        last_event_at: now(),
        events: promptEvents({ tools: [SEARCH] }),
      });
      const transcript = await mirrored(desktop, startedAtMs);
      await desktop.bindSession!(transcript);
      expect(session.recordingError?.()).toBeUndefined();
      await drive(desktop.validateTranscript!(transcript));
      await pollMirror();
      expect(session.recordingError?.()).toBeUndefined();
      account.eventsStatusBySession.set('cse_trial1', 503);
      await eventually(async () =>
        expect(session.recordingError?.()).toContain('cse_trial1 failed (503)')
      );
      expect(session.recordingError?.()).not.toContain('cse_unrelated');
      account.eventsStatusBySession.delete('cse_trial1');
      await drive(session.dispose());
      expect(account.permissions).toEqual(account.original);
    }
  );

  it('restarts by quitting Claude and opening the prepared app path', async () => {
    const session = await prepare(adapter());
    const quit = {
      file: '/usr/bin/osascript',
      args: ['-e', 'tell application "Claude" to quit'],
    };
    const relaunch = {
      file: '/usr/bin/open',
      args: ['-a', '/Applications/Acme Claude.app'],
    };
    host.commands.length = 0;
    const restarting = session.restart!();
    // The durable task check reads the journal before any app action.
    await vi.waitFor(() => expect(host.commands).toEqual([quit]));
    // Claude gets time to quit before it is opened again.
    await vi.advanceTimersByTimeAsync(2_900);
    expect(host.commands).toEqual([quit]);
    await drive(restarting);
    expect(host.commands).toEqual([quit, relaunch]);

    // A Claude that is not running cannot quit; it is still opened.
    host.commands.length = 0;
    host.commandFaults.set(
      `${quit.file} ${quit.args.join(' ')}`,
      new Error('Claude is not running')
    );
    await drive(session.restart!());
    expect(host.commands).toEqual([quit, relaunch]);

    // A failed relaunch fails the restart.
    host.commandFaults.set(
      `${relaunch.file} ${relaunch.args.join(' ')}`,
      new Error('Unable to find application named Acme Claude')
    );
    await expect(drive(session.restart!())).rejects.toThrow(
      'Unable to find application named Acme Claude'
    );
  });

  it('does not hand the prompt to the planner when the Cowork deep link fails', async () => {
    const desktop = adapter();
    await prepare(desktop);
    host.commandFaults.set(
      '/usr/bin/open claude://cowork/new',
      new Error('No application knows how to open claude://cowork/new')
    );
    await expect(
      drive(desktop.submit(PROMPT, { deadlineAt: Date.now() + 60_000 }))
    ).rejects.toThrow('No application knows how to open claude://cowork/new');
    expect(base.submit).not.toHaveBeenCalled();
  });

  describe('source-host account control (offline, real durable transaction)', () => {
    const authorization = {
      attached: true,
      dedicatedAccount: true,
      designatedSourceHost: true,
    } as const;
    function bundle(): ShardBundle {
      return {
        runId: 'source-owned-run',
        shard: { index: 0, count: 1 },
        mst: 'test',
        plugins: [],
        tokenServers: [],
        evalConfig: { name: 'account', datasets: [] },
        batches: [
          {
            variant: { name: 'read-only' },
            requests: [
              {
                caseId: 'search',
                trial: 0,
                config: { type: 'cowork', mode: 'first-party' },
                input: { prompt: PROMPT, servers: [SERVER] },
              },
            ],
          },
        ],
      };
    }
    async function controller(input = bundle()) {
      const control = await drive(
        createCoworkAccountControl({
          bundle: input,
          sourceIdentity: {
            accountId: 'account-acme',
            organizationId: 'org-acme',
          },
          authorization,
          env,
        })
      );
      open.push(() => control.disconnect());
      let id = 0;
      async function call(command: CoworkCloudControlCommand) {
        return drive(
          control.dispatch({
            protocol: COWORK_CLOUD_CONTROL_PROTOCOL,
            id: ++id,
            ...command,
          })
        );
      }
      return { control, call };
    }
    const leasePath = () =>
      join(host.home, '.mcp-server-tester', 'cowork-desktop-macos.lock');
    async function saved() {
      return JSON.parse(await readFile(journal(), 'utf8')) as Record<
        string,
        unknown
      >;
    }

    it.each(['base', 'variant', 'empty variant'] as const)(
      'rejects actual %s tool metadata on the effective worker config before leasing',
      async (location) => {
        const input = bundle();
        const variant = input.batches[0]!.variant;
        if (location === 'base') input.evalConfig.tools = {};
        else
          variant.tools =
            location === 'variant'
              ? { search: { description: 'changed description' } }
              : {};
        const effective = variantEvalConfig(input.evalConfig, variant);
        // This is the exact guard used by the worker's desktop adapter.
        expect(
          Boolean(effective.simulateWrites || effective.tools || variant.tools)
        ).toBe(true);
        await expect(controller(input)).rejects.toThrow(/tool metadata/);
        expect(account.requests).toEqual([]);
        await expect(stat(leasePath())).rejects.toMatchObject({
          code: 'ENOENT',
        });
      }
    );

    it('runs on Linux only for a detached run coordinator that holds the account', async () => {
      Object.defineProperty(process, 'platform', {
        ...platform,
        value: 'linux',
      });
      const options = {
        sourceIdentity: {
          accountId: 'account-acme',
          organizationId: 'org-acme',
        },
        env,
      };
      await expect(
        drive(
          createCoworkAccountControl({
            ...options,
            bundle: bundle(),
            authorization,
          })
        )
      ).rejects.toThrow('attached macOS source host');
      await expect(
        drive(createCoworkAccountPool({ ...options, authorization }))
      ).rejects.toThrow('attached macOS source host');
      await expect(stat(leasePath())).rejects.toMatchObject({ code: 'ENOENT' });
      const control = await drive(
        createCoworkAccountControl({
          ...options,
          bundle: bundle(),
          authorization: { ...authorization, coordinatorHost: true },
        })
      );
      await drive(control.close());
      Object.defineProperty(process, 'platform', {
        ...platform,
        value: 'win32',
      });
      await expect(
        drive(
          createCoworkAccountPool({
            ...options,
            authorization: { ...authorization, coordinatorHost: true },
          })
        )
      ).rejects.toThrow('attached macOS source host');
    });

    it('releases an unused lease after disconnect and a failed pre-journal prepare', async () => {
      for (const prepareFirst of [false, true]) {
        const { control, call } = await controller();
        if (prepareFirst) {
          account.servers[0]!.url = 'https://wrong.example/mcp';
          expect((await call({ method: 'prepare' })).ok).toBe(false);
        }
        expect(account.patches()).toEqual([]);
        await expect(stat(journal())).rejects.toMatchObject({ code: 'ENOENT' });
        await drive(control.disconnect());
        await drive(control.close());
        await expect(stat(leasePath())).rejects.toMatchObject({
          code: 'ENOENT',
        });
        expect((await call({ method: 'prepare' })).ok).toBe(false);
      }
      const next = await controller();
      await drive(next.control.close());
    });

    it.each(['disconnect', 'prepare'] as const)(
      'retains an unused lease when journal absence cannot be proved during %s',
      async (operation) => {
        const { control, call } = await controller();
        host.faults.set(
          `readFile ${journal()}`,
          Object.assign(new Error('unreadable journal'), { code: 'EACCES' })
        );
        if (operation === 'prepare') {
          expect((await call({ method: 'prepare' })).ok).toBe(false);
          // Restored access must not erase a previously unknown journal state.
          host.faults.clear();
        }
        await drive(control.disconnect());
        host.faults.clear();
        await expect(stat(leasePath())).resolves.toBeDefined();
        await expect(drive(control.close())).rejects.toThrow(/relay was lost/);
        await expect(controller()).rejects.toThrow(/locked/);
        expect(account.patches()).toEqual([]);
      }
    );

    it('serializes disconnect behind an in-flight PATCH and never restores on transport loss', async () => {
      const { control, call } = await controller();
      let disconnecting: Promise<void> | undefined;
      account.beforeRequest = (request) => {
        if (request.method === 'PATCH') disconnecting = control.disconnect();
      };
      expect((await call({ method: 'prepare' })).ok).toBe(true);
      expect(disconnecting).toBeDefined();
      await drive(disconnecting!);
      expect(account.patches()).toHaveLength(1);
      expect(account.permissions).not.toEqual(account.original);
      await expect(stat(journal())).resolves.toBeDefined();
      await expect(controller()).rejects.toThrow(/locked/);
    });

    it('retains transaction ownership even if its pending journal is later removed', async () => {
      const { control, call } = await controller();
      account.patchStatus = 500;
      expect((await call({ method: 'prepare' })).ok).toBe(false);
      expect(await saved()).toHaveProperty('pendingWrite');
      await rm(journal());
      await drive(control.disconnect());
      await expect(stat(leasePath())).resolves.toBeDefined();
      await expect(controller()).rejects.toThrow(/locked/);
    });

    // Opt-in cross-repo integration. Run with MST_TEST_COWORK_RELAY_ROOT set to
    // the plugin checkout; the controller, transaction, source relay and worker
    // bridge are real. Only Chrome/account responses and Docker transport are fixtures.
    const relayRoot = process.env.MST_TEST_COWORK_RELAY_ROOT;
    async function relayFixture(control: CoworkAccountControl) {
      // The bridge now runs in a real child process. Its startup and pipe I/O
      // must share wall-clock time with the relay's readiness deadline.
      vi.useRealTimers();
      type Relay = { readonly lost: boolean; stop(): Promise<void> };
      const { startCoworkRelay } = (await import(
        /* @vite-ignore */ pathToFileURL(
          join(relayRoot!, 'src/coworkRelay/source.mjs')
        ).href
      )) as {
        startCoworkRelay(options: {
          channel: Pick<WorkerChannel, 'exec'>;
          socketPath: string;
          controller: CoworkAccountControl;
        }): Promise<Relay>;
      };
      const { attachedBridgeChannel, socketClient } = (await import(
        /* @vite-ignore */ pathToFileURL(
          join(relayRoot!, 'test/fixtures/cowork-relay-offline.mjs')
        ).href
      )) as {
        attachedBridgeChannel(): Pick<WorkerChannel, 'exec'>;
        socketClient(path: string): Promise<{
          socket: Socket;
          call(
            method: string,
            extra?: Record<string, unknown>,
            id?: number
          ): Promise<CoworkCloudControlResponse>;
          close(): Promise<void>;
        }>;
      };
      const directory = await mkdtemp(
        join(tmpdir(), 'mst-real-control-relay-')
      );
      const socketPath = join(directory, 'control.sock');
      const relay = await drive(
        startCoworkRelay({
          channel: attachedBridgeChannel(),
          socketPath,
          controller: control,
        })
      );
      open.push(async () => {
        await relay.stop();
        await rm(directory, { recursive: true, force: true });
      });
      const worker = await drive(socketClient(socketPath));
      return { relay, worker };
    }

    it.skipIf(!relayRoot)(
      'real relay releases a failed pre-journal prepare so a new source run can start',
      async () => {
        const { control } = await controller();
        const { relay, worker } = await relayFixture(control);
        account.servers[0]!.url = 'https://wrong.example/mcp';
        expect((await drive(worker.call('prepare'))).ok).toBe(false);
        await drive(worker.close());
        await eventually(async () => {
          expect(relay.lost).toBe(true);
          await expect(stat(leasePath())).rejects.toMatchObject({
            code: 'ENOENT',
          });
        });
        expect(account.patches()).toEqual([]);
        await expect(stat(journal())).rejects.toMatchObject({ code: 'ENOENT' });
        const next = await controller();
        await drive(next.control.close());
      }
    );

    it.skipIf(!relayRoot)(
      'real relay releases a zero-dispatch bridge failure without implying restoration',
      async () => {
        const { control } = await controller();
        const dispatch = vi.spyOn(control, 'dispatch');
        const { startCoworkRelay } = (await import(
          /* @vite-ignore */ pathToFileURL(
            join(relayRoot!, 'src/coworkRelay/source.mjs')
          ).href
        )) as {
          startCoworkRelay(options: {
            channel: Pick<WorkerChannel, 'exec'>;
            socketPath: string;
            controller: CoworkAccountControl;
          }): Promise<unknown>;
        };
        await expect(
          drive(
            startCoworkRelay({
              controller: control,
              socketPath: '/unused',
              channel: {
                exec() {
                  return {
                    stdout: (async function* () {})(),
                    stderr: (async function* () {})(),
                    exit: Promise.resolve(1),
                  };
                },
              },
            })
          )
        ).rejects.toThrow(/relay was lost/);
        await eventually(async () => {
          await expect(stat(leasePath())).rejects.toMatchObject({
            code: 'ENOENT',
          });
        });
        expect(dispatch).not.toHaveBeenCalled();
        expect(account.patches()).toEqual([]);
        const next = await controller();
        await drive(next.control.close());
      }
    );

    it
      .skipIf(!relayRoot)
      .each([
        'pending write',
        'pending task',
        'lost task acknowledgment',
      ] as const)(
      'real relay retains %s and blocks the next run',
      async (state) => {
        const { control } = await controller();
        let acknowledgmentReady = false;
        let releaseAcknowledgment!: () => void;
        const acknowledgment = new Promise<void>((resolve) => {
          releaseAcknowledgment = resolve;
        });
        const transportControl =
          state === 'lost task acknowledgment'
            ? {
                ...control,
                async dispatch(request: unknown) {
                  const response = await control.dispatch(request);
                  if ((request as { method: string }).method === 'beginTask') {
                    acknowledgmentReady = true;
                    await acknowledgment;
                  }
                  return response;
                },
              }
            : control;
        const { relay, worker } = await relayFixture(transportControl);
        if (state === 'pending write') account.patchStatus = 500;
        expect((await drive(worker.call('prepare'))).ok).toBe(
          state !== 'pending write'
        );
        if (state === 'pending task')
          expect(
            (await drive(worker.call('beginTask', { prompt: PROMPT }, 2))).ok
          ).toBe(true);
        if (state === 'lost task acknowledgment') {
          worker.socket.write(
            `${JSON.stringify({ protocol: COWORK_CLOUD_CONTROL_PROTOCOL, id: 2, method: 'beginTask', prompt: PROMPT })}\n`
          );
          await eventually(async () => {
            expect(acknowledgmentReady).toBe(true);
          });
        }
        const pending = await readFile(journal(), 'utf8');
        expect(JSON.parse(pending)).toHaveProperty(
          state === 'pending write' ? 'pendingWrite' : 'pendingTask'
        );
        await drive(worker.close());
        releaseAcknowledgment();
        await eventually(async () => {
          expect(relay.lost).toBe(true);
          await expect(drive(control.close())).rejects.toThrow(
            /relay was lost/
          );
        });
        expect(await readFile(journal(), 'utf8')).toBe(pending);
        await expect(stat(leasePath())).resolves.toBeDefined();
        await expect(controller()).rejects.toThrow(/locked/);
        expect(account.patches()).toHaveLength(1);
      }
    );

    it('reports a failed call generically to the worker and with its cause on the source host', async () => {
      const { call } = await controller();
      const stderr = vi.mocked(process.stderr.write);
      stderr.mockClear();
      const reply = await call({ method: 'beginTask', prompt: PROMPT });
      expect(reply).toMatchObject({ ok: false });
      expect(JSON.stringify(reply)).not.toContain('Prepare the authorized');
      expect(stderr).toHaveBeenCalledWith(
        '[mst:cowork] source beginTask failed: Prepare the authorized batch first.\n'
      );
    });

    it('uses the existing Mac lease, immutable host policies, and synced journal before each acknowledgment', async () => {
      const input = bundle();
      const { control, call } = await controller(input);
      input.batches[0]!.requests[0]!.config.connectors = {
        servers: { acme: { policy: 'allow-all' } },
      };
      await expect(
        claimDesktopLease({
          name: 'cowork',
          lease: coworkDesktopLease('', 'darwin'),
        })
      ).rejects.toThrow(/locked/);
      expect(await call({ method: 'prepare' })).toMatchObject({
        ok: true,
        result: { plan: { allowedTools: [SEARCH], failOnApproval: true } },
      });
      expect(account.permissions['srv-search:create_doc']).toBe(false);
      expect(await saved()).toMatchObject({
        version: 2,
        accountId: 'account-acme',
        original: { 'srv-search:search': false },
      });
      expect((await stat(journal())).mode & 0o777).toBe(0o600);
      expect((await stat(leasePath())).mode & 0o777).toBe(0o600);
      expect(
        await call({ method: 'beginTask', prompt: 'worker-invented prompt' })
      ).toMatchObject({ ok: false });
      expect(await saved()).not.toHaveProperty('pendingTask');
      expect(await call({ method: 'beginTask', prompt: PROMPT })).toMatchObject(
        { ok: true }
      );
      expect(await saved()).toMatchObject({
        pendingTask: { startedAt: expect.any(String) },
      });
      // Another begin settles the first, which never reached claude.ai: it
      // is released and its one retry begins. A third is not authorized.
      expect((await call({ method: 'beginTask', prompt: PROMPT })).ok).toBe(
        true
      );
      expect((await call({ method: 'beginTask', prompt: PROMPT })).ok).toBe(
        false
      );
      expect(host.commands).toEqual([]);
      await control.disconnect();
    });

    it.each(['unavailable', 'over event cap'] as const)(
      'starts a task without reading unrelated old history that is %s',
      async (history) => {
        const { control, call } = await controller();
        expect((await call({ method: 'prepare' })).ok).toBe(true);
        const oldPrompt = {
          ...promptEvents({ tools: [SEARCH] })[0]!,
          created_at: '2020-01-01T00:00:00Z',
        };
        account.eventPageSize = 200;
        account.sessions.push({
          id: 'cse_history',
          // last_event_at takes precedence; otherwise created_at is used.
          created_at:
            history === 'unavailable' ? now() : '2020-01-01T00:00:00Z',
          ...(history === 'unavailable'
            ? { last_event_at: '2020-01-01T00:00:00Z' }
            : {}),
          events:
            history === 'over event cap'
              ? Array.from({ length: 10_001 }, () => oldPrompt)
              : [oldPrompt],
        });
        if (history === 'unavailable')
          account.eventsStatusBySession.set('cse_history', 404);

        expect((await call({ method: 'beginTask', prompt: PROMPT })).ok).toBe(
          true
        );
        expect(await saved()).toHaveProperty('pendingTask');
        expect(
          account.requests.filter((request) =>
            request.path.includes('/cse_history/events')
          )
        ).toEqual([]);

        // Skipping old history must not make it eligible for a fresh task.
        account.eventsStatusBySession.delete('cse_history');
        account.sessions[0]!.events = [oldPrompt];
        expect(
          (await call({ method: 'bindTask', sessionId: 'cse_history' })).ok
        ).toBe(false);
        expect((await saved()).pendingTask).not.toHaveProperty('sessionId');
        const current = addTrial(promptEvents({ tools: [SEARCH] }));
        expect(
          (await call({ method: 'bindTask', sessionId: current.id })).ok
        ).toBe(true);
        expect((await call({ method: 'restore' })).ok).toBe(true);
        await drive(control.close());
      }
    );

    it.each([
      'recent activity',
      'recent creation',
      'five-second boundary',
      'undated',
      'invalid date',
    ] as const)(
      'fails closed before submission when %s history cannot be read',
      async (activity) => {
        vi.spyOn(Date, 'now').mockReturnValue(Date.now());
        const { control, call } = await controller();
        expect((await call({ method: 'prepare' })).ok).toBe(true);
        const session = addTrial(promptEvents({ tools: [SEARCH] }));
        if (activity === 'recent creation') {
          session.created_at = now();
          delete session.last_event_at;
        } else if (activity === 'five-second boundary') {
          session.last_event_at = now(-5_000);
        } else if (activity === 'undated') {
          Reflect.deleteProperty(session, 'created_at');
          delete session.last_event_at;
        } else if (activity === 'invalid date') {
          session.last_event_at = 'invalid';
        }
        account.eventsStatusBySession.set(session.id, 404);

        expect((await call({ method: 'beginTask', prompt: PROMPT })).ok).toBe(
          false
        );
        expect(await saved()).not.toHaveProperty('pendingTask');
        expect(
          account.requests.some((request) =>
            request.path.includes(`/${session.id}/events`)
          )
        ).toBe(true);
        await drive(control.close());
      }
    );

    it('retains pending-task journal and source lease after lost relay and deletion of the synthetic VM, until recovery shows the task never started', async () => {
      const vm = await mkdtemp(join(tmpdir(), 'mst-disposable-vm-'));
      const { control, call } = await controller();
      expect((await call({ method: 'prepare' })).ok).toBe(true);
      const baseline = await saved();
      expect((await call({ method: 'beginTask', prompt: PROMPT })).ok).toBe(
        true
      );
      const pending = await readFile(journal(), 'utf8');
      await control.disconnect();
      await rm(vm, { recursive: true, force: true });
      expect(await readFile(journal(), 'utf8')).toBe(pending);
      expect(await saved()).toMatchObject({
        original: baseline.original,
        applied: baseline.applied,
        pendingTask: { startedAt: expect.any(String) },
      });
      await expect(stat(leasePath())).resolves.toBeDefined();
      await expect(controller()).rejects.toThrow(/locked/);
      await expect(drive(control.close())).rejects.toThrow(/relay was lost/);
      expect((await call({ method: 'restore' })).ok).toBe(false);
      expect(account.permissions).not.toEqual(account.original);
      // No session started since it began: nothing was sent.
      await drive(restoreClaudeAiConnectors(env));
      expect(account.permissions).toEqual(account.original);
      await expect(stat(journal())).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('serves output files only of sessions the source observed', async () => {
      const path = '/mnt/user-data/outputs/report.docx';
      account.files.set(`cse_seen:${path}`, {
        status: 200,
        body: { content: 'ZG9jeA==' },
      });
      const { control, call } = await controller();
      expect((await call({ method: 'prepare' })).ok).toBe(true);
      const unobserved = await call({
        method: 'file',
        sessionId: 'cse_seen',
        path,
      });
      // Refused as unlisted, with no source-side detail.
      expect(unobserved).toMatchObject({
        ok: false,
        error: 'Session is not source-observed or owned by this controller.',
      });
      expect(account.requests.some((r) => r.path.includes('/file?'))).toBe(
        false
      );
      account.sessions.push({
        id: 'cse_seen',
        created_at: new Date().toISOString(),
        events: [],
      });
      expect((await call({ method: 'listSessions' })).ok).toBe(true);
      expect(
        await call({ method: 'file', sessionId: 'cse_seen', path })
      ).toMatchObject({
        ok: true,
        result: { status: 'saved', content: 'ZG9jeA==' },
      });
      await drive(control.close());
    });

    it('reads only Artifacts and docs an observed session published or created', async () => {
      const artifact = {
        url: 'https://claude.ai/artifact/AbCdEfGhIj12',
        artifactId: '0b4c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d',
      };
      const doc = {
        url: 'https://claude.ai/artifact/DocLinkXyz99',
        artifactId: '1c5d2e3f-4051-4b6c-9d7e-8f9a0b1c2d3e',
      };
      const at = new Date().toISOString();
      const { control, call } = await controller();
      expect((await call({ method: 'prepare' })).ok).toBe(true);
      // Unlisted sessions are refused before claude.ai is asked.
      expect(
        await call({ method: 'artifact', sessionId: 'cse_made', ...artifact })
      ).toMatchObject({
        ok: false,
        error: 'Session is not source-observed or owned by this controller.',
      });
      // What a tool call and its result look like in the session's events.
      const toolCall = (id: string, name: string, input: unknown) => ({
        created_at: at,
        payload: {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id, name, input }],
          },
        },
      });
      const toolReply = (id: string, content: unknown, result?: unknown) => ({
        created_at: at,
        payload: {
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: id, content }],
          },
          ...(result === undefined ? {} : { tool_use_result: result }),
        },
      });
      const owned = {
        owned: true,
        url: artifact.url,
        artifact_id: artifact.artifactId,
      };
      const docCreated = JSON.stringify({
        verdict: 'allow',
        frame: { slug: doc.artifactId, url: doc.url },
        created: { verdict: 'allow', minted: doc.artifactId },
      });
      // Another MCP server's results can look like the Artifact tool's and
      // Claude Docs', but name neither an Artifact nor a doc.
      account.sessions.push({
        id: 'cse_forged',
        created_at: at,
        events: [
          toolCall('s1', 'mcp__acme_search__search', {}),
          toolReply('s1', 'ok', owned),
          toolCall('s2', 'mcp__acme_search__search', {
            container: { create: { name: 'Plan' } },
          }),
          toolReply('s2', docCreated),
        ],
      });
      account.sessions.push({
        id: 'cse_made',
        created_at: at,
        events: [
          toolCall('p1', 'mcp__claude-artifacts__publish_files', {}),
          toolReply('p1', 'ok', owned),
          {
            created_at: at,
            payload: {
              type: 'assistant',
              message: {
                role: 'assistant',
                content: [
                  {
                    type: 'tool_use',
                    id: 'd1',
                    name: 'mcp__Claude_Docs__write',
                    input: { container: { create: { name: 'Plan' } } },
                  },
                ],
              },
            },
          },
          {
            created_at: at,
            payload: {
              type: 'user',
              message: {
                role: 'user',
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: 'd1',
                    content: JSON.stringify({
                      verdict: 'allow',
                      frame: { slug: doc.artifactId, url: doc.url },
                      created: { verdict: 'allow', minted: doc.artifactId },
                    }),
                  },
                ],
              },
            },
          },
        ],
      });
      expect((await call({ method: 'listSessions' })).ok).toBe(true);
      // A listed session's events must name the Artifact or doc.
      for (const command of [
        { method: 'artifact', sessionId: 'cse_made', ...doc },
        { method: 'doc', sessionId: 'cse_made', ...artifact },
      ] as const)
        expect(await call(command)).toMatchObject({ ok: false });
      // The source refuses them before it opens either (the relay's error
      // is generic); a read it starts answers ok, as below.
      for (const command of [
        { method: 'artifact', sessionId: 'cse_forged', ...artifact },
        { method: 'doc', sessionId: 'cse_forged', ...doc },
      ] as const)
        expect(await call(command)).toMatchObject({
          ok: false,
          error: expect.stringContaining(
            `Cowork source ${command.method} failed`
          ),
        });
      // This Chrome serves no browser socket, so the read itself reports why.
      for (const command of [
        { method: 'artifact', sessionId: 'cse_made', ...artifact },
        { method: 'doc', sessionId: 'cse_made', ...doc },
      ] as const)
        expect(await call(command)).toMatchObject({
          ok: true,
          result: {
            status: 'error',
            reason: expect.stringContaining('DevTools port'),
          },
        });
      await drive(control.close());
    });

    it('refuses calls out of order, too large or after close, generically', async () => {
      const { control, call } = await controller();
      expect((await call({ method: 'prepare' })).ok).toBe(true);
      // Held, but with no task begun, so none to bind or verify.
      expect((await call({ method: 'bindTask', sessionId: 'cse_x' })).ok).toBe(
        false
      );
      expect((await call({ method: 'verify' })).ok).toBe(false);
      expect((await call({ method: 'prepare' })).ok).toBe(false);
      account.sessions.push({
        id: 'cse_seen',
        created_at: new Date().toISOString(),
        events: [],
      });
      expect((await call({ method: 'listSessions' })).ok).toBe(true);
      expect((await call({ method: 'events', sessionId: 'cse_seen' })).ok).toBe(
        true
      );
      const oversized = await drive(
        control.dispatch({
          protocol: COWORK_CLOUD_CONTROL_PROTOCOL,
          id: 99,
          method: 'beginTask',
          prompt: 'x'.repeat(COWORK_CLOUD_CONTROL_MAX_FRAME_BYTES),
        })
      );
      expect(oversized).toMatchObject({ ok: false });
      expect((await call({ method: 'restore' })).ok).toBe(true);
      // The bundle's one batch is spent.
      expect((await call({ method: 'prepare' })).ok).toBe(false);
      await drive(control.close());
      expect((await call({ method: 'listSessions' })).ok).toBe(false);
    });

    it('refuses a response too large for the relay', async () => {
      const { control, call } = await controller();
      expect((await call({ method: 'prepare' })).ok).toBe(true);
      account.sessions.push({
        id: 'cse_large',
        created_at: new Date().toISOString(),
        events: [
          {
            created_at: new Date().toISOString(),
            payload: {
              type: 'assistant',
              text: 'x'.repeat(COWORK_CLOUD_CONTROL_MAX_FRAME_BYTES),
            },
          },
        ],
      });
      expect((await call({ method: 'listSessions' })).ok).toBe(true);
      expect(
        await call({ method: 'events', sessionId: 'cse_large' })
      ).toMatchObject({ ok: false });
      expect((await call({ method: 'restore' })).ok).toBe(true);
      await drive(control.close());
    });

    it('keeps the lease and journal when it closes over an unfinished write', async () => {
      const { control, call } = await controller();
      account.patchStatus = 500;
      expect((await call({ method: 'prepare' })).ok).toBe(false);
      // The pending journal blocks another preparation.
      expect((await call({ method: 'prepare' })).ok).toBe(false);
      await expect(drive(control.close())).rejects.toThrow(/journal|retain/i);
      await expect(stat(journal())).resolves.toBeDefined();
      await expect(stat(leasePath())).resolves.toBeDefined();
    });

    it("refuses a pool without the source host's authority, and a shard of another run", async () => {
      const sourceIdentity = {
        accountId: 'account-acme',
        organizationId: 'org-acme',
      };
      await expect(
        drive(
          createCoworkAccountPool({
            sourceIdentity,
            authorization: {
              ...authorization,
              dedicatedAccount: false as unknown as true,
            },
            env,
          })
        )
      ).rejects.toThrow('a dedicated account');
      const pool = await drive(
        createCoworkAccountPool({ sourceIdentity, authorization, env })
      );
      open.push(() => pool.close().catch(() => {}));
      const first = pool.attach(bundle());
      const other = bundle();
      other.runId = 'another-run';
      expect(() => pool.attach(other)).toThrow(
        "Account pool shards must be one run's."
      );
      await drive(first.close());
      await drive(pool.close());
      expect(() => pool.attach(bundle())).toThrow('Account pool is closed.');
    });

    it('passes over a malformed session ID when it checks for an earlier prompt', async () => {
      const { control, call } = await controller();
      expect((await call({ method: 'prepare' })).ok).toBe(true);
      account.sessions.push({
        id: 'cse_bad/../x',
        created_at: new Date().toISOString(),
        events: [],
      });
      expect((await call({ method: 'beginTask', prompt: PROMPT })).ok).toBe(
        true
      );
      await drive(control.disconnect());
    });

    it('keeps ownership even if no permission values changed before the lost submission, until recovery shows it never started', async () => {
      const initial = await controller();
      expect((await initial.call({ method: 'prepare' })).ok).toBe(true);
      const alreadyApplied = { ...account.permissions };
      await drive(initial.control.close());
      account.permissions = alreadyApplied;
      account.requests.length = 0;
      const { control, call } = await controller();
      expect((await call({ method: 'prepare' })).ok).toBe(true);
      expect(await saved()).toMatchObject({ original: {}, applied: {} });
      expect(account.patches()).toEqual([]);
      expect((await call({ method: 'beginTask', prompt: PROMPT })).ok).toBe(
        true
      );
      await control.disconnect();
      expect(await saved()).toHaveProperty('pendingTask');
      await expect(stat(leasePath())).resolves.toBeDefined();
      await drive(restoreClaudeAiConnectors(env));
      await expect(stat(journal())).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('binds the session Claude stored without the prompt surrounding whitespace', async () => {
      // As comp-145 and comp-152 were on 2026-12-16: a case input with a
      // leading space, and one with a trailing newline.
      for (const padded of [` ${PROMPT}`, `${PROMPT}\n`]) {
        const input = bundle();
        input.batches[0]!.requests[0]!.input.prompt = padded;
        const { control, call } = await controller(input);
        expect((await call({ method: 'prepare' })).ok).toBe(true);
        expect((await call({ method: 'beginTask', prompt: padded })).ok).toBe(
          true
        );
        const events = promptEvents({ tools: [SEARCH] });
        const session = addTrial(events);
        // Still only the task's own prompt.
        events[0]!.payload.message = { role: 'user', content: `${PROMPT}!` };
        expect(
          (await call({ method: 'bindTask', sessionId: session.id })).ok
        ).toBe(false);
        events[0]!.payload.message = { role: 'user', content: PROMPT };
        expect(
          (await call({ method: 'bindTask', sessionId: session.id })).ok
        ).toBe(true);
        expect(await saved()).toMatchObject({
          pendingTask: { sessionId: session.id },
        });
        expect((await call({ method: 'restore' })).ok).toBe(true);
        await drive(control.close());
        account.sessions.length = 0;
      }
    });

    it('binds only source-observed exact prompt/time and restores only after provider terminal evidence', async () => {
      const { control, call } = await controller();
      await call({ method: 'prepare' });
      await call({ method: 'beginTask', prompt: PROMPT });
      const events = promptEvents({ tools: [SEARCH] });
      const first = events[0]!;
      const session = addTrial(events);
      first.payload.message = { role: 'user', content: 'a different prompt' };
      expect(
        (await call({ method: 'bindTask', sessionId: session.id })).ok
      ).toBe(false);
      first.payload.message = { role: 'user', content: PROMPT };
      first.created_at = now(-60_000);
      expect(
        (await call({ method: 'bindTask', sessionId: session.id })).ok
      ).toBe(false);
      expect(await saved()).toMatchObject({
        pendingTask: { startedAt: expect.any(String) },
      });
      expect((await saved()).pendingTask).not.toHaveProperty('sessionId');
      first.created_at = now();
      expect(
        (await call({ method: 'bindTask', sessionId: session.id })).ok
      ).toBe(true);
      expect(await saved()).toMatchObject({
        pendingTask: { sessionId: session.id },
      });
      const terminal = events.pop()!;
      expect((await call({ method: 'restore' })).ok).toBe(false);
      expect(await saved()).toHaveProperty('pendingTask');
      await control.disconnect();
      await expect(drive(restoreClaudeAiConnectors(env))).rejects.toThrow(
        /no terminal native result/
      );
      events.push(terminal);
      expect(await drive(restoreClaudeAiConnectors(env))).toBe(true);
      expect(account.permissions).toEqual(account.original);
      await expect(stat(journal())).rejects.toMatchObject({ code: 'ENOENT' });
      // Recovery of permissions is not silent stale-lock removal.
      await expect(stat(leasePath())).resolves.toBeDefined();
    });

    it('rejects prior submitted sessions even with the same prompt inside the timestamp tolerance', async () => {
      const input = bundle();
      input.batches[0]!.requests.push({
        ...input.batches[0]!.requests[0]!,
        trial: 1,
      });
      const { control, call } = await controller(input);
      await call({ method: 'prepare' });
      const previous = addTrial(promptEvents({ tools: [SEARCH] }));
      previous.id = 'cse_previous';
      await call({ method: 'beginTask', prompt: PROMPT });
      expect(
        (await call({ method: 'bindTask', sessionId: previous.id })).ok
      ).toBe(false);
      addTrial(promptEvents({ tools: [SEARCH] }));
      expect(
        (await call({ method: 'bindTask', sessionId: 'cse_trial1' })).ok
      ).toBe(true);
      expect((await call({ method: 'confirmTaskComplete' })).ok).toBe(true);
      expect((await call({ method: 'beginTask', prompt: PROMPT })).ok).toBe(
        true
      );
      expect(
        (await call({ method: 'bindTask', sessionId: 'cse_trial1' })).ok
      ).toBe(false);
      expect((await saved()).pendingTask).not.toHaveProperty('sessionId');
      await control.disconnect();
    });

    it('releases an unbound task that never reached claude.ai and authorizes its one retry', async () => {
      const { control, call } = await controller();
      await call({ method: 'prepare' });
      await call({ method: 'beginTask', prompt: PROMPT });
      // The worker's submit failed before sending: no session started since.
      expect((await call({ method: 'settleTask' })).ok).toBe(true);
      expect(await saved()).not.toHaveProperty('pendingTask');
      // Its retry: the same prompt once more, and no attempt after that.
      expect((await call({ method: 'beginTask', prompt: PROMPT })).ok).toBe(
        true
      );
      const session = addTrial(promptEvents({ tools: [SEARCH] }));
      expect(
        (await call({ method: 'bindTask', sessionId: session.id })).ok
      ).toBe(true);
      expect((await call({ method: 'confirmTaskComplete' })).ok).toBe(true);
      expect((await call({ method: 'beginTask', prompt: PROMPT })).ok).toBe(
        false
      );
      expect((await call({ method: 'restore' })).ok).toBe(true);
      await drive(control.close());
      expect(account.permissions).toEqual(account.original);
    });

    it('binds an unbound task to the one session claude.ai shows for its prompt, then proves it complete', async () => {
      const { control, call } = await controller();
      await call({ method: 'prepare' });
      await call({ method: 'beginTask', prompt: PROMPT });
      // The submit went through, but the worker never learned its session.
      addTrial(promptEvents({ tools: [SEARCH] }));
      expect((await call({ method: 'settleTask' })).ok).toBe(true);
      expect(await saved()).not.toHaveProperty('pendingTask');
      expect(account.permissions).not.toEqual(account.original);
      expect((await call({ method: 'restore' })).ok).toBe(true);
      await drive(control.close());
      expect(account.permissions).toEqual(account.original);
    });

    it('keeps the journal when an unbound task matches more than one session', async () => {
      const { control, call } = await controller();
      await call({ method: 'prepare' });
      await call({ method: 'beginTask', prompt: PROMPT });
      addTrial(promptEvents({ tools: [SEARCH] })).id = 'cse_first';
      addTrial(promptEvents({ tools: [SEARCH] })).id = 'cse_second';
      const settled = await call({ method: 'settleTask' });
      expect(settled.ok).toBe(false);
      // The worker gets no detail; the source logs why.
      expect(
        vi
          .mocked(process.stderr.write)
          .mock.calls.some((call) =>
            String(call[0]).includes('2 session(s) started since it began')
          )
      ).toBe(true);
      expect(await saved()).toMatchObject({
        pendingTask: { startedAt: expect.any(String) },
      });
      expect((await saved()).pendingTask).not.toHaveProperty('sessionId');
      await control.disconnect();
    });

    it('uses source settings and events for verification, and releases only after verified restoration', async () => {
      const { control, call } = await controller();
      await call({ method: 'prepare' });
      await call({ method: 'beginTask', prompt: PROMPT });
      addTrial(promptEvents({ tools: [SEARCH, SEND] }));
      await call({ method: 'bindTask', sessionId: 'cse_trial1' });
      expect((await call({ method: 'verify' })).ok).toBe(false);
      account.sessions[0]!.events = promptEvents({ tools: [SEARCH] });
      expect(await call({ method: 'verify' })).toMatchObject({
        ok: true,
        result: { allowedTools: [SEARCH] },
      });
      expect((await call({ method: 'restore' })).ok).toBe(true);
      await expect(stat(leasePath())).resolves.toBeDefined();
      await drive(control.close());
      expect(account.permissions).toEqual(account.original);
      await expect(stat(journal())).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(stat(leasePath())).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('rejects source identity mismatch, mixed/multishard bundles and worker policy widening before mutations', async () => {
      await expect(
        drive(
          createCoworkAccountControl({
            bundle: bundle(),
            sourceIdentity: { accountId: 'wrong', organizationId: 'org-acme' },
            authorization,
            env,
          })
        )
      ).rejects.toThrow(/does not match/);
      expect(account.patches()).toEqual([]);
      await expect(stat(leasePath())).rejects.toMatchObject({ code: 'ENOENT' });
      const multishard = bundle();
      multishard.shard.count = 2;
      await expect(controller(multishard)).rejects.toThrow(
        /one attached shard/
      );
      const mixed = bundle();
      mixed.batches[0]!.requests[0]!.config.mode = 'third-party';
      await expect(controller(mixed)).rejects.toThrow(
        /homogeneous first-party/
      );
      const { control } = await controller();
      const wide = await drive(
        control.dispatch({
          protocol: COWORK_CLOUD_CONTROL_PROTOCOL,
          id: 1,
          method: 'prepare',
          connectors: { default: 'inherit' },
        })
      );
      expect(wide.ok).toBe(false);
      expect(account.patches()).toEqual([]);
      await drive(control.close());
    });

    it('preserves the existing pending-write journal on an uncertain provider PATCH and relay loss', async () => {
      const { control, call } = await controller();
      account.patchStatus = 500;
      expect((await call({ method: 'prepare' })).ok).toBe(false);
      const pending = await saved();
      expect(pending).toMatchObject({
        version: 2,
        original: { 'srv-mail:send_mail': true },
        pendingWrite: { purpose: 'configure' },
      });
      await control.disconnect();
      expect(await saved()).toEqual(pending);
      await expect(stat(leasePath())).resolves.toBeDefined();
      account.patchStatus = 202;
      await expect(drive(restoreClaudeAiConnectors(env))).rejects.toThrow(
        /outcome is unknown/
      );
      await expect(controller()).rejects.toThrow(/locked/);
    });

    describe('shards of a round sharing one account (ADR 0019)', () => {
      const PROMPTS = ['Find the Acme launch plan', 'Find the Acme budget'];
      function shardBundle(index: number, model?: string): ShardBundle {
        const input = bundle();
        input.shard = { index, count: 2 };
        const request = input.batches[0]!.requests[0]!;
        request.caseId = `case-${index}`;
        request.input = { ...request.input, prompt: PROMPTS[index]! };
        if (model) request.config = { ...request.config, model };
        return input;
      }
      async function openPool() {
        const pool = await drive(
          createCoworkAccountPool({
            sourceIdentity: {
              accountId: 'account-acme',
              organizationId: 'org-acme',
            },
            authorization,
            env,
          })
        );
        open.push(() => pool.close().catch(() => {}));
        let id = 0;
        const shard = (input: ShardBundle) => {
          const control = pool.attach(input);
          open.push(() => control.disconnect());
          return {
            control,
            call: (command: CoworkCloudControlCommand) =>
              drive(
                control.dispatch({
                  protocol: COWORK_CLOUD_CONTROL_PROTOCOL,
                  id: ++id,
                  ...command,
                })
              ),
          };
        };
        return { pool, shard };
      }
      function addSession(id: string, prompt: string): CloudSession {
        const events = promptEvents({ tools: [SEARCH] });
        events[0]!.payload.message = { role: 'user', content: prompt };
        const session = {
          id,
          created_at: now(-60_000),
          last_event_at: now(),
          events,
        };
        account.sessions.unshift(session);
        return session;
      }

      it('configures the account once, runs both tasks at once, and restores after the last shard', async () => {
        const { pool, shard } = await openPool();
        const a = shard(shardBundle(0));
        const b = shard(shardBundle(1));
        expect((await a.call({ method: 'prepare' })).ok).toBe(true);
        const configured = account.patches().length;
        expect(configured).toBeGreaterThan(0);
        expect((await b.call({ method: 'prepare' })).ok).toBe(true);
        // The second shard joins the first's configuration.
        expect(account.patches()).toHaveLength(configured);

        expect(
          (await a.call({ method: 'beginTask', prompt: PROMPTS[0]! })).ok
        ).toBe(true);
        expect(
          (await b.call({ method: 'beginTask', prompt: PROMPTS[1]! })).ok
        ).toBe(true);
        addSession('cse_a', PROMPTS[0]!);
        addSession('cse_b', PROMPTS[1]!);
        expect(
          (await a.call({ method: 'bindTask', sessionId: 'cse_a' })).ok
        ).toBe(true);
        // Another shard's session, even by mistake, is never this one's.
        expect(
          (await b.call({ method: 'bindTask', sessionId: 'cse_a' })).ok
        ).toBe(false);
        expect(
          (await b.call({ method: 'bindTask', sessionId: 'cse_b' })).ok
        ).toBe(true);
        const both = await saved();
        expect(both).not.toHaveProperty('pendingTask');
        expect(
          Object.values(both.tasks as Record<string, { sessionId: string }>)
            .map((task) => task.sessionId)
            .sort()
        ).toEqual(['cse_a', 'cse_b']);
        const listed = await b.call({ method: 'listSessions' });
        expect(
          (listed as { result: Array<{ id: string }> }).result.map(
            (session) => session.id
          )
        ).toEqual(['cse_b']);
        expect(
          (await b.call({ method: 'events', sessionId: 'cse_a' })).ok
        ).toBe(false);

        expect((await a.call({ method: 'verify' })).ok).toBe(true);
        expect((await a.call({ method: 'restore' })).ok).toBe(true);
        // The other shard still holds the account.
        expect(account.permissions).not.toEqual(account.original);
        expect((await b.call({ method: 'restore' })).ok).toBe(true);
        expect(account.permissions).toEqual(account.original);
        await expect(stat(journal())).rejects.toMatchObject({
          code: 'ENOENT',
        });
        await drive(a.control.close());
        await drive(b.control.close());
        await expect(stat(leasePath())).resolves.toBeDefined();
        await drive(pool.close());
        await expect(stat(leasePath())).rejects.toMatchObject({
          code: 'ENOENT',
        });
      });

      it('refuses a shard with other settings while another holds the account', async () => {
        const { pool, shard } = await openPool();
        const a = shard(shardBundle(0));
        const b = shard(shardBundle(1, 'claude-other'));
        expect((await a.call({ method: 'prepare' })).ok).toBe(true);
        const configured = account.patches().length;
        expect((await b.call({ method: 'prepare' })).ok).toBe(false);
        expect(account.patches()).toHaveLength(configured);
        expect((await a.call({ method: 'restore' })).ok).toBe(true);
        // Once no shard holds it, the other settings may be applied.
        expect((await b.call({ method: 'prepare' })).ok).toBe(true);
        expect((await b.call({ method: 'restore' })).ok).toBe(true);
        expect(account.permissions).toEqual(account.original);
        await drive(a.control.close());
        await drive(b.control.close());
        await drive(pool.close());
      });

      it("lists the worker at most ten sessions, its own task's among them, however many shards hold the account", async () => {
        const { shard } = await openPool();
        const a = shard(shardBundle(0));
        const b = shard(shardBundle(1));
        await a.call({ method: 'prepare' });
        await b.call({ method: 'prepare' });
        await a.call({ method: 'beginTask', prompt: PROMPTS[0]! });
        addSession('cse_a', PROMPTS[0]!);
        expect(
          (await a.call({ method: 'bindTask', sessionId: 'cse_a' })).ok
        ).toBe(true);
        // Twelve newer sessions no shard has bound yet.
        for (let i = 0; i < 12; i++) addSession(`cse_new${i}`, `Other ${i}`);
        const listed = (await a.call({ method: 'listSessions' })) as {
          ok: boolean;
          result: Array<{ id: string }>;
        };
        expect(listed.ok).toBe(true);
        const ids = listed.result.map((session) => session.id);
        expect(ids).toHaveLength(10);
        expect(ids).toContain('cse_a');
        expect(ids.slice(0, 9)).toEqual(
          Array.from({ length: 9 }, (_, i) => `cse_new${11 - i}`)
        );
        const all = (await b.call({ method: 'listSessions' })) as {
          result: Array<{ id: string }>;
        };
        expect(all.result.map((session) => session.id)).toEqual(
          Array.from({ length: 10 }, (_, i) => `cse_new${11 - i}`)
        );
      });

      it("lists neither a shard's finished sessions nor ones idle since its task began", async () => {
        const { shard } = await openPool();
        const a = shard(shardBundle(0));
        await a.call({ method: 'prepare' });
        await a.call({ method: 'beginTask', prompt: PROMPTS[0]! });
        addSession('cse_a', PROMPTS[0]!);
        expect(
          (await a.call({ method: 'bindTask', sessionId: 'cse_a' })).ok
        ).toBe(true);
        expect((await a.call({ method: 'confirmTaskComplete' })).ok).toBe(true);
        addSession('cse_new', 'Other');
        const ids = async () =>
          (
            (await a.call({ method: 'listSessions' })) as {
              result: Array<{ id: string }>;
            }
          ).result.map((session) => session.id);
        // The last task's session stays listed until the next task begins.
        expect(await ids()).toEqual(['cse_new', 'cse_a']);
        // One begun a minute on: cse_a is bound and cse_new has been idle since.
        const real = Date.now();
        const later = vi.spyOn(Date, 'now').mockReturnValue(real + 60_000);
        try {
          await a.call({ method: 'beginTask', prompt: PROMPTS[0]! });
        } finally {
          later.mockRestore();
        }
        expect(await ids()).toEqual([]);
      });

      it('holds the account only on an attached macOS source host', async () => {
        Object.defineProperty(process, 'platform', {
          ...platform,
          value: 'linux',
        });
        const options = {
          sourceIdentity: {
            accountId: 'account-acme',
            organizationId: 'org-acme',
          },
          authorization,
          env,
        };
        await expect(drive(createCoworkAccountPool(options))).rejects.toThrow(
          'attached macOS source host'
        );
        await expect(
          drive(createCoworkAccountControl({ ...options, bundle: bundle() }))
        ).rejects.toThrow('attached macOS source host');
      });

      it('never reads a session another shard bound after this one listed it', async () => {
        const { shard } = await openPool();
        const a = shard(shardBundle(0));
        const b = shard(shardBundle(1));
        await a.call({ method: 'prepare' });
        await b.call({ method: 'prepare' });
        await a.call({ method: 'beginTask', prompt: PROMPTS[0]! });
        await b.call({ method: 'beginTask', prompt: PROMPTS[1]! });
        addSession('cse_b', PROMPTS[1]!);
        // Unbound, b's session is in a's list.
        expect((await a.call({ method: 'listSessions' })).ok).toBe(true);
        expect(
          (await b.call({ method: 'bindTask', sessionId: 'cse_b' })).ok
        ).toBe(true);
        const writes = vi.mocked(process.stderr.write);
        writes.mockClear();
        // Refused as what it is, not reported as a source failure.
        expect(
          await a.call({ method: 'events', sessionId: 'cse_b' })
        ).toMatchObject({
          ok: false,
          error: 'Session is not source-observed or owned by this controller.',
        });
        expect(writes).not.toHaveBeenCalled();
        expect(
          (await a.call({ method: 'file', sessionId: 'cse_b', path: 'x.md' }))
            .ok
        ).toBe(false);
        expect(
          (await b.call({ method: 'events', sessionId: 'cse_b' })).ok
        ).toBe(true);
      });

      it('lets no shard join an account its last restore left part-way', async () => {
        const { pool, shard } = await openPool();
        const a = shard(shardBundle(0));
        await a.call({ method: 'prepare' });
        account.patchStatus = 500;
        expect((await a.call({ method: 'restore' })).ok).toBe(false);
        account.patchStatus = 202;
        const c = shard(shardBundle(1));
        expect((await c.call({ method: 'prepare' })).ok).toBe(false);
        await drive(c.control.close());
        await drive(a.control.close()).catch(() => {});
        await expect(drive(pool.close())).rejects.toThrow(/retained/);
      });

      it("retains nothing for a later round's one shard that never prepares", async () => {
        const { pool, shard } = await openPool();
        const first = shard(bundle());
        expect((await first.call({ method: 'prepare' })).ok).toBe(true);
        expect((await first.call({ method: 'restore' })).ok).toBe(true);
        await drive(first.control.close());
        const next = shard(bundle());
        await drive(next.control.disconnect());
        await drive(pool.close());
        await expect(stat(leasePath())).rejects.toMatchObject({
          code: 'ENOENT',
        });
      });

      it("keeps the account, journal and lease when a holding shard's relay is lost", async () => {
        const { pool, shard } = await openPool();
        const a = shard(shardBundle(0));
        const b = shard(shardBundle(1));
        await a.call({ method: 'prepare' });
        await b.call({ method: 'prepare' });
        await a.call({ method: 'beginTask', prompt: PROMPTS[0]! });
        await drive(a.control.disconnect());
        expect((await b.call({ method: 'restore' })).ok).toBe(true);
        expect(account.permissions).not.toEqual(account.original);
        // No shard prepares again before Cowork recovery.
        const c = shard(shardBundle(1));
        expect((await c.call({ method: 'prepare' })).ok).toBe(false);
        await drive(c.control.close());
        await drive(b.control.close());
        await expect(drive(pool.close())).rejects.toThrow(/retained/);
        await expect(stat(journal())).resolves.toBeDefined();
        await expect(stat(leasePath())).resolves.toBeDefined();
      });

      it('fences a lost holding shard: proves its task complete, and the round goes on and restores', async () => {
        const { pool, shard } = await openPool();
        const a = shard(shardBundle(0));
        const b = shard(shardBundle(1));
        await a.call({ method: 'prepare' });
        await b.call({ method: 'prepare' });
        await a.call({ method: 'beginTask', prompt: PROMPTS[0]! });
        addSession('cse_a', PROMPTS[0]!);
        expect(
          (await a.call({ method: 'bindTask', sessionId: 'cse_a' })).ok
        ).toBe(true);
        await drive(a.control.disconnect());
        expect(
          Object.values(
            ((await saved()).tasks ?? {}) as Record<string, unknown>
          )
        ).toHaveLength(1);
        // Its rerun on a new machine can't join while the lost shard holds.
        const rerun = shard(shardBundle(0));
        expect((await rerun.call({ method: 'prepare' })).ok).toBe(false);

        await drive(a.control.fence!());
        // Its task is proved complete: only b's holds the account now.
        expect(
          Object.values(
            ((await saved()).tasks ?? {}) as Record<string, unknown>
          )
        ).toEqual([]);
        expect((await rerun.call({ method: 'prepare' })).ok).toBe(true);
        expect((await b.call({ method: 'restore' })).ok).toBe(true);
        // The rerun still holds the round's settings.
        expect(account.permissions).not.toEqual(account.original);
        expect((await rerun.call({ method: 'restore' })).ok).toBe(true);
        expect(account.permissions).toEqual(account.original);
        await drive(b.control.close());
        await drive(rerun.control.close());
        await drive(pool.close());
        await expect(stat(journal())).rejects.toMatchObject({
          code: 'ENOENT',
        });
        await expect(stat(leasePath())).rejects.toMatchObject({
          code: 'ENOENT',
        });
      });

      it('fences the last holder: an unbound task that never reached claude.ai, then restores', async () => {
        const { pool, shard } = await openPool();
        const a = shard(shardBundle(0));
        await a.call({ method: 'prepare' });
        await a.call({ method: 'beginTask', prompt: PROMPTS[0]! });
        await drive(a.control.disconnect());
        await drive(a.control.fence!());
        expect(account.permissions).toEqual(account.original);
        // A later round prepares again.
        const next = shard(shardBundle(1, 'claude-other'));
        expect((await next.call({ method: 'prepare' })).ok).toBe(true);
        expect((await next.call({ method: 'restore' })).ok).toBe(true);
        await drive(next.control.close());
        await drive(pool.close());
      });

      it("keeps retaining when a fenced shard's task can't be proved complete", async () => {
        const { pool, shard } = await openPool();
        const a = shard(shardBundle(0));
        const b = shard(shardBundle(1));
        await a.call({ method: 'prepare' });
        await b.call({ method: 'prepare' });
        await a.call({ method: 'beginTask', prompt: PROMPTS[0]! });
        // Two sessions for its prompt: either could be its task.
        addSession('cse_one', PROMPTS[0]!);
        addSession('cse_two', PROMPTS[0]!);
        await drive(a.control.disconnect());
        await expect(drive(a.control.fence!())).rejects.toThrow(
          /2 session\(s\) started since it began/
        );
        expect((await b.call({ method: 'restore' })).ok).toBe(true);
        expect(account.permissions).not.toEqual(account.original);
        const c = shard(shardBundle(1));
        expect((await c.call({ method: 'prepare' })).ok).toBe(false);
        await drive(c.control.close());
        await drive(b.control.close());
        await expect(drive(pool.close())).rejects.toThrow(/retained/);
        await expect(stat(journal())).resolves.toBeDefined();
      });

      it('fences only a disconnected shard', async () => {
        const { shard } = await openPool();
        const a = shard(shardBundle(0));
        await a.call({ method: 'prepare' });
        await expect(drive(a.control.fence!())).rejects.toThrow(
          /Only a disconnected shard/
        );
        expect((await a.call({ method: 'restore' })).ok).toBe(true);
        await drive(a.control.close());
      });

      it("refuses a shard of many whose batches don't share one set of settings", async () => {
        const { shard } = await openPool();
        const input = shardBundle(0);
        input.batches.push({
          variant: { name: 'other' },
          requests: [
            {
              ...input.batches[0]!.requests[0]!,
              config: {
                ...input.batches[0]!.requests[0]!.config,
                model: 'claude-other',
              },
            },
          ],
        });
        expect(() => shard(input)).toThrow(/split=variant/);
      });
    });

    it('serializes concurrent begin/restore, settling the begun task before restoring', async () => {
      const { control, call } = await controller();
      await call({ method: 'prepare' });
      const [begin, restore] = await Promise.all([
        call({ method: 'beginTask', prompt: PROMPT }),
        call({ method: 'restore' }),
      ]);
      expect(begin.ok).toBe(true);
      // It never reached claude.ai, so it is released and restore proceeds.
      expect(restore.ok).toBe(true);
      await drive(control.close());
      expect(account.permissions).toEqual(account.original);
    });
  });

  describe('restoreClaudeAiConnectors', () => {
    /** What a run that never disposed left: MST's changes, still applied. */
    async function crashedRun(
      original: Record<string, boolean | null>,
      applied: Record<string, boolean | null>,
      pendingTask?: CloudConnectorTask
    ) {
      for (const [key, value] of Object.entries(applied)) {
        if (value === null) delete account.permissions[key];
        else account.permissions[key] = value;
      }
      await mkdir(join(host.home, '.mcp-server-tester'), { recursive: true });
      await writeFile(
        journal(),
        JSON.stringify({
          version: 2,
          accountId: 'account-acme',
          organizationId: 'org-acme',
          original,
          applied,
          ...(pendingTask ? { pendingTask } : {}),
        })
      );
    }

    it.each(['pre-submission-result', 'stale-prompt'] as const)(
      'refuses persisted task completion proof with a %s',
      async (state) => {
        await crashedRun(
          { 'srv-mail:send_mail': true },
          { 'srv-mail:send_mail': false },
          { startedAt: now(), sessionId: 'cse_trial1' }
        );
        const events = promptEvents({ tools: [SEARCH] });
        if (state === 'pre-submission-result') {
          events.pop();
          // An uncorrelated terminal result is not a setup/warmup result:
          // only its position before the submitted prompt disqualifies it.
          events.unshift({
            source: 'server',
            created_at: now(-1_000),
            payload: {
              type: 'result',
              subtype: 'success',
              is_error: false,
              result: 'Earlier task finished',
            },
          });
        } else events[0]!.created_at = now(-60_000);
        addTrial(events);
        await expect(drive(restoreClaudeAiConnectors(env))).rejects.toThrow(
          state === 'stale-prompt'
            ? /no readable submitted prompt/
            : /no terminal native result/
        );
        expect(account.patches()).toEqual([]);
        expect(account.permissions).toEqual({
          ...account.original,
          'srv-mail:send_mail': false,
        });
        expect(JSON.parse(await readFile(journal(), 'utf8'))).toMatchObject({
          pendingTask: {
            sessionId: 'cse_trial1',
            startedAt: expect.any(String),
          },
        });
      }
    );

    it.each([
      'active',
      'unbound',
      'unreadable',
      'absent',
      'setup-only',
    ] as const)(
      'refuses recovery and a new run for a persisted %s task',
      async (state) => {
        await crashedRun(
          { 'srv-mail:send_mail': true },
          { 'srv-mail:send_mail': false },
          {
            startedAt: now(),
            ...(state === 'unbound' ? {} : { sessionId: 'cse_trial1' }),
          }
        );
        if (state !== 'absent') {
          const events = promptEvents({ tools: [SEARCH] });
          if (state === 'active' || state === 'setup-only') events.pop();
          if (state === 'setup-only') {
            events.unshift({
              source: 'client',
              created_at: now(),
              payload: {
                type: 'user',
                uuid: 'setup',
                shouldQuery: false,
                message: { role: 'user', content: 'setup' },
              },
            });
            events.push({
              source: 'server',
              created_at: now(),
              payload: {
                type: 'result',
                subtype: 'success',
                is_error: false,
                num_turns: 0,
                result: '',
                user_message_uuids: ['setup'],
              },
            });
          }
          addTrial(events);
        }
        if (state === 'unreadable') account.eventsStatus = 503;
        const expected =
          state === 'unbound'
            ? /unbound/
            : state === 'unreadable'
              ? /cse_trial1 failed \(503\)/
              : state === 'absent'
                ? /cse_trial1 failed \(404\)/
                : /no terminal native result/;
        await expect(drive(restoreClaudeAiConnectors(env))).rejects.toThrow(
          expected
        );
        await expect(
          drive(
            adapter().prepare({
              evalConfig: { name: 'recovery', datasets: [], servers: [SERVER] },
              env,
            })
          )
        ).rejects.toThrow(expected);
        expect(account.patches()).toEqual([]);
        expect(account.permissions['srv-mail:send_mail']).toBe(false);
        await expect(stat(journal())).resolves.toBeDefined();
        expect(
          account.requests.some((request) =>
            request.path.includes('remote_servers')
          )
        ).toBe(false);
        expect(host.commands.some(({ file }) => file === '/usr/bin/open')).toBe(
          false
        );
      }
    );

    it.each(['success', 'cancelled'] as const)(
      'rechecks the persisted exact task and restores only after a native %s result',
      async (terminal) => {
        await crashedRun(
          { 'srv-mail:send_mail': true },
          { 'srv-mail:send_mail': false },
          { startedAt: now(), sessionId: 'cse_trial1' }
        );
        const events = promptEvents({ tools: [SEARCH] });
        if (terminal === 'cancelled')
          events.at(-1)!.payload = {
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            terminal_reason: 'cancelled',
          };
        addTrial(events);
        account.listStatus = 500;
        await expect(drive(restoreClaudeAiConnectors(env))).resolves.toBe(true);
        expect(account.permissions).toEqual(account.original);
        expect(
          account.requests.some((request) =>
            request.path.startsWith('/v1/code/sessions/cse_trial1/events')
          )
        ).toBe(true);
        expect(
          account.requests.some((request) => request.path.includes('tags='))
        ).toBe(false);
        expect(host.commands).toEqual([]);
        await expect(stat(journal())).rejects.toMatchObject({ code: 'ENOENT' });
      }
    );

    it('returns false without contacting Chrome when no run left a journal', async () => {
      await expect(
        drive(restoreClaudeAiConnectors({ MST_CLAUDE_AI_DEBUG_PORT: 'none' }))
      ).resolves.toBe(false);
      expect(devtools.sockets).toEqual([]);
      expect(account.requests).toEqual([]);
    });

    it('puts back only the journal values and removes the journal, touching nothing else', async () => {
      await crashedRun(
        {
          'srv-mail:send_mail': true,
          'srv-search:search': false,
          'srv-search:search:always': null,
        },
        {
          'srv-mail:send_mail': false,
          'srv-search:search': true,
          'srv-search:search:always': true,
        }
      );
      vi.stubEnv('MST_CLAUDE_AI_DEBUG_PORT', String(PORT));
      await expect(drive(restoreClaudeAiConnectors())).resolves.toBe(true);
      expect(account.permissions).toEqual(account.original);
      await expect(stat(journal())).rejects.toMatchObject({ code: 'ENOENT' });
      expect(account.patches()).toEqual([
        {
          enabled_mcp_tools: {
            'srv-mail:send_mail': true,
            'srv-search:search': false,
            'srv-search:search:always': null,
          },
        },
      ]);
      // Only the account's permissions: no inventory, no session list, no app.
      expect(
        new Set(account.requests.map((r) => `${r.method} ${r.path}`))
      ).toEqual(new Set(['GET /api/bootstrap', 'PATCH /api/account/settings']));
      expect(host.commands).toEqual([]);
      const requests = account.requests.length;
      await pollMirror();
      expect(account.requests).toHaveLength(requests);
      await expect(stat(sessionsDir())).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    it('refuses another signed-in account or organization and keeps the journal', async () => {
      await crashedRun(
        { 'srv-mail:send_mail': true },
        { 'srv-mail:send_mail': false }
      );
      account.accountId = 'account-other';
      await expect(drive(restoreClaudeAiConnectors(env))).rejects.toThrow(
        'Claude account or organization changed; refusing a permission write.'
      );
      account.accountId = 'account-acme';
      account.cookie = 'lastActiveOrg=org-other';
      await expect(drive(restoreClaudeAiConnectors(env))).rejects.toThrow(
        'Claude account or organization changed; refusing a permission write.'
      );
      expect(account.patches()).toEqual([]);
      expect(account.permissions['srv-mail:send_mail']).toBe(false);
      await expect(stat(journal())).resolves.toBeDefined();
    });

    it('keeps a value someone changed since the run, restores the rest, and keeps the journal', async () => {
      await crashedRun(
        { 'srv-mail:send_mail': true, 'srv-calendar:list_events': null },
        { 'srv-mail:send_mail': false, 'srv-calendar:list_events': false }
      );
      // Someone enabled the calendar tool by hand after the crash.
      account.permissions['srv-calendar:list_events'] = true;
      await expect(drive(restoreClaudeAiConnectors(env))).rejects.toThrow(
        `Connector restore found 1 concurrent edits. Recovery journal retained at ${journal()}.`
      );
      expect(account.permissions).toEqual({
        ...account.original,
        'srv-calendar:list_events': true,
      });
      await expect(stat(journal())).resolves.toBeDefined();
    });

    it('keeps the journal when claude.ai does not keep the restored values', async () => {
      await crashedRun(
        { 'srv-mail:send_mail': true },
        { 'srv-mail:send_mail': false }
      );
      // claude.ai accepts the write, then the old value comes back.
      account.afterPatch = () => {
        account.permissions['srv-mail:send_mail'] = false;
      };
      const rejected = expect(restoreClaudeAiConnectors(env)).rejects.toThrow(
        'Claude did not persist the requested connector permissions.'
      );
      // Wait for the real journal read before spending the fake-timer budget.
      await vi.waitFor(() => expect(account.patches()).toHaveLength(1));
      await drive(rejected);
      // Two identity reads precede the ten persistence-verification reads.
      expect(
        account.requests.filter((request) => request.path === '/api/bootstrap')
      ).toHaveLength(12);
      expect(account.permissions['srv-mail:send_mail']).toBe(false);
      expect(account.patches()).toHaveLength(1);
      await expect(stat(journal())).resolves.toBeDefined();
    });
  });

  it("reads a cloud task's output files through the signed-in page", async () => {
    const out = '/mnt/user-data/outputs/';
    account.files.set(`cse_out:${out}Q3 report.docx`, {
      status: 200,
      body: { content: 'ZG9jeA==', content_type: 'application/octet-stream' },
    });
    account.files.set(`cse_out:${out}charts`, {
      status: 400,
      body: { error: { reason: 'session_file_not_readable' } },
    });
    account.files.set(`cse_out:${out}huge.bin`, {
      status: 400,
      body: { error: { reason: 'session_file_too_large' } },
    });
    account.files.set(`cse_out:${out}flaky.txt`, { status: 502, body: {} });
    await expect(
      drive(fetchCloudFile(PORT, 'cse_out', `${out}Q3 report.docx`))
    ).resolves.toEqual({ status: 'saved', content: 'ZG9jeA==' });
    await expect(
      drive(fetchCloudFile(PORT, 'cse_out', `${out}gone.pdf`))
    ).resolves.toEqual({ status: 'missing' });
    await expect(
      drive(fetchCloudFile(PORT, 'cse_out', `${out}charts`))
    ).resolves.toEqual({ status: 'not_a_file' });
    await expect(
      drive(fetchCloudFile(PORT, 'cse_out', `${out}huge.bin`))
    ).resolves.toEqual({ status: 'too_large' });
    await expect(
      drive(fetchCloudFile(PORT, 'cse_out', `${out}flaky.txt`))
    ).rejects.toThrow('(502)');
    await expect(
      drive(fetchCloudFile(PORT, 'cse_out', '/etc/passwd'))
    ).rejects.toThrow('Not a Cowork output file path');
    expect(
      account.requests
        .map((request) => request.path)
        .filter((path) => path.includes('/file?'))
    ).toEqual([
      `/v1/code/sessions/cse_out/file?path=${encodeURIComponent(`${out}Q3 report.docx`)}`,
      `/v1/code/sessions/cse_out/file?path=${encodeURIComponent(`${out}gone.pdf`)}`,
      `/v1/code/sessions/cse_out/file?path=${encodeURIComponent(`${out}charts`)}`,
      `/v1/code/sessions/cse_out/file?path=${encodeURIComponent(`${out}huge.bin`)}`,
      `/v1/code/sessions/cse_out/file?path=${encodeURIComponent(`${out}flaky.txt`)}`,
    ]);
  });

  it('rejects Linux without a source cloud-control socket before app or account activity', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    await expect(
      adapter().prepare({
        evalConfig: { name: 'acme-1p', datasets: [], servers: [SERVER] },
        env,
      })
    ).rejects.toThrow('requires private MST_COWORK_CLOUD_CONTROL_SOCKET');
    expect(devtools.sockets).toEqual([]);
  });
});

describe('settling a task after its case', () => {
  function task(completeAfter: 'desktop' | 'claude.ai' | 'never') {
    let done = false;
    const calls: string[] = [];
    return {
      calls,
      configuration: {
        async confirmTaskComplete() {
          calls.push('confirm');
          if (!done) throw new Error('task still running');
        },
        async settleTask() {
          calls.push('claude.ai');
          if (completeAfter === 'never') throw new Error('Stop did not take');
          done = true;
        },
      },
      base: {
        async stopTask() {
          calls.push('desktop');
          if (completeAfter === 'desktop') done = true;
          else throw new Error('task_not_stopped');
        },
      },
    };
  }

  it('stops from the desktop when it can', async () => {
    const t = task('desktop');
    await settleTask(t.configuration, t.base, undefined, 1);
    expect(t.calls).toEqual(['confirm', 'desktop', 'confirm']);
  });

  it('ends the task from claude.ai when the desktop stop fails, then confirms', async () => {
    const t = task('claude.ai');
    await settleTask(t.configuration, t.base, undefined, 1);
    expect(t.calls).toEqual(['confirm', 'desktop', 'claude.ai', 'confirm']);
  });

  it('reports every failure when the task cannot be ended', async () => {
    const t = task('never');
    await expect(
      settleTask(t.configuration, t.base, undefined, 1)
    ).rejects.toThrow(/task_not_stopped.*Stop did not take/s);
  });
});

describe('settling a task from its claude.ai page', () => {
  /** Runs the page program on visible buttons; returns its result and clicks. */
  function settle(labels: readonly string[]) {
    const clicked: string[] = [];
    const buttons = labels.map((label) => ({
      offsetParent: {},
      disabled: false,
      textContent: label.replace(/\n/g, ''),
      innerText: label,
      getAttribute: () => null,
      click: () => clicked.push(label),
    }));
    const page = vm.createContext({
      document: { querySelectorAll: () => buttons },
    });
    const result: unknown = vm.runInContext(SETTLE_PROGRAM, page);
    return { result, clicked };
  }

  it('declines a held tool approval, since it hides Stop, and never allows it', () => {
    expect(settle(['DeclineEsc', 'Allow once⌘Enter'])).toEqual({
      result: 'decline',
      clicked: ['DeclineEsc'],
    });
  });

  it('skips a question before anything else', () => {
    expect(settle(['Skip', 'Decline', 'Stop response']).clicked).toEqual([
      'Skip',
    ]);
  });

  it('gives a question with no Skip its first option, lettered A', () => {
    expect(
      settle([
        'A\nParallel subagents (Recommended)\nSplit the 6 months',
        'B\nSearch-narrowed pass\nUse Slack search',
        'Something else',
        'Send message',
      ]).clicked
    ).toEqual(['A\nParallel subagents (Recommended)\nSplit the 6 months']);
  });

  it('stops a running task with no hold', () => {
    expect(settle(['Stop response']).clicked).toEqual(['Stop response']);
  });

  it('presses nothing it cannot name exactly once', () => {
    expect(settle(['Allow once', 'Always allow'])).toEqual({
      result: 'none',
      clicked: [],
    });
    expect(settle(['Decline', 'Decline']).clicked).toEqual([]);
  });
});

describe('mirroring claude.ai sessions', () => {
  async function started(
    intervalMs: number
  ): Promise<ReturnType<typeof mirrorCloudSessions>> {
    const dir = await mkdtemp(join(tmpdir(), 'mst-mirror-'));
    let listed!: () => void;
    const firstList = new Promise<void>((resolve) => (listed = resolve));
    const mirror = mirrorCloudSessions({
      port: 0,
      dir,
      sinceMs: Date.now(),
      intervalMs,
      async listSessions() {
        listed();
        return [];
      },
    });
    await firstList;
    // Let the first sync finish, so the mirror is waiting for the next one.
    for (let i = 0; i < 5; i += 1)
      await new Promise((resolve) => setImmediate(resolve));
    return mirror;
  }

  it('stops at once, without waiting for the next sync', async () => {
    const mirror = await started(60_000);
    const before = Date.now();
    await mirror.stop();
    expect(Date.now() - before).toBeLessThan(1_000);
  });

  it('stops even when the timer for the next sync never fires', async () => {
    // A test that fakes timers and goes back to real ones drops the pending
    // wait; stopping must not depend on it.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let mirror: ReturnType<typeof mirrorCloudSessions>;
    try {
      mirror = await started(2_000);
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
    await mirror.stop();
  }, 5_000);
});
