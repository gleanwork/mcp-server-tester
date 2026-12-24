import { copyFileSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import {
  coworkHeadlessSettings,
  coworkHeadlessSettingsMatch,
  coworkManagedPluginSettings,
  coworkPluginSettingsMatch,
  coworkLinux as linuxCoworkPlatform,
  COWORK_MANAGED_ONLY,
  desktopRestartTimeoutMs,
  ownedResetRecoveryWindowMs,
} from './linux.js';
import type { MarketplacePlugin } from '../clientPlugins.js';
import {
  CoworkApprovalRequiredError,
  CoworkDriverError,
  CoworkHitlBudgetError,
  CoworkHitlError,
  CoworkUserQuestionError,
} from './interaction.js';
import type * as ChildProcess from 'node:child_process';
import type * as FsPromises from 'node:fs/promises';
import type { EvalConfig } from '../evalConfig.js';
import type { MCPConfig } from '../../config/mcpConfig.js';
import { ClientUnavailableError } from '../clientUnavailable.js';
import { runDesktopBatch } from '../desktopBatch.js';

// Never write system files in a test. Route only the packaged image paths to
// the test directory when checking the separately installed settings file.
const imagePaths = vi.hoisted(() => new Map<string, string>());
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof FsPromises>();
  return {
    ...fs,
    open: (
      path: Parameters<typeof fs.open>[0],
      ...args: [number | string, number?]
    ) =>
      fs.open(
        typeof path === 'string' ? (imagePaths.get(path) ?? path) : path,
        ...args
      ),
  };
});
const catalogOpen = vi.hoisted(() => vi.fn());
vi.mock('../../mcp/clientFactory.js', () => ({
  openMCPClient: catalogOpen,
  closeMCPClient: async () => {},
}));
const child = vi.hoisted(() => ({
  exec: vi.fn(),
  payloads: [] as string[],
  responses: [] as Array<{
    failed?: boolean;
    value?: unknown;
    stderr?: string;
  }>,
}));
vi.mock('node:child_process', () => ({ execFile: child.exec }));
vi.mock('node:timers/promises', () => ({
  setTimeout: vi.fn().mockResolvedValue(undefined),
}));
const held = vi.hoisted(() => ({
  hold: vi.fn(),
  release: vi.fn(),
}));
vi.mock('../desktopUi/heldAccessibilityClient.js', () => ({
  holdAccessibilityClient: held.hold,
}));
let directory: string;
const session = {
  DISPLAY: ':1',
  DBUS_SESSION_BUS_ADDRESS: 'unix:path=/fake/session',
  MST_COWORK_URL_OPENER: '/prepared/open-url',
  ANTHROPIC_API_KEY: 'do-not-forward-secret',
};
const options = () => ({ deadlineAt: Date.now() + 10000, env: session });
const evalConfig: EvalConfig = {
  name: 'linux-contract',
  datasets: [],
  client: 'cowork',
  servers: [
    {
      transport: 'http',
      label: 'primary',
      serverUrl: 'https://example.com/eval',
    },
  ],
};
const settings = {
  inferenceModels: [{ name: 'test-model' }],
  managedMcpServers: [
    { name: 'primary', transport: 'http', url: 'https://example.com/eval' },
  ],
  ...COWORK_MANAGED_ONLY,
  disabledBuiltinTools: ['AskUserQuestion'],
};
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'linux-driver-test-'));
  catalogOpen.mockReset().mockResolvedValue({
    listTools: async () => ({
      tools: [
        { name: 'read_item', annotations: { readOnlyHint: true } },
        { name: 'edit_item' },
      ],
    }),
  });
  child.exec.mockReset();
  child.payloads.length = 0;
  child.responses.length = 0;
  held.hold.mockReset().mockResolvedValue(held.release);
  held.release.mockReset();
  child.exec.mockImplementation((_command, args, _options, callback) => ({
    stdin: {
      on: vi.fn(),
      end: (payload: string) => {
        child.payloads.push(payload);
        const response = child.responses.shift();
        const mode = args[args.indexOf('--mode') + 1];
        callback(
          response?.failed ? new Error('secret child diagnostic') : null,
          JSON.stringify(
            response?.value ?? {
              status:
                mode === 'probe'
                  ? 'ready'
                  : mode === 'submit'
                    ? 'submitted'
                    : 'hitl_checked',
              action_count: 1,
              duration_ms: 1,
            }
          ),
          response?.stderr ?? ''
        );
      },
    },
  }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  imagePaths.clear();
  await rm(directory, { recursive: true, force: true });
});

async function prepare(
  value: unknown = settings,
  plugins?: MarketplacePlugin[],
  config: EvalConfig = evalConfig
) {
  const file = join(directory, 'settings.json');
  await writeFile(file, JSON.stringify(value));
  return linuxCoworkPlatform.prepare({
    evalConfig: config,
    model: 'test-model',
    env: { ...session, MST_COWORK_SETTINGS_FILE: file },
    ...(plugins ? { plugins } : {}),
  });
}
const SHA = 'c'.repeat(40);
const plugin: MarketplacePlugin = {
  name: 'acme',
  marketplace: { source: 'acme/plugins', ref: SHA },
};
const marketplace = {
  source: 'github',
  repo: 'Acme/Plugins',
  ref: SHA,
  installationPreference: 'required',
  expectedName: 'acme-marketplace',
};

describe('a failed Linux Cowork case (diagnose)', () => {
  it("keeps the driver's read-only capture, the end of Cowork's logs, and the machine's state", async () => {
    const claude = join(directory, 'Claude-3p');
    const dataDir = join(claude, 'local-agent-mode-sessions');
    await mkdir(dataDir, { recursive: true });
    await mkdir(join(claude, 'logs'));
    await writeFile(
      join(claude, 'logs', 'main.log'),
      `${'x'.repeat(300 * 1024)}END\n`
    );
    await writeFile(join(claude, 'logs', 'cowork_vm_node.log'), 'vm ok\n');
    await writeFile(join(claude, 'logs', 'notes.txt'), 'not a log');
    const out = join(directory, 'diagnosis');
    await mkdir(out);
    child.responses.push({
      value: { status: 'diagnosed', action_count: 0, duration_ms: 5 },
    });
    await linuxCoworkPlatform.diagnose!({ dir: out, dataDir, env: session });

    // The driver ran in diagnose mode, told only where to write.
    const args = child.exec.mock.calls[0]![1] as string[];
    expect(args[args.indexOf('--mode') + 1]).toBe('diagnose');
    expect(JSON.parse(child.payloads[0]!)).toEqual({ dir: out });
    // The end of each log, at most 256 KiB; nothing that isn't a log.
    const main = await readFile(join(out, 'logs', 'main.log'), 'utf8');
    expect(main.length).toBe(256 * 1024);
    expect(main.endsWith('END\n')).toBe(true);
    expect(
      await readFile(join(out, 'logs', 'cowork_vm_node.log'), 'utf8')
    ).toBe('vm ok\n');
    await expect(stat(join(out, 'logs', 'notes.txt'))).rejects.toThrow();
    const system = JSON.parse(await readFile(join(out, 'system.json'), 'utf8'));
    expect(system.memory.totalBytes).toBeGreaterThan(0);
    expect(system.dataDisk.freeBytes).toBeGreaterThan(0);
  });

  it("still keeps the logs and the machine's state when the driver can't capture", async () => {
    const dataDir = join(directory, 'Claude-3p', 'local-agent-mode-sessions');
    await mkdir(dataDir, { recursive: true });
    const out = join(directory, 'diagnosis');
    await mkdir(out);
    child.responses.push({ failed: true });
    await linuxCoworkPlatform.diagnose!({ dir: out, dataDir, env: session });
    expect(
      JSON.parse(await readFile(join(out, 'system.json'), 'utf8'))
    ).toHaveProperty('memory');
  });
});

describe('a recorded Linux Cowork trial (walkthrough)', () => {
  it("runs the driver until the caller's deadline and reads what it showed", async () => {
    child.responses.push({
      value: {
        status: 'walked',
        action_count: 4,
        duration_ms: 5,
        files_shown: 1,
        pages_shown: 2,
      },
    });
    expect(
      await linuxCoworkPlatform.walkthrough!({
        deadlineAt: Date.now() + 90_000,
        env: session,
      })
    ).toEqual({ files: 1, pages: 2 });
    const args = child.exec.mock.calls[0]![1] as string[];
    expect(args[args.indexOf('--mode') + 1]).toBe('walkthrough');
    // Its own limit, not a driver call's usual few seconds.
    expect(Number(args[args.indexOf('--timeout-ms') + 1])).toBeGreaterThan(
      60_000
    );
  });

  it('reads a receipt without counts as nothing shown', async () => {
    child.responses.push({
      value: {
        status: 'walked',
        action_count: 0,
        duration_ms: 5,
        files_shown: -1,
      },
    });
    expect(
      await linuxCoworkPlatform.walkthrough!({
        deadlineAt: Date.now() + 90_000,
        env: session,
      })
    ).toEqual({ files: 0, pages: 0 });
  });
});

describe('caller-owned Linux Cowork desktop', () => {
  it('only probes prepared settings and never changes or tears down the runtime', async () => {
    const lifecycle = await prepare();
    await lifecycle.dispose();
    expect(
      JSON.parse(await readFile(join(directory, 'settings.json'), 'utf8'))
    ).toEqual(settings);
    expect(child.exec).toHaveBeenCalledOnce();
    expect(child.exec.mock.calls[0]![1]).toContain('probe');
    // MST's own AT-SPI client, the default, needs nothing held for the batch.
    expect(held.hold).not.toHaveBeenCalled();
  });

  describe('over agent-desktop (MST_DESKTOP_AUTOMATION=agent-desktop)', () => {
    const chosen = { ...session, MST_DESKTOP_AUTOMATION: 'agent-desktop' };
    async function prepareChosen() {
      const file = join(directory, 'settings.json');
      await writeFile(file, JSON.stringify(settings));
      return linuxCoworkPlatform.prepare({
        evalConfig,
        model: 'test-model',
        env: { ...chosen, MST_COWORK_SETTINGS_FILE: file },
      });
    }

    it('holds an accessibility client before the first driver runs, and tells the driver its transport', async () => {
      const lifecycle = await prepareChosen();
      expect(held.hold).toHaveBeenCalledOnce();
      expect(held.hold.mock.calls[0]![0]).toMatchObject({
        DISPLAY: ':1',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/fake/session',
      });
      expect(held.hold.mock.invocationCallOrder[0]!).toBeLessThan(
        child.exec.mock.invocationCallOrder[0]!
      );
      const forwarded = (
        child.exec.mock.calls[0]![2] as ChildProcess.ExecFileOptions
      ).env!;
      expect(forwarded.MST_DESKTOP_AUTOMATION).toBe('agent-desktop');
      expect(forwarded.ANTHROPIC_API_KEY).toBeUndefined();
      expect(held.release).not.toHaveBeenCalled();
      await lifecycle.dispose();
      expect(held.release).toHaveBeenCalledOnce();
    });

    it('names the automation in a receipt, where a receipt on the default says nothing', async () => {
      const file = join(directory, 'settings.json');
      await writeFile(file, JSON.stringify(settings));
      child.responses.push({
        value: { status: 'submitted', action_count: 3, duration_ms: 5 },
      });
      const onDefault = await linuxCoworkPlatform.submit('q', {
        ...options(),
        env: { ...session, MST_COWORK_SETTINGS_FILE: file },
      });
      expect(onDefault.telemetry).not.toHaveProperty('automation');

      child.responses.push({
        value: { status: 'submitted', action_count: 3, duration_ms: 5 },
      });
      const chosenReceipt = await linuxCoworkPlatform.submit('q', {
        ...options(),
        env: { ...chosen, MST_COWORK_SETTINGS_FILE: file },
      });
      expect(chosenReceipt.telemetry).toMatchObject({
        automation: 'agent-desktop',
        action_count: 3,
      });
    });

    it('releases the client when the desktop is not ready', async () => {
      child.responses.push({ failed: true });
      await expect(prepareChosen()).rejects.toThrow();
      expect(held.release).toHaveBeenCalledOnce();
    });

    it('runs no driver when the bus refuses the client', async () => {
      held.hold.mockRejectedValue(new Error('accessibility_bus_unavailable'));
      await expect(prepareChosen()).rejects.toThrow(
        'accessibility_bus_unavailable'
      );
      expect(child.exec).not.toHaveBeenCalled();
    });

    it('fails before the bus and the driver on an automation Cowork on Linux cannot run on', async () => {
      const file = join(directory, 'settings.json');
      await writeFile(file, JSON.stringify(settings));
      await expect(
        linuxCoworkPlatform.prepare({
          evalConfig,
          model: 'test-model',
          env: {
            ...session,
            MST_DESKTOP_AUTOMATION: 'computer-use',
            MST_COWORK_SETTINGS_FILE: file,
          },
        })
      ).rejects.toThrow('not a way cowork on Linux can run');
      expect(held.hold).not.toHaveBeenCalled();
      expect(child.exec).not.toHaveBeenCalled();
    });
  });
  it('accepts a pinned required plugin marketplace with its own MCP server blocked', async () => {
    const prepared = {
      ...settings,
      allowedPluginMarketplaces: [marketplace],
      managedMcpServers: [
        ...settings.managedMcpServers,
        {
          name: 'acme_mcp',
          transport: 'policy-only',
          toolPolicy: { '*': 'blocked' },
        },
      ],
    };
    await (await prepare(prepared, [plugin])).dispose();
    expect(child.exec).toHaveBeenCalledOnce();
    expect(coworkPluginSettingsMatch(prepared, [plugin])).toBe(true);
  });
  it.each([
    ['missing', settings, [plugin]],
    [
      'unpinned',
      {
        ...settings,
        allowedPluginMarketplaces: [{ ...marketplace, ref: 'main' }],
      },
      [plugin],
    ],
    [
      'not required',
      {
        ...settings,
        allowedPluginMarketplaces: [
          { ...marketplace, installationPreference: 'available' },
        ],
      },
      [plugin],
    ],
    [
      'unexpected',
      { ...settings, allowedPluginMarketplaces: [marketplace] },
      undefined,
    ],
  ])(
    'fails before UI when the plugin marketplace is %s',
    async (_kind, value, plugins) => {
      await expect(prepare(value, plugins)).rejects.toThrow(
        'Prepared Linux desktop settings do not match'
      );
      expect(child.exec).not.toHaveBeenCalled();
    }
  );
  it.each([
    ['missing', (({ disabledBuiltinTools: _omit, ...rest }) => rest)(settings)],
    ['empty', { ...settings, disabledBuiltinTools: [] }],
    [
      'without AskUserQuestion',
      { ...settings, disabledBuiltinTools: ['Bash'] },
    ],
    ['not a list', { ...settings, disabledBuiltinTools: 'AskUserQuestion' }],
  ])(
    'with clarifying questions disabled, fails before UI when headless built-in tools are %s',
    async (_kind, value) => {
      await expect(
        prepare(value, undefined, {
          ...evalConfig,
          coworkSetup: { clarifyingQuestions: 'disabled' },
        })
      ).rejects.toThrow('Prepared Linux desktop settings do not match');
      expect(child.exec).not.toHaveBeenCalled();
    }
  );
  it('takes a desktop with AskUserQuestion on when HITL answers clarifying questions (the default)', async () => {
    const { disabledBuiltinTools: _omit, ...on } = settings as Record<
      string,
      unknown
    >;
    await (await prepare(on)).dispose();
    // Or off: then Cowork never asks.
    await (await prepare(settings)).dispose();
    expect(child.exec).toHaveBeenCalledTimes(2);
  });
  it('builds the exact headless settings it requires', () => {
    expect(coworkHeadlessSettings()).toEqual({
      disabledBuiltinTools: ['AskUserQuestion'],
    });
    expect(coworkHeadlessSettingsMatch(coworkHeadlessSettings())).toBe(true);
    // A caller mutating its copy cannot weaken the contract.
    coworkHeadlessSettings().disabledBuiltinTools.length = 0;
    expect(coworkHeadlessSettings().disabledBuiltinTools).toEqual([
      'AskUserQuestion',
    ]);
    expect(
      coworkHeadlessSettingsMatch({
        disabledBuiltinTools: ['AskUserQuestion', 1],
      })
    ).toBe(false);
  });
  it('accepts settings that disable more built-in tools than required', async () => {
    await (
      await prepare({
        ...settings,
        disabledBuiltinTools: ['WebFetch', 'AskUserQuestion'],
      })
    ).dispose();
  });
  it.each([
    { ...settings, inferenceModels: [{ name: 'wrong-model' }] },
    { ...settings, managedMcpServers: [] },
    {
      ...settings,
      managedMcpServers: [
        {
          name: 'primary',
          transport: 'http',
          url: 'https://wrong.example/eval',
        },
      ],
    },
    {
      ...settings,
      managedMcpServers: [
        { ...settings.managedMcpServers[0], toolPolicy: { '*': 'allow' } },
      ],
    },
    {
      ...settings,
      managedMcpServers: [
        { name: 'primary', transport: 'stdio', command: '/usr/bin/node' },
      ],
    },
    {
      ...settings,
      managedMcpServers: [
        ...settings.managedMcpServers,
        {
          name: 'acme_plugin',
          transport: 'policy-only',
          toolPolicy: { '*': 'allow' },
        },
      ],
    },
  ])(
    'fails before UI when prepared settings do not match the eval config',
    async (value) => {
      await expect(prepare(value)).rejects.toThrow('settings do not match');
      expect(child.exec).not.toHaveBeenCalled();
    }
  );
  it('rejects symlinked or oversized prepared settings before touching the desktop', async () => {
    const file = join(directory, 'actual.json');
    const link = join(directory, 'linked.json');
    await writeFile(file, JSON.stringify(settings));
    await symlink(file, link);
    await expect(
      linuxCoworkPlatform.prepare({
        evalConfig,
        env: { ...session, MST_COWORK_SETTINGS_FILE: link },
      })
    ).rejects.toThrow('settings do not match');
    await writeFile(file, ' '.repeat(1024 * 1024 + 1));
    await expect(
      linuxCoworkPlatform.prepare({
        evalConfig,
        env: { ...session, MST_COWORK_SETTINGS_FILE: file },
      })
    ).rejects.toThrow('settings do not match');
    expect(child.exec).not.toHaveBeenCalled();
  });
  it('does not perform caller-owned recovery', async () => {
    await expect(linuxCoworkPlatform.recover()).rejects.toThrow(
      'runtime owner'
    );
    expect(child.exec).not.toHaveBeenCalled();
  });
  it('allows a UI submission up to ten minutes within the case deadline', async () => {
    await linuxCoworkPlatform.submit('unchanged', {
      deadlineAt: Date.now() + 900_000,
      env: session,
    });
    const [, args, execution] = child.exec.mock.calls[0]!;
    expect(execution.timeout).toBe(10 * 60_000);
    expect(args[args.indexOf('--timeout-ms') + 1]).toBe('599000');
  });
  it('never lets a UI submission outlast a shorter case deadline', async () => {
    await linuxCoworkPlatform.submit('unchanged', {
      deadlineAt: Date.now() + 30_000,
      env: session,
    });
    const [, args, execution] = child.exec.mock.calls[0]!;
    expect(execution.timeout).toBeGreaterThan(0);
    expect(execution.timeout).toBeLessThanOrEqual(30_000);
    expect(Number(args[args.indexOf('--timeout-ms') + 1])).toBeLessThan(
      Number(execution.timeout)
    );
  });
  it('reports bounded driver error codes without including arbitrary diagnostics', async () => {
    child.responses.push({
      failed: true,
      value: {
        status: 'failed',
        action_count: 1,
        duration_ms: 5,
        error: 'deadline_exceeded',
      },
    });
    await expect(
      linuxCoworkPlatform.submit('unchanged', options())
    ).rejects.toThrow('deadline_exceeded');
    child.responses.push({
      failed: true,
      value: {
        status: 'failed',
        action_count: 1,
        duration_ms: 5,
        error: 'secret child diagnostic',
      },
    });
    await expect(
      linuxCoworkPlatform.submit('unchanged', options())
    ).rejects.not.toThrow('secret child diagnostic');
  });
  it('passes the exact prompt over stdin and reports no imaginary planner usage', async () => {
    const prompt = '  Unicode 中文\nsecond line  ';
    const result = await linuxCoworkPlatform.submit(prompt, options());
    expect(child.payloads).toEqual([JSON.stringify({ prompt })]);
    expect(child.exec.mock.calls[0]![1]).not.toContain(prompt);
    expect(child.exec.mock.calls[0]![2].env).toMatchObject({
      MST_COWORK_URL_OPENER: '/prepared/open-url',
    });
    expect(child.exec.mock.calls[0]![2].env).not.toHaveProperty(
      'ANTHROPIC_API_KEY'
    );
    expect(result).toMatchObject({
      status: 'submitted',
      telemetry: {
        planner: { status: 'not-applicable' },
        cost: { status: 'not-applicable' },
      },
    });
    expect(result.telemetry).not.toHaveProperty('driver');
    expect(result.telemetry).not.toHaveProperty('usage');
    expect(result).not.toHaveProperty('model');
  });
  it('does not retry an uncertain submission or expose raw errors', async () => {
    child.responses.push({
      failed: true,
      value: {
        status: 'failed',
        action_count: 1,
        duration_ms: 2,
        secret: 'do-not-forward-secret',
      },
    });
    await expect(
      linuxCoworkPlatform.submit('query', options())
    ).rejects.toThrow('no retry');
    expect(child.exec).toHaveBeenCalledOnce();
  });
  it.each([
    { status: 'submitted', action_count: -1, duration_ms: 1 },
    { status: 'submitted', action_count: 1, duration_ms: 'bad' },
  ])('rejects malformed receipts', async (value) => {
    child.responses.push({ value });
    await expect(
      linuxCoworkPlatform.submit('query', options())
    ).rejects.toBeInstanceOf(CoworkDriverError);
    expect(child.exec).toHaveBeenCalledOnce();
  });
  it.each(['', 'relative-opener', 'program --flag'])(
    'rejects an invalid configured URL opener before launching: %j',
    async (opener) => {
      await expect(
        linuxCoworkPlatform.submit('query', {
          ...options(),
          env: { ...session, MST_COWORK_URL_OPENER: opener },
        })
      ).rejects.toThrow('absolute executable path');
      expect(child.exec).not.toHaveBeenCalled();
    }
  );
  it('does not launch a process after its deadline', async () => {
    await expect(
      linuxCoworkPlatform.submit('query', { ...options(), deadlineAt: 0 })
    ).rejects.toThrow('deadline');
    expect(child.exec).not.toHaveBeenCalled();
  });
  it('skips approvals once the bound native session completes', async () => {
    const result = await linuxCoworkPlatform.handleHitl({
      ...options(),
      isComplete: async () => true,
    });
    expect(result.action_count).toBe(0);
    expect(child.exec).not.toHaveBeenCalled();
  });
  it('checks only approvals until native completion and respects the action budget', async () => {
    const isComplete = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    const result = await linuxCoworkPlatform.handleHitl({
      ...options(),
      isComplete,
      approveWriteTools: true,
    });
    expect(result.action_count).toBe(1);
    expect(child.payloads).toEqual([
      JSON.stringify({ approveWriteTools: true }),
    ]);
    expect(child.exec.mock.calls[0]![1]).toContain('hitl');
    await expect(
      linuxCoworkPlatform.handleHitl({
        ...options(),
        maxActions: 1,
        isComplete: async () => false,
      })
    ).rejects.toBeInstanceOf(CoworkHitlBudgetError);
  });
  it("lets reset stop the failed case's task, then open the empty task", async () => {
    child.responses.push({
      value: {
        status: 'ready',
        action_count: 2,
        duration_ms: 1,
        stopped: true,
      },
    });
    await linuxCoworkPlatform.reset!(options());
    const args = child.exec.mock.calls[0]![1] as string[];
    expect(
      args.slice(args.indexOf('--mode'), args.indexOf('--mode') + 2)
    ).toEqual(['--mode', 'reset']);
    // Stop response, the new-task link, and one alternate empty navigation.
    expect(args[args.indexOf('--max-actions') + 1]).toBe('3');
  });
  it('allows a slow reset scan to finish without extending the caller deadline', async () => {
    child.exec.mockImplementation((_command, args, _options, callback) => ({
      stdin: {
        on: vi.fn(),
        end: () => {
          const timeoutMs = Number(args[args.indexOf('--timeout-ms') + 1]);
          const ready = timeoutMs > 12_000;
          callback(
            ready ? null : new Error('driver exited with a failed receipt'),
            JSON.stringify({
              status: ready ? 'ready' : 'failed',
              action_count: ready ? 1 : 0,
              duration_ms: Math.min(timeoutMs, 12_000),
              ...(ready ? {} : { error: 'accessibility_scan_timeout' }),
            })
          );
        },
      },
    }));
    await linuxCoworkPlatform.reset!({
      ...options(),
      deadlineAt: Date.now() + 180_000,
    });
    expect(child.exec.mock.calls[0]?.[2]).toMatchObject({ timeout: 30_000 });
    await expect(linuxCoworkPlatform.reset!(options())).rejects.toThrow(
      'accessibility_scan_timeout'
    );
    expect(child.exec.mock.calls[1]?.[2].timeout).toBeLessThanOrEqual(10_000);
  });
  it.each([
    ['awaiting the user', { awaitingUser: async () => true }],
    [
      'with no usable options',
      { pendingQuestion: async () => ({ id: 'toolu_1', questions: [] }) },
    ],
  ])(
    'gives a question %s its first option rather than failing',
    async (_kind, source) => {
      child.responses.push({
        value: {
          status: 'hitl_checked',
          action_count: 1,
          duration_ms: 1,
          answered: 'option',
        },
      });
      let checks = 0;
      const result = await linuxCoworkPlatform.handleHitl({
        ...options(),
        isComplete: async () => ++checks > 1,
        ...source,
      });
      expect(result).toMatchObject({
        status: 'hitl_checked',
        action_count: 1,
        telemetry: { questions_answered: 1 },
      });
      const args = child.exec.mock.calls[0]![1] as string[];
      expect(args[args.indexOf('--mode') + 1]).toBe('answer');
      expect(child.payloads[0]).toBe(JSON.stringify({ questions: [] }));
    }
  );
  it('counts a skipped free-text question as answered', async () => {
    child.responses.push({
      value: {
        status: 'hitl_checked',
        action_count: 1,
        duration_ms: 1,
        answered: 'skip',
      },
    });
    let checks = 0;
    const result = await linuxCoworkPlatform.handleHitl({
      ...options(),
      isComplete: async () => ++checks > 1,
      awaitingUser: async () => true,
    });
    expect(result).toMatchObject({
      status: 'hitl_checked',
      action_count: 1,
      telemetry: { questions_answered: 1 },
    });
  });
  it('answers a clarifying question with its first option, one page per pass, then waits for the task', async () => {
    const asked = {
      id: 'toolu_1',
      questions: [
        { labels: ['Table', 'Paragraph'], multiSelect: false },
        { labels: ['Weekly', 'Monthly'], multiSelect: false },
      ],
    };
    for (const answered of ['option', 'option'])
      child.responses.push({
        value: {
          status: 'hitl_checked',
          action_count: 1,
          duration_ms: 1,
          answered,
        },
      });
    let pending = 2;
    let checks = 0;
    const result = await linuxCoworkPlatform.handleHitl({
      ...options(),
      isComplete: async () => ++checks > 3,
      pendingQuestion: async () => (pending-- > 0 ? asked : undefined),
    });
    // Two answers, and the fake approval pass's one action.
    expect(result).toMatchObject({
      status: 'hitl_checked',
      action_count: 3,
      telemetry: { accounting: 'complete', questions_answered: 2 },
    });
    expect(result.telemetry).not.toHaveProperty('driver');
    // Two answer passes with the questions as asked, then the usual HITL check.
    const modes = child.exec.mock.calls.map((call) => {
      const args = call[1] as string[];
      return [
        args[args.indexOf('--mode') + 1],
        args[args.indexOf('--max-actions') + 1],
      ];
    });
    expect(modes).toEqual([
      ['answer', '1'],
      ['answer', '1'],
      ['hitl', expect.any(String)],
    ]);
    expect(child.payloads.slice(0, 2)).toEqual([
      JSON.stringify({ questions: asked.questions }),
      JSON.stringify({ questions: asked.questions }),
    ]);
  });
  it('looks again when the driver refuses a question without acting', async () => {
    child.responses.push(
      {
        value: {
          status: 'failed',
          action_count: 0,
          duration_ms: 1,
          error: 'account_question_action_conflict',
        },
      },
      {
        value: {
          status: 'hitl_checked',
          action_count: 1,
          duration_ms: 1,
          answered: 'option',
        },
      }
    );
    let checks = 0;
    const result = await linuxCoworkPlatform.handleHitl({
      ...options(),
      isComplete: async () => ++checks > 2,
      pendingQuestion: async () => ({
        id: 'toolu_1',
        questions: [{ labels: ['A', 'B'], multiSelect: false }],
      }),
    });
    expect(result).toMatchObject({
      status: 'hitl_checked',
      action_count: 1,
      telemetry: { questions_answered: 1 },
    });
    expect(child.exec).toHaveBeenCalledTimes(2);
  });
  it('keeps looking for a question card until the case deadline, never failing it as unanswered', async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      // The card never shows an option.
      for (let pass = 0; pass < 30; pass++)
        child.responses.push({
          value: { status: 'hitl_checked', action_count: 0, duration_ms: 1 },
        });
      const pending = linuxCoworkPlatform.handleHitl({
        deadlineAt: now + 600_000,
        env: session,
        isComplete: async () => false,
        pendingQuestion: async () => {
          now += 31_000;
          return {
            id: 'toolu_1',
            questions: [{ labels: ['A', 'B'], multiSelect: false }],
          };
        },
      });
      await expect(pending).rejects.not.toBeInstanceOf(CoworkUserQuestionError);
      await expect(pending).rejects.toThrow('Linux HITL deadline exceeded.');
      expect(child.exec.mock.calls.length).toBeGreaterThan(2);
    } finally {
      clock.mockRestore();
    }
  });
  it('says why HITL failed, and that a failed completion check touched nothing', async () => {
    const pending = linuxCoworkPlatform.handleHitl({
      ...options(),
      isComplete: async () => {
        throw new Error('Bound native session is missing or ambiguous.');
      },
    });
    await expect(pending).rejects.toBeInstanceOf(CoworkHitlError);
    await expect(pending).rejects.toMatchObject({
      message:
        'Linux HITL failed for the bound native session: Bound native session is missing or ambiguous.',
      touchedUi: false,
    });
    expect(child.exec).not.toHaveBeenCalled();
  });
  it('goes on past a scan that could not finish, and counts it', async () => {
    // A presented spreadsheet can make one pass's scan too large to finish:
    // that pass saw no prompt; the next one may.
    child.responses.push({
      failed: false,
      value: {
        status: 'hitl_checked',
        action_count: 0,
        duration_ms: 1,
        scan: 'incomplete',
      },
    });
    let checks = 0;
    const result = await linuxCoworkPlatform.handleHitl({
      ...options(),
      isComplete: async () => ++checks > 1,
    });
    expect(result).toMatchObject({
      status: 'hitl_checked',
      action_count: 0,
      telemetry: { accounting: 'complete', incomplete_scans: 1 },
    });
  });
  it('counts a folder request it denied, and goes on until the task finishes', async () => {
    child.responses.push({
      value: {
        status: 'hitl_checked',
        action_count: 1,
        duration_ms: 1,
        denied: 'folder_request',
      },
    });
    let checks = 0;
    const result = await linuxCoworkPlatform.handleHitl({
      ...options(),
      isComplete: async () => ++checks > 1,
    });
    expect(result).toMatchObject({
      action_count: 1,
      telemetry: { accounting: 'complete', folder_requests_denied: 1 },
    });
  });
  it('counts a driver call that failed with a receipt by its actions', async () => {
    child.responses.push({
      failed: true,
      value: {
        status: 'failed',
        action_count: 0,
        duration_ms: 1,
        error: 'approval_control_ambiguous',
      },
    });
    const pending = linuxCoworkPlatform.handleHitl({
      ...options(),
      isComplete: async () => false,
    });
    await expect(pending).rejects.toMatchObject({
      message: expect.stringContaining('(approval_control_ambiguous)'),
      touchedUi: false,
    });
    await pending.catch((error: unknown) => {
      expect(error).not.toHaveProperty('telemetry.driver');
    });
  });
  it('treats a driver call that failed without a receipt as one that may have acted', async () => {
    child.responses.push({ failed: true, value: 'not a receipt' });
    await expect(
      linuxCoworkPlatform.handleHitl({
        ...options(),
        isComplete: async () => false,
      })
    ).rejects.toMatchObject({
      message: expect.stringContaining('(missing_or_invalid_receipt)'),
      touchedUi: true,
    });
  });
  it('refuses unbound HITL', async () => {
    await expect(linuxCoworkPlatform.handleHitl(options())).rejects.toThrow(
      'bound native'
    );
    expect(child.exec).not.toHaveBeenCalled();
  });
});

describe('owned Linux Cowork desktop (MST_DESKTOP_OWNED=1)', () => {
  const RESTART = '/opt/mst/restart-desktop';
  // The image's own settings: another model, a header helper, a stale server.
  const image = {
    inferenceProvider: 'gateway',
    inferenceModels: [
      { name: 'other-model' },
      { name: 'test-model', provider: 'gateway' },
    ],
    managedMcpServers: [
      {
        name: 'primary',
        transport: 'http',
        url: 'https://example.com/eval',
        headersHelper: '/opt/mst/primary-headers.sh',
      },
      { name: 'stale', transport: 'http', url: 'https://example.com/old' },
    ],
    // Keys an older MST wrote, which Claude Desktop rejects: dropped.
    allowedMcpServers: [{ serverName: 'stale' }],
    allowManagedMcpServersOnly: true,
  };

  async function prepareOwned(
    env: Record<string, string> = {},
    base: Record<string, unknown> = image
  ) {
    const file = join(directory, 'settings.json');
    const original = `${JSON.stringify(base, null, 2)}\n`;
    await writeFile(file, original);
    const lifecycle = linuxCoworkPlatform.prepare({
      evalConfig,
      model: 'test-model',
      env: {
        ...session,
        MST_COWORK_SETTINGS_FILE: file,
        MST_DESKTOP_OWNED: '1',
        MST_DESKTOP_RESTART: RESTART,
        ...env,
      },
    });
    return { file, original, lifecycle };
  }

  it("writes the variant's settings, restarts the desktop, and restores the file", async () => {
    const { file, original, lifecycle } = await prepareOwned();
    const prepared = await lifecycle;

    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      inferenceProvider: 'gateway',
      inferenceModels: [{ name: 'test-model', provider: 'gateway' }],
      managedMcpServers: [
        {
          name: 'primary',
          transport: 'http',
          url: 'https://example.com/eval',
          headersHelper: '/opt/mst/primary-headers.sh',
          toolPolicy: { '*': 'ask' },
        },
      ],
      toolSearchEnabled: true,
      isLocalDevMcpEnabled: false,
      isDesktopExtensionEnabled: false,
      // HITL answers clarifying questions: AskUserQuestion stays on.
      disabledBuiltinTools: [],
      coworkEgressAllowedHosts: ['*'],
    });
    // The restart, then the usual probe.
    expect(child.exec.mock.calls.map((call) => String(call[0]))).toEqual([
      RESTART,
      process.execPath,
    ]);
    expect(child.exec.mock.calls[1]![1]).toContain('probe');

    await prepared.dispose();
    expect(await readFile(file, 'utf8')).toBe(original);
  });

  it('restores wildcard ask when a refresh revokes the last read grant', async () => {
    const { file, lifecycle } = await prepareOwned({}, {});
    const prepared = await lifecycle;
    try {
      expect(prepared.readPolicies?.get('primary')).toEqual({
        edit_item: 'ask',
        read_item: 'allow',
      });
      catalogOpen.mockResolvedValueOnce({
        listTools: async () => ({
          tools: [{ name: 'read_item' }, { name: 'new_write' }],
        }),
      });
      child.exec.mockClear();
      expect(await prepared.refreshReadPolicies!()).toEqual({
        allowed: [],
        asked: ['primary: read_item'],
      });
      expect(prepared.readPolicies?.get('primary')).toEqual({ '*': 'ask' });
      expect(JSON.parse(await readFile(file, 'utf8'))).toHaveProperty(
        'managedMcpServers.0.toolPolicy',
        { '*': 'ask' }
      );
      expect(child.exec.mock.calls.map(([cmd]) => String(cmd))).toEqual([
        RESTART,
        process.execPath,
      ]);
    } finally {
      await prepared.dispose();
    }
  });

  it('stages exact read grants per variant before submit, rejects a failed catalog before restart, and cleans up', async () => {
    const file = join(directory, 'settings.json');
    const headers = join(directory, 'mcp-headers', 'docs.json');
    const docs = {
      label: 'docs',
      transport: 'http' as const,
      serverUrl: 'https://docs.example/mcp',
      auth: { accessTokenEnv: 'DOCS_TOKEN' },
    };
    await writeFile(file, '{}');
    const stage = (approveWriteTools = false) =>
      linuxCoworkPlatform.prepare({
        evalConfig: {
          ...evalConfig,
          servers: [docs],
          coworkSetup: { approveWriteTools },
        },
        env: {
          ...session,
          MST_DESKTOP_OWNED: '1',
          MST_COWORK_SETTINGS_FILE: file,
          MST_DESKTOP_RESTART: RESTART,
          DOCS_TOKEN: 'test-only',
        },
      });
    const settings = () =>
      readFile(file, 'utf8').then(
        (t): unknown => JSON.parse(t).managedMcpServers[0].toolPolicy
      );
    const first = await stage();
    expect(await settings()).toEqual({ edit_item: 'ask', read_item: 'allow' });
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
      autoModeEnabled: false,
      disableBypassPermissionsMode: true,
      mcpPersistentAlwaysAllowEnabled: false,
    });
    expect(
      child.exec.mock.calls.filter(([cmd]) => cmd === RESTART)
    ).toHaveLength(1);
    const restarts = () =>
      child.exec.mock.calls.filter(([cmd]) => cmd === RESTART).length;
    const lists = (...tools: Array<{ name: string; annotations?: object }>) =>
      catalogOpen.mockResolvedValueOnce({ listTools: async () => ({ tools }) });
    const read = { readOnlyHint: true };
    // Before each trial. The same catalog changes nothing: no restart.
    expect(await first.refreshReadPolicies!()).toEqual({
      allowed: [],
      asked: [],
    });
    expect(restarts()).toBe(1);
    // A shortcut tool comes and goes: the missing grant keeps its rule and
    // a new read is allowed, before any trial can call it.
    lists({ name: 'lookup', annotations: read }, { name: 'edit_item' });
    expect(await first.refreshReadPolicies!()).toEqual({
      allowed: ['docs: lookup'],
      asked: [],
    });
    const policy = { edit_item: 'ask', lookup: 'allow', read_item: 'allow' };
    expect(first.readPolicies?.get('docs')).toEqual(policy);
    expect(await settings()).toEqual(policy);
    expect(
      child.exec.mock.calls
        .slice(-2)
        .map(([cmd, args]) => (cmd === RESTART ? RESTART : String(args[2])))
    ).toEqual([RESTART, 'probe']);
    expect(restarts()).toBe(2);
    // A granted name that is now a write asks before the next trial.
    lists(
      { name: 'read_item', annotations: { ...read, destructiveHint: true } },
      { name: 'lookup', annotations: read }
    );
    expect(await first.refreshReadPolicies!()).toEqual({
      allowed: [],
      asked: ['docs: read_item'],
    });
    expect(await settings()).toEqual({ ...policy, read_item: 'ask' });
    expect(restarts()).toBe(3);
    // A case-only rename is ambiguous: no later trial runs.
    lists({ name: 'LOOKUP', annotations: read });
    await expect(first.refreshReadPolicies!()).rejects.toMatchObject({
      name: 'LinuxReadPolicyError',
      stopsBatch: true,
    });
    // A failed listing changes nothing: only that trial goes unsent.
    catalogOpen.mockRejectedValueOnce(new Error('not reachable'));
    await expect(first.refreshReadPolicies!()).rejects.toMatchObject({
      name: 'LinuxReadPolicyError',
      stopsBatch: false,
    });
    expect(restarts()).toBe(3);
    expect(await settings()).toEqual({ ...policy, read_item: 'ask' });
    // Rules that can't be verified in the running app stop the batch.
    lists({ name: 'other', annotations: read }, { name: 'edit_item' });
    child.responses.push({ failed: true }, { failed: true });
    await expect(first.refreshReadPolicies!()).rejects.toMatchObject({
      stopsBatch: true,
      message: expect.stringContaining(
        'Could not apply refreshed read permissions'
      ),
    });
    expect(restarts()).toBe(5);
    await first.dispose();
    expect(restarts()).toBe(6);
    expect(await readFile(file, 'utf8')).toBe('{}');
    catalogOpen.mockResolvedValueOnce({
      listTools: async () => ({
        tools: [
          {
            name: 'read_item',
            annotations: { readOnlyHint: true, destructiveHint: true },
          },
          { name: 'other', annotations: { readOnlyHint: true } },
        ],
      }),
    });
    const next = await stage();
    expect(await settings()).toEqual({ read_item: 'ask', other: 'allow' });
    await next.dispose();
    const callCount = catalogOpen.mock.calls.length;
    const optedIn = await stage(true);
    expect(await settings()).toEqual({ '*': 'allow' });
    expect(catalogOpen).toHaveBeenCalledTimes(callCount);
    await optedIn.dispose();
    child.exec.mockClear();
    catalogOpen.mockRejectedValueOnce(
      new Error('private credential; not for diagnostics')
    );
    await expect(stage()).rejects.toThrow(
      'Cannot prepare read permissions: docs did not connect'
    );
    expect(await readFile(file, 'utf8')).toBe('{}');
    await expect(stat(headers)).rejects.toThrow();
    expect(child.exec).not.toHaveBeenCalled();
  });

  it.each([
    ['http', true],
    ['stdio', true],
    ['http', false],
  ] as const)(
    'checks the installed %s read policy and verifies rollback (image restores original: %s)',
    async (transport, restores) => {
      const staging = join(directory, 'staging.json');
      const installed = join(directory, 'installed.json');
      imagePaths.set('/run/mst/settings/managed-settings.json', staging);
      imagePaths.set('/etc/claude-desktop/managed-settings.json', installed);
      await writeFile(staging, '{}');
      const exec = child.exec.getMockImplementation()!;
      let restarts = 0;
      child.exec.mockImplementation((...args: unknown[]) => {
        if (args[0] === RESTART && ++restarts === 2 && restores)
          copyFileSync(staging, installed);
        return exec(...args) as unknown;
      });
      const s: MCPConfig =
        transport === 'http'
          ? { label: 'docs', transport, serverUrl: 'https://docs.example/mcp' }
          : {
              label: 'docs',
              transport,
              command: 'test-server',
              args: [],
              env: {},
            };
      const entry =
        transport === 'http'
          ? { name: 'docs', transport, url: 'https://docs.example/mcp' }
          : {
              name: 'docs',
              transport,
              command: 'test-server',
              args: [],
              env: {},
            };
      const prepareInstalled = () =>
        linuxCoworkPlatform.prepare({
          evalConfig: { ...evalConfig, servers: [s] },
          env: {
            ...session,
            MST_DESKTOP_OWNED: '1',
            MST_DESKTOP_RESTART: RESTART,
            MST_COWORK_SETTINGS_FILE: '/run/mst/settings/managed-settings.json',
          },
        });
      await writeFile(
        installed,
        JSON.stringify({
          ...COWORK_MANAGED_ONLY,
          managedMcpServers: [
            { ...entry, toolPolicy: { '*': 'ask', edit_item: 'allow' } },
          ],
        })
      );
      await expect(prepareInstalled()).rejects.toThrow(
        restores ? 'approval policy' : 'Do not reuse this worker'
      );
      expect(await readFile(staging, 'utf8')).toBe('{}');
      expect(restarts).toBe(2);
      expect(child.exec.mock.calls.every(([cmd]) => cmd === RESTART)).toBe(
        true
      );
    }
  );

  it.each([
    'approval_requires_explicit_write_policy',
    'approval_control_ambiguous',
  ])(
    'returns a typed refusal without granting or waiting on the same card: %s',
    async (code) => {
      child.responses.push({
        failed: true,
        value: {
          status: 'failed',
          error: code,
          action_count: 0,
          duration_ms: 1,
        },
      });
      await expect(
        linuxCoworkPlatform.handleHitl({
          ...options(),
          env: { ...session, MST_DESKTOP_OWNED: '1' },
          approveWriteTools: false,
          isComplete: async () => false,
        })
      ).rejects.toBeInstanceOf(CoworkApprovalRequiredError);
      expect(child.exec).toHaveBeenCalledTimes(1);
    }
  );

  it('does not count an earlier HITL action as a click on the refused approval', async () => {
    child.responses.push(
      {
        value: {
          status: 'hitl_checked',
          action_count: 1,
          duration_ms: 1,
          denied: 'folder_request',
        },
      },
      {
        failed: true,
        value: {
          status: 'failed',
          error: 'approval_requires_explicit_write_policy',
          action_count: 0,
          duration_ms: 1,
        },
      }
    );
    await expect(
      linuxCoworkPlatform.handleHitl({
        ...options(),
        env: { ...session, MST_DESKTOP_OWNED: '1' },
        approveWriteTools: false,
        isComplete: async () => false,
      })
    ).rejects.toMatchObject({
      telemetry: { action_count: 0, folder_requests_denied: 1 },
    });
  });

  const scanFailure = (error: string, action_count = 0) => ({
    failed: true,
    value: { status: 'failed', error, action_count, duration_ms: 1 },
  });

  async function failedReset(error: string, actions?: number) {
    child.responses.push(scanFailure(error, actions));
    return linuxCoworkPlatform.reset!(options()).then(
      () => {
        throw new Error('expected reset to fail');
      },
      (failure: unknown) => failure
    );
  }

  it.each([
    ['the default 5 minutes', { MST_DESKTOP_RESTART_TIMEOUT_S: '' }, 300_000],
    [
      'the image limit of 900 seconds',
      { MST_DESKTOP_RESTART_TIMEOUT_S: '900' },
      900_000,
    ],
  ] as const)(
    'restarts once after a reset scan timeout (%s) and rechecks settings, readiness and the blank task',
    async (_label, extraEnv, restartMs) => {
      const { lifecycle, file, original } = await prepareOwned({
        ...extraEnv,
      });
      const prepared = await lifecycle;
      const error = await failedReset('accessibility_scan_timeout');
      child.exec.mockClear();
      child.payloads.length = 0;
      child.responses.push(
        {},
        {},
        { value: { status: 'ready', action_count: 1, duration_ms: 1 } }
      );
      const before = Date.now();
      expect(
        await prepared.recoverReset!(
          error,
          before + ownedResetRecoveryWindowMs(extraEnv)
        )
      ).toBe(true);
      expect(
        child.exec.mock.calls.map(([command, args]) =>
          command === RESTART ? 'restart' : String(args[2])
        )
      ).toEqual(['restart', 'probe', 'reset']);
      // The restart keeps its own limit. Verification still has its 45s.
      const timeout = child.exec.mock.calls[0]![2].timeout as number;
      expect(timeout).toBeGreaterThan(restartMs - 5_000);
      expect(timeout).toBeLessThanOrEqual(restartMs);
      expect(before + restartMs + 45_000 - Date.now()).toBeGreaterThan(40_000);
      expect(child.payloads.filter(Boolean)).toEqual(['{}', '{}']);
      await prepared.dispose();
      expect(await readFile(file, 'utf8')).toBe(original);
    }
  );

  it.each([
    ['task_not_stopped', 0],
    ['accessibility_scan_timeout', 4],
    ['draft_not_cleared', 4],
  ] as const)(
    'does not restart for an ineligible reset receipt (%s, %d actions)',
    async (code, actions) => {
      const { lifecycle } = await prepareOwned();
      const prepared = await lifecycle;
      const error = await failedReset(code, actions);
      child.exec.mockClear();
      expect(await prepared.recoverReset!(error, Date.now() + 180_000)).toBe(
        false
      );
      expect(child.exec).not.toHaveBeenCalled();
      await prepared.dispose();
    }
  );

  it('does not enable recovery on a caller-owned desktop', async () => {
    const prepared = await prepare();
    expect(prepared.recoverReset).toBeUndefined();
    await prepared.dispose();
  });

  it.each(['is blank', 'still shows a draft'] as const)(
    'handles a retained draft when the restarted desktop %s',
    async (afterRestart) => {
      const { lifecycle } = await prepareOwned();
      const prepared = await lifecycle;
      child.exec.mockClear();
      child.payloads.length = 0;
      const draft = scanFailure('draft_not_cleared', 2);
      const ready = {
        value: { status: 'ready', action_count: 1, duration_ms: 1 },
      };
      child.responses.push(
        {},
        draft,
        draft,
        draft,
        {},
        ready,
        afterRestart === 'is blank' ? ready : draft
      );
      const results = await runDesktopBatch(
        {
          name: 'Cowork',
          lease: { directory, file: 'desktop.lock' },
          secrets: [],
          resetVerb: 'reset',
          resetRetryDelaysMs: [0, 0],
          async prepare() {
            return prepared;
          },
          async runCase(_session, { input }, index) {
            await linuxCoworkPlatform.submit(input.prompt, options());
            return index === 0
              ? {
                  result: {
                    finalText: '',
                    events: [],
                    error: 'uncertain submit',
                  },
                  continuation: 'reset',
                }
              : {
                  result: { finalText: 'answer', events: [] },
                  continuation: 'continue',
                };
          },
          async reset() {
            await linuxCoworkPlatform.reset!(options());
          },
          async recoverReset(session, _index, error) {
            return session.recoverReset!(
              error,
              Date.now() + ownedResetRecoveryWindowMs({})
            );
          },
          async dispose(session) {
            await session?.dispose();
          },
        },
        ['first', 'second'].map((prompt) => ({
          caseId: prompt,
          trial: 0,
          input: { prompt, servers: [] },
          config: { type: 'cowork' },
        }))
      );
      const modes = child.exec.mock.calls.map(([command, args]) =>
        command === RESTART ? 'restart' : String(args[2])
      );
      // Check the prefix through recovery; dispose can also restart to revoke grants.
      expect(modes.slice(0, 7)).toEqual([
        'submit',
        'reset',
        'reset',
        'reset',
        'restart',
        'probe',
        'reset',
      ]);
      const submitted = child.payloads.filter(
        (payload) => payload && payload !== '{}'
      );
      const firstPrompt = JSON.stringify({ prompt: 'first' });
      expect(results[0]!.error).toBe('uncertain submit');
      if (afterRestart === 'is blank') {
        expect(submitted).toEqual([
          firstPrompt,
          JSON.stringify({ prompt: 'second' }),
        ]);
        expect(results[1]!.finalText).toBe('answer');
      } else {
        expect(submitted).toEqual([firstPrompt]);
        expect(results[1]!.error).toMatch(
          /^Not submitted .*Cowork reset failed \(draft_not_cleared\); owned desktop recovery failed/
        );
      }
    }
  );

  it.each(['restart', 'probe', 'reset', 'deadline', 'settings'] as const)(
    'refuses to resume when owned recovery fails at %s',
    async (stage) => {
      const { file, lifecycle } = await prepareOwned();
      const prepared = await lifecycle;
      const error = await failedReset('accessibility_scan_timeout');
      child.exec.mockClear();
      if (stage === 'settings') await writeFile(file, '{}');
      if (stage === 'restart')
        child.responses.push({
          failed: true,
          stderr: 'Starting desktop\nCowork VM was not ready',
        });
      if (stage === 'probe')
        child.responses.push({}, scanFailure('accessibility_scan_timeout'));
      if (stage === 'reset')
        child.responses.push({}, {}, scanFailure('accessibility_scan_timeout'));
      await expect(
        prepared.recoverReset!(
          error,
          Date.now() + (stage === 'deadline' ? 1000 : 180_000)
        )
      ).rejects.toThrow(
        stage === 'restart'
          ? 'the desktop restart command did not succeed: Cowork VM was not ready'
          : 'owned desktop recovery failed'
      );
      const expected = {
        restart: ['restart'],
        probe: ['restart', 'probe'],
        reset: ['restart', 'probe', 'reset'],
        deadline: [],
        settings: [],
      };
      expect(
        child.exec.mock.calls.map(([command, args]) =>
          command === RESTART ? 'restart' : String(args[2])
        )
      ).toEqual(expected[stage]);
      await prepared.dispose();
    }
  );

  it("lets Cowork reach public hosts unless the image or the eval names others; the eval's list wins", async () => {
    const egressOf = async (
      base: Record<string, unknown>,
      hosts?: string[]
    ): Promise<unknown> => {
      const file = join(directory, 'settings.json');
      await writeFile(file, `${JSON.stringify(base)}\n`);
      const prepared = await linuxCoworkPlatform.prepare({
        evalConfig: {
          ...evalConfig,
          ...(hosts ? { coworkSetup: { egressAllowedHosts: hosts } } : {}),
        },
        model: 'test-model',
        env: {
          ...session,
          MST_COWORK_SETTINGS_FILE: file,
          MST_DESKTOP_OWNED: '1',
          MST_DESKTOP_RESTART: RESTART,
        },
      });
      const written = JSON.parse(await readFile(file, 'utf8')) as Record<
        string,
        unknown
      >;
      await prepared.dispose();
      return written.coworkEgressAllowedHosts;
    };
    expect(await egressOf(image)).toEqual(['*']);
    expect(
      await egressOf({ ...image, coworkEgressAllowedHosts: ['example.com'] })
    ).toEqual(['example.com']);
    expect(
      await egressOf({ ...image, coworkEgressAllowedHosts: ['*'] }, [])
    ).toEqual([]);
    expect(await egressOf(image, ['docs.example.com'])).toEqual([
      'docs.example.com',
    ]);
  });

  it('turns tool search on unless the eval turns it off', async () => {
    const toolSearchOf = async (toolSearch?: boolean): Promise<unknown> => {
      const file = join(directory, 'settings.json');
      await writeFile(file, `${JSON.stringify(image)}\n`);
      const prepared = await linuxCoworkPlatform.prepare({
        evalConfig: {
          ...evalConfig,
          ...(toolSearch !== undefined ? { coworkSetup: { toolSearch } } : {}),
        },
        model: 'test-model',
        env: {
          ...session,
          MST_COWORK_SETTINGS_FILE: file,
          MST_DESKTOP_OWNED: '1',
          MST_DESKTOP_RESTART: RESTART,
        },
      });
      const written = JSON.parse(await readFile(file, 'utf8')) as Record<
        string,
        unknown
      >;
      await prepared.dispose();
      return written.toolSearchEnabled;
    };
    expect(await toolSearchOf()).toBe(true);
    expect(await toolSearchOf(true)).toBe(true);
    expect(await toolSearchOf(false)).toBe(false);
  });

  it("keeps the image's own disabled built-in tools, except the AskUserQuestion HITL answers", async () => {
    const { file, lifecycle } = await prepareOwned(
      {},
      { ...image, disabledBuiltinTools: ['WebFetch', 'AskUserQuestion'] }
    );
    const prepared = await lifecycle;
    expect(
      JSON.parse(await readFile(file, 'utf8')).disabledBuiltinTools
    ).toEqual(['WebFetch']);
    await prepared.dispose();
  });

  it.each([
    [{}, ['WebFetch', 'WebSearch']],
    // An eval that turns it off itself keeps it off.
    [
      { disabledBuiltinTools: ['WebSearch', 'AskUserQuestion'] },
      ['WebFetch', 'WebSearch', 'AskUserQuestion'],
    ],
    [
      { clarifyingQuestions: 'disabled' as const },
      ['WebFetch', 'AskUserQuestion', 'WebSearch'],
    ],
  ])(
    "adds the eval's disabled built-in tools to the image's (%j)",
    async (setup, expected) => {
      const file = join(directory, 'settings.json');
      await writeFile(
        file,
        `${JSON.stringify({ ...image, disabledBuiltinTools: ['WebFetch'] })}\n`
      );
      const prepared = await linuxCoworkPlatform.prepare({
        evalConfig: {
          ...evalConfig,
          coworkSetup: {
            disabledBuiltinTools: ['WebSearch', 'WebFetch'],
            ...setup,
          },
        },
        model: 'test-model',
        env: {
          ...session,
          MST_COWORK_SETTINGS_FILE: file,
          MST_DESKTOP_OWNED: '1',
          MST_DESKTOP_RESTART: RESTART,
        },
      });
      expect(
        JSON.parse(await readFile(file, 'utf8')).disabledBuiltinTools
      ).toEqual(expected);
      await prepared.dispose();
    }
  );

  it("points Claude Desktop's OpenTelemetry at MST's receiver, in place of the image's", async () => {
    const file = join(directory, 'settings.json');
    await writeFile(
      file,
      `${JSON.stringify({
        ...image,
        otlpEndpoint: 'https://collector.example',
        otlpHeadersHelper: '/opt/otel-headers.sh',
        otlpContentCapture: ['userPrompts'],
      })}\n`
    );
    const prepared = await linuxCoworkPlatform.prepare({
      evalConfig,
      model: 'test-model',
      env: {
        ...session,
        MST_COWORK_SETTINGS_FILE: file,
        MST_DESKTOP_OWNED: '1',
        MST_DESKTOP_RESTART: RESTART,
      },
      otlpSettings: {
        otlpEndpoint: 'http://localhost:4318/secret',
        otlpProtocol: 'http/json',
      },
    });
    const written = JSON.parse(await readFile(file, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(
      Object.fromEntries(
        Object.entries(written).filter(([key]) => key.startsWith('otlp'))
      )
    ).toEqual({
      otlpEndpoint: 'http://localhost:4318/secret',
      otlpProtocol: 'http/json',
    });
    await prepared.dispose();
  });

  it('records host telemetry only where MST owns the desktop', async () => {
    await expect(
      linuxCoworkPlatform.prepare({
        evalConfig,
        model: 'test-model',
        env: { ...session },
        otlpSettings: { otlpEndpoint: 'http://localhost:4318/secret' },
      })
    ).rejects.toThrow('needs owned-desktop mode');
  });

  it('needs a restart command, and touches nothing without one', async () => {
    const { file, original, lifecycle } = await prepareOwned({
      MST_DESKTOP_RESTART: '',
    });
    await expect(lifecycle).rejects.toThrow('needs MST_DESKTOP_RESTART');
    expect(await readFile(file, 'utf8')).toBe(original);
    expect(child.exec).not.toHaveBeenCalled();
  });

  it('rejects a relative helper directory before probing or staging grants', async () => {
    const { file, original, lifecycle } = await prepareOwned({
      MST_COWORK_HELPER_DIR: 'relative-helpers',
    });
    await expect(lifecycle).rejects.toThrow(
      'MST_COWORK_HELPER_DIR must be an absolute path.'
    );
    expect(await readFile(file, 'utf8')).toBe(original);
    expect(catalogOpen).not.toHaveBeenCalled();
    expect(child.exec).not.toHaveBeenCalled();
  });

  it("gives a server with credentials MST's headers helper, never the secret in the settings", async () => {
    const file = join(directory, 'settings.json');
    await writeFile(file, `${JSON.stringify(image, null, 2)}\n`);
    const token = 'connector-token-123';
    const prepared = await linuxCoworkPlatform.prepare({
      evalConfig: {
        ...evalConfig,
        servers: [
          ...evalConfig.servers!,
          {
            transport: 'http',
            label: 'docs',
            serverUrl: 'https://docs.example/mcp',
            auth: { accessTokenEnv: 'MST_CONNECTOR_TOKEN_DOCS' },
          },
        ],
      },
      model: 'test-model',
      env: {
        ...session,
        MST_COWORK_SETTINGS_FILE: file,
        MST_DESKTOP_OWNED: '1',
        MST_DESKTOP_RESTART: RESTART,
        MST_CONNECTOR_TOKEN_DOCS: token,
        // Where the helper can run: the headers stay beside the settings.
        MST_COWORK_HELPER_DIR: join(directory, 'helpers'),
      },
    });
    const text = await readFile(file, 'utf8');
    expect(text).not.toContain(token);
    const helper = join(directory, 'helpers', 'docs-headers');
    const servers = JSON.parse(text).managedMcpServers;
    expect(servers).toEqual([
      // The image's helper, for a server with no credentials of MST's.
      expect.objectContaining({
        name: 'primary',
        headersHelper: '/opt/mst/primary-headers.sh',
      }),
      {
        name: 'docs',
        transport: 'http',
        url: 'https://docs.example/mcp',
        headersHelper: helper,
        toolPolicy: { edit_item: 'ask', read_item: 'allow' },
      },
    ]);
    const headers = join(directory, 'mcp-headers', 'docs.json');
    expect((await stat(headers)).mode & 0o777).toBe(0o600);
    expect((await stat(helper)).mode & 0o777).toBe(0o700);
    // What Claude Desktop runs when it connects.
    const { spawnSync } =
      await vi.importActual<typeof ChildProcess>('node:child_process');
    const run = spawnSync(helper, { encoding: 'utf8' });
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({
      Authorization: `Bearer ${token}`,
    });

    await prepared.dispose();
    await expect(stat(headers)).rejects.toThrow();
    await expect(stat(helper)).rejects.toThrow();
  });

  it("leaves MST's own server settings out of the headers helper, as on macOS", async () => {
    const file = join(directory, 'settings.json');
    await writeFile(file, `${JSON.stringify(image, null, 2)}\n`);
    const prepared = await linuxCoworkPlatform.prepare({
      evalConfig: {
        ...evalConfig,
        servers: [
          ...evalConfig.servers!,
          {
            transport: 'http',
            label: 'docs',
            serverUrl: 'https://docs.example/mcp',
            auth: { accessTokenEnv: 'DOCS_TOKEN' },
            headers: { 'X-Eval-Id': 'run-1' },
            connectTimeoutMs: 30_000,
            requestTimeoutMs: 300_000,
          },
        ],
      },
      model: 'test-model',
      env: {
        ...session,
        MST_COWORK_SETTINGS_FILE: file,
        MST_DESKTOP_OWNED: '1',
        MST_DESKTOP_RESTART: RESTART,
        DOCS_TOKEN: 'docs-token',
        MST_COWORK_HELPER_DIR: join(directory, 'helpers'),
      },
    });
    const { spawnSync } =
      await vi.importActual<typeof ChildProcess>('node:child_process');
    const run = spawnSync(join(directory, 'helpers', 'docs-headers'), {
      encoding: 'utf8',
    });
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({
      'X-Eval-Id': 'run-1',
      Authorization: 'Bearer docs-token',
    });
    await prepared.dispose();
  });

  it('restarts the desktop again when a restart fails, before failing the variant', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      child.responses.push({ failed: true });
      const prepared = await (await prepareOwned()).lifecycle;
      expect(child.exec.mock.calls.map((call) => String(call[0]))).toEqual([
        RESTART,
        RESTART,
        process.execPath,
      ]);
      expect(String(stderr.mock.calls.at(-1)?.[0])).toContain(
        'desktop restart failed'
      );
      await prepared.dispose();
    } finally {
      stderr.mockRestore();
    }
  });

  it('reports the desktop unavailable and restores the settings when both restarts fail', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      child.responses.push({ failed: true }, { failed: true });
      const { file, original, lifecycle } = await prepareOwned();
      const error = await lifecycle.catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(ClientUnavailableError);
      expect((error as Error).message).toMatch(
        /failed after MST wrote the variant settings, 2 times/
      );
      expect(child.exec.mock.calls.map((call) => String(call[0]))).toEqual([
        RESTART,
        RESTART,
      ]);
      expect(await readFile(file, 'utf8')).toBe(original);
    } finally {
      stderr.mockRestore();
    }
  });

  it('restores the settings when the desktop is not ready after them', async () => {
    child.responses.push({}, { failed: true });
    const { file, original, lifecycle } = await prepareOwned();
    await expect(lifecycle).rejects.toThrow('Linux desktop probe failed');
    expect(await readFile(file, 'utf8')).toBe(original);
  });

  it('restarts the desktop only when the settings change, or after it was not ready', async () => {
    const restarts = () =>
      child.exec.mock.calls.filter((call) => call[0] === RESTART).length;
    // Another dataset of the same variant: the desktop already runs with it.
    await (await prepareOwned()).lifecycle.then((p) => p.dispose());
    await (await prepareOwned()).lifecycle.then((p) => p.dispose());
    expect(restarts()).toBe(1);
    // Another variant's model.
    const file = join(directory, 'settings.json');
    const other = linuxCoworkPlatform.prepare({
      evalConfig,
      model: 'other-model',
      env: {
        ...session,
        MST_COWORK_SETTINGS_FILE: file,
        MST_DESKTOP_OWNED: '1',
        MST_DESKTOP_RESTART: RESTART,
      },
    });
    await (await other).dispose();
    expect(restarts()).toBe(2);
    // Back to the first: a restart. Then a probe that fails: the next
    // prepare restarts even with the same settings.
    child.responses.push({}, { failed: true });
    await expect((await prepareOwned()).lifecycle).rejects.toThrow(
      'Linux desktop probe failed'
    );
    expect(restarts()).toBe(3);
    await (await prepareOwned()).lifecycle.then((p) => p.dispose());
    expect(restarts()).toBe(4);
  });
});

describe('Linux Cowork plugins with a stdio eval server', () => {
  const evalServer = {
    transport: 'stdio',
    label: 'fake-eval',
    command: '/usr/bin/node',
    args: ['${pluginRoot:fake}/mcp/start.mjs'],
    url: 'https://example.test/mcp/default/eval',
    auth: { accessTokenEnv: 'FAKE_TOKEN' },
    minTools: 4,
    env: {
      FAKE_MCP_URL: '${url}',
      FAKE_PLUGIN_DATA: '${dataDir}',
      ENABLE_HITL: 'false',
    },
    files: {
      'creds.json': {
        tokens: { access_token: '${bearerToken}', token_type: 'Bearer' },
      },
    },
  } as MCPConfig;
  const fake: MarketplacePlugin = {
    name: 'fake',
    marketplace: { source: 'acme/plugins', ref: SHA },
    blockMcpServers: ['fake_plugin'],
  };
  let root: string;
  let dataRoot: string;
  let stdioPaths: { pluginRoots: Record<string, string>; dataRoot: string };
  const credentials = {
    tokens: { access_token: 'tok', token_type: 'Bearer' },
  };
  beforeEach(async () => {
    // Paths are compared after realpath; macOS tmpdir is under a /var symlink.
    const base = await realpath(directory);
    root = join(base, 'plugins', 'fake');
    dataRoot = join(base, 'mcp-data');
    await mkdir(join(root, 'mcp'), { recursive: true });
    await mkdir(join(dataRoot, 'fake-eval'), { recursive: true, mode: 0o700 });
    await chmod(dataRoot, 0o700);
    await writeFile(
      join(dataRoot, 'fake-eval', 'creds.json'),
      JSON.stringify(credentials),
      { mode: 0o600 }
    );
    stdioPaths = { pluginRoots: { fake: root }, dataRoot };
  });
  const expected = () =>
    coworkManagedPluginSettings({
      servers: [evalServer],
      plugins: [fake],
      paths: stdioPaths,
    });
  const valid = () => ({
    inferenceModels: [{ name: 'test-model' }],
    ...expected(),
    ...COWORK_MANAGED_ONLY,
    ...coworkHeadlessSettings(),
  });
  async function prepareStdio(
    value: unknown,
    env: Record<string, string> = { FAKE_TOKEN: 'tok' }
  ) {
    const file = join(directory, 'settings.json');
    await writeFile(file, JSON.stringify(value));
    return linuxCoworkPlatform.prepare({
      evalConfig: { ...evalConfig, servers: [evalServer] },
      model: 'test-model',
      env: { ...session, ...env, MST_COWORK_SETTINGS_FILE: file },
      plugins: [fake],
      stdioPaths,
    });
  }

  it('builds the managed entries: stdio server, blocked plugin server, pinned marketplace', () => {
    expect(expected()).toEqual({
      managedMcpServers: [
        {
          name: 'fake-eval',
          transport: 'stdio',
          command: '/usr/bin/node',
          args: [join(root, 'mcp/start.mjs')],
          env: {
            FAKE_MCP_URL: 'https://example.test/mcp/default/eval',
            FAKE_PLUGIN_DATA: join(dataRoot, 'fake-eval'),
            ENABLE_HITL: 'false',
          },
        },
        {
          name: 'fake_plugin',
          transport: 'policy-only',
          toolPolicy: { '*': 'blocked' },
        },
      ],
      allowedPluginMarketplaces: [
        {
          source: 'github',
          repo: 'acme/plugins',
          ref: SHA,
          installationPreference: 'required',
        },
      ],
    });
    expect(JSON.stringify(expected())).not.toContain('tok"');
  });

  it('accepts matching settings, paths, and private files', async () => {
    await (await prepareStdio(valid())).dispose();
    expect(child.exec).toHaveBeenCalledOnce();
  });

  const mutate =
    (change: (settings: ReturnType<typeof valid>) => void) => () => {
      const value = valid();
      change(value);
      return value;
    };
  const stdioEntry = (value: ReturnType<typeof valid>) =>
    value.managedMcpServers[0] as unknown as Record<string, unknown>;
  it.each([
    [
      'the env URL differs from url',
      mutate((v) => {
        (stdioEntry(v).env as Record<string, string>).FAKE_MCP_URL =
          'https://example.test/mcp/default';
      }),
    ],
    [
      'args are unresolved',
      mutate((v) => {
        stdioEntry(v).args = ['${pluginRoot:fake}/mcp/start.mjs'];
      }),
    ],
    [
      'the plugin HITL env is not overridden',
      mutate((v) => {
        (stdioEntry(v).env as Record<string, string>).ENABLE_HITL = 'true';
      }),
    ],
    [
      'an extra env var is present',
      mutate((v) => {
        (stdioEntry(v).env as Record<string, string>).FAKE_TOKEN = 'tok';
      }),
    ],
    [
      'the command differs',
      mutate((v) => {
        stdioEntry(v).command = 'node';
      }),
    ],
    [
      'the entry has an extra key',
      mutate((v) => {
        stdioEntry(v).cwd = '/tmp';
      }),
    ],
    [
      'write tools are pre-approved',
      mutate((v) => {
        stdioEntry(v).toolPolicy = { '*': 'allow' };
      }),
    ],
    [
      'the plugin server is not blocked',
      mutate((v) => {
        v.managedMcpServers.pop();
      }),
    ],
    [
      'the plugin server is only partly blocked',
      mutate((v) => {
        v.managedMcpServers[1] = {
          name: 'fake_plugin',
          transport: 'policy-only',
          toolPolicy: { '*': 'blocked', search: 'allow' },
        } as never;
      }),
    ],
    [
      'the stdio server is missing',
      mutate((v) => {
        v.managedMcpServers.shift();
      }),
    ],
    [
      "the user's own MCP servers are on",
      mutate((v) => {
        (v as Record<string, unknown>).isLocalDevMcpEnabled = true;
      }),
    ],
    [
      'desktop extensions are on',
      mutate((v) => {
        delete (v as Record<string, unknown>).isDesktopExtensionEnabled;
      }),
    ],
    [
      'the marketplace is missing',
      mutate((v) => {
        delete (v as Record<string, unknown>).allowedPluginMarketplaces;
      }),
    ],
  ])('fails closed before UI when %s', async (_kind, value) => {
    await expect(prepareStdio(value())).rejects.toThrow(
      'settings do not match'
    );
    expect(child.exec).not.toHaveBeenCalled();
  });

  it.each([
    [
      'the credential file has other contents',
      async () =>
        writeFile(
          join(dataRoot, 'fake-eval', 'creds.json'),
          JSON.stringify({ tokens: { access_token: 'other' } })
        ),
    ],
    [
      'the credential file is group-readable',
      async () => chmod(join(dataRoot, 'fake-eval', 'creds.json'), 0o640),
    ],
    [
      'the data dir is not private',
      async () => chmod(join(dataRoot, 'fake-eval'), 0o755),
    ],
    [
      'the credential file is a symlink',
      async () => {
        const file = join(dataRoot, 'fake-eval', 'creds.json');
        await writeFile(
          join(directory, 'real.json'),
          JSON.stringify(credentials)
        );
        await rm(file);
        await symlink(join(directory, 'real.json'), file);
      },
    ],
    [
      'the credential file is missing',
      async () => rm(join(dataRoot, 'fake-eval', 'creds.json')),
    ],
    ['the plugin root is missing', async () => rm(root, { recursive: true })],
    [
      'the plugin root is a symlink',
      async () => {
        await rm(root, { recursive: true });
        await mkdir(join(directory, 'elsewhere'));
        await symlink(join(directory, 'elsewhere'), root);
      },
    ],
  ])('fails closed before UI when %s', async (_kind, change) => {
    await change();
    await expect(prepareStdio(valid())).rejects.toThrow(
      'settings do not match'
    );
    expect(child.exec).not.toHaveBeenCalled();
  });

  it('fails closed when the eval credential is not in the environment', async () => {
    await expect(prepareStdio(valid(), {})).rejects.toThrow(
      'settings do not match'
    );
    expect(child.exec).not.toHaveBeenCalled();
  });
});

describe('desktopRestartTimeoutMs', () => {
  it('gives the restart command 5 minutes, or what the image sets', () => {
    expect(desktopRestartTimeoutMs({})).toBe(300_000);
    expect(
      desktopRestartTimeoutMs({ MST_DESKTOP_RESTART_TIMEOUT_S: '900' })
    ).toBe(900_000);
    expect(ownedResetRecoveryWindowMs({})).toBe(345_000);
    expect(
      ownedResetRecoveryWindowMs({ MST_DESKTOP_RESTART_TIMEOUT_S: '900' })
    ).toBe(945_000);
    for (const value of ['0', '3601', '1.5', 'soon'])
      expect(() =>
        desktopRestartTimeoutMs({ MST_DESKTOP_RESTART_TIMEOUT_S: value })
      ).toThrow('MST_DESKTOP_RESTART_TIMEOUT_S');
  });
});
