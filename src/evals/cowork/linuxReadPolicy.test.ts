import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { openMCPClient, closeMCPClient } from '../../mcp/clientFactory.js';
import type { MCPConfig } from '../../config/mcpConfig.js';
import {
  readyStdioServer,
  startReadinessHttpServer,
} from '../../../tests/mocks/readyServers.js';
import {
  LinuxReadPolicyError,
  linuxReadPolicies,
  mergeLinuxReadPolicies,
  refreshLinuxReadPolicies,
  type LinuxToolPolicy,
} from './linuxReadPolicy.js';

const stdio = { plugins: [], paths: {} };
const from = (servers: MCPConfig[], base = {}, proxy = false) =>
  linuxReadPolicies(servers, {}, stdio, base, new Map(), proxy);

describe('managed Linux read policies', () => {
  it('uses the worker-facing HTTP and stdio catalogs, scoped by server and variant', async () => {
    const http = await startReadinessHttpServer({
      tools: ['lookup', 'archive'],
    });
    onTestFinished(() => http.close());
    const a: MCPConfig = {
      label: 'docs',
      transport: 'http',
      serverUrl: http.url,
    };
    const b = {
      ...readyStdioServer({
        READINESS_TOOLS: 'lookup,dispatch,reclassify,forced,mixed',
        READINESS_WRITE_TOOL: '1',
      }),
      label: 'tickets',
    };
    b.args = [
      ...b.args!,
      '--dispatcher',
      'dispatch=method',
      '--always-write=reclassify',
      '--always-write',
      'forced',
      '--dispatcher=mixed=action',
    ];
    const rules = await from([a, b]);
    const tickets = {
      lookup: 'allow',
      dispatch: 'ask',
      reclassify: 'ask',
      forced: 'ask',
      mixed: 'ask',
      save: 'ask',
    };
    expect(Object.fromEntries(rules)).toEqual({
      docs: { archive: 'allow', lookup: 'allow' },
      tickets,
    });
    expect(Object.fromEntries(await from([b]))).toEqual({ tickets });
    // When the server has no grant at all, a default ask is safe.
    b.args.push('--always-write', 'lookup');
    expect((await from([b])).get('tickets')).toEqual({ '*': 'ask' });
  });

  it('can dispatch two concurrent reads without granting a simulated Desktop a write or an unknown tool', async () => {
    const server = {
      ...readyStdioServer({
        READINESS_TOOLS: 'lookup',
        READINESS_WRITE_TOOL: '1',
      }),
      label: 'docs',
    };
    const policy = (await from([server])).get('docs')!;
    const upstream = await openMCPClient(server);
    try {
      const dispatch = vi.spyOn(upstream, 'callTool');
      // Exercise rule selection and actual MCP dispatch, not the native UI.
      // A matching wildcard ask can override an exact read on Linux.
      const desktopCall = async (name: string, id: number) =>
        policy['*'] !== 'ask' && policy[name] === 'allow'
          ? upstream.callTool({ name, arguments: { id } })
          : 'needs-approval';
      const results = await Promise.all([
        desktopCall('lookup', 1),
        desktopCall('lookup', 2),
        desktopCall('save', 3),
        desktopCall('new_tool', 4),
      ]);
      expect(results).toEqual([
        expect.objectContaining({ content: [{ type: 'text', text: 'ok' }] }),
        expect.objectContaining({ content: [{ type: 'text', text: 'ok' }] }),
        'needs-approval',
        'needs-approval',
      ]);
      expect(dispatch.mock.calls.map(([call]) => call.name)).toEqual([
        'lookup',
        'lookup',
      ]);
    } finally {
      await closeMCPClient(upstream);
    }
  });

  it.each(['lookup,LOOKUP', 'read_*', '*', 'constructor', '__proto__'])(
    'never installs an ambiguous or pattern rule from a catalog (%s)',
    async (names) => {
      await expect(
        from([readyStdioServer({ READINESS_TOOLS: names })])
      ).rejects.toThrow(/invalid MCP tool name|did not list its tools/);
    }
  );

  it('refuses duplicate server names, an existing image policy, and a failed catalog', async () => {
    const s = { ...readyStdioServer(), label: 'docs' };
    await expect(from([s, { ...s, label: 'DOCS' }])).rejects.toThrow(
      'Ambiguous managed MCP server'
    );
    await expect(
      from([s], {
        managedMcpServers: [
          { name: 'DOCS', toolPolicy: { lookup: 'blocked' } },
        ],
      })
    ).rejects.toThrow('existing MCP tool policy');
    await expect(
      from([{ ...s, env: { READINESS_LIST_ERROR: '1' } }])
    ).rejects.toThrow(
      'Cannot prepare read permissions: docs did not list its tools'
    );
  });

  it('does not probe or grant a metadata proxy or a server known only through the image’s credential helper', async () => {
    const http: MCPConfig = {
      label: 'docs',
      transport: 'http',
      serverUrl: 'https://unused.invalid/mcp',
    };
    expect(
      (
        await from([http], {
          managedMcpServers: [
            {
              name: 'docs',
              url: http.serverUrl,
              headersHelper: '/image/helper',
            },
          ],
        })
      ).get('docs')
    ).toEqual({ '*': 'ask' });
    expect((await from([http], {}, true)).get('docs')).toEqual({ '*': 'ask' });
  });
});

describe('refreshing managed Linux read policies before a trial', () => {
  const catalog = (tools: string[], writes: string[] = []) => ({
    tools,
    writes: new Set(writes),
  });
  const current = new Map<string, LinuxToolPolicy>([
    ['docs', { lookup: 'allow', save: 'ask', shortcut: 'allow' }],
    ['tickets', { '*': 'ask' }],
  ]);

  it('allows new reads, asks for a grant that is now a write, and keeps a missing rule', () => {
    const { policies, changes } = mergeLinuxReadPolicies(
      current,
      new Map([
        [
          'docs',
          catalog(['query', 'lookup', 'save', 'drop'], ['lookup', 'drop']),
        ],
      ])
    );
    // `shortcut` is missing: kept. `drop` is a new write: no rule needed.
    expect(policies.get('docs')).toEqual({
      lookup: 'ask',
      query: 'allow',
      save: 'allow',
      shortcut: 'allow',
    });
    expect(Object.keys(policies.get('docs')!)).toEqual([
      'lookup',
      'query',
      'save',
      'shortcut',
    ]);
    expect(changes).toEqual({
      allowed: ['docs: query', 'docs: save'],
      asked: ['docs: lookup'],
    });
    // An unlisted server keeps its rules; `current` is left unchanged.
    expect(policies.get('tickets')).toEqual({ '*': 'ask' });
    expect(current.get('docs')).toEqual({
      lookup: 'allow',
      save: 'ask',
      shortcut: 'allow',
    });
  });

  it('changes nothing when a granted tool only goes missing', () => {
    expect(
      mergeLinuxReadPolicies(current, new Map([['docs', catalog(['lookup'])]]))
        .changes
    ).toEqual({ allowed: [], asked: [] });
  });

  it('replaces the wildcard with exact rules once a server lists a read', () => {
    const merge = (tools: string[], writes: string[]) =>
      mergeLinuxReadPolicies(
        current,
        new Map([['tickets', catalog(tools, writes)]])
      );
    expect(merge(['close'], ['close']).policies.get('tickets')).toEqual({
      '*': 'ask',
    });
    const { policies, changes } = merge(['find', 'close'], ['close']);
    expect(policies.get('tickets')).toEqual({ close: 'ask', find: 'allow' });
    expect(changes).toEqual({ allowed: ['tickets: find'], asked: [] });
  });

  it('refuses a name that differs from an existing rule only by case', () => {
    expect(() =>
      mergeLinuxReadPolicies(current, new Map([['docs', catalog(['LOOKUP'])]]))
    ).toThrow(
      expect.objectContaining({
        name: 'LinuxReadPolicyError',
        stopsBatch: true,
        message: expect.stringContaining('LOOKUP differs from lookup'),
      })
    );
  });

  it('lists the same servers as setup and tells a failed listing from an ambiguous one', async () => {
    const docs = {
      ...readyStdioServer({ READINESS_TOOLS: 'lookup,query' }),
      label: 'docs',
    };
    const refresh = (server: MCPConfig) =>
      refreshLinuxReadPolicies(current, [server], {}, stdio, {}, new Map());
    expect((await refresh(docs)).changes).toEqual({
      allowed: ['docs: query'],
      asked: [],
    });
    const failed = refresh({ ...docs, command: '/nonexistent/mcp-server' });
    await expect(failed).rejects.toBeInstanceOf(LinuxReadPolicyError);
    await expect(failed).rejects.toMatchObject({ stopsBatch: false });
  });
});
