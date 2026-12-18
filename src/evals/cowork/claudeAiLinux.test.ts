import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import type * as Os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { coworkClaudeAi } from './claudeAi.js';
import { parseClaudeTranscript } from './transcript.js';
import type { CoworkDesktop } from './desktop.js';
import { CoworkSetupMismatchError } from './interaction.js';
import {
  COWORK_CLOUD_CONTROL_PROTOCOL,
  type CoworkCloudControlRequest,
  type CoworkCloudPreparation,
} from './cloudControlProtocol.js';

const host = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async (original) => ({
  ...(await original<typeof Os>()),
  homedir: () => host.home,
}));
vi.mock('node:child_process', () => ({
  execFile: vi.fn(() => {
    throw new Error('Linux account wrapper must never run macOS commands.');
  }),
}));

const SERVER = {
  transport: 'http' as const,
  label: 'search',
  serverUrl: 'https://mcp.example.test/mcp',
};
const PROMPT = 'the exact authorized prompt';

describe('Linux claude.ai wrapper (offline base + private domain socket)', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let server: Server;
  const sockets = new Set<Socket>();
  let base: CoworkDesktop;
  let preparation: CoworkCloudPreparation;
  let methods: string[];
  let rejectMethod: string | undefined;
  let dispose: (() => Promise<void>) | undefined;
  let replies: Partial<
    Record<string, (request: CoworkCloudControlRequest) => unknown>
  >;
  const actions: string[] = [];
  beforeEach(async () => {
    host.home = await mkdtemp('/tmp/mst-1p-worker-');
    methods = [];
    replies = {};
    actions.length = 0;
    rejectMethod = undefined;
    dispose = undefined;
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    preparation = {
      plan: {
        accountId: 'account',
        organizationId: 'org',
        patch: {},
        allowedTools: [],
        blockedTools: [],
        managedServers: [],
        uninventoriedServers: [],
        serverDisplayNames: {},
        failOnApproval: true,
        catalogDrift: 'fail',
      },
      serverLabels: { Search: 'search' },
      remoteServerNames: ['Search'],
      effectiveConnectors: {},
      servers: [SERVER],
      model: 'exact-model',
    };
    base = {
      dataDirectory: () => join(host.home, 'native'),
      prepare: vi.fn(async () => {
        actions.push('preflight');
        return {
          app: {
            name: 'Claude',
            version: 'linux-test',
            source: 'installed' as const,
          },
          restart: vi.fn(async () => {
            actions.push('restart');
          }),
          recoverReset: vi.fn(async () => {
            actions.push('recover reset');
            return true;
          }),
          refreshAccount: vi.fn(async () => {
            actions.push('refresh account');
          }),
          dispose: vi.fn(async () => {
            actions.push('base-dispose');
          }),
        };
      }),
      recover: vi.fn(async () => undefined),
      diagnose: vi.fn(async () => {
        actions.push('diagnose');
      }),
      reset: vi.fn(async () => {
        actions.push('reset');
      }),
      submit: vi.fn(async () => {
        actions.push('submit');
        return { status: 'submitted' as const, action_count: 1 };
      }),
      handleHitl: vi.fn(async () => ({
        status: 'hitl_checked' as const,
        action_count: 1,
      })),
    };
    server = createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => undefined);
      let pending = '';
      socket.on('data', (chunk) => {
        pending += chunk.toString();
        let newline: number;
        while ((newline = pending.indexOf('\n')) >= 0) {
          const request = JSON.parse(
            pending.slice(0, newline)
          ) as CoworkCloudControlRequest;
          pending = pending.slice(newline + 1);
          methods.push(request.method);
          actions.push(request.method);
          const reply = replies[request.method];
          const result = reply
            ? reply(request)
            : request.method === 'prepare'
              ? preparation
              : request.method === 'listSessions'
                ? []
                : null;
          const outcome =
            request.method === rejectMethod
              ? {
                  ok: false,
                  error: 'Source task is still pending; journal retained.',
                }
              : { ok: true, result };
          socket.write(
            `${JSON.stringify({ protocol: COWORK_CLOUD_CONTROL_PROTOCOL, id: request.id, ...outcome })}\n`
          );
        }
      });
    });
    const path = join(host.home, 'control.sock');
    await new Promise<void>((resolve) => server.listen(path, resolve));
    await chmod(path, 0o600);
  });
  afterEach(async () => {
    rejectMethod = undefined;
    await dispose?.().catch(() => undefined);
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    Object.defineProperty(process, 'platform', platform);
    await rm(host.home, { recursive: true, force: true });
    vi.restoreAllMocks();
  });
  function desktop() {
    return coworkClaudeAi(base, { servers: [SERVER] });
  }
  async function prepared(desktop: CoworkDesktop) {
    const session = await desktop.prepare({
      evalConfig: { name: 'test', datasets: [] },
      env: { MST_COWORK_CLOUD_CONTROL_SOCKET: join(host.home, 'control.sock') },
      model: 'exact-model',
    });
    dispose = session.dispose;
    return session;
  }

  it('delegates Linux preflight/lifecycle, journals before one submit, and gates reset/restart on source completion', async () => {
    const wrapper = desktop();
    const session = await prepared(wrapper);
    expect(session.app?.version).toBe('linux-test');
    expect(base.prepare).toHaveBeenCalledOnce();
    // Claude's page read the account before the source wrote this batch's
    // connector settings; new chats copy them from that page.
    expect(actions.slice(0, 3)).toEqual([
      'preflight',
      'prepare',
      'refresh account',
    ]);
    await wrapper.diagnose!({
      dir: host.home,
      dataDir: wrapper.dataDirectory({}),
      env: {},
    });
    expect(base.diagnose).toHaveBeenCalledOnce();
    expect(wrapper.mcpServerLabels?.()).toEqual({ Search: 'search' });
    await wrapper.submit(PROMPT, {
      deadlineAt: Date.now() + 10_000,
      targetModel: 'exact-model',
    });
    expect(actions.indexOf('beginTask')).toBeLessThan(
      actions.indexOf('submit')
    );
    expect(base.submit).toHaveBeenCalledExactlyOnceWith(PROMPT, {
      deadlineAt: expect.any(Number),
      targetModel: 'exact-model',
    });
    rejectMethod = 'confirmTaskComplete';
    await expect(
      wrapper.reset!({ deadlineAt: Date.now() + 1_000 })
    ).rejects.toThrow(/still pending/);
    await expect(session.restart!()).rejects.toThrow(/still pending/);
    await expect(
      session.recoverReset!(new Error('unclean'), Date.now() + 1_000)
    ).rejects.toThrow(/still pending/);
    expect(actions).not.toContain('reset');
    expect(actions).not.toContain('restart');
    expect(actions).not.toContain('recover reset');
    rejectMethod = undefined;
    await wrapper.reset!({ deadlineAt: Date.now() + 1_000 });
    await session.restart!();
    await expect(
      session.recoverReset!(new Error('unclean'), Date.now() + 1_000)
    ).resolves.toBe(true);
    expect(actions).toContain('reset');
    expect(actions).toContain('restart');
    expect(actions).toContain('recover reset');
    expect(actions.filter((a) => a === 'refresh account')).toHaveLength(1);
    await wrapper.handleHitl({ deadlineAt: Date.now() + 1_000 });
    expect(base.handleHitl).not.toHaveBeenCalled();
    await session.dispose();
    dispose = undefined;
    expect(methods.at(-1)).toBe('restore');
    expect(actions.at(-1)).toBe('base-dispose');
  }, 10_000);

  it('uses the same exact native binding and writes the existing connector-policy receipt', async () => {
    const wrapper = desktop();
    await prepared(wrapper);
    await wrapper.submit(PROMPT, { deadlineAt: Date.now() + 10_000 });
    const dir = join(host.home, 'trial');
    await mkdir(dir);
    await writeFile(
      join(dir, 'audit.jsonl'),
      `${JSON.stringify({ type: 'system', subtype: 'init', tools: [] })}\n${JSON.stringify({ type: 'result', subtype: 'success', result: 'Done', is_error: false })}\n`
    );
    const transcript = await parseClaudeTranscript({
      id: 'local_cse_owned',
      sessionDir: dir,
      metadataPath: join(dir, 'metadata.json'),
      metadata: { sessionId: 'cse_owned', initialMessage: PROMPT },
      statMtimeMs: 0,
    });
    await expect(
      wrapper.bindSession!({ ...transcript, binding: undefined })
    ).rejects.toThrow(/exact submitted prompt/);
    await wrapper.bindSession!({
      ...transcript,
      binding: { kind: 'exact-initial-prompt' },
    });
    await wrapper.validateTranscript!(transcript);
    expect(methods).toContain('bindTask');
    expect(methods).toContain('verify');
    const { readFile } = await import('node:fs/promises');
    expect(
      JSON.parse(await readFile(join(dir, 'connector-policy.json'), 'utf8'))
    ).toMatchObject({
      mode: 'first-party',
      verification: 'passed',
      settingsVerified: true,
    });
  }, 10_000);

  it('binds the session Claude stored without the prompt surrounding whitespace, never another prompt', async () => {
    const wrapper = desktop();
    await prepared(wrapper);
    await wrapper.submit(` ${PROMPT}\n`, { deadlineAt: Date.now() + 10_000 });
    const dir = join(host.home, 'trimmed');
    await mkdir(dir);
    await writeFile(
      join(dir, 'audit.jsonl'),
      `${JSON.stringify({ type: 'result', subtype: 'success', result: 'Done', is_error: false })}\n`
    );
    const transcript = (initialMessage: string) =>
      parseClaudeTranscript({
        id: 'local_cse_trimmed',
        sessionDir: dir,
        metadataPath: join(dir, 'metadata.json'),
        metadata: { sessionId: 'cse_trimmed', initialMessage },
        statMtimeMs: 0,
      });
    await expect(
      wrapper.bindSession!({
        ...(await transcript(`${PROMPT} again`)),
        binding: { kind: 'exact-initial-prompt' },
      })
    ).rejects.toThrow(/exact submitted prompt/);
    expect(methods).not.toContain('bindTask');
    await wrapper.bindSession!({
      ...(await transcript(PROMPT)),
      binding: { kind: 'exact-initial-prompt' },
    });
    expect(methods).toContain('bindTask');
  }, 10_000);

  it("saves a finished task's output files beside its mirrored audit", async () => {
    await prepared(desktop());
    const at = new Date().toISOString();
    const assistant = (content: unknown[]) => ({
      source: 'server',
      created_at: at,
      payload: { type: 'assistant', message: { role: 'assistant', content } },
    });
    const events = [
      {
        source: 'client',
        created_at: at,
        payload: {
          type: 'user',
          message: { role: 'user', content: PROMPT },
        },
      },
      assistant([
        {
          type: 'tool_use',
          name: 'SendUserFile',
          input: { files: ['/mnt/user-data/outputs/Q3 report.docx'] },
        },
      ]),
      { source: 'server', created_at: at, payload: { type: 'result' } },
    ];
    const files: string[] = [];
    replies = {
      listSessions: () => [{ id: 'cse_out', created_at: at }],
      events: () => events,
      file: (request) => {
        const path = (request as { path: string }).path;
        files.push(path);
        return {
          status: 'saved',
          content: Buffer.from('docx').toString('base64'),
        };
      },
    };
    const session = join(
      host.home,
      '.mcp-server-tester',
      'cowork-claude-ai',
      'local_cse_out'
    );
    const { readFile } = await import('node:fs/promises');
    await vi.waitFor(
      async () => {
        await readFile(join(session, 'audit.jsonl'));
      },
      { timeout: 8_000, interval: 100 }
    );
    expect(files).toEqual(['/mnt/user-data/outputs/Q3 report.docx']);
    expect(
      await readFile(join(session, 'outputs', 'Q3 report.docx'), 'utf8')
    ).toBe('docx');
    expect(
      JSON.parse(await readFile(join(session, 'outputs.json'), 'utf8'))
    ).toEqual({
      root: '/mnt/user-data/outputs/',
      files: [
        {
          path: '/mnt/user-data/outputs/Q3 report.docx',
          source: 'sent',
          status: 'saved',
          bytes: 4,
        },
      ],
    });
  }, 15_000);

  it("saves a finished task's Artifacts and docs through the source", async () => {
    await prepared(desktop());
    const at = new Date().toISOString();
    const artifact = {
      url: 'https://claude.ai/artifact/AbCdEfGhIj12',
      artifactId: '0b4c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d',
    };
    const doc = {
      url: 'https://claude.ai/artifact/DocLinkXyz99',
      artifactId: '1c5d2e3f-4051-4b6c-9d7e-8f9a0b1c2d3e',
    };
    const event = (payload: Record<string, unknown>) => ({
      source: 'server',
      created_at: at,
      payload,
    });
    const events = [
      {
        source: 'client',
        created_at: at,
        payload: { type: 'user', message: { role: 'user', content: PROMPT } },
      },
      event({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'p1',
              name: 'mcp__claude-artifacts__publish_files',
              input: {},
            },
          ],
        },
      }),
      event({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'p1', content: 'ok' }],
        },
        tool_use_result: {
          owned: true,
          url: artifact.url,
          artifact_id: artifact.artifactId,
        },
      }),
      event({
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
      }),
      event({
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
      }),
      event({ type: 'result' }),
    ];
    const asked: unknown[] = [];
    replies = {
      listSessions: () => [{ id: 'cse_out', created_at: at }],
      events: () => events,
      artifact: (request) => {
        asked.push(request);
        return {
          status: 'ok',
          servedVersion: 'v1',
          coworkSessions: ['cse_out'],
          files: [
            {
              path: 'index.html',
              content: Buffer.from('<p>dash</p>').toString('base64'),
            },
          ],
        };
      },
      doc: (request) => {
        asked.push(request);
        return { status: 'ok', rev: 1, doc: '<p>Plan</p>' };
      },
    };
    const session = join(
      host.home,
      '.mcp-server-tester',
      'cowork-claude-ai',
      'local_cse_out'
    );
    const { readFile } = await import('node:fs/promises');
    await vi.waitFor(
      async () => {
        await readFile(join(session, 'audit.jsonl'));
      },
      { timeout: 8_000, interval: 100 }
    );
    expect(asked).toMatchObject([
      { method: 'artifact', sessionId: 'cse_out', ...artifact },
      { method: 'doc', sessionId: 'cse_out', ...doc },
    ]);
    expect(
      await readFile(
        join(
          session,
          'outputs',
          'claude-artifacts',
          'AbCdEfGhIj12',
          'index.html'
        ),
        'utf8'
      )
    ).toBe('<p>dash</p>');
    expect(
      await readFile(
        join(session, 'outputs', 'claude-docs', 'DocLinkXyz99', 'Plan.html'),
        'utf8'
      )
    ).toContain('<p>Plan</p>');
  }, 15_000);

  it("fails preparation when Claude can't load the batch's settings, and dispose restores the source's settings", async () => {
    const prepare = base.prepare;
    base.prepare = vi.fn(
      async (options: Parameters<CoworkDesktop['prepare']>[0]) => {
        const { refreshAccount: _refreshAccount, ...session } =
          await prepare(options);
        return session;
      }
    );
    const wrapper = desktop();
    await expect(prepared(wrapper)).rejects.toThrow(
      "can't make Claude load the batch's connector settings"
    );
    expect(base.submit).not.toHaveBeenCalled();
    await wrapper.dispose!();
    expect(methods).toEqual(['prepare', 'confirmTaskComplete', 'restore']);
  });

  describe('a session without the batch connectors', () => {
    async function validate(tools: string[]) {
      preparation.plan = {
        ...preparation.plan,
        allowedTools: ['mcp__Search__search'],
        managedServers: ['Search'],
        serverDisplayNames: { Search: 'Search' },
      };
      const wrapper = desktop();
      await prepared(wrapper);
      await wrapper.submit(PROMPT, { deadlineAt: Date.now() + 10_000 });
      const dir = join(host.home, 'trial');
      await mkdir(dir);
      await writeFile(
        join(dir, 'audit.jsonl'),
        `${JSON.stringify({ type: 'system', subtype: 'init', tools, mcp_servers: [] })}\n${JSON.stringify({ type: 'result', subtype: 'success', result: 'Done', is_error: false })}\n`
      );
      const transcript = await parseClaudeTranscript({
        id: 'local_cse_owned',
        sessionDir: dir,
        metadataPath: join(dir, 'metadata.json'),
        metadata: { sessionId: 'cse_owned', initialMessage: PROMPT },
        statMtimeMs: 0,
      });
      // The source checks the same events; its error arrives only as text.
      rejectMethod = 'verify';
      return wrapper.validateTranscript!(transcript);
    }

    it("is a typed setup mismatch even though the source's error is text", async () => {
      const error = await validate(['Bash']).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CoworkSetupMismatchError);
      expect((error as Error).message).toMatch(
        /1 missing tools.*mcp__Search__search/
      );
    }, 10_000);

    it("keeps the source's error when the events match the plan", async () => {
      const error = await validate(['mcp__Search__search']).catch(
        (e: unknown) => e
      );
      expect(error).not.toBeInstanceOf(CoworkSetupMismatchError);
      expect((error as Error).message).toMatch(/still pending/);
    }, 10_000);
  });

  it('rejects managed/gateway preflight before source account mutations', async () => {
    base.prepare = vi.fn(async () => {
      throw new Error('Unexpected managed/gateway profile.');
    });
    const wrapper = desktop();
    await expect(prepared(wrapper)).rejects.toThrow(/managed\/gateway/);
    expect(methods).toEqual([]);
    expect(base.submit).not.toHaveBeenCalled();
    await wrapper.dispose!();
  });

  it('rejects a model/policy mismatch before UI submission and reports retained source state', async () => {
    preparation.model = 'wrong-model';
    const wrapper = desktop();
    await expect(prepared(wrapper)).rejects.toThrow(
      /immutable source-authorized batch/
    );
    expect(methods).toEqual(['prepare']);
    expect(base.submit).not.toHaveBeenCalled();
    await expect(wrapper.dispose!()).rejects.toThrow(
      /source recovery state must be retained/
    );
  });
});
