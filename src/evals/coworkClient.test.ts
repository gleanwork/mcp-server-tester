import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { collectClientBatch } from './desktopBatch.js';
import type { CoworkDesktop as CoworkPlatform } from './cowork/desktop.js';
import { runEvalBatch } from './runEvalBatch.js';
import {
  COWORK_CLIENT,
  coworkOptionIssues,
  coworkOwnToolCalls,
  coworkWorkspaceUnavailable,
  createCoworkClient,
  deadlineWait,
  describeDeadlineWait,
  truncatedPrompt,
} from './coworkClient.js';
import { endingOf, isInfrastructure } from './trialEnding.js';
import { LinuxReadPolicyError } from './cowork/linuxReadPolicy.js';
import { NativeTranscriptError } from './nativeTranscriptError.js';
import { prepareClientBatch } from './prepareClientBatch.js';
import {
  CoworkApprovalRequiredError,
  CoworkHitlError,
  CoworkSetupMismatchError,
  CoworkUserQuestionError,
} from './cowork/interaction.js';
import { toCoworkServers } from './coworkSetup/config.js';
import type { MCPConfig } from '../config/mcpConfig.js';
import {
  parseClaudeTranscript,
  type ClaudeTranscript,
} from './cowork/transcript.js';
import type * as ClaudeNative from './cowork/sessions.js';
import {
  ComputerUseDriverError,
  ComputerUseHitlBudgetError,
} from './cowork/anthropicComputerUse.js';
import type * as ComputerUse from './cowork/anthropicComputerUse.js';
import type {
  ClientBatchRequest,
  ClientRunContext,
} from './evalFrameworkTypes.js';
import type * as OsModule from 'node:os';
import type * as ChildProcessModule from 'node:child_process';
import type * as LinuxCowork from './cowork/linux.js';
import type * as ReadinessCheck from './readinessCheck.js';
import type * as ReadinessServer from './cowork/readinessServer.js';
import { readyStdioServer } from '../../tests/mocks/readyServers.js';
import type { ReadinessCheckOptions } from './readinessCheck.js';

/** What the readiness check was given: the servers, and how each resolves. */
function readinessCall(index = 0) {
  const [servers, options] = mocks.readiness.mock.calls[index] as [
    MCPConfig[],
    ReadinessCheckOptions,
  ];
  return { servers, options };
}

const mocks = vi.hoisted(() => ({
  setup: vi.fn(),
  dispose: vi.fn(),
  submit: vi.fn(),
  hitl: vi.fn(),
  reset: vi.fn(),
  snapshot: vi.fn(),
  transcript: vi.fn(),
  matches: vi.fn(),
  bind: vi.fn(),
  order: [] as string[],
  // MST's readiness check, as desktopBatch calls it after `prepare`.
  readiness: vi.fn(),
  // How Cowork resolves a server for it.
  readinessServer: vi.fn(),
}));
// The desktop lease lives under the home directory; keep it in a temp dir.
const lockHome = vi.hoisted(() => ({ value: '' }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof OsModule>();
  return { ...actual, homedir: () => lockHome.value || actual.homedir() };
});

// Cowork on Linux, as the trial machine picks it.
const linuxPlatform = vi.hoisted(() => ({
  dataDirectory: () => '/prepared/session',
  prepare: vi.fn(),
  recover: vi.fn(),
  submit: vi.fn(),
  handleHitl: vi.fn(),
}));
const linuxAccountPlatform = vi.hoisted(() => ({
  dataDirectory: () => '/prepared/account-session',
  prepare: vi.fn(),
  recover: vi.fn(),
  submit: vi.fn(),
  handleHitl: vi.fn(),
}));
const cloudWrapper = vi.hoisted(() => ({ wrap: vi.fn() }));
vi.mock('./cowork/linux.js', async (importOriginal) => {
  const actual = await importOriginal<typeof LinuxCowork>();
  return {
    ...actual,
    coworkLinux: linuxPlatform,
    coworkLinuxFirstParty: linuxAccountPlatform,
  };
});

vi.mock('./coworkSetup/recoverSession.js', () => ({
  recoverMacCoworkSession: vi.fn(),
}));
vi.mock('./coworkSetup/macSession.js', () => ({
  prepareMacCoworkSession: mocks.setup,
}));
vi.mock('./readinessCheck.js', async (original) => ({
  ...(await original<typeof ReadinessCheck>()),
  checkServersReady: mocks.readiness,
}));
vi.mock('./cowork/readinessServer.js', () => ({
  coworkReadinessServer: mocks.readinessServer,
}));
vi.mock('./cowork/anthropicComputerUse.js', async (original) => ({
  ...(await original<typeof ComputerUse>()),
  runAnthropicComputerUseSubmission: mocks.submit,
  runAnthropicComputerUseHitl: mocks.hitl,
  runAnthropicComputerUseReset: mocks.reset,
}));
vi.mock('./cowork/sessions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ClaudeNative>()),
  snapshotClaudeSessions: mocks.snapshot,
  waitForClaudeTranscript: mocks.transcript,
  waitForClaudeSession: mocks.bind,
  findMatchingClaudeSessions: mocks.matches,
}));
const dirs: string[] = [];
const clientConfig = {
  type: 'cowork',
  timeout: 900_000,
};
const server = {
  transport: 'http' as const,
  label: 'primary',
  serverUrl: 'https://example.com/mcp/eval',
  auth: { accessTokenEnv: 'ACME_API_TOKEN' },
};
const context: ClientRunContext = {
  evalConfig: {
    name: 'cowork',
    datasets: [],
    client: clientConfig.type,
    clientOptions: { timeout: clientConfig.timeout },
    servers: [server],
    coworkSetup: { approveWriteTools: true },
  },
  env: {
    ANTHROPIC_API_KEY: 'test-secret-key',
    ACME_API_TOKEN: 'test-secret-token',
  },
};
const readOnlyContext: ClientRunContext = {
  ...context,
  evalConfig: {
    ...context.evalConfig,
    coworkSetup: { approveWriteTools: false },
  },
};
function requests(): ClientBatchRequest[] {
  return ['query one', 'query two'].map((scenario, i) => ({
    caseId: `case-${i}`,
    trial: 0,
    config: clientConfig,
    input: { prompt: scenario, servers: [server] },
  }));
}
beforeEach(async () => {
  lockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-cowork-home-'));
  dirs.push(lockHome.value);
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  vi.clearAllMocks();
  mocks.order.length = 0;
  // Ready, resolving each server as the real check does.
  mocks.readinessServer.mockImplementation((server: MCPConfig) => server);
  mocks.readiness.mockImplementation(
    async (servers: MCPConfig[], options: ReadinessCheckOptions) => {
      for (const server of servers) options.resolve?.(server);
      return {
        ready: true,
        servers: servers.map((s) => ({
          label: s.label ?? 'server',
          status: 'connected',
          toolCount: 22,
          elapsedMs: 10,
        })),
      };
    }
  );
  mocks.setup.mockImplementation(async () => {
    mocks.order.push('setup');
    return { dispose: mocks.dispose };
  });
  mocks.dispose.mockImplementation(async () => {
    mocks.order.push('dispose');
  });
  linuxPlatform.prepare.mockResolvedValue({ dispose: mocks.dispose });
  linuxAccountPlatform.prepare.mockResolvedValue({ dispose: mocks.dispose });
  linuxAccountPlatform.submit.mockRejectedValue(
    new Error('submission boundary reached')
  );
  linuxAccountPlatform.handleHitl.mockResolvedValue({
    status: 'hitl_checked',
    action_count: 0,
  });
  linuxPlatform.submit.mockResolvedValue({ status: 'submitted' });
  linuxPlatform.handleHitl.mockResolvedValue({
    status: 'hitl_checked',
    action_count: 0,
  });
  mocks.snapshot.mockResolvedValue(new Map());
  mocks.matches.mockReset().mockResolvedValue([{ isComplete: false }]);
  mocks.submit.mockImplementation(async () => {
    mocks.order.push('submit');
    return { status: 'submitted' };
  });
  mocks.hitl.mockImplementation(async () => {
    mocks.order.push('hitl');
    return { status: 'hitl_checked', action_count: 0 };
  });
  mocks.reset.mockImplementation(async () => {
    mocks.order.push('reset');
    return { status: 'reset_done', action_count: 1 };
  });
  let index = 0;
  mocks.bind.mockReset().mockImplementation(async () => ({
    candidate: { metadataPath: `/fixture/session-${index++}` },
  }));
  mocks.transcript.mockImplementation(async ({ sessionPath }) => {
    mocks.order.push('transcript');
    return {
      candidate: { metadataPath: sessionPath },
      finalAnswer: 'answer',
      toolCalls: [
        { name: 'search', arguments: { query: 'test' }, output: 'found' },
      ],
      usage: {
        inputTokens: 10,
        outputTokens: 4,
        totalCostUsd: 0.01,
        durationMs: 200,
        durationApiMs: 150,
        cacheReadInputTokens: 20,
      },
      llmDurationMs: 150,
      isComplete: true,
      telemetry: {
        resultCount: 1,
        observedAssistantMessageCount: 1,
        observationSource: 'claude-native-audit-and-transcript',
        toolCallCount: 1,
        toolErrorCount: 0,
        models: ['native-model'],
        totalCostUsd: 0.01,
      },
    } as unknown as ClaudeTranscript;
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0))
    await fs.rm(dir, { recursive: true, force: true });
});

describe('Cowork sessions', () => {
  function client() {
    return createCoworkClient({
      dataDirectory: () => '/fixture/cowork',
      prepare: mocks.setup,
      recover: async () => {},
      submit: mocks.submit,
      handleHitl: mocks.hitl,
      async reset() {
        await mocks.reset();
      },
      async diagnose({ dir }) {
        mocks.order.push('diagnose');
        await fs.writeFile(path.join(dir, 'screen.txt'), 'failed task');
      },
    });
  }

  it.each([
    [
      ['mcp__primary__read'],
      'prompted for the preapproved read mcp__primary__read',
    ],
    [['mcp__primary__edit'], 'mcp__primary__edit, which is not preapproved'],
    [['mcp__other__read'], 'did not identify one configured tool'],
    [[], 'did not identify one configured tool'],
  ] as const)(
    'ends an owned approval refusal immediately and keeps bound native evidence: %j',
    async (tools, reason) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      mocks.setup.mockResolvedValue({
        readPolicies: new Map([['primary', { '*': 'ask', read: 'allow' }]]),
        dispose: mocks.dispose,
      });
      mocks.hitl.mockRejectedValue(
        new CoworkApprovalRequiredError('driver saw a card')
      );
      mocks.matches.mockResolvedValue([
        {
          candidate: {
            metadataPath: '/fixture/session-0',
            sessionDir: '/fixture/audit',
            id: 'native',
          },
          isComplete: false,
          pendingPermissionTools: tools,
          finalAnswer: 'partial progress',
          toolCalls: ['first', 'second'].map((id) => ({
            id,
            rawName: 'mcp__primary__read',
            source: 'mcp',
            name: 'read',
            arguments: { id },
          })),
          telemetry: { models: [] },
        },
      ]);
      const session = await client().open!(
        { config: clientConfig, input: { servers: [server] } },
        readOnlyContext
      );
      try {
        const outcome = await session.run({
          caseId: 'refusal',
          trial: 0,
          input: { prompt: 'test' },
        });
        expect(outcome).toMatchObject({
          continuation: 'reset',
          result: {
            error: expect.stringContaining(reason),
            finalText: 'partial progress',
            events: [
              { id: 'first', name: 'read' },
              { id: 'second', name: 'read' },
            ],
            ending: {
              kind: 'infrastructure',
              broke: 'setup',
              retryable: false,
            },
            artifacts: { dir: '/fixture/audit' },
          },
        });
        expect(mocks.transcript).not.toHaveBeenCalled();
        expect(mocks.submit).toHaveBeenCalledTimes(1);
      } finally {
        await session.close();
      }
    }
  );

  it('starts despite a missing grant and refreshes read permissions before each case', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    // How many cases were submitted when each refresh ran.
    const submittedAtRefresh: number[] = [];
    // Setup granted a shortcut tool the next listing drops.
    const readPolicies = new Map<string, Record<string, 'allow' | 'ask'>>([
      ['primary', { lookup: 'allow', shortcut: 'allow' }],
    ]);
    const refreshReadPolicies = vi.fn(async () => {
      submittedAtRefresh.push(mocks.submit.mock.calls.length);
      if (submittedAtRefresh.length > 1) return { allowed: [], asked: [] };
      // The first case's listing shows a new read, `query`.
      readPolicies.set('primary', { lookup: 'ask', query: 'allow' });
      return { allowed: ['primary: query'], asked: ['primary: lookup'] };
    });
    mocks.setup.mockResolvedValue({
      readPolicies,
      refreshReadPolicies,
      dispose: mocks.dispose,
    });
    // Case 1 calls the read listed only after the first check; case 2 calls
    // a tool no listing showed.
    const original = mocks.transcript.getMockImplementation()!;
    const calling = (name: string) => async (options: unknown) => ({
      ...((await original(options)) as ClaudeTranscript),
      toolCalls: [
        {
          name,
          source: 'mcp' as const,
          server: 'primary',
          rawName: `mcp__primary__${name}`,
          arguments: {},
          output: 'ok',
          isError: false,
          id: `call-${name}`,
          durationMs: 0,
        },
      ],
    });
    mocks.transcript
      .mockImplementationOnce(calling('query'))
      .mockImplementationOnce(calling('other'));
    mocks.readinessServer.mockImplementation(() =>
      readyStdioServer({ READINESS_TOOLS: 'lookup' })
    );
    const real = await vi.importActual<typeof ReadinessCheck>(
      './readinessCheck.js'
    );
    mocks.readiness.mockImplementation(real.checkServersReady);
    const results = await collectClientBatch(
      client(),
      requests(),
      readOnlyContext
    );
    expect(submittedAtRefresh).toEqual([0, 1]);
    expect(results[0]?.events).toMatchObject([{ name: 'query' }]);
    expect(results[0]?.error ?? '').not.toMatch(/didn't list/);
    expect(results[1]?.error).toMatch(
      /^The client called primary\.other, which its server didn't list/
    );
    expect(mocks.submit).toHaveBeenCalledTimes(2);
    expect(stderr).toHaveBeenCalledWith(
      '[mst:cowork] updated read permissions before case 1; allowed primary: query; now ask (writes) primary: lookup\n'
    );
  });

  it.each([false, true])(
    'does not submit a case whose read permissions could not be refreshed (stops the batch: %s)',
    async (stopsBatch) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      mocks.setup.mockResolvedValue({
        readPolicies: new Map([['primary', { lookup: 'allow' }]]),
        refreshReadPolicies: vi
          .fn()
          .mockRejectedValue(
            new LinuxReadPolicyError(
              'Cannot prepare read permissions: primary did not connect.',
              stopsBatch
            )
          ),
        dispose: mocks.dispose,
      });
      const session = await client().open!(
        { config: clientConfig, input: { servers: [server] } },
        readOnlyContext
      );
      try {
        const outcome = await session.run({
          caseId: 'refresh',
          trial: 0,
          input: { prompt: 'test' },
        });
        expect(outcome).toMatchObject({
          continuation: stopsBatch ? 'stop' : 'continue',
          result: {
            error:
              "Not submitted: MST could not refresh Cowork's read permissions before this case: Cannot prepare read permissions: primary did not connect.",
            ending: { kind: 'infrastructure', broke: 'setup', retryable: true },
            telemetry: { caseExecution: { status: 'not-submitted' } },
          },
        });
        expect(mocks.submit).not.toHaveBeenCalled();
      } finally {
        await session.close();
      }
    }
  );

  it("gives Linux sessions' X display for a recording, and macOS ones none", async () => {
    vi.stubEnv('DISPLAY', ':77');
    try {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      const linux = await client().open!(
        { config: clientConfig, input: { servers: [server] } },
        readOnlyContext
      );
      expect(linux.display).toBe(':77');
      await linux.close();
      vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
      const macos = await client().open!(
        { config: clientConfig, input: { servers: [server] } },
        readOnlyContext
      );
      expect(macos.display).toBeUndefined();
      await macos.close();
    } finally {
      vi.unstubAllEnvs();
    }
    expect(COWORK_CLIENT.recordsScreen).toBe(true);
  });

  it('does not use a permission name or evidence from a different task', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    mocks.setup.mockResolvedValue({
      readPolicies: new Map([['primary', { '*': 'ask', read: 'allow' }]]),
      dispose: mocks.dispose,
    });
    mocks.hitl.mockRejectedValue(
      new CoworkApprovalRequiredError('driver saw a card')
    );
    mocks.matches.mockResolvedValue([
      {
        candidate: { metadataPath: '/fixture/other-task' },
        isComplete: false,
        pendingPermissionTools: ['mcp__primary__read'],
      },
    ]);
    const session = await client().open!(
      { config: clientConfig, input: { servers: [server] } },
      readOnlyContext
    );
    try {
      const { result } = await session.run({
        caseId: 'stale-audit',
        trial: 0,
        input: { prompt: 'test' },
      });
      expect(result.error).toContain('did not identify one configured tool');
      expect(result.events).toEqual([]);
      expect(result.artifacts).toBeUndefined();
      expect(mocks.transcript).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
  });

  it('retains the bound question as a user question, not an infrastructure approval failure', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    mocks.hitl.mockRejectedValue(
      new CoworkUserQuestionError('A person must answer the question.')
    );
    mocks.matches.mockResolvedValue([
      {
        candidate: {
          metadataPath: '/fixture/session-0',
          id: 'native-question',
        },
        isComplete: false,
        toolCalls: [
          {
            id: 'question',
            name: 'AskUserQuestion',
            source: 'builtin',
            arguments: {},
          },
        ],
        telemetry: { models: [] },
      },
    ]);
    const session = await client().open!(
      { config: clientConfig, input: { servers: [server] } },
      readOnlyContext
    );
    try {
      const { result } = await session.run({
        caseId: 'question',
        trial: 0,
        input: { prompt: 'test' },
      });
      expect(result).toMatchObject({
        error: 'A person must answer the question.',
        events: [{ id: 'question', name: 'AskUserQuestion' }],
        telemetry: {
          nativeSessionId: 'native-question',
          awaitingUser: 'AskUserQuestion',
        },
      });
      expect(result.ending).not.toMatchObject({
        kind: 'infrastructure',
        broke: 'setup',
      });
      expect(mocks.transcript).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
  });

  it('keeps a native result if an untouched approval card has already resolved', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    mocks.setup.mockResolvedValue({
      readPolicies: new Map(),
      dispose: mocks.dispose,
    });
    mocks.hitl.mockRejectedValue(
      new CoworkApprovalRequiredError('driver saw a card', {
        accounting: 'partial',
        duration_ms: 1,
        action_count: 0,
        planner: { status: 'not-applicable' },
        cost: { status: 'not-applicable' },
      })
    );
    mocks.matches
      .mockResolvedValueOnce([{ isComplete: false }])
      .mockResolvedValueOnce([
        { candidate: { metadataPath: '/fixture/session-0' }, isComplete: true },
      ]);
    const session = await client().open!(
      { config: clientConfig, input: { servers: [server] } },
      readOnlyContext
    );
    try {
      const { result } = await session.run({
        caseId: 'race',
        trial: 0,
        input: { prompt: 'test' },
      });
      expect(result.finalText).toBe('answer');
      expect(result.error).toBeUndefined();
    } finally {
      await session.close();
    }
  });

  it('opens, exposes resolved readiness, runs, diagnoses, resets and closes', async () => {
    const options = { config: clientConfig, input: { servers: [server] } };
    const session = await client().open!(options, context);
    try {
      expect(mocks.order).toEqual(['setup']);
      // Opening resolves the target; MST, not the app, owns the probe.
      expect(mocks.readiness).not.toHaveBeenCalled();
      const target = session.readiness!;
      expect(target.servers).toEqual([server]);
      await mocks.readiness(target.servers, {
        resolve: target.resolve,
        env: target.env,
      });
      expect(mocks.readinessServer).toHaveBeenCalledOnce();
      options.input.servers.length = 0;
      const outcome = await session.run({
        caseId: 'direct',
        trial: 3,
        input: { prompt: 'exact original prompt' },
      });
      expect(outcome).toMatchObject({
        continuation: 'continue',
        result: {
          finalText: 'answer',
          events: [{ name: 'search', server: 'primary' }],
        },
      });
      expect(mocks.submit).toHaveBeenCalledWith(
        'exact original prompt',
        expect.anything()
      );
      const diagnosis = await session.diagnose!();
      dirs.push(diagnosis!.dir);
      expect(
        await fs.readFile(path.join(diagnosis!.dir, 'screen.txt'), 'utf8')
      ).toBe('failed task');
      await session.reset();
      await session.run({
        caseId: 'next',
        trial: 0,
        input: { prompt: 'next' },
      });
      expect(mocks.setup).toHaveBeenCalledOnce();
      expect(mocks.submit).toHaveBeenCalledTimes(2);
      expect(mocks.order.indexOf('diagnose')).toBeLessThan(
        mocks.order.indexOf('reset')
      );
    } finally {
      await session.close();
    }
    expect(mocks.dispose).toHaveBeenCalledOnce();
    expect(
      await fs.readdir(path.join(lockHome.value, '.mcp-server-tester'))
    ).toEqual([]);
  });

  it('preserves the ledger across direct resets without resubmission', async () => {
    mocks.bind.mockResolvedValue({
      candidate: { metadataPath: '/fixture/one-native-session' },
    });
    const session = await client().open!(
      { config: clientConfig, input: { servers: [server] } },
      context
    );
    const trial = {
      caseId: 'direct',
      trial: 0,
      input: { prompt: 'original prompt' },
    };
    try {
      expect((await session.run(trial)).continuation).toBe('continue');
      const duplicate = await session.run({ ...trial, trial: 1 });
      expect(duplicate.continuation).toBe('reset');
      expect(duplicate.result.error).toContain('duplicate attribution');
      await expect(session.run(trial)).rejects.toThrow('requires reset');
      await session.reset();
      expect((await session.run(trial)).result.error).toContain(
        'duplicate attribution'
      );
      expect(mocks.submit).toHaveBeenCalledTimes(3);
      expect(mocks.transcript).toHaveBeenCalledOnce();
    } finally {
      await session.close();
    }
  });

  it.each(['servers', 'environment'] as const)(
    'opens separate sessions for different %s',
    async (setting) => {
      const batch = requests();
      if (setting === 'servers') batch[1]!.input.servers = [];
      else batch[1]!.input.env = { SESSION_ENV: 'different' };
      await collectClientBatch(client(), batch, context);
      expect(mocks.setup).toHaveBeenCalledTimes(2);
      expect(mocks.submit).toHaveBeenCalledTimes(2);
    }
  );

  it('releases a failed-open lease and retains a failed-close lease', async () => {
    const definition = client();
    const options = { config: clientConfig, input: { servers: [server] } };
    mocks.setup.mockRejectedValueOnce(new Error('setup failed'));
    await expect(definition.open!(options, context)).rejects.toThrow(
      'setup failed'
    );
    expect(
      await fs.readdir(path.join(lockHome.value, '.mcp-server-tester'))
    ).toEqual([]);
    const session = await definition.open!(options, context);
    mocks.dispose.mockRejectedValueOnce(new Error('cleanup failed'));
    await expect(session.close()).rejects.toThrow('lock retained');
    await expect(definition.open!(options, context)).rejects.toThrow('locked');
    expect(mocks.setup).toHaveBeenCalledTimes(2);
  });
});

describe('V2 Cowork client', () => {
  it('keeps the single-run blank prompt check before setup', async () => {
    await expect(
      COWORK_CLIENT.run!({ prompt: '  ', servers: [] }, clientConfig, context)
    ).rejects.toThrow('Cowork cases require a non-empty input.');
    expect(mocks.setup).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });
  it.each([false, undefined])(
    'uses policy %s for initial and late task-scoped approval without resubmitting',
    async (approveWriteTools) => {
      const original = mocks.transcript.getMockImplementation()!;
      mocks.transcript.mockImplementationOnce(
        async (options: {
          sessionPath: string;
          onPending?: (transcript: ClaudeTranscript) => Promise<void>;
        }) => {
          await options.onPending?.({
            candidate: { metadataPath: options.sessionPath },
            toolCalls: [{ name: 'search', arguments: {} }],
            isComplete: false,
          } as ClaudeTranscript);
          return (await original(options)) as ClaudeTranscript;
        }
      );
      const results = await collectClientBatch(
        COWORK_CLIENT,
        [requests()[0]!],
        {
          ...context,
          evalConfig: {
            ...context.evalConfig,
            coworkSetup:
              approveWriteTools === undefined
                ? undefined
                : { approveWriteTools },
          },
        }
      );
      expect(mocks.submit).toHaveBeenCalledOnce();
      expect(mocks.hitl).toHaveBeenCalledTimes(2);
      for (const [options] of mocks.hitl.mock.calls) {
        expect(options).toMatchObject({
          approveWriteTools: false,
          maxActions: 12,
          task: expect.stringContaining('Approve read-only calls only'),
        });
        expect(options.task).toContain('one-time or current-task approval');
        expect(options.task).toContain(
          'Never select persistent or always-allow approval'
        );
        expect(options.task).toContain('query one');
      }
      expect(mocks.setup.mock.calls[0]![0].evalConfig.coworkSetup).toEqual({
        approveWriteTools: false,
      });
      expect(results[0]!.telemetry).toMatchObject({
        computerUse: { hitlFollowups: [{ status: 'completed' }] },
      });
    }
  );

  it('uses staged macOS write approval without initial or followup clicks', async () => {
    const results = await collectClientBatch(
      COWORK_CLIENT,
      requests(),
      context
    );
    expect(mocks.setup).toHaveBeenCalledWith(
      expect.objectContaining({
        evalConfig: expect.objectContaining({
          coworkSetup: { approveWriteTools: true },
        }),
      })
    );
    expect(mocks.submit).toHaveBeenCalledTimes(2);
    expect(mocks.transcript).toHaveBeenCalledTimes(2);
    // A pending poll only records the task's state here: it never clicks.
    for (const [options] of mocks.transcript.mock.calls) {
      const { sessionPath, onPending } = options as {
        sessionPath: string;
        onPending?: (transcript: ClaudeTranscript) => Promise<void>;
      };
      await onPending?.({
        candidate: { metadataPath: sessionPath },
        toolCalls: [{ name: 'update', arguments: {} }],
        isComplete: false,
      } as ClaudeTranscript);
    }
    expect(mocks.hitl).not.toHaveBeenCalled();
    for (const result of results) {
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({
        finalText: 'answer',
        usage: { inputTokens: 10, totalCostUsd: 0.01 },
        telemetry: {
          source: 'claude-native',
          toolCallCount: 1,
          computerUse: {
            submission: { status: 'completed' },
            hitl: { status: 'not-attempted' },
          },
        },
      });
      expect(result.telemetry?.computerUse).not.toHaveProperty('hitlFollowups');
    }
    expect(mocks.dispose).toHaveBeenCalledOnce();
  });

  it('passes an eval config app pin to setup and records the app on each case', async () => {
    const app = {
      name: 'Claude Desktop',
      version: '1.52386.6',
      source: 'pinned',
    } as const;
    mocks.setup.mockResolvedValueOnce({ app, dispose: mocks.dispose });
    const pinned = {
      ...clientConfig,
      appVersion: '1.52386.6',
    };
    const [result] = await collectClientBatch(
      COWORK_CLIENT,
      [{ ...requests()[0]!, config: pinned }],
      readOnlyContext
    );
    expect(mocks.setup).toHaveBeenCalledWith(
      expect.objectContaining({ appVersion: '1.52386.6' })
    );
    expect(result!.telemetry?.clientApp).toEqual(app);
  });
  it('attributes native first-party calls and tool-search results to normal server labels', () => {
    const calls = [
      {
        name: 'search',
        rawName: 'mcp__Account_Search__search',
        source: 'mcp' as const,
        server: 'Account_Search',
        arguments: {},
      },
      {
        name: 'ToolSearch',
        kind: 'tool_search' as const,
        source: 'builtin' as const,
        arguments: {},
        results: [{ server: 'Account_Search', name: 'search' }],
      },
    ];
    const mapped = coworkOwnToolCalls(
      calls,
      [
        {
          transport: 'http',
          label: 'glean',
          serverUrl: 'https://example.com/mcp',
        },
      ],
      ['Account_Search'],
      { Account_Search: 'glean' }
    );
    expect(mapped[0]).toMatchObject({
      server: 'glean',
      source: 'mcp',
      rawName: 'mcp__Account_Search__search',
    });
    expect(mapped[1]?.results).toEqual([{ server: 'glean', name: 'search' }]);
    expect(
      COWORK_CLIENT.schema.parse({ type: 'cowork', mode: 'first-party' })
    ).toMatchObject({ mode: 'first-party' });
    expect(() =>
      COWORK_CLIENT.schema.parse({
        type: 'cowork',
        mode: 'first-party',
        account: 'claude-ai',
      })
    ).toThrow(/Unrecognized key.*account/);
  });
  it.each(['references', 'text'] as const)(
    'attributes account names containing __ in calls and ToolSearch %s results',
    async (format) => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-native-name-'));
      dirs.push(dir);
      const rawName = 'mcp__Account__Search__search__documents';
      await fs.writeFile(
        path.join(dir, 'audit.jsonl'),
        [
          {
            type: 'assistant',
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: 'search',
                  name: 'ToolSearch',
                  input: {},
                },
                {
                  type: 'tool_use',
                  id: 'call',
                  name: rawName,
                  input: { query: 'report' },
                },
              ],
            },
          },
          {
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'search',
                  content:
                    format === 'references'
                      ? [{ type: 'tool_reference', tool_name: rawName }]
                      : `Available: ${rawName}`,
                },
                {
                  type: 'tool_result',
                  tool_use_id: 'call',
                  content: 'found',
                  is_error: false,
                },
              ],
            },
          },
        ]
          .map((event) => JSON.stringify(event))
          .join('\n')
      );
      const transcript = await parseClaudeTranscript({
        id: 'local_native',
        metadataPath: path.join(dir, 'local_native.json'),
        sessionDir: dir,
        statMtimeMs: Date.now(),
        metadata: {},
      });
      const original = structuredClone(transcript.toolCalls);
      const mapped = coworkOwnToolCalls(
        transcript.toolCalls,
        [
          {
            transport: 'http',
            label: 'primary',
            serverUrl: 'https://example.com/mcp',
          },
        ],
        ['Account__Search'],
        { Account__Search: 'primary' }
      );
      expect(mapped[0]?.results).toEqual([
        { server: 'primary', name: 'search__documents' },
      ]);
      expect(mapped[1]).toMatchObject({
        server: 'primary',
        name: 'search__documents',
        rawName,
        source: 'mcp',
        arguments: { query: 'report' },
        output: 'found',
        isError: false,
        id: 'call',
      });
      expect(transcript.toolCalls).toEqual(original);
    }
  );
  it.each(['call', 'tool-search'] as const)(
    'refuses ambiguous account prefixes in a %s instead of choosing the longest name',
    (kind) => {
      const call =
        kind === 'call'
          ? {
              name: 'Search__find',
              server: 'Account',
              rawName: 'mcp__Account__Search__find',
              source: 'mcp' as const,
              arguments: {},
            }
          : {
              name: 'ToolSearch',
              source: 'builtin' as const,
              kind: 'tool_search' as const,
              arguments: {},
              results: [{ server: 'Account', name: 'Search__find' }],
            };
      expect(() =>
        coworkOwnToolCalls([call], [], ['Account', 'Account__Search'], {
          Account: 'short',
          Account__Search: 'long',
        })
      ).toThrow(/Ambiguous native MCP identity.*Account.*Account__Search/);
    }
  );
  it.each([undefined, 'first-party', 'third-party'])(
    'rejects the unpublished legacy account selector with mode %s',
    (mode) => {
      expect(() =>
        COWORK_CLIENT.schema.parse({
          type: 'cowork',
          account: 'claude-ai',
          ...(mode ? { mode } : {}),
        })
      ).toThrow(/Unrecognized key.*account/);
    }
  );
  it('counts account connectors as MCP calls without counting Cowork built-ins', () => {
    const calls = [
      {
        name: 'search',
        source: 'mcp' as const,
        server: 'Glean_-_Claude_Custom',
        arguments: {},
      },
      {
        name: 'search',
        source: 'mcp' as const,
        server: 'Claude_Docs',
        arguments: {},
      },
    ];
    expect(
      coworkOwnToolCalls(calls, [], ['Glean_-_Claude_Custom']).map(
        (call) => call.source
      )
    ).toEqual(['mcp', 'builtin']);
  });
  it('accepts declarative connectors only for first-party mode', () => {
    expect(
      COWORK_CLIENT.schema.parse({
        type: 'cowork',
        mode: 'first-party',
        connectors: { servers: { search: { policy: 'read-only' } } },
      })
    ).toMatchObject({
      connectors: {
        default: 'block',
        failOnApproval: true,
        servers: { search: { policy: 'read-only', tools: {} } },
      },
    });
    expect(() =>
      COWORK_CLIENT.schema.parse({
        type: 'cowork',
        connectors: { servers: {} },
      })
    ).toThrow('requires mode: first-party');
    expect(() =>
      COWORK_CLIENT.schema.parse({
        type: 'cowork',
        mode: 'first-party',
        connectors: { servers: { search: { policy: 'all' } } },
      })
    ).toThrow();
  });
  it('takes its options directly, not nested under options', () => {
    expect(
      COWORK_CLIENT.schema.parse({ type: 'cowork', appVersion: '1.52386.6' })
    ).toMatchObject({ appVersion: '1.52386.6' });
    expect(() =>
      COWORK_CLIENT.schema.parse({
        type: 'cowork',
        options: { appVersion: '1.52386.6' },
      })
    ).toThrow(
      '`clientOptions.options` is gone: set its keys in `clientOptions` directly'
    );
  });
  it.each(['anthropic-computer-use', 'linux-desktop'])(
    'rejects computerUseProvider %s: the trial machine decides',
    (provider) => {
      expect(() =>
        COWORK_CLIENT.schema.parse({
          type: 'cowork',
          computerUseProvider: provider,
        })
      ).toThrow(
        '`clientOptions.computerUseProvider` is gone: remove it. The OS of the machine that runs the trial decides how a desktop client runs: on macOS, Computer Use, with `computerUseModel` as its planner; on Linux, the accessibility automation, with no planner.'
      );
    }
  );
  it('checks the options each OS uses against the OS it is given', () => {
    const linuxOnly = { pluginRoots: { fake: '/opt/p' }, mcpDataRoot: '/d' };
    const macOnly = { computerUseModel: 'planner', appVersion: '1.2.3' };
    expect(coworkOptionIssues(linuxOnly, 'linux')).toEqual([]);
    expect(coworkOptionIssues(macOnly, 'darwin')).toEqual([]);
    expect(coworkOptionIssues(linuxOnly, 'darwin')).toEqual([
      'pluginRoots and mcpDataRoot are for Cowork on Linux, and this trial runs on macOS.',
    ]);
    expect(coworkOptionIssues(macOnly, 'linux')).toEqual([
      'computerUseModel is the planner of Computer Use on macOS, and this trial runs on Linux, which has no planner.',
      'appVersion pins Claude Desktop on macOS, and this trial runs on Linux, which runs the prepared desktop.',
    ]);
  });
  it.each([
    ['linux', { appVersion: '1.2.3' }, 'appVersion pins Claude Desktop'],
    ['linux', { computerUseModel: 'planner' }, 'computerUseModel is the'],
    ['darwin', { mcpDataRoot: '/run/mcp-data' }, 'pluginRoots and mcpDataRoot'],
  ] as const)(
    'on %s, rejects %o on the trial machine before any app is prepared',
    async (platformName, options, message) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue(platformName);
      const prepare = vi.fn().mockResolvedValue({ dispose: mocks.dispose });
      const client = createCoworkClient({
        dataDirectory: () => '/prepared/session',
        prepare,
        recover: vi.fn(),
        submit: mocks.submit,
        handleHitl: mocks.hitl,
      });
      const batch = requests().map((r) => ({
        ...r,
        config: { ...clientConfig, ...options },
      }));
      await expect(collectClientBatch(client, batch, context)).rejects.toThrow(
        `Cowork can't run this trial: ${message}`
      );
      expect(prepare).not.toHaveBeenCalled();
      expect(mocks.setup).not.toHaveBeenCalled();
      expect(mocks.submit).not.toHaveBeenCalled();
    }
  );

  it('uses the selected session bundle for both submission and HITL', async () => {
    mocks.setup.mockResolvedValueOnce({
      appPath: '/private/tmp/pinned/Claude.app',
      dispose: mocks.dispose,
    });
    await collectClientBatch(COWORK_CLIENT, [requests()[0]!], readOnlyContext);
    expect(mocks.submit).toHaveBeenCalledWith(
      'query one',
      expect.objectContaining({ appPath: '/private/tmp/pinned/Claude.app' })
    );
    expect(mocks.hitl).toHaveBeenCalledWith(
      expect.objectContaining({ appPath: '/private/tmp/pinned/Claude.app' })
    );
  });
  it("leaves a proxied batch's servers to MST's check before the proxy started", async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    const prepared = createCoworkClient({
      dataDirectory: () => '/prepared/session',
      prepare: mocks.setup,
      recover: vi.fn(),
      submit: mocks.submit,
      handleHitl: mocks.hitl,
    });
    const check = { ...server, serverUrl: 'https://example.com/check/eval' };
    const batch = requests().map((r) => ({
      ...r,
      input: { ...r.input, checkServers: [check] },
    }));
    const result = await collectClientBatch(prepared, batch, {
      ...context,
      env: {},
    });
    expect(result.every((r) => !r.error)).toBe(true);
    // The dispatch checked the declared servers before starting the proxy.
    // Setup must not reuse those names to grant the proxy's tool aliases.
    expect(mocks.setup).toHaveBeenCalledWith(
      expect.objectContaining({ toolMetadataProxy: true })
    );
    expect(mocks.readiness).not.toHaveBeenCalled();
    expect(mocks.readinessServer).not.toHaveBeenCalled();
    expect(COWORK_CLIENT.serversPerBatch).toBe(true);
    expect(COWORK_CLIENT.toolSurfaceProxy).toBeUndefined();
  });
  it('runs the semantic Linux driver on Linux without requiring a planner API key', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    const prepared = createCoworkClient({
      dataDirectory: () => '/prepared/session',
      prepare: mocks.setup,
      recover: vi.fn(),
      submit: mocks.submit,
      handleHitl: mocks.hitl,
    });
    const result = await collectClientBatch(prepared, requests(), {
      ...context,
      env: {},
    });
    expect(result.every((r) => !r.error)).toBe(true);
    expect(readinessCall().servers).toEqual([server]);
    expect(mocks.readinessServer).toHaveBeenCalledWith(
      server,
      expect.any(Object),
      { plugins: [], paths: {} }
    );
    expect(mocks.submit).toHaveBeenCalledTimes(2);
    expect(mocks.hitl).toHaveBeenCalledWith(
      expect.objectContaining({
        isComplete: expect.any(Function),
        approveWriteTools: true,
      })
    );
  });
  it('budgets an owned Linux restart for the image limit, then verification', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    let remainingMs = 0;
    const opened = await createCoworkClient({
      dataDirectory: () => '/fixture/cowork',
      prepare: async () => ({
        dispose: mocks.dispose,
        recoverReset: async (_error: unknown, deadlineAt: number) => {
          remainingMs = deadlineAt - Date.now();
          return true;
        },
      }),
      recover: async () => {},
      submit: mocks.submit,
      handleHitl: mocks.hitl,
      reset: async () => {
        throw new Error('accessibility_scan_timeout');
      },
    }).open!(
      { config: clientConfig, input: { servers: [server] } },
      {
        ...context,
        env: { ...context.env, MST_DESKTOP_RESTART_TIMEOUT_S: '900' },
      }
    );
    vi.useFakeTimers();
    try {
      const reset = opened.reset();
      await vi.advanceTimersByTimeAsync(30_000);
      await reset;
    } finally {
      vi.useRealTimers();
    }
    // 900s for the image restart, then 45s to verify settings and a fresh task.
    expect(remainingMs).toBe(945_000);
    await opened.close();
  });
  it("records Claude Desktop's own telemetry with each Linux task (telemetry.host)", async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    let endpoint: string | undefined;
    type Prepare = CoworkPlatform['prepare'];
    const setup = vi.fn(async (options: Parameters<Prepare>[0]) => {
      endpoint = options.otlpSettings?.otlpEndpoint as string | undefined;
      return (await mocks.setup(options)) as Awaited<ReturnType<Prepare>>;
    });
    mocks.transcript.mockImplementationOnce(async ({ sessionPath }) => {
      // What Desktop's Claude Code sent for this task's session.
      await fetch(`${endpoint}/v1/logs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          resourceLogs: [
            {
              scopeLogs: [
                {
                  logRecords: [
                    {
                      timeUnixNano: '1792670400000000000',
                      attributes: [
                        {
                          key: 'event.name',
                          value: { stringValue: 'api_request' },
                        },
                        { key: 'session.id', value: { stringValue: 'cli-1' } },
                        { key: 'ttft_ms', value: { intValue: '700' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        }),
      });
      return {
        candidate: {
          id: 'local_1',
          metadataPath: sessionPath,
          metadata: { cliSessionId: 'cli-1' },
        },
        finalAnswer: 'answer',
        toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 1 },
        isComplete: true,
      } as unknown as ClaudeTranscript;
    });
    const prepared = createCoworkClient({
      dataDirectory: () => '/prepared/session',
      prepare: setup,
      recover: vi.fn(),
      submit: mocks.submit,
      handleHitl: mocks.hitl,
    });
    const [first] = await collectClientBatch(prepared, [requests()[0]!], {
      ...context,
      evalConfig: { ...context.evalConfig, telemetry: { host: {} } },
      env: { MST_RUN_ID: 'run-1' },
    });
    expect(endpoint).toMatch(/^http:\/\/localhost:\d+\/[0-9a-f]{32}$/);
    expect(setup).toHaveBeenCalledWith(
      expect.objectContaining({
        otlpSettings: expect.objectContaining({
          otlpProtocol: 'http/json',
          otlpResourceAttributes: expect.objectContaining({
            'mst.run_id': 'run-1',
          }),
        }),
      })
    );
    expect(first!.hostTelemetry?.events).toEqual([
      expect.objectContaining({
        name: 'api_request',
        attributes: expect.objectContaining({ ttft_ms: 700 }),
      }),
    ]);
  });
  it("runs a config parsed on macOS with the trial machine's Linux driver", async () => {
    // The coordinator, on macOS, parses the config; a Linux worker runs it.
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const parsed = COWORK_CLIENT.schema.parse({ type: 'cowork' }) as Record<
      string,
      unknown
    >;
    expect(parsed).not.toHaveProperty('computerUseProvider');
    expect(JSON.stringify(parsed)).not.toMatch(/darwin|macos|anthropic/i);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    const result = await collectClientBatch(
      COWORK_CLIENT,
      requests().map((r) => ({ ...r, config: { ...parsed, type: 'cowork' } })),
      { ...context, env: {} }
    );
    expect(result.every((r) => !r.error)).toBe(true);
    expect(linuxPlatform.prepare).toHaveBeenCalledOnce();
    expect(linuxPlatform.submit).toHaveBeenCalledTimes(2);
    // Not macOS's Computer Use: no planner, no macOS setup.
    expect(mocks.setup).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });
  it.each(['darwin', 'linux'] as const)(
    'gives the desktop automation maxActions on %s, 24 by default',
    async (os) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue(os);
      const submit = os === 'darwin' ? mocks.submit : linuxPlatform.submit;
      const run = (options: Record<string, unknown>) =>
        collectClientBatch(
          COWORK_CLIENT,
          [{ ...requests()[0]!, config: { ...clientConfig, ...options } }],
          readOnlyContext
        );
      await run({});
      await run({ maxActions: 64 });
      expect(
        submit.mock.calls.map(
          ([, options]) => (options as { maxActions: number }).maxActions
        )
      ).toEqual([24, 64]);
      // The HITL inspection keeps its own budget.
      expect(
        (os === 'darwin' ? mocks.hitl : linuxPlatform.handleHitl).mock
          .calls[0]![0]
      ).toMatchObject({ maxActions: 12 });
    }
  );
  it.each([
    [{ maxActions: 65 }, /Too big/],
    [{ computerUseMaxActions: 8 }, /is now `maxActions`/],
  ])(
    'rejects Cowork options %o before any desktop action',
    async (options, message) => {
      await expect(
        collectClientBatch(
          COWORK_CLIENT,
          [{ ...requests()[0]!, config: { ...clientConfig, ...options } }],
          readOnlyContext
        )
      ).rejects.toThrow(message);
      expect(mocks.setup).not.toHaveBeenCalled();
      expect(mocks.submit).not.toHaveBeenCalled();
    }
  );
  it('fails on an OS Cowork does not run on, before any desktop action', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    await expect(
      collectClientBatch(COWORK_CLIENT, requests(), context)
    ).rejects.toThrow('Cowork runs on macOS or Linux, not win32.');
    expect(mocks.setup).not.toHaveBeenCalled();
    expect(linuxPlatform.prepare).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });
  const driverTelemetry: ComputerUse.ComputerUseTelemetry = {
    accounting: 'complete',
    response_models: ['observed-planner'],
    planner_response_count: 2,
    usage: { input_tokens: 40, output_tokens: 5 },
    usage_observation_counts: {
      input_tokens: 2,
      output_tokens: 2,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
    duration_ms: 200,
    action_count: 2,
    attempted_action_count: 2,
    executed_action_count: 2,
    refused_action_count: 0,
    cost: { status: 'unavailable' },
  };
  it('retains observed CU accounting separately from native usage and measures case wall time', async () => {
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    mocks.setup.mockImplementation(async () => {
      now += 100;
      return {
        dispose: async () => {
          now += 100;
        },
      };
    });
    mocks.submit.mockImplementation(async () => {
      now += 200;
      return { status: 'submitted', telemetry: driverTelemetry };
    });
    mocks.hitl.mockImplementation(async () => {
      now += 300;
      return { status: 'hitl_checked', telemetry: driverTelemetry };
    });
    const result = await collectClientBatch(
      COWORK_CLIENT,
      requests().slice(0, 1),
      readOnlyContext
    );
    expect(result[0]).toMatchObject({
      durationMs: 500,
      usage: { inputTokens: 10, totalCostUsd: 0.01 },
      telemetry: {
        costScope: 'native-inference-only',
        computerUse: {
          submission: { status: 'completed', telemetry: driverTelemetry },
          hitl: { status: 'completed', telemetry: driverTelemetry },
        },
      },
    });
    expect(now).toBe(1700);
  });
  it.each(['submission', 'hitl'] as const)(
    'retains partial %s accounting on driver failure',
    async (stage) => {
      const partial = { ...driverTelemetry, accounting: 'partial' as const };
      (stage === 'submission'
        ? mocks.submit
        : mocks.hitl
      ).mockRejectedValueOnce(
        new ComputerUseDriverError('driver failed', partial)
      );
      // The app cannot be reset, so nothing more is sent and the shape of the
      // failed case is the whole result.
      mocks.reset.mockRejectedValueOnce(new Error('cowork_not_ready'));
      const result = await collectClientBatch(
        COWORK_CLIENT,
        requests(),
        readOnlyContext
      );
      expect(result[0]).toMatchObject({
        error: 'driver failed',
        telemetry: {
          computerUse: { [stage]: { status: 'failed', telemetry: partial } },
        },
      });
      if (stage === 'submission') {
        // The next case was never submitted: the shared "not submitted" shape.
        expect(result[1]?.durationMs).toBeUndefined();
        expect(result[1]?.telemetry).toMatchObject({
          caseExecution: { status: 'not-submitted', continuation: 'blocked' },
        });
        expect(result[1]?.telemetry?.computerUse).toBeUndefined();
        expect(mocks.submit).toHaveBeenCalledOnce();
      }
    }
  );
  it('atomically claims the desktop across asynchronous default-platform resolution', async () => {
    mocks.submit.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { status: 'submitted' };
    });
    const batch = requests()
      .slice(0, 1)
      .map((r) => ({ ...r, input: { ...r.input, servers: [] } }));
    const results = await Promise.allSettled([
      collectClientBatch(COWORK_CLIENT, batch, context),
      collectClientBatch(COWORK_CLIENT, batch, context),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    const rejected = results.find(
      (r) => r.status === 'rejected'
    ) as PromiseRejectedResult;
    expect(String(rejected.reason)).toContain(
      'Cowork desktop is locked by another run'
    );
    expect(mocks.submit).toHaveBeenCalledOnce();
    expect(mocks.setup).toHaveBeenCalledOnce();
  });
  it('lets batches on different Linux desktops run at the same time', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    mocks.submit.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { status: 'submitted' };
    });
    const batch = requests()
      .slice(0, 1)
      .map((r) => ({ ...r, input: { ...r.input, servers: [] } }));
    // Separate Linux data directories identify independently prepared desktops.
    const desktop = (dataDir: string) =>
      createCoworkClient({
        dataDirectory: () => dataDir,
        prepare: vi.fn().mockResolvedValue({ dispose: mocks.dispose }),
        recover: vi.fn(),
        submit: mocks.submit,
        handleHitl: mocks.hitl,
      });
    const results = await Promise.allSettled([
      collectClientBatch(desktop('/desktop/one'), batch, context),
      collectClientBatch(desktop('/desktop/two'), batch, context),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
  });
  it.each([
    {
      error: new CoworkSetupMismatchError(
        'Cloud connector configuration mismatch: 0 unexpected tools, 2 missing tools.'
      ),
      ending: { kind: 'infrastructure', broke: 'setup', retryable: false },
    },
    {
      error: new Error('Cloud requested 1 tool approvals.'),
      ending: undefined,
    },
  ])(
    'ends a task without its prepared connectors as setup infrastructure, not a trial ($error.message)',
    async ({ error, ending }) => {
      const batch = requests().slice(0, 1);
      const desktop = createCoworkClient({
        dataDirectory: () => '/desktop/setup',
        prepare: vi.fn().mockResolvedValue({ dispose: mocks.dispose }),
        recover: vi.fn(),
        submit: mocks.submit,
        handleHitl: mocks.hitl,
        validateTranscript: vi.fn().mockRejectedValue(error),
      });
      const [result] = await collectClientBatch(desktop, batch, context);
      expect(result!.error).toContain(error.message);
      if (ending) expect(result!.ending).toMatchObject(ending);
      else expect(result!.ending?.kind ?? 'trial').toBe('trial');
    }
  );
  it('binds inference and planner models separately and verifies native evidence', async () => {
    const batch = requests().map((r) => ({
      ...r,
      config: {
        ...clientConfig,
        model: 'native-model',
        computerUseModel: 'planner-model',
      },
    }));
    const result = await collectClientBatch(
      COWORK_CLIENT,
      batch,
      readOnlyContext
    );
    expect(result.every((r) => !r.error)).toBe(true);
    expect(mocks.setup).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'native-model' })
    );
    expect(mocks.submit).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        model: 'planner-model',
        targetModel: 'native-model',
      })
    );
    expect(mocks.hitl).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'planner-model' })
    );
    const wrong = batch.map((r) => ({
      ...r,
      config: { ...r.config, model: 'different-model' },
    }));
    const failed = await collectClientBatch(COWORK_CLIENT, wrong, context);
    expect(failed[0]!.error).toContain('Cowork model mismatch');
    expect(mocks.dispose).toHaveBeenCalledTimes(2);
  });
  it.each([
    { finalAnswer: 'answer', isError: false, error: undefined },
    { finalAnswer: '', isError: false, error: undefined },
    {
      finalAnswer: undefined,
      isError: false,
      error: 'Native transcript has no final answer.',
    },
    {
      finalAnswer: 'partial answer',
      isError: true,
      error: 'Native Claude task failed.',
    },
  ])(
    'returns native result fields for $finalAnswer / $isError',
    async ({ finalAnswer, isError, error }) => {
      const startedAt = '2026-11-05T15:00:00.000Z';
      const completedAt = '2026-11-05T15:00:00.200Z';
      const modelCalls = [
        { id: 'request-1', model: 'native-model', durationMs: 150 },
      ];
      const call = {
        name: 'search',
        source: 'mcp' as const,
        server: 'primary',
        rawName: 'mcp__primary__search',
        arguments: { query: 'test' },
        output: '',
        isError: true,
        id: 'call-1',
        durationMs: 0,
        startedAt,
        completedAt,
      };
      const original = mocks.transcript.getMockImplementation()!;
      mocks.transcript.mockImplementationOnce(async (options) => ({
        ...((await original(options)) as ClaudeTranscript),
        finalAnswer,
        isError,
        startedAt,
        completedAt,
        modelCalls,
        toolCalls: [call],
      }));
      const [result] = await collectClientBatch(
        COWORK_CLIENT,
        requests().slice(0, 1),
        context
      );
      expect(result).toMatchObject({
        finalText: finalAnswer ?? '',
        events: [{ ...call, kind: 'tool_call', name: 'search' }],
        usage: {
          inputTokens: 10,
          outputTokens: 4,
          totalCostUsd: 0.01,
          durationMs: 200,
          durationApiMs: 150,
          cacheReadInputTokens: 20,
        },
        modelCalls,
        startedAt,
        completedAt,
        llmDurationMs: 150,
        telemetry: { source: 'claude-native', models: ['native-model'] },
      });
      expect(result!.error).toBe(error);
      expect(result!.ending).toBeUndefined();
      expect(result).not.toHaveProperty('toolCalls');
      expect(result).not.toHaveProperty('success');
    }
  );
  it('serializes marker-free cases, collects native telemetry, then restores', async () => {
    const result = await collectClientBatch(
      COWORK_CLIENT,
      requests(),
      readOnlyContext
    );
    expect(mocks.order).toEqual([
      'setup',
      'submit',
      'hitl',
      'transcript',
      'submit',
      'hitl',
      'transcript',
      'dispose',
    ]);
    expect(result[0]).toMatchObject({
      finalText: 'answer',
      usage: { inputTokens: 10 },
      telemetry: { source: 'claude-native' },
      llmDurationMs: 150,
    });
    expect(mocks.submit.mock.calls.map((call) => call[0] as string)).toEqual([
      'query one',
      'query two',
    ]);
    expect(mocks.hitl.mock.calls[0]![0].task).not.toContain(
      'MCP_SERVER_TESTER_'
    );
    expect(mocks.transcript.mock.calls[0]![0]).toMatchObject({
      exactPrompt: 'query one',
      sessionPath: '/fixture/session-0',
    });
    expect(mocks.snapshot).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(result)).not.toContain('test-secret');
  });
  it.each(['linux', 'win32'] as const)(
    'keeps shared orchestration independent of %s via an injected platform',
    async (platformName) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue(platformName);
      const prepare = vi.fn().mockResolvedValue({ dispose: mocks.dispose });
      const portable = createCoworkClient({
        dataDirectory: () => '/synthetic/native-data',
        prepare,
        recover: vi.fn(),
        submit: mocks.submit,
        handleHitl: mocks.hitl,
      });
      const result = await collectClientBatch(portable, requests(), context);
      expect(result).toHaveLength(2);
      expect(result[0]!.finalText).toBe('answer');
      expect(prepare).toHaveBeenCalledOnce();
      expect(mocks.setup).not.toHaveBeenCalled();
    }
  );
  it('passes client plugins to platform setup and rejects plugin MCP overrides before any UI', async () => {
    const plugin = {
      name: 'acme',
      marketplace: { source: 'acme/plugins', ref: 'd'.repeat(40) },
    };
    const prepare = vi.fn().mockResolvedValue({ dispose: mocks.dispose });
    const platform = {
      dataDirectory: () => '/synthetic/native-data',
      prepare,
      recover: vi.fn(),
      submit: mocks.submit,
      handleHitl: mocks.hitl,
    };
    const withPlugins = (plugins: unknown[]) =>
      requests().map((r) => ({ ...r, config: { ...clientConfig, plugins } }));
    await collectClientBatch(
      createCoworkClient(platform),
      withPlugins([plugin]),
      context
    );
    expect(prepare.mock.calls[0]![0].plugins).toEqual([plugin]);
    prepare.mockClear();
    mocks.submit.mockClear();
    const override = {
      ...plugin,
      mcp: { acme_mcp: { url: 'https://example.test/eval' } },
    };
    await expect(
      collectClientBatch(
        createCoworkClient(platform),
        withPlugins([override]),
        context
      )
    ).rejects.toMatchObject({ code: 'plugin_unsupported' });
    expect(prepare).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });
  describe('stdio eval server launched from a plugin', () => {
    const fake = {
      name: 'fake',
      marketplace: { source: 'acme/plugins', ref: 'd'.repeat(40) },
      blockMcpServers: ['fake_plugin'],
    };
    const evalServer = {
      transport: 'stdio' as const,
      label: 'fake-eval',
      command: 'node',
      args: ['${pluginRoot:fake}/mcp/start.mjs'],
      url: 'https://example.test/mcp/default/eval',
      auth: { accessTokenEnv: 'FAKE_TOKEN' },
      minTools: 4,
      env: { FAKE_MCP_URL: '${url}', FAKE_PLUGIN_DATA: '${dataDir}' },
      files: { 'creds.json': { token: '${bearerToken}' } },
    };
    const linuxClient = (options: Record<string, unknown> = {}) => ({
      ...clientConfig,
      pluginRoots: { fake: '/opt/plugins/fake' },
      mcpDataRoot: '/run/mcp-data',
      ...options,
      plugins: [fake],
    });
    const platform = () => ({
      dataDirectory: () => '/synthetic/native-data',
      prepare: vi.fn().mockResolvedValue({ dispose: mocks.dispose }),
      recover: vi.fn(),
      submit: mocks.submit,
      handleHitl: mocks.hitl,
    });
    const batch = (config: object): ClientBatchRequest[] =>
      requests().map((r) => ({
        ...r,
        config: config as ClientBatchRequest['config'],
        input: { ...r.input, servers: [evalServer] },
      }));
    const stdioContext = {
      ...context,
      evalConfig: { ...context.evalConfig, servers: [evalServer] },
      env: { FAKE_TOKEN: 'secret-fake-token' },
    };

    it('passes plugins and paths to prepare/readiness and attributes mcp__<label>__* calls', async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      mocks.transcript.mockImplementation(async ({ sessionPath }) => ({
        candidate: { metadataPath: sessionPath },
        finalAnswer: 'answer',
        // Parsed from native `mcp__fake-eval__search`.
        toolCalls: [
          {
            name: 'search',
            rawName: 'mcp__fake-eval__search',
            source: 'mcp',
            server: 'fake-eval',
            arguments: {},
            output: 'found',
          },
        ],
        usage: {},
        isComplete: true,
        telemetry: { models: [] },
      }));
      const selected = platform();
      const results = await collectClientBatch(
        createCoworkClient(selected),
        batch(linuxClient()),
        stdioContext
      );
      const paths = {
        pluginRoots: { fake: '/opt/plugins/fake' },
        dataRoot: '/run/mcp-data',
      };
      expect(selected.prepare.mock.calls[0]![0]).toMatchObject({
        plugins: [fake],
        stdioPaths: paths,
      });
      expect(readinessCall().servers).toEqual([evalServer]);
      expect(mocks.readinessServer).toHaveBeenCalledWith(
        evalServer,
        expect.any(Object),
        { plugins: [fake], paths }
      );
      expect(results[0]!.error).toBeUndefined();
      expect(results[0]!.events).toEqual([
        expect.objectContaining({
          name: 'search',
          source: 'mcp',
          server: 'fake-eval',
        }),
      ]);
    });

    it.each([
      [
        'on macOS, where MST cannot stage a plugin root',
        {
          ...clientConfig,
          plugins: [fake],
        },
        'mcp_server_unsupported',
        'darwin',
      ],
      [
        'with an undeclared plugin root',
        linuxClient({ pluginRoots: { fake: '/opt/p', other: '/opt/o' } }),
        'mcp_server_invalid',
        'linux',
      ],
      [
        'without a plugin root',
        linuxClient({ pluginRoots: {} }),
        'mcp_server_invalid',
        'linux',
      ],
      [
        'without a data root',
        linuxClient({ mcpDataRoot: undefined }),
        'mcp_server_invalid',
        'linux',
      ],
      [
        'when a blocked name shadows the eval label',
        {
          ...linuxClient(),
          plugins: [{ ...fake, blockMcpServers: ['fake-eval'] }],
        },
        'mcp_server_invalid',
        'linux',
      ],
    ] as const)('rejects before any UI %s', async (_kind, config, code, os) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue(os);
      const selected = platform();
      await expect(
        collectClientBatch(
          createCoworkClient(selected),
          batch(config),
          stdioContext
        )
      ).rejects.toMatchObject({ code });
      expect(selected.prepare).not.toHaveBeenCalled();
      expect(mocks.submit).not.toHaveBeenCalled();
    });

    it.each(['darwin', 'linux'] as const)(
      'accepts plain stdio without a URL on %s',
      async (platformName) => {
        vi.spyOn(process, 'platform', 'get').mockReturnValue(platformName);
        const selected = platform();
        const servers: MCPConfig[] = [
          {
            transport: 'stdio',
            command: process.execPath,
            args: ['peer.mjs', 'literal; $(false)'],
            cwd: '/synthetic/work dir',
            env: { DECLARED: 'value' },
          },
        ];
        const plain = requests().map((r) => ({
          ...r,
          input: { ...r.input, servers },
        }));
        const results = await collectClientBatch(
          createCoworkClient(selected),
          plain,
          context
        );
        expect(results.every((result) => !result.error)).toBe(true);
        expect(selected.prepare).toHaveBeenCalledWith(
          expect.objectContaining({
            evalConfig: expect.objectContaining({ servers }),
          })
        );
        expect(readinessCall().servers).toEqual(servers);
        expect(mocks.readinessServer).toHaveBeenCalledWith(
          servers[0],
          expect.any(Object),
          { plugins: [], paths: {} }
        );
        expect(mocks.submit).toHaveBeenCalledTimes(2);
        expect(mocks.dispose).toHaveBeenCalledOnce();
      }
    );
  });
  describe('Mac native stdio lifecycle', () => {
    const servers: MCPConfig[] = [
      {
        transport: 'stdio',
        command: '/synthetic/proxy',
        args: ['${dataDir}/creds.json'],
        auth: { accessTokenEnv: 'MST_STDIO_CREDENTIAL' },
        files: { 'creds.json': { token: '${bearerToken}' } },
      },
    ];
    const stdioContext = {
      ...context,
      env: { ...context.env, MST_STDIO_CREDENTIAL: 'good-token' },
    };
    const batch = () =>
      requests().map((request) => ({
        ...request,
        input: { ...request.input, servers },
      }));
    beforeEach(() => {
      mocks.setup.mockImplementation(async () => {
        mocks.order.push('prepare');
        return {
          stdioPaths: { dataRoot: '/synthetic/session/stdio' },
          dispose: mocks.dispose,
        };
      });
      mocks.readiness.mockImplementation(
        async (checked: MCPConfig[], options: ReadinessCheckOptions) => {
          mocks.order.push('readiness');
          for (const s of checked) options.resolve?.(s);
          return {
            ready: true,
            servers: [
              {
                label: 'server-1',
                status: 'connected',
                toolCount: 1,
                elapsedMs: 1,
              },
            ],
          };
        }
      );
    });

    it.each([
      [
        server,
        { transport: 'stdio', command: '/synthetic/plain' },
        servers[0]!,
        { ...servers[0]!, label: 'server-1' },
      ],
      [
        { transport: 'stdio', label: 'plain', command: '/synthetic/plain' },
        { ...server, label: undefined },
        { ...server, label: 'server-1' },
      ],
    ] as MCPConfig[][])(
      'preserves global default labels before filtering mixed transports %#',
      async (...mixedServers) => {
        const mixedBatch = batch().map((request) => ({
          ...request,
          input: { ...request.input, servers: mixedServers },
        }));
        const results = await collectClientBatch(
          COWORK_CLIENT,
          mixedBatch,
          stdioContext
        );
        expect(results.every((result) => !result.error)).toBe(true);
        expect(mocks.setup).toHaveBeenCalledOnce();
        expect(readinessCall().servers).toEqual(mixedServers);
        expect(mocks.readinessServer).toHaveBeenCalledWith(
          expect.anything(),
          expect.any(Object),
          expect.objectContaining({
            paths: { dataRoot: '/synthetic/session/stdio' },
          })
        );
      }
    );

    it('rejects an actual global default-label collision before setup', async () => {
      const mixedBatch = batch().map((request) => ({
        ...request,
        input: {
          ...request.input,
          servers: [
            { ...server, label: 'server-2' },
            { transport: 'stdio' as const, command: '/synthetic/plain' },
          ],
        },
      }));
      await expect(
        collectClientBatch(COWORK_CLIENT, mixedBatch, stdioContext)
      ).rejects.toMatchObject({
        code: 'mcp_server_invalid',
        plugin: 'server-2',
      });
      expect(mocks.setup).not.toHaveBeenCalled();
      expect(mocks.readiness).not.toHaveBeenCalled();
      expect(mocks.submit).not.toHaveBeenCalled();
    });

    it.each([{ inheritEnv: true }, { protocol: 'legacy' }, { probe: false }])(
      'rejects unsupported plain stdio declarations %j before setup',
      async (unsupported) => {
        const invalidBatch = batch().map((request) => ({
          ...request,
          input: {
            ...request.input,
            servers: [
              {
                transport: 'stdio' as const,
                command: '/synthetic/plain',
                ...unsupported,
              } as MCPConfig,
            ],
          },
        }));
        await expect(
          collectClientBatch(COWORK_CLIENT, invalidBatch, stdioContext)
        ).rejects.toMatchObject({ code: 'mcp_server_invalid' });
        expect(mocks.setup).not.toHaveBeenCalled();
        expect(mocks.readiness).not.toHaveBeenCalled();
        expect(mocks.submit).not.toHaveBeenCalled();
      }
    );

    it('uses session-owned paths for readiness before submitting any prompt', async () => {
      const results = await collectClientBatch(COWORK_CLIENT, batch(), {
        ...stdioContext,
        evalConfig: readOnlyContext.evalConfig,
      });
      expect(results.every((result) => !result.error)).toBe(true);
      expect(mocks.setup.mock.calls[0]![0]).not.toHaveProperty('stdioPaths');
      expect(readinessCall().servers).toEqual(servers);
      expect(mocks.readinessServer).toHaveBeenCalledWith(
        servers[0],
        expect.any(Object),
        { plugins: [], paths: { dataRoot: '/synthetic/session/stdio' } }
      );
      expect(mocks.order).toEqual([
        'prepare',
        'readiness',
        'submit',
        'hitl',
        'transcript',
        'submit',
        'hitl',
        'transcript',
        'dispose',
      ]);
    });

    it('sends no case, disposes the session and releases the desktop claim when a server is not ready', async () => {
      const reason =
        'MCP server not ready, so no trial was sent: server-1 listed 0 tools, fewer than its minTools (1). Checked 3 times.';
      mocks.readiness.mockResolvedValueOnce({
        ready: false,
        servers: [
          {
            label: 'server-1',
            status: 'failed',
            toolCount: 0,
            minTools: 1,
            elapsedMs: 1,
          },
        ],
        reason,
      });
      const results = await collectClientBatch(
        COWORK_CLIENT,
        batch(),
        stdioContext
      );
      expect(results).toHaveLength(2);
      for (const result of results)
        expect(result).toMatchObject({
          error: reason,
          ending: {
            kind: 'infrastructure',
            broke: 'setup',
            retryable: true,
            reason,
          },
        });
      expect(mocks.submit).not.toHaveBeenCalled();
      expect(mocks.snapshot).not.toHaveBeenCalled();
      expect(mocks.dispose).toHaveBeenCalledOnce();
      await collectClientBatch(COWORK_CLIENT, batch(), stdioContext);
      expect(mocks.submit).toHaveBeenCalledTimes(2);
      expect(mocks.dispose).toHaveBeenCalledTimes(2);
    });

    it('redacts a referenced stdio credential in submission failures', async () => {
      // Its retry fails the same way.
      mocks.submit
        .mockRejectedValueOnce(new Error('adapter rejected good-token'))
        .mockRejectedValueOnce(new Error('adapter rejected good-token'));
      const results = await collectClientBatch(
        COWORK_CLIENT,
        batch(),
        stdioContext
      );
      expect(results[0]!.error).toBe('adapter rejected [REDACTED]');
      // Cowork didn't take the prompt: the client app failed, and the reason
      // it records is as redacted as the error (ADR 0010).
      expect(results[0]!.ending).toEqual({
        kind: 'infrastructure',
        broke: 'client-app',
        retryable: true,
        reason: 'adapter rejected [REDACTED]',
      });
      // Before its retry, and before the next case.
      expect(mocks.reset).toHaveBeenCalledTimes(2);
      expect(results[1]!.error).toBeUndefined();
      expect(JSON.stringify(results)).not.toContain('good-token');
      expect(mocks.dispose).toHaveBeenCalledOnce();
    });

    it('ends a submission as Computer Use typed its stop (ADR 0010)', async () => {
      const deadline = () =>
        new ComputerUseDriverError(
          'Computer Use submit failed: deadline reached before completion; not retrying',
          undefined,
          { code: undefined, aborted: true }
        );
      // The second case's deadline recurs on its retry.
      mocks.submit
        .mockRejectedValueOnce(
          new ComputerUseDriverError(
            'Computer Use submit failed: stopped before completion; not retrying (permissions_required)',
            undefined,
            { code: 'permissions_required', aborted: false }
          )
        )
        .mockRejectedValueOnce(deadline())
        .mockRejectedValueOnce(deadline());
      const results = await collectClientBatch(
        COWORK_CLIENT,
        batch(),
        stdioContext
      );
      // A permission the desktop needs: a retry can't help.
      expect(results[0]!.ending).toMatchObject({
        kind: 'infrastructure',
        broke: 'setup',
        retryable: false,
      });
      expect(results[1]!.ending).toMatchObject({
        kind: 'infrastructure',
        broke: 'deadline',
        retryable: true,
      });
    });
  });
  it('skips GUI HITL for already completed native tasks without hiding actual failures', async () => {
    mocks.matches.mockResolvedValue([{ isComplete: true }]);
    const result = await collectClientBatch(
      COWORK_CLIENT,
      requests(),
      readOnlyContext
    );
    expect(mocks.hitl).not.toHaveBeenCalled();
    expect(result.every((r) => r.finalText === 'answer' && !r.error)).toBe(
      true
    );
    expect(mocks.transcript).toHaveBeenCalledTimes(2);
  });
  it('refuses HITL when native correlation is ambiguous', async () => {
    mocks.matches.mockResolvedValue([
      { isComplete: true },
      { isComplete: true },
    ]);
    const result = await collectClientBatch(COWORK_CLIENT, requests(), context);
    expect(mocks.hitl).not.toHaveBeenCalled();
    expect(result[0]!.error).toContain('Ambiguous');
  });
  it('records exhausted HITL inspection as a warning only when native completion succeeds', async () => {
    mocks.hitl.mockRejectedValue(
      new ComputerUseHitlBudgetError('inspection budget exhausted')
    );
    const result = await collectClientBatch(
      COWORK_CLIENT,
      requests(),
      readOnlyContext
    );
    expect(result[0]).toMatchObject({
      finalText: 'answer',
      telemetry: { hitlWarning: 'inspection budget exhausted' },
    });
    expect(result[0]!.error).toBeUndefined();
    mocks.transcript.mockRejectedValueOnce(
      new Error('native task never completed')
    );
    const missing = await collectClientBatch(
      COWORK_CLIENT,
      requests(),
      readOnlyContext
    );
    expect(missing[0]!.error).toBe('native task never completed');
  });
  it('on macOS, resets with Computer Use after a failed case, then runs the next', async () => {
    mocks.transcript.mockRejectedValueOnce(
      new Error('native transcript timeout')
    );
    const result = await collectClientBatch(COWORK_CLIENT, requests(), context);
    expect(result[0]!.error).toBe('native transcript timeout');
    expect(result[1]!.error).toBeUndefined();
    expect(mocks.reset).toHaveBeenCalledOnce();
    expect(mocks.reset.mock.calls[0]![0]).toMatchObject({
      deadlineAt: expect.any(Number),
    });
    // The reset runs between the failed case and the next submission.
    expect(mocks.order.filter((step) => step !== 'transcript')).toEqual([
      'setup',
      'submit',
      'reset',
      'submit',
      'dispose',
    ]);
  });

  it('on macOS, sends nothing more when the reset fails', async () => {
    mocks.transcript.mockRejectedValueOnce(
      new Error('native transcript timeout')
    );
    mocks.reset.mockRejectedValueOnce(
      new Error(
        'Computer Use reset failed: stopped before completion; not retrying'
      )
    );
    const result = await collectClientBatch(COWORK_CLIENT, requests(), context);
    expect(mocks.submit).toHaveBeenCalledOnce();
    expect(result[1]!.error).toContain('could not be reset');
  });

  it('on macOS, restarts Claude when the Computer Use reset fails, and goes on', async () => {
    const restart = vi.fn(async () => {
      mocks.order.push('restart');
    });
    mocks.setup.mockImplementationOnce(async () => {
      mocks.order.push('setup');
      return { dispose: mocks.dispose, restart };
    });
    mocks.transcript.mockRejectedValueOnce(
      new Error('native transcript timeout')
    );
    mocks.reset.mockRejectedValueOnce(
      new Error('Computer Use reset exceeded 8 actions')
    );
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const result = await collectClientBatch(COWORK_CLIENT, requests(), context);
    expect(restart).toHaveBeenCalledOnce();
    expect(mocks.submit).toHaveBeenCalledTimes(2);
    expect(result[0]!.error).toBe('native transcript timeout');
    expect(result[1]!.error).toBeUndefined();
  });

  it('on macOS, sends nothing more when the restart fails too', async () => {
    const restart = vi.fn(async () => {
      throw new Error('Claude Desktop did not quit; not restarting it.');
    });
    mocks.setup.mockImplementationOnce(async () => ({
      dispose: mocks.dispose,
      restart,
    }));
    mocks.transcript.mockRejectedValueOnce(
      new Error('native transcript timeout')
    );
    mocks.reset.mockRejectedValueOnce(
      new Error('Computer Use reset exceeded 8 actions')
    );
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const result = await collectClientBatch(COWORK_CLIENT, requests(), context);
    expect(mocks.submit).toHaveBeenCalledOnce();
    expect(result[1]!.error).toContain('could not be reset');
    expect(result[1]!.error).toContain('did not quit');
  });

  it('does not hide a HITL failure when native response collection succeeds', async () => {
    mocks.hitl.mockRejectedValueOnce(new Error('HITL timed out'));
    const result = await collectClientBatch(
      COWORK_CLIENT,
      requests(),
      readOnlyContext
    );
    expect(result[0]).toMatchObject({
      error: 'HITL timed out',
      finalText: 'answer',
      usage: { inputTokens: 10 },
    });
    expect(result[1]!.error).toBeUndefined();
  });
  it("keeps a finished task's answer when HITL failed without acting on the app", async () => {
    mocks.hitl.mockRejectedValueOnce(
      new CoworkHitlError(
        'Linux HITL failed for the bound native session: Bound native session is missing or ambiguous.',
        undefined,
        false
      )
    );
    const result = await collectClientBatch(
      COWORK_CLIENT,
      requests(),
      readOnlyContext
    );
    expect(result[0]!.error).toBeUndefined();
    expect(result[0]).toMatchObject({
      finalText: 'answer',
      telemetry: {
        hitlWarning:
          'Linux HITL failed for the bound native session: Bound native session is missing or ambiguous.',
      },
    });
  });
  it('fails a finished task when HITL may have acted before failing', async () => {
    mocks.hitl.mockRejectedValueOnce(
      new CoworkHitlError('Linux HITL failed: no receipt', undefined, true)
    );
    const result = await collectClientBatch(
      COWORK_CLIENT,
      requests(),
      readOnlyContext
    );
    expect(result[0]).toMatchObject({
      error: 'Linux HITL failed: no receipt',
      finalText: 'answer',
    });
  });
  // ADR 0010: who ran out the clock after MST's HITL check stopped.
  const hitlStops = [
    {
      stopped: 'on the planner provider',
      error: new ComputerUseDriverError('planner rate limited', undefined, {
        code: 'provider_rate_limit',
        aborted: false,
      }),
      broke: 'provider',
    },
    {
      stopped: 'untyped',
      error: new Error('HITL timed out'),
      broke: 'client-app',
    },
    {
      stopped: 'with its inspection budget spent',
      error: new ComputerUseHitlBudgetError('inspection budget exhausted'),
      broke: 'client-app',
    },
    {
      stopped: 'without touching the app',
      error: new CoworkHitlError(
        'Linux HITL failed: Bound native session is missing or ambiguous.',
        undefined,
        false
      ),
      broke: 'client-app',
    },
  ];
  const timeout = new NativeTranscriptError(
    'timeout',
    'Timed out waiting for Claude session local_1 to complete'
  );
  // The task's last poll before the deadline, then the timeout.
  function timesOut(toolCall: ClaudeTranscript['toolCalls'][number]) {
    mocks.transcript.mockImplementationOnce(
      async (options: {
        sessionPath: string;
        onPending?: (transcript: ClaudeTranscript) => Promise<void>;
      }) => {
        await options.onPending?.({
          candidate: { metadataPath: options.sessionPath },
          toolCalls: [toolCall],
          isComplete: false,
        } as ClaudeTranscript);
        throw timeout;
      }
    );
  }
  // Nothing could answer the approval the task waited on: the check's own
  // failure decides the ending, not the model.
  it.each(hitlStops)(
    'ends a timeout on an open tool call after HITL stopped ($stopped) as infrastructure',
    async ({ error, broke }) => {
      mocks.hitl.mockRejectedValueOnce(error);
      timesOut({ name: 'update', arguments: {} });
      // This attempt's ending is under test: no reset, so no retry.
      mocks.reset.mockRejectedValueOnce(new Error('cowork_not_ready'));
      const [result] = await collectClientBatch(
        COWORK_CLIENT,
        [requests()[0]!],
        readOnlyContext
      );
      expect(result!.error).toContain(
        `The HITL check had stopped: ${error.message}`
      );
      expect(result!.ending).toMatchObject({
        kind: 'infrastructure',
        broke,
        retryable: true,
      });
    }
  );
  // No tool call was waiting, so the model was only slow.
  it.each(hitlStops)(
    'keeps a timeout with no open tool call after HITL stopped ($stopped) a trial',
    async ({ error }) => {
      mocks.hitl.mockRejectedValueOnce(error);
      timesOut({ name: 'search', arguments: {}, output: 'results' });
      const [result] = await collectClientBatch(
        COWORK_CLIENT,
        [requests()[0]!],
        readOnlyContext
      );
      expect(result!.error).toBe(timeout.message);
      expect(result!.ending).toBeUndefined();
    }
  );
  it('retries a missing or ambiguous native binding once after a reset, never reading the unbound attempt', async () => {
    mocks.bind.mockRejectedValueOnce(
      new Error('Ambiguous exact prompt sessions')
    );
    const result = await collectClientBatch(COWORK_CLIENT, requests(), context);
    expect(mocks.submit.mock.calls.map((call) => call[0] as string)).toEqual([
      'query one',
      'query one',
      'query two',
    ]);
    expect(mocks.reset).toHaveBeenCalledOnce();
    expect(mocks.hitl).not.toHaveBeenCalled();
    // The retry's and the next case's transcripts; the unbound one is never read.
    expect(mocks.transcript).toHaveBeenCalledTimes(2);
    expect(result[0]!.error).toBeUndefined();
    expect(result[0]!.telemetry?.retriedAfter).toContain('Ambiguous');
    expect(result[1]!.error).toBeUndefined();
  });
  it.each(['binding', 'transcript'] as const)(
    'keeps and redacts the recorder cause when native %s fails',
    async (stage) => {
      mocks.setup.mockResolvedValueOnce({
        dispose: mocks.dispose,
        recordingError: () =>
          'claude.ai event polling HTTP 500 for test-secret-token and test-secret-key',
      });
      const error = new NativeTranscriptError(
        stage === 'binding' ? 'no_matching_session' : 'timeout',
        stage === 'binding'
          ? 'No matching Claude session found'
          : 'Timed out waiting for Claude session local_1 to complete'
      );
      // Its retry fails the same way.
      const failing = stage === 'binding' ? mocks.bind : mocks.transcript;
      failing.mockRejectedValueOnce(error).mockRejectedValueOnce(error);
      const [result] = await collectClientBatch(
        COWORK_CLIENT,
        [requests()[0]!],
        context
      );
      expect(result!.error).toContain(error.message);
      expect(result!.error).toContain(
        'Session recording failed: claude.ai event polling HTTP 500 for [REDACTED] and [REDACTED]'
      );
      expect(result!.ending).toMatchObject({
        kind: 'infrastructure',
        broke: 'client-app',
        reason: result!.error,
      });
      expect(JSON.stringify(result)).not.toContain('test-secret-token');
      expect(JSON.stringify(result)).not.toContain('test-secret-key');
      expect(mocks.submit).toHaveBeenCalledTimes(2);
    }
  );

  // How a case ended when its transcript couldn't be collected (ADR 0010).
  // A bound session still running at the deadline ran out of its own time:
  // a trial, as on every client. A session that went away is the app's.
  it.each([
    [
      new NativeTranscriptError(
        'timeout',
        'Timed out waiting for Claude session local_1 to complete'
      ),
      undefined,
    ],
    [
      new NativeTranscriptError(
        'no_matching_session',
        'No matching Claude session'
      ),
      { kind: 'infrastructure', broke: 'client-app', retryable: true },
    ],
    [new Error('Cowork model mismatch: requested a, observed b.'), undefined],
  ])('types a failed collection: %s', async (error, expected) => {
    // A retryable one recurs on its retry.
    mocks.transcript.mockRejectedValueOnce(error).mockRejectedValueOnce(error);
    const [result] = await collectClientBatch(
      COWORK_CLIENT,
      requests(),
      context
    );
    expect(result!.error).toBe(error.message);
    expect(result!.ending).toEqual(
      expected ? { ...expected, reason: error.message } : undefined
    );
  });

  it('preserves whitespace and Unicode and binds repeated identical prompts to different sessions', async () => {
    const scenario = '  café\n重复 query  ';
    const batch = requests().map((r) => ({
      ...r,
      input: { ...r.input, prompt: scenario },
    }));
    await collectClientBatch(COWORK_CLIENT, batch, context);
    expect(mocks.submit.mock.calls.map((call) => call[0] as string)).toEqual([
      scenario,
      scenario,
    ]);
    expect(
      mocks.transcript.mock.calls.map(
        (call) => (call[0] as { sessionPath: string }).sessionPath
      )
    ).toEqual(['/fixture/session-0', '/fixture/session-1']);
  });
  it('resets to a fresh task after a failed case and runs later cases independently', async () => {
    const reset = vi.fn().mockResolvedValue(undefined);
    const client = createCoworkClient({
      dataDirectory: () => '/prepared/session',
      prepare: mocks.setup,
      recover: vi.fn(),
      reset,
      submit: mocks.submit,
      handleHitl: mocks.hitl,
    });
    const batch = [...requests(), { ...requests()[0]!, caseId: 'three' }];
    mocks.submit
      .mockRejectedValueOnce(new Error('uncertain submit'))
      .mockRejectedValueOnce(new Error('uncertain submit'));
    mocks.transcript.mockRejectedValueOnce(
      new Error('native transcript timeout')
    );
    const result = await collectClientBatch(client, batch, context);
    // Case 1 fails at submit and again on its retry; case 2 at its
    // transcript, a trial's own failure, not retried. Each is reset first.
    expect(result.map((r) => r.error)).toEqual([
      'uncertain submit',
      'native transcript timeout',
      undefined,
    ]);
    expect(reset).toHaveBeenCalledTimes(3);
    expect(reset.mock.calls[0]![0]).not.toHaveProperty('maxActions');
    // Only the app's failure is resent, once.
    expect(mocks.submit.mock.calls.map((call) => call[0] as string)).toEqual(
      [batch[0]!, ...batch].map((r) => r.input.prompt)
    );
    expect(mocks.dispose).toHaveBeenCalledOnce();
  });
  it('keeps what the app showed when a case failed, before resetting, and nothing for cases that pass', async () => {
    const order: string[] = [];
    const reset = vi.fn(async () => {
      order.push('reset');
    });
    const diagnose = vi.fn(
      async (options: { dir: string; dataDir: string }) => {
        order.push('diagnose');
        await fs.writeFile(
          path.join(options.dir, 'accessibility.txt'),
          'button: Stop\n'
        );
      }
    );
    const client = createCoworkClient({
      dataDirectory: () => '/prepared/session',
      prepare: mocks.setup,
      recover: vi.fn(),
      reset,
      diagnose,
      submit: mocks.submit,
      handleHitl: mocks.hitl,
    });
    mocks.submit
      .mockRejectedValueOnce(new Error('uncertain submit'))
      .mockRejectedValueOnce(new Error('uncertain submit'));
    const result = await collectClientBatch(client, requests(), context);
    expect(result.map((r) => r.error)).toEqual(['uncertain submit', undefined]);
    // The failed case: its retry's diagnosis, taken before the reset, is its
    // artifacts. The retried attempt is reset without one.
    expect(order).toEqual(['reset', 'diagnose', 'reset']);
    expect(diagnose.mock.calls[0]![0].dataDir).toBe('/prepared/session');
    expect(result[0]!.artifacts).toMatchObject({
      include: ['**'],
      temporary: true,
    });
    expect(
      await fs.readFile(
        path.join(result[0]!.artifacts!.dir, 'accessibility.txt'),
        'utf8'
      )
    ).toBe('button: Stop\n');
    // The case that passed keeps its session, not a diagnosis.
    expect(diagnose).toHaveBeenCalledOnce();
    expect(result[1]!.artifacts?.dir).not.toBe(result[0]!.artifacts!.dir);
    await fs.rm(result[0]!.artifacts!.dir, { recursive: true });
  });

  it('records a failed case without a diagnosis when the diagnosis fails', async () => {
    const client = createCoworkClient({
      dataDirectory: () => '/prepared/session',
      prepare: mocks.setup,
      recover: vi.fn(),
      reset: vi.fn().mockResolvedValue(undefined),
      diagnose: vi.fn().mockRejectedValue(new Error('no display')),
      submit: mocks.submit,
      handleHitl: mocks.hitl,
    });
    mocks.submit
      .mockRejectedValueOnce(new Error('uncertain submit'))
      .mockRejectedValueOnce(new Error('uncertain submit'));
    const result = await collectClientBatch(client, requests(), context);
    expect(result[0]).toMatchObject({ error: 'uncertain submit' });
    expect(result[0]).not.toHaveProperty('artifacts');
  });

  it('keeps what the task did by its deadline as a failed case, not an empty one', async () => {
    const startedAt = '2026-11-05T15:00:00.000Z';
    const lastEventAt = new Date(Date.now() - 90_000).toISOString();
    const modelCalls = [{ id: 'partial-request', model: 'native-model' }];
    const partial = (sessionPath: string) =>
      ({
        candidate: {
          id: 'local_partial',
          metadataPath: sessionPath,
          sessionDir: '/fixture/local_partial',
        },
        finalAnswer: 'answer so far',
        toolCalls: [
          { name: 'search', arguments: { query: 'test' }, output: 'found' },
        ],
        usage: { inputTokens: 10, outputTokens: 4 },
        modelCalls,
        isComplete: false,
        startedAt,
        lastEventAt,
        telemetry: {
          resultCount: 0,
          observationSource: 'claude-native-audit-and-transcript',
          toolCallCount: 1,
          models: ['native-model'],
        },
      }) as unknown as ClaudeTranscript;
    mocks.matches.mockImplementation(
      async (options: { sessionPath?: string }) => [
        partial(options.sessionPath ?? ''),
      ]
    );
    // The watcher runs until the deadline, as on Linux.
    mocks.hitl.mockImplementation(async ({ deadlineAt }) => {
      await new Promise((r) =>
        setTimeout(r, Math.max(0, deadlineAt - Date.now()) + 5)
      );
      return { status: 'hitl_checked', action_count: 0 };
    });
    const [request] = requests();
    const [result] = await collectClientBatch(
      COWORK_CLIENT,
      [{ ...request!, config: { ...clientConfig, timeout: 50 } }],
      readOnlyContext
    );
    expect(mocks.transcript).not.toHaveBeenCalled();
    expect(result!.error).toMatch(
      /^Native Claude transcript deadline exceeded\. No resubmission attempted\. It had been waiting on the model's response for 1m 3\ds\.$/
    );
    // The client ran out of its own time: a trial (ADR 0010).
    expect(isInfrastructure(result!)).toBe(false);
    expect(result!.finalText).toBe('answer so far');
    expect(result!.events).toEqual([
      {
        kind: 'tool_call',
        source: 'mcp',
        server: 'primary',
        name: 'search',
        arguments: { query: 'test' },
        output: 'found',
      },
    ]);
    expect(result).toMatchObject({
      usage: { inputTokens: 10, outputTokens: 4 },
      modelCalls,
      startedAt,
      completedAt: lastEventAt,
    });
    expect(result).not.toHaveProperty('llmDurationMs');
    expect(result!.artifacts?.dir).toBe('/fixture/local_partial');
    expect(result!.telemetry).toMatchObject({
      nativeSessionId: 'local_partial',
      deadlineExceeded: true,
      deadlineWait: { on: 'model', idleMs: expect.any(Number) },
      toolCallCount: 1,
    });
  });
  it('fails a task whose prompt Claude kept only the beginning of, as an infrastructure failure', async () => {
    const client = createCoworkClient({
      dataDirectory: () => '/prepared/session',
      prepare: mocks.setup,
      recover: vi.fn(),
      submit: mocks.submit,
      handleHitl: mocks.hitl,
    });
    const original = mocks.transcript.getMockImplementation()!;
    mocks.transcript.mockImplementationOnce(
      async (options: { sessionPath: string }) => ({
        ...((await original(options)) as ClaudeTranscript),
        // A deep link's 14,336 characters of a 23,661-character prompt.
        binding: {
          kind: 'only-new-session',
          promptDifference: {
            storedChars: 14336,
            promptChars: 23661,
            firstDifferenceAt: 14336,
          },
        },
      })
    );
    const result = await collectClientBatch(client, requests(), context);
    expect(result[0]!.error).toBe(
      "Claude kept 14336 of the prompt's 23661 characters: the model got only its beginning. No resubmission attempted."
    );
    expect(result[0]!.diagnostics?.failureKind).toBe('input');
    // As the runner records it: the client's diagnostics with the error.
    // A retry gets the same part of the prompt: it needs a fix to the case.
    expect(endingOf(result[0]!)).toMatchObject({
      kind: 'infrastructure',
      broke: 'setup',
      retryable: false,
    });
    // Kept with its evidence.
    expect(result[0]!.finalText).toBe('answer');
  });

  it('tells a truncated prompt from one Claude changed otherwise', () => {
    const binding = (
      storedChars: number,
      promptChars: number,
      firstDifferenceAt: number
    ) => ({
      binding: {
        kind: 'only-new-session' as const,
        promptDifference: { storedChars, promptChars, firstDifferenceAt },
      },
    });
    expect(truncatedPrompt(binding(14336, 23661, 14336))).toEqual({
      storedChars: 14336,
      promptChars: 23661,
    });
    // Surrounding quotes dropped: different from the start.
    expect(truncatedPrompt(binding(538, 540, 0))).toBeUndefined();
    expect(
      truncatedPrompt({ binding: { kind: 'exact-initial-prompt' } })
    ).toBeUndefined();
  });

  it("records a task that found Cowork's VM down as an infrastructure failure, then resets", async () => {
    const reset = vi.fn().mockResolvedValue(undefined);
    const client = createCoworkClient({
      dataDirectory: () => '/prepared/session',
      prepare: mocks.setup,
      recover: vi.fn(),
      reset,
      submit: mocks.submit,
      handleHitl: mocks.hitl,
    });
    const original = mocks.transcript.getMockImplementation()!;
    // Its retry finds the workspace down too.
    const workspaceDown = async (options: { sessionPath: string }) => {
      const transcript = (await original(options)) as ClaudeTranscript;
      return {
        ...transcript,
        toolCalls: [
          ...transcript.toolCalls,
          // Cowork's own sandbox shell, while its VM's startup had failed.
          {
            name: 'bash',
            rawName: 'mcp__workspace__bash',
            source: 'mcp',
            server: 'workspace',
            arguments: { command: 'ls' },
            output:
              'Workspace unavailable. The isolated Linux environment failed to start (request req-2 (installSdk) timed out after 30s). You can still use file tools directly.',
            isError: true,
          },
        ],
      } as ClaudeTranscript;
    };
    mocks.transcript
      .mockImplementationOnce(workspaceDown)
      .mockImplementationOnce(workspaceDown);
    const result = await collectClientBatch(client, requests(), context);
    expect(result[0]!.error).toBe(
      "Cowork's workspace was unavailable: request req-2 (installSdk) timed out after 30s"
    );
    expect(result[0]!.diagnostics?.failureKind).toBe('startup');
    expect(endingOf(result[0]!)).toMatchObject({
      kind: 'infrastructure',
      broke: 'workspace',
      retryable: true,
    });
    // The evidence stays: the answer and every call, the failed one included.
    expect(result[0]!.finalText).toBe('answer');
    expect(result[0]!.events.map((event) => event.name)).toEqual([
      'search',
      'bash',
    ]);
    // A fresh task before the next case, which is unaffected.
    // Before its retry and before the next case.
    expect(reset).toHaveBeenCalledTimes(2);
    expect(result[1]!.error).toBeUndefined();
    expect(result[1]!.diagnostics?.failureKind).toBeUndefined();
  });
  it('sends nothing more when the app cannot be reset after a failed case', async () => {
    const reset = vi.fn().mockRejectedValue(new Error('cowork_not_ready'));
    const client = createCoworkClient({
      dataDirectory: () => '/prepared/session',
      prepare: mocks.setup,
      recover: vi.fn(),
      reset,
      submit: mocks.submit,
      handleHitl: mocks.hitl,
    });
    mocks.submit.mockRejectedValueOnce(new Error('uncertain submit'));
    const result = await collectClientBatch(client, requests(), context);
    expect(mocks.submit).toHaveBeenCalledTimes(1);
    expect(result[1]!.error).toContain('could not be reset');
    expect(result[1]!.error).toContain('cowork_not_ready');
    expect(mocks.dispose).toHaveBeenCalledOnce();
  });
  it('retries an ambiguous submit once after a reset, then runs the next case', async () => {
    mocks.submit.mockRejectedValueOnce(new Error('uncertain test-secret-key'));
    const result = await collectClientBatch(COWORK_CLIENT, requests(), context);
    expect(mocks.submit.mock.calls.map((call) => call[0] as string)).toEqual([
      'query one',
      'query one',
      'query two',
    ]);
    expect(mocks.reset).toHaveBeenCalledOnce();
    expect(result[0]!.error).toBeUndefined();
    expect(result[0]!.telemetry?.retriedAfter).toBe('uncertain [REDACTED]');
    expect(JSON.stringify(result)).not.toContain('test-secret-key');
    expect(result[1]!.error).toBeUndefined();
    expect(mocks.dispose).toHaveBeenCalledOnce();
  });
  it('never retries an ambiguous submit and, without a reset, cancels later submissions', async () => {
    const client = createCoworkClient({
      dataDirectory: () => '/prepared/session',
      prepare: mocks.setup,
      recover: vi.fn(),
      submit: mocks.submit,
      handleHitl: mocks.hitl,
    });
    mocks.submit.mockRejectedValueOnce(new Error('uncertain test-secret-key'));
    const result = await collectClientBatch(client, requests(), context);
    expect(mocks.submit).toHaveBeenCalledTimes(1);
    expect(mocks.hitl).not.toHaveBeenCalled();
    expect(result[0]!.error).toContain('[REDACTED]');
    expect(result[1]!.error).toContain('Not submitted');
    expect(mocks.dispose).toHaveBeenCalledOnce();
  });
  it('disposes the session when workspace setup fails after MCP preflight', async () => {
    mocks.submit
      .mockRejectedValueOnce(new Error('Not enough disk space'))
      .mockRejectedValueOnce(new Error('Not enough disk space'));
    const result = await collectClientBatch(
      COWORK_CLIENT,
      requests().slice(0, 1),
      context
    );
    expect(mocks.readiness).toHaveBeenCalledOnce();
    expect(result[0]!.error).toBe('Not enough disk space');
    expect(mocks.submit).toHaveBeenCalledTimes(2);
    expect(mocks.hitl).not.toHaveBeenCalled();
    expect(mocks.transcript).not.toHaveBeenCalled();
    expect(mocks.dispose).toHaveBeenCalledOnce();
  });
  it('restores on native transcript errors and retains per-case failure', async () => {
    mocks.transcript.mockRejectedValueOnce(
      new Error('native transcript timeout')
    );
    const result = await collectClientBatch(COWORK_CLIENT, requests(), context);
    expect(result[0]!.error).toBe('native transcript timeout');
    expect(result[1]!.finalText).toBe('answer');
    expect(mocks.dispose).toHaveBeenCalledOnce();
  });
  it('fails every case and keeps the desktop lock when restoration fails', async () => {
    mocks.dispose.mockRejectedValueOnce(new Error('restore failed'));
    const results = await collectClientBatch(
      COWORK_CLIENT,
      requests(),
      context
    );
    expect(results).toHaveLength(2);
    for (const result of results) {
      expect(result.error).toContain(
        'Cowork batch cleanup failed; desktop lock retained for inspection: restore failed'
      );
      expect(result.telemetry?.batchFailure).toMatchObject({
        kind: 'cleanup_failed',
      });
    }
    // The desktop may be in an unknown state, so the next run is refused
    // until the lock is inspected and removed.
    await expect(
      collectClientBatch(COWORK_CLIENT, requests(), context)
    ).rejects.toThrow('Cowork desktop is locked by another run');
    const leases = path.join(lockHome.value, '.mcp-server-tester');
    expect(await fs.readdir(leases)).toEqual(['cowork-desktop-macos.lock']);
    await fs.rm(path.join(leases, 'cowork-desktop-macos.lock'));
    await expect(
      collectClientBatch(COWORK_CLIENT, requests(), context)
    ).resolves.toHaveLength(2);
  });
  it('is checked once per batch, after prepare and before the first case, not also before the batch', async () => {
    const actual = await vi.importActual<typeof ReadinessCheck>(
      './readinessCheck.js'
    );
    const { coworkReadinessServer } = await vi.importActual<
      typeof ReadinessServer
    >('./cowork/readinessServer.js');
    mocks.readinessServer.mockImplementation(coworkReadinessServer);
    mocks.readiness.mockImplementation(
      async (servers: MCPConfig[], options: ReadinessCheckOptions) => {
        mocks.order.push('readiness');
        return actual.checkServersReady(servers, options);
      }
    );
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-cowork-ready-'));
    dirs.push(dir);
    const log = path.join(dir, 'probes.log');
    const docs = {
      ...readyStdioServer({ READINESS_LOG: log, READINESS_TOOLS: 'search' }),
      label: 'docs',
    };
    const queues = await prepareClientBatch(
      COWORK_CLIENT,
      [
        { id: 'first', input: 'one' },
        { id: 'second', input: 'two' },
      ],
      clientConfig,
      [docs],
      { ...context, env: { ...context.env, MST_MCP_READINESS_RETRY_S: '' } }
    );
    expect(queues?.get('first')?.[0]?.error).toBeUndefined();
    expect(mocks.order.slice(0, 3)).toEqual(['setup', 'readiness', 'submit']);
    expect(mocks.readiness).toHaveBeenCalledOnce();
    // One probe: the dispatch left this batch's check to Cowork's batch.
    const probes = (await fs.readFile(log, 'utf8'))
      .split('\n')
      .filter((line) => line === 'initialize');
    expect(probes).toHaveLength(1);
  });
  it('expands trials once and rejects duplicate IDs before UI', async () => {
    const cases = [
      { id: 'first', input: 'one', trials: 2 },
      { id: 'second', input: 'two' },
    ];
    const queues = await prepareClientBatch(
      COWORK_CLIENT,
      cases,
      clientConfig,
      [server],
      context
    );
    expect(queues?.get('first')).toHaveLength(2);
    expect(mocks.submit).toHaveBeenCalledTimes(3);
    await expect(
      prepareClientBatch(
        COWORK_CLIENT,
        [cases[0]!, cases[0]!],
        clientConfig,
        [server],
        context
      )
    ).rejects.toThrow('unique');
    expect(mocks.submit).toHaveBeenCalledTimes(3);
  });
  it('runs the actual V2 batch evaluator and persists native metrics and failures', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cowork-v2-'));
    dirs.push(dir);
    await fs.writeFile(
      path.join(dir, 'cases.json'),
      JSON.stringify({
        name: 'cases',
        cases: [
          {
            id: 'one',
            input: 'one',
            assertions: { toolCallCount: { min: 1 } },
          },
          {
            id: 'two',
            input: 'two',
            assertions: { toolCallCount: { min: 2 } },
          },
          { id: 'excluded', input: 'excluded' },
        ],
      })
    );
    const configPath = path.join(dir, 'eval.json');
    // A file keys its servers by label.
    const { label, ...fileServer } = server;
    await fs.writeFile(
      configPath,
      JSON.stringify({
        ...context.evalConfig,
        servers: { [label]: fileServer },
        maxCases: 2,
        datasets: [{ type: 'file', path: './cases.json' }],
      })
    );
    const secretsFile = path.join(dir, 'test-env.json');
    await fs.writeFile(secretsFile, JSON.stringify(context.env));
    const batch = await runEvalBatch({
      configPaths: [configPath],
      rootDir: dir,
      secretsFile,
      outputRoot: path.join(dir, 'out'),
    });
    expect(batch.items[0]!.error).toBeUndefined();
    const summary = batch.items[0]!.result!.summary;
    expect(summary.results).toHaveLength(2);
    expect(summary.results.map((r) => r.pass)).toEqual([true, false]);
    expect(mocks.submit).toHaveBeenCalledTimes(2);
    expect(summary.telemetry?.totalClientUsage).toMatchObject({
      inputTokens: 20,
      outputTokens: 8,
      totalCostUsd: 0.02,
    });
    const persisted = await fs.readFile(
      path.join(batch.items[0]!.result!.outputDir, 'results.json'),
      'utf8'
    );
    expect(persisted).toContain('claude-native');
    expect(persisted).not.toContain('test-secret');
  });
  it('rejects unsupported authentication instead of casting it to managed HTTP', () => {
    expect(() =>
      toCoworkServers([{ transport: 'stdio', command: 'no' }])
    ).toThrow('HTTP');
    expect(
      toCoworkServers([
        { transport: 'http', serverUrl: 'https://example.com/mcp' },
      ])[0]!.label
    ).toBe('server-1');
  });
});

describe("Cowork's workspace unavailable", () => {
  const down = (output: string, rawName = 'mcp__workspace__bash') => ({
    name: 'bash',
    rawName,
    source: 'builtin' as const,
    arguments: {},
    output,
    isError: true,
  });
  it("says why, from the sandbox shell's failure", () => {
    expect(
      coworkWorkspaceUnavailable([
        { name: 'search', source: 'mcp', arguments: {}, output: 'found' },
        down(
          'Workspace unavailable. The isolated Linux environment failed to start (VM connection timeout after 60 seconds). '
        ),
      ])
    ).toBe('VM connection timeout after 60 seconds');
    // Another wording keeps its first line.
    expect(
      coworkWorkspaceUnavailable([
        down('Workspace unavailable.\nTry again later.'),
      ])
    ).toBe('Workspace unavailable.');
  });
  it('ignores failures that are the task’s own', () => {
    expect(
      coworkWorkspaceUnavailable([
        // A command that failed in a running sandbox.
        down('ls: cannot access missing: No such file or directory'),
        // The same words from a server under test.
        down('Workspace unavailable.', 'mcp__docs__search'),
        { ...down('Workspace unavailable.'), isError: false },
      ])
    ).toBeUndefined();
  });
});

describe('Linux first-party Cowork platform dispatch', () => {
  const accountServer: MCPConfig = {
    transport: 'http',
    label: 'primary',
    serverUrl: 'https://example.com/mcp',
  };
  function batch(model = 'native-model'): ClientBatchRequest[] {
    return [
      {
        caseId: 'linux-account',
        trial: 0,
        config: { ...clientConfig, mode: 'first-party', model },
        input: {
          prompt: '  exact unchanged prompt 中文  ',
          servers: [accountServer],
        },
      },
    ];
  }
  beforeEach(() => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    // The cloud wrapper is independently tested. This seam pins which Linux
    // desktop it receives and what the real adapter forwards to that base.
    vi.doMock('./cowork/claudeAi.js', () => ({
      coworkClaudeAi(base: CoworkPlatform, policy: unknown) {
        cloudWrapper.wrap(base, policy);
        return base;
      },
    }));
  });
  afterEach(() => {
    vi.doUnmock('./cowork/claudeAi.js');
  });

  it('wraps the separate attach base, preserving model, connectors, writes and server labels', async () => {
    const connectors = {
      default: 'block',
      failOnApproval: true,
      catalogDrift: 'fail',
      servers: {},
    };
    const work = batch();
    work[0]!.config.connectors = connectors;
    const result = await collectClientBatch(COWORK_CLIENT, work, {
      ...context,
      evalConfig: { ...context.evalConfig, writes: { primary: 'live' } },
    });
    expect(result[0]?.error).toContain('submission boundary reached');
    expect(cloudWrapper.wrap).toHaveBeenCalledWith(linuxAccountPlatform, {
      servers: [accountServer],
      connectors,
      writes: { primary: 'live' },
    });
    expect(linuxAccountPlatform.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'native-model' })
    );
    expect(linuxAccountPlatform.submit).toHaveBeenCalledWith(
      '  exact unchanged prompt 中文  ',
      expect.objectContaining({ targetModel: 'native-model', model: undefined })
    );
    expect(linuxPlatform.prepare).not.toHaveBeenCalled();
    expect(linuxPlatform.submit).not.toHaveBeenCalled();
    expect(mocks.setup).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it('fails missing account preflight before submission or raw readiness probes', async () => {
    linuxAccountPlatform.prepare.mockRejectedValueOnce(
      new Error('plugin-staged account runtime missing')
    );
    await expect(
      COWORK_CLIENT.open!(
        {
          config: batch()[0]!.config,
          input: { servers: [accountServer] },
        },
        context
      )
    ).rejects.toThrow('plugin-staged account runtime missing');
    expect(linuxAccountPlatform.submit).not.toHaveBeenCalled();
    expect(linuxPlatform.prepare).not.toHaveBeenCalled();
    expect(mocks.readiness).not.toHaveBeenCalled();
  });

  it('still checks the exact model in completed native evidence on Linux', async () => {
    linuxAccountPlatform.submit.mockResolvedValueOnce({
      status: 'submitted',
      action_count: 1,
    });
    const result = await collectClientBatch(
      COWORK_CLIENT,
      batch('different-model'),
      context
    );
    expect(result[0]?.error).toContain(
      'Cowork model mismatch: requested different-model, observed native-model'
    );
    expect(linuxAccountPlatform.submit).toHaveBeenCalledOnce();
  });

  it.each([
    [{ computerUseModel: 'planner' }, 'computerUseModel is the planner'],
    [{ appVersion: '1.2.3' }, 'unsupported'],
  ] as const)(
    'retains Linux option rejection for %j',
    async (options, reason) => {
      const work = batch();
      work[0]!.config = { ...work[0]!.config, ...options };
      await expect(
        collectClientBatch(COWORK_CLIENT, work, context)
      ).rejects.toThrow(reason);
      expect(linuxAccountPlatform.prepare).not.toHaveBeenCalled();
      expect(linuxPlatform.prepare).not.toHaveBeenCalled();
      expect(cloudWrapper.wrap).not.toHaveBeenCalled();
    }
  );

  it.each(['simulateWrites', 'tools'] as const)(
    'retains first-party %s rejection before preflight',
    async (option) => {
      const invalidContext = {
        ...context,
        evalConfig: {
          ...context.evalConfig,
          [option]: option === 'simulateWrites' ? true : {},
        },
      };
      await expect(
        collectClientBatch(COWORK_CLIENT, batch(), invalidContext)
      ).rejects.toThrow('cannot use simulated writes or tool-metadata proxies');
      expect(cloudWrapper.wrap).not.toHaveBeenCalled();
      expect(linuxAccountPlatform.prepare).not.toHaveBeenCalled();
    }
  );

  it('leaves third-party Linux on managed prepare with no first-party model-picker payload', async () => {
    const work = batch();
    work[0]!.config.mode = 'third-party';
    const result = await collectClientBatch(COWORK_CLIENT, work, context);
    expect(result[0]?.error).toBeUndefined();
    expect(linuxPlatform.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'native-model' })
    );
    expect(linuxPlatform.submit).toHaveBeenCalledWith(
      expect.any(String),
      expect.not.objectContaining({ targetModel: expect.anything() })
    );
    expect(linuxAccountPlatform.prepare).not.toHaveBeenCalled();
    expect(cloudWrapper.wrap).not.toHaveBeenCalled();
  });

  it('retains first-party transport/auth restrictions before any platform action', async () => {
    const work = batch();
    work[0]!.input.servers = [server];
    await expect(
      collectClientBatch(COWORK_CLIENT, work, context)
    ).rejects.toThrow('cannot apply auth');
    expect(cloudWrapper.wrap).not.toHaveBeenCalled();
    expect(linuxAccountPlatform.prepare).not.toHaveBeenCalled();
  });
});

describe('first-party Cowork through client sessions', () => {
  beforeEach(() => {
    // These sessions exercise the real adapter, policy transaction, native
    // mirror, parser and readiness loop. Only OS and DevTools I/O are faked.
    vi.resetModules();
    vi.doUnmock('./cowork/sessions.js');
    vi.doUnmock('./readinessCheck.js');
    vi.doUnmock('./cowork/readinessServer.js');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock('node:child_process');
    vi.resetModules();
  });

  function accountBoundary(
    options: {
      unexpectedTool?: boolean;
      pendingWrite?: 'initial' | 'late';
      submitFailure?: boolean;
      storedPrompt?: string;
      patchFailure?: boolean;
      unrelatedFailure?: 'http' | 'cap';
    } = {}
  ) {
    const commands: Array<{ file: string; args: string[] }> = [];
    vi.doMock('node:child_process', async (original) => ({
      ...(await original<typeof ChildProcessModule>()),
      execFile: Object.assign(vi.fn(), {
        [promisify.custom]: async (file: string, args: string[]) => {
          commands.push({ file, args });
          if (file === '/usr/bin/plutil')
            return { stdout: '1.2.3\n', stderr: '' };
          if (file === '/usr/bin/open') return { stdout: '', stderr: '' };
          throw new Error(`Unexpected OS command: ${file}`);
        },
      }),
    }));
    const nativeName = 'Acme__Search';
    const readName = `mcp__${nativeName}__search__documents`;
    const writeName = `mcp__${nativeName}__update`;
    const permissions: Record<string, boolean> = {
      'account-server:read:enabled': false,
      'account-server:read:approved': false,
      'account-server:write:enabled': false,
      'account-server:write:approved': false,
    };
    const originalPermissions = { ...permissions };
    let recordingFailure: 'list' | 'events' | 'chrome' | undefined;
    const patches: Array<Record<string, unknown>> = [];
    const state = () => ({
      accountId: 'account',
      organizationId: 'org',
      permissions,
    });
    let submittedAt: string | undefined;
    let submissions = 0;
    let resets = 0;
    let events: Array<{
      source?: string;
      created_at?: string;
      payload: Record<string, unknown>;
    }> = [];
    let completedEvents: typeof events = [];
    function pendingWriteEvents(): typeof events {
      return [
        ...completedEvents.slice(0, 2),
        {
          payload: {
            type: 'assistant',
            timestamp: submittedAt,
            message: {
              id: 'msg-write',
              model: 'native-model',
              content: [
                {
                  type: 'tool_use',
                  name: writeName,
                  id: 'write',
                  input: { value: 'approved' },
                },
              ],
            },
          },
        },
      ];
    }
    const actions: string[] = [];
    const unrelated = {
      id: 'cse_unrelated',
      created_at: new Date(Date.now() - 60_000).toISOString(),
      last_event_at: new Date(Date.now() - 1_000).toISOString(),
    };
    function reply(argument: Record<string, unknown>) {
      const action = String(argument.action);
      actions.push(action);
      switch (action) {
        case 'list':
          if (recordingFailure === 'list') return { status: 401 };
          return {
            status: 200,
            sessions: [
              ...(options.unrelatedFailure ? [unrelated] : []),
              ...(submittedAt
                ? [
                    {
                      id: 'cse_test',
                      created_at: submittedAt,
                      last_event_at: submittedAt,
                    },
                  ]
                : []),
            ],
          };
        case 'events':
          if (argument.sessionId === 'cse_unrelated')
            return {
              status: options.unrelatedFailure === 'cap' ? 'truncated' : 500,
            };
          expect(argument.sessionId).toBe('cse_test');
          return { status: recordingFailure === 'events' ? 500 : 200, events };
        case 'permissions':
          return { status: 200, state: state() };
        case 'connectors':
          return {
            status: 200,
            state: {
              ...state(),
              servers: [
                {
                  id: 'account-server',
                  name: 'Acme  Search',
                  nativeName,
                  url: 'https://example.com/mcp',
                  connectionState: 'connected',
                  tools: [
                    {
                      name: 'search__documents',
                      enabledKey: 'account-server:read:enabled',
                      approvalKey: 'account-server:read:approved',
                      readOnly: true,
                    },
                    {
                      name: 'update',
                      enabledKey: 'account-server:write:enabled',
                      approvalKey: 'account-server:write:approved',
                      readOnly: false,
                    },
                  ],
                },
              ],
            },
          };
        case 'patch-permissions': {
          patches.push(argument);
          for (const [key, value] of Object.entries(
            argument.patch as Record<string, boolean | null>
          )) {
            if (value === null) delete permissions[key];
            else permissions[key] = value;
          }
          return { status: options.patchFailure ? 500 : 200 };
        }
        default:
          throw new Error(`Unexpected DevTools action: ${action}`);
      }
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        // Any direct readiness probe or vendor transport is a test failure.
        expect(url).toBe('http://127.0.0.1:9222/json/list');
        if (recordingFailure === 'chrome') throw new Error('Chrome closed');
        return new Response(
          JSON.stringify([
            {
              type: 'page',
              url: 'https://claude.ai/',
              webSocketDebuggerUrl: 'ws://127.0.0.1:9222/fake',
            },
          ])
        );
      })
    );
    vi.stubGlobal(
      'WebSocket',
      class extends EventTarget {
        constructor(url: string) {
          super();
          expect(url).toBe('ws://127.0.0.1:9222/fake');
          queueMicrotask(() => this.dispatchEvent(new Event('open')));
        }
        send(data: string) {
          const request = JSON.parse(data) as {
            params: { expression: string };
          };
          const expression = request.params.expression;
          const argument = JSON.parse(
            expression.slice(expression.lastIndexOf(')(') + 2, -1)
          ) as Record<string, unknown>;
          const value = reply(argument);
          queueMicrotask(() =>
            this.dispatchEvent(
              Object.assign(new Event('message'), {
                data: JSON.stringify({ id: 1, result: { result: { value } } }),
              })
            )
          );
        }
        close() {}
      }
    );
    const prepare = vi.fn(async () => {
      throw new Error(
        'First-party must not install a developer profile or servers.'
      );
    });
    let approvalInspections = 0;
    const hitl = vi.fn(
      async (_options: Parameters<CoworkPlatform['handleHitl']>[0]) => {
        if (options.pendingWrite) {
          approvalInspections++;
          events =
            options.pendingWrite === 'late' && approvalInspections === 1
              ? pendingWriteEvents()
              : [
                  ...pendingWriteEvents(),
                  {
                    payload: {
                      type: 'user',
                      timestamp: submittedAt,
                      message: {
                        content: [
                          {
                            type: 'tool_result',
                            tool_use_id: 'write',
                            content: 'updated',
                            is_error: false,
                          },
                        ],
                      },
                    },
                  },
                  ...completedEvents.slice(2),
                ];
        }
        return { status: 'hitl_checked' as const, action_count: 1 };
      }
    );
    const desktop: CoworkPlatform = {
      dataDirectory: () => '/unused/developer-profile',
      prepare,
      async recover() {},
      async reset() {
        resets++;
      },
      async submit(prompt) {
        submissions++;
        submittedAt = new Date().toISOString();
        events = [
          {
            source: 'client',
            created_at: submittedAt,
            payload: {
              type: 'user',
              message: {
                role: 'user',
                content: options.storedPrompt ?? prompt,
              },
            },
          },
          {
            payload: {
              type: 'system',
              subtype: 'init',
              tools: [
                'ToolSearch',
                readName,
                ...(permissions['account-server:write:enabled'] ||
                options.unexpectedTool
                  ? [writeName]
                  : []),
              ],
            },
          },
          {
            payload: {
              type: 'assistant',
              timestamp: submittedAt,
              message: {
                id: 'msg-first-party',
                model: 'native-model',
                content: [
                  {
                    type: 'tool_use',
                    name: 'ToolSearch',
                    id: 'catalog',
                    input: { query: 'report' },
                  },
                  {
                    type: 'tool_use',
                    name: readName,
                    id: 'read',
                    input: { query: 'report' },
                  },
                  {
                    type: 'tool_use',
                    name: 'Bash',
                    id: 'shell',
                    input: { command: 'pwd' },
                  },
                  { type: 'text', text: 'account answer' },
                ],
              },
            },
          },
          {
            payload: {
              type: 'user',
              timestamp: submittedAt,
              message: {
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: 'catalog',
                    content: [{ type: 'tool_reference', tool_name: readName }],
                  },
                  {
                    type: 'tool_result',
                    tool_use_id: 'read',
                    content: 'found',
                    is_error: false,
                  },
                  {
                    type: 'tool_result',
                    tool_use_id: 'shell',
                    content: '/workspace',
                  },
                ],
              },
            },
          },
          {
            payload: {
              type: 'result',
              timestamp: submittedAt,
              subtype: 'success',
              result: 'account answer',
              is_error: false,
              usage: { input_tokens: 10, output_tokens: 4 },
              total_cost_usd: 0.01,
              duration_ms: 200,
              duration_api_ms: 150,
            },
          },
        ];
        completedEvents = events;
        if (options.pendingWrite)
          events =
            options.pendingWrite === 'initial'
              ? pendingWriteEvents()
              : completedEvents.slice(0, 2);
        if (options.submitFailure)
          throw new Error(
            'Submission permission rejected after possible dispatch'
          );
        return { status: 'submitted', action_count: 1 };
      },
      handleHitl: hitl,
    };
    return {
      desktop,
      commands,
      prepare,
      hitl,
      permissions,
      originalPermissions,
      patches,
      actions,
      failRecording(failure?: typeof recordingFailure) {
        recordingFailure = failure;
      },
      completeTask() {
        events = completedEvents;
      },
      get submissions() {
        return submissions;
      },
      get resets() {
        return resets;
      },
    };
  }
  const accountServer: MCPConfig = {
    transport: 'http',
    label: 'primary',
    serverUrl: 'https://example.com/mcp',
  };
  const firstPartyConfig = { ...clientConfig, mode: 'first-party' };
  const firstPartyContext: ClientRunContext = {
    ...context,
    evalConfig: { ...context.evalConfig, servers: [accountServer] },
  };

  it.each([
    ['first-party', undefined],
    ['first-party', '/custom/cowork-sessions'],
    ['third-party', undefined],
    ['third-party', '/custom/cowork-sessions'],
  ] as const)(
    'blocks the other macOS mode while %s holds the desktop (third-party dataDir: %s)',
    async (holderMode, dataDir) => {
      const boundary = accountBoundary();
      const { createCoworkClient: realClient } =
        await import('./coworkClient.js');
      const firstParty = realClient(boundary.desktop);
      const thirdParty = realClient({
        ...boundary.desktop,
        dataDirectory: (options) => options.dataDir ?? '/profile/third-party',
        async prepare() {
          return { async dispose() {} };
        },
      });
      const firstPartyOptions = {
        config: firstPartyConfig,
        input: { servers: [accountServer] },
      };
      const thirdPartyOptions = {
        config: { ...clientConfig, ...(dataDir ? { dataDir } : {}) },
        input: { servers: [accountServer] },
      };
      const holder = await (holderMode === 'first-party'
        ? firstParty.open!(firstPartyOptions, firstPartyContext)
        : thirdParty.open!(thirdPartyOptions, context));
      const contender =
        holderMode === 'first-party'
          ? thirdParty.open!(thirdPartyOptions, context)
          : firstParty.open!(firstPartyOptions, firstPartyContext);
      try {
        await expect(contender).rejects.toThrow(
          'Cowork desktop is locked by another run'
        );
        expect(
          boundary.commands.some(({ file }) => file === '/usr/bin/open')
        ).toBe(false);
      } finally {
        // Also close an unexpected successful contender when the regression fails.
        await contender.then(
          (session) => session.close(),
          () => {}
        );
        await holder.close();
      }
    }
  );

  /**
   * Settles `start()` with fake timers run forward: a task left unbound waits
   * out its grace before claude.ai is asked about it.
   */
  async function pastUnboundGrace<T>(start: () => Promise<T>): Promise<T> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const promise = start();
      let settled = false;
      promise.then(
        () => (settled = true),
        () => (settled = true)
      );
      while (!settled) {
        await new Promise((resolve) => setImmediate(resolve));
        await vi.advanceTimersByTimeAsync(1_000);
      }
      return await promise;
    } finally {
      vi.useRealTimers();
    }
  }

  it.each([
    ['list', '401'],
    ['events', '500'],
    ['chrome', 'No Chrome is listening on DevTools port'],
  ] as const)(
    'reports a post-prepare %s failure, then settles a possible submission from claude.ai',
    async (failure, cause) => {
      const boundary = accountBoundary();
      const { createCoworkClient: realClient } =
        await import('./coworkClient.js');
      const session = await realClient(boundary.desktop).open!(
        {
          config: { ...firstPartyConfig, timeout: 6_000 },
          input: { servers: [accountServer] },
        },
        firstPartyContext
      );
      boundary.failRecording(failure);
      try {
        const { result } = await session.run({
          caseId: 'recording-failure',
          trial: 0,
          input: { prompt: 'Find the report' },
        });
        if (failure !== 'chrome') {
          expect(result.error).toContain('No matching Claude session found');
          expect(result.error).toContain('Session recording failed:');
        }
        expect(result.error).toContain(cause);
        expect(result.ending).toMatchObject({
          kind: 'infrastructure',
          broke: 'client-app',
          reason: result.error,
        });
        expect(boundary.hitl).not.toHaveBeenCalled();
        expect(
          boundary.commands.filter(({ file }) => file === '/usr/bin/open')
        ).toHaveLength(failure === 'chrome' ? 0 : 1);
      } finally {
        boundary.failRecording();
        if (failure === 'chrome') await session.close();
        // Once recording works again, the one session since holds the
        // task's prompt: it is bound, proved finished, and restored.
        else await pastUnboundGrace(() => session.close());
      }
      // beginTask checks identity before persisting intent or touching the UI.
      expect(boundary.submissions).toBe(failure === 'chrome' ? 0 : 1);
      expect(boundary.permissions).toEqual(boundary.originalPermissions);
      const root = path.join(lockHome.value, '.mcp-server-tester');
      expect(await fs.readdir(root)).not.toContain(
        'cowork-claude-ai-connectors.json'
      );
    },
    15_000
  );

  it.each([undefined, 'http', 'cap'] as const)(
    'reports the actual bound trial polling failure despite an unrelated %s failure, retaining the pending native call',
    async (unrelatedFailure) => {
      const boundary = accountBoundary({
        pendingWrite: 'initial',
        unrelatedFailure,
      });
      const { createCoworkClient: realClient } =
        await import('./coworkClient.js');
      boundary.hitl.mockImplementation(async () => {
        // The client reached HITL only after the ledger claimed the real mirror,
        // and the exact cloud ID (not local_cse_test) was durably bound.
        const journal = JSON.parse(
          await fs.readFile(
            path.join(
              lockHome.value,
              '.mcp-server-tester',
              'cowork-claude-ai-connectors.json'
            ),
            'utf8'
          )
        );
        expect(journal.pendingTask.sessionId).toBe('cse_test');
        boundary.failRecording('events');
        return { status: 'hitl_checked', action_count: 0 };
      });
      const session = await realClient(boundary.desktop).open!(
        {
          config: {
            ...firstPartyConfig,
            timeout: 8_000,
            connectors: {
              failOnApproval: false,
              servers: {
                primary: { policy: 'read-only', tools: { update: 'ask' } },
              },
            },
          },
          input: { servers: [accountServer] },
        },
        {
          ...firstPartyContext,
          evalConfig: {
            ...firstPartyContext.evalConfig,
            writes: { primary: 'unguarded' },
          },
        }
      );
      try {
        const { result } = await session.run({
          caseId: 'recording-stopped',
          trial: 0,
          input: { prompt: 'Update the report' },
        });
        expect(result.error).toContain('Timed out waiting for Claude session');
        expect(result.error).toContain('Session recording failed:');
        expect(result.error).toContain('cse_test failed (500)');
        expect(result.error).not.toContain('cse_unrelated');
        expect(result.events).toContainEqual(
          expect.objectContaining({ name: 'update', server: 'primary' })
        );
        expect(result.ending).toMatchObject({
          kind: 'infrastructure',
          broke: 'client-app',
          reason: expect.stringContaining('500'),
        });
        expect(boundary.hitl).toHaveBeenCalled();
        expect(
          boundary.commands.filter(({ file }) => file === '/usr/bin/open')
        ).toHaveLength(1);
      } finally {
        boundary.failRecording();
        await expect(session.close()).rejects.toThrow(
          'no terminal native result'
        );
      }
      expect(boundary.permissions).not.toEqual(boundary.originalPermissions);
      const root = path.join(lockHome.value, '.mcp-server-tester');
      expect(await fs.readdir(root)).toContain('cowork-desktop-macos.lock');
      expect(
        JSON.parse(
          await fs.readFile(
            path.join(root, 'cowork-claude-ai-connectors.json'),
            'utf8'
          )
        ).pendingTask.sessionId
      ).toBe('cse_test');
    },
    15_000
  );

  it('retains the shared desktop lease when prepare fails with a recovery journal but no returned session', async () => {
    const boundary = accountBoundary({ patchFailure: true });
    const { createCoworkClient: realClient } =
      await import('./coworkClient.js');
    const client = realClient(boundary.desktop);
    const open = () =>
      client.open!(
        { config: firstPartyConfig, input: { servers: [accountServer] } },
        firstPartyContext
      );
    const error = await open().catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(AggregateError);
    expect(String((error as AggregateError).errors[0])).toContain(
      'permission write outcome is unknown'
    );
    expect(String((error as AggregateError).errors[1])).toContain(
      'desktop lock retained'
    );
    const root = path.join(lockHome.value, '.mcp-server-tester');
    expect(await fs.readdir(root)).toContain('cowork-desktop-macos.lock');
    const journal = JSON.parse(
      await fs.readFile(
        path.join(root, 'cowork-claude-ai-connectors.json'),
        'utf8'
      )
    );
    expect(journal.pendingWrite.purpose).toBe('configure');
    await expect(open()).rejects.toThrow(
      'Cowork desktop is locked by another run'
    );
    expect(boundary.submissions).toBe(0);
    expect(boundary.patches).toHaveLength(1);
  });

  it('refuses reset, another task and cleanup after an active bound task times out', async () => {
    const boundary = accountBoundary({ pendingWrite: 'initial' });
    const { createCoworkClient: realClient } =
      await import('./coworkClient.js');
    const client = realClient(boundary.desktop);
    const options = {
      config: { ...firstPartyConfig, timeout: 6_000 },
      input: { servers: [accountServer] },
    };
    const session = await client.open!(options, firstPartyContext);
    const { result, continuation } = await session.run({
      caseId: 'active',
      trial: 0,
      input: { prompt: 'Update the report' },
    });
    expect(result.error).toContain('Timed out waiting for Claude session');
    expect(continuation).toBe('reset');
    await expect(session.reset()).rejects.toThrow('no terminal native result');
    await expect(
      session.run({
        caseId: 'second',
        trial: 0,
        input: { prompt: 'Another task' },
      })
    ).rejects.toThrow('requires reset');
    await expect(session.close()).rejects.toThrow('no terminal native result');
    await expect(client.open!(options, firstPartyContext)).rejects.toThrow(
      'Cowork desktop is locked by another run'
    );
    expect(boundary.submissions).toBe(1);
    expect(boundary.resets).toBe(0);
    expect(boundary.patches).toHaveLength(1);
    const journal = JSON.parse(
      await fs.readFile(
        path.join(
          lockHome.value,
          '.mcp-server-tester',
          'cowork-claude-ai-connectors.json'
        ),
        'utf8'
      )
    );
    expect(journal.pendingTask.sessionId).toBe('cse_test');
    // Cloud completion, not app reset or a local timeout, permits recovery.
    boundary.completeTask();
    const { restoreClaudeAiConnectors } = await import('./cowork/claudeAi.js');
    await expect(restoreClaudeAiConnectors()).resolves.toBe(true);
    expect(boundary.permissions).toEqual(boundary.originalPermissions);
  }, 15_000);

  it.each([
    ['binds', { submitFailure: true }],
    ['retains', { storedPrompt: 'Find the report!' }],
  ] as const)(
    '%s an unbound submission by the prompt of the one session since, never guessing (%o)',
    async (outcome, failure) => {
      const boundary = accountBoundary(failure);
      const { createCoworkClient: realClient } =
        await import('./coworkClient.js');
      const session = await realClient(boundary.desktop).open!(
        {
          config: { ...firstPartyConfig, timeout: 6_000 },
          input: { servers: [accountServer] },
        },
        firstPartyContext
      );
      const { result } = await session.run({
        caseId: 'unbound',
        trial: 0,
        input: { prompt: 'Find the report' },
      });
      // A session with another prompt is never bound: the trial waits for
      // its own until the deadline.
      expect(result.error).toMatch(
        outcome === 'binds'
          ? /permission rejected/
          : /No matching Claude session found/
      );
      expect(boundary.submissions).toBe(1);
      expect(boundary.patches).toHaveLength(1);
      if (outcome === 'binds') {
        await pastUnboundGrace(() => session.reset());
        await pastUnboundGrace(() => session.close());
        expect(boundary.permissions).toEqual(boundary.originalPermissions);
        return;
      }
      // Its one session holds another prompt: it can't be told apart.
      await expect(pastUnboundGrace(() => session.reset())).rejects.toThrow(
        'unbound'
      );
      await expect(pastUnboundGrace(() => session.close())).rejects.toThrow(
        'unbound'
      );
      const journal = JSON.parse(
        await fs.readFile(
          path.join(
            lockHome.value,
            '.mcp-server-tester',
            'cowork-claude-ai-connectors.json'
          ),
          'utf8'
        )
      );
      expect(journal.pendingTask).toEqual({
        startedAt: expect.any(String),
        promptSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(boundary.resets).toBe(0);
    },
    30_000
  );

  it.each(['initial', 'late'] as const)(
    'approves a first-party ask write during %s HITL with approveWriteTools enabled, without resubmitting',
    async (pendingWrite) => {
      const boundary = accountBoundary({ pendingWrite });
      const { createCoworkClient: realClient } =
        await import('./coworkClient.js');
      const result = await realClient(boundary.desktop).run!(
        { prompt: 'Update the report', servers: [accountServer] },
        {
          ...firstPartyConfig,
          timeout: 14_000,
          connectors: {
            failOnApproval: false,
            servers: {
              primary: { policy: 'read-only', tools: { update: 'ask' } },
            },
          },
        },
        {
          ...firstPartyContext,
          evalConfig: {
            ...firstPartyContext.evalConfig,
            writes: { primary: 'unguarded' },
          },
        }
      );
      expect(result.error).toBeUndefined();
      expect(result.finalText).toBe('account answer');
      expect(result.events).toContainEqual(
        expect.objectContaining({
          name: 'update',
          server: 'primary',
          output: 'updated',
          isError: false,
        })
      );
      expect(boundary.hitl).toHaveBeenCalled();
      if (pendingWrite === 'late')
        expect(boundary.hitl).toHaveBeenCalledTimes(2);
      for (const [options] of boundary.hitl.mock.calls) {
        expect(options).toMatchObject({
          approveWriteTools: true,
          task: expect.stringContaining('Approve read and write calls only'),
        });
        expect(options.task).toContain('one-time or current-task approval');
      }
      expect(
        boundary.commands.filter(({ file }) => file === '/usr/bin/open')
      ).toHaveLength(1);
      expect(boundary.permissions).toEqual(boundary.originalPermissions);
      expect(result.telemetry?.computerUse).toMatchObject({
        hitl: { status: 'completed' },
        ...(pendingWrite === 'late'
          ? { hitlFollowups: [{ status: 'completed' }] }
          : {}),
      });
    },
    20_000
  );

  it('does not click an unexpected first-party write approval when failOnApproval is true', async () => {
    const boundary = accountBoundary({ pendingWrite: 'initial' });
    const { createCoworkClient: realClient } =
      await import('./coworkClient.js');
    const result = await realClient(boundary.desktop).run!(
      { prompt: 'Update the report', servers: [accountServer] },
      {
        ...firstPartyConfig,
        timeout: 6_000,
        connectors: {
          failOnApproval: true,
          servers: { primary: { policy: 'allow-all' } },
        },
      },
      {
        ...firstPartyContext,
        evalConfig: {
          ...firstPartyContext.evalConfig,
          writes: { primary: 'unguarded' },
        },
      }
    );
    expect(result.error).toContain('Timed out waiting for Claude session');
    expect(result.error).toContain('mcp__Acme__Search__update');
    expect(boundary.hitl).not.toHaveBeenCalled();
    expect(result.error).toContain('no terminal native result');
    expect(result.telemetry?.batchFailure).toMatchObject({
      kind: 'cleanup_failed',
    });
    expect(boundary.permissions).not.toEqual(boundary.originalPermissions);
  }, 15_000);

  it.each(['allow-all', 'ask'] as const)(
    'checks account write declarations for %s before any submission or developer-server install',
    async (policy) => {
      const boundary = accountBoundary();
      const { createCoworkClient: realClient } =
        await import('./coworkClient.js');
      await expect(
        realClient(boundary.desktop).open!(
          {
            config: {
              ...firstPartyConfig,
              connectors: {
                failOnApproval: false,
                servers: { primary: { policy } },
              },
            },
            input: { servers: [accountServer] },
          },
          firstPartyContext
        )
      ).rejects.toThrow('Declare writes.primary: unguarded');
      expect(boundary.prepare).not.toHaveBeenCalled();
      expect(
        boundary.commands.some(({ file }) => file === '/usr/bin/open')
      ).toBe(false);
      expect(boundary.patches).toEqual([]);
    }
  );

  it.each([undefined, 'unguarded', 'live'] as const)(
    'accepts verified account evidence with write declaration %s, without probing or installing servers',
    async (writeMode) => {
      const boundary = accountBoundary();
      const { createCoworkClient: realClient } =
        await import('./coworkClient.js');
      const result = await realClient(boundary.desktop).run!(
        { prompt: 'Find the report', servers: [accountServer] },
        {
          ...firstPartyConfig,
          ...(writeMode
            ? { connectors: { servers: { primary: { policy: 'allow-all' } } } }
            : {}),
        },
        {
          ...firstPartyContext,
          evalConfig: {
            ...firstPartyContext.evalConfig,
            ...(writeMode ? { writes: { primary: writeMode } } : {}),
          },
        }
      );
      expect(result.error).toBeUndefined();
      expect(result.finalText).toBe('account answer');
      expect(result.events[0]?.results).toEqual([
        { server: 'primary', name: 'search__documents' },
      ]);
      expect(result.events[1]).toMatchObject({
        source: 'mcp',
        server: 'primary',
        name: 'search__documents',
        rawName: 'mcp__Acme__Search__search__documents',
      });
      expect(result.artifacts?.include).toContain('connector-policy.json');
      const policy = JSON.parse(
        await fs.readFile(
          path.join(result.artifacts!.dir, 'connector-policy.json'),
          'utf8'
        )
      ) as Record<string, unknown>;
      expect(policy).toMatchObject({
        verification: 'passed',
        settingsVerified: true,
        mode: 'first-party',
        serverLabels: { Acme__Search: 'primary' },
        automaticHitlEnabled: false,
      });
      expect(policy.expectedAllowedTools).toEqual(
        writeMode
          ? [
              'mcp__Acme__Search__search__documents',
              'mcp__Acme__Search__update',
            ]
          : ['mcp__Acme__Search__search__documents']
      );
      expect(boundary.patches).toHaveLength(2);
      expect(boundary.permissions).toEqual(boundary.originalPermissions);
      expect(boundary.prepare).not.toHaveBeenCalled();
      expect(boundary.hitl).not.toHaveBeenCalled();
      expect(boundary.commands).toEqual([
        {
          file: '/usr/bin/plutil',
          args: [
            '-extract',
            'CFBundleShortVersionString',
            'raw',
            '/Applications/Claude.app/Contents/Info.plist',
          ],
        },
        { file: '/usr/bin/open', args: ['claude://cowork/new'] },
      ]);
    },
    15_000
  );

  it('describes account inference and sign-ins separately from third-party setup and planner credentials', () => {
    const requirements = COWORK_CLIENT.requirements!;
    expect(requirements.credentials?.join('\n')).toMatch(
      /first-party:.*inference.*signed-in Claude account/
    );
    expect(requirements.credentials?.join('\n')).toMatch(
      /both modes:.*Computer Use planner/
    );
    expect(requirements.setup?.join('\n')).toMatch(
      /third-party:.*mst clients setup cowork/
    );
    expect(requirements.setup?.join('\n')).toMatch(
      /first-party:.*Chrome.*same.*account/
    );
  });

  it('retains all native evidence when account validation rejects a completed transcript before its deadline', async () => {
    const boundary = accountBoundary({ unexpectedTool: true });
    const { createCoworkClient: realClient } =
      await import('./coworkClient.js');
    const session = await realClient(boundary.desktop).open!(
      {
        config: firstPartyConfig,
        input: { servers: [accountServer] },
      },
      firstPartyContext
    );
    try {
      expect(session.readiness?.servers).toEqual([]);
      const { result } = await session.run({
        caseId: 'invalid-inventory',
        trial: 0,
        input: { prompt: 'Find the report' },
      });
      expect(result.error).toContain(
        'Cloud connector configuration mismatch: 1 unexpected tools'
      );
      expect(result.finalText).toBe('account answer');
      expect(result.events).toMatchObject([
        {
          kind: 'tool_search',
          name: 'ToolSearch',
          source: 'builtin',
          results: [{ server: 'primary', name: 'search__documents' }],
        },
        {
          kind: 'tool_call',
          name: 'search__documents',
          source: 'mcp',
          server: 'primary',
          rawName: 'mcp__Acme__Search__search__documents',
          arguments: { query: 'report' },
          output: 'found',
          isError: false,
        },
        {
          kind: 'tool_call',
          name: 'Bash',
          source: 'builtin',
          output: '/workspace',
        },
      ]);
      expect(result.usage).toMatchObject({
        inputTokens: 10,
        outputTokens: 4,
        totalCostUsd: 0.01,
      });
      expect(result.modelCalls).toMatchObject([
        {
          id: 'msg-first-party',
          model: 'native-model',
          toolCallIds: ['catalog', 'read', 'shell'],
        },
      ]);
      expect(result.startedAt).toEqual(expect.any(String));
      expect(result.completedAt).toEqual(expect.any(String));
      expect(result.llmDurationMs).toBe(150);
      expect(result.telemetry).toMatchObject({
        nativeSessionId: 'local_cse_test',
        toolCallCount: 3,
        source: 'claude-native',
        costScope: 'native-inference-only',
      });
      expect(result.telemetry).not.toHaveProperty('deadlineExceeded');
      expect(result.artifacts?.include).toContain('audit.jsonl');
      expect(result.artifacts?.include).toContain('connector-policy.json');
      const dir = result.artifacts!.dir;
      expect(
        await fs.readFile(path.join(dir, 'audit.jsonl'), 'utf8')
      ).toContain('mcp__Acme__Search__search__documents');
      expect(
        JSON.parse(
          await fs.readFile(path.join(dir, 'connector-policy.json'), 'utf8')
        )
      ).toMatchObject({
        verification: 'failed',
        settingsVerified: true,
        serverLabels: { Acme__Search: 'primary' },
      });
    } finally {
      await session.close();
    }
    expect(boundary.permissions).toEqual(boundary.originalPermissions);
    expect(boundary.prepare).not.toHaveBeenCalled();
    expect(boundary.hitl).not.toHaveBeenCalled();
  }, 15_000);
});

describe('what a task past its deadline was waiting on', () => {
  const at = Date.parse('2026-10-20T05:59:31Z');
  it("is a tool call with no result yet, by Claude's name for it", () => {
    const wait = deadlineWait(
      {
        toolCalls: [
          { name: 'search', rawName: 'mcp__slack__search', arguments: {} },
        ],
        lastEventAt: '2026-10-20T05:58:31Z',
      },
      at
    );
    expect(wait).toEqual({
      on: 'tool',
      tool: 'mcp__slack__search',
      idleMs: 60_000,
    });
    expect(describeDeadlineWait(wait)).toBe(
      'It had been waiting on the tool mcp__slack__search for 1m 0s.'
    );
  });
  it('is the model once every call has its result, as in a stalled response', () => {
    const wait = deadlineWait(
      {
        toolCalls: [{ name: 'bash', arguments: {}, output: 'ok' }],
        lastEventAt: '2026-10-20T05:48:36.896Z',
      },
      at
    );
    expect(wait).toMatchObject({ on: 'model' });
    expect(describeDeadlineWait(wait)).toBe(
      "It had been waiting on the model's response for 10m 54s."
    );
    expect(describeDeadlineWait({ on: 'model' })).toBe(
      "It was waiting on the model's response."
    );
  });
});

describe("Cowork's own MCP servers", () => {
  it("counts a call to a server the batch didn't configure as client-native", () => {
    const servers: MCPConfig[] = [
      {
        transport: 'http',
        label: 'docs',
        serverUrl: 'https://docs.example/mcp',
      },
      // Unlabeled: Cowork knows it by the label MST gave it.
      { transport: 'http', serverUrl: 'https://other.example/mcp' },
    ];
    const calls = coworkOwnToolCalls(
      [
        { name: 'search', source: 'mcp', server: 'docs', arguments: {} },
        { name: 'read', source: 'mcp', server: 'server-2', arguments: {} },
        // The Cowork sandbox's shell, reached as an MCP tool.
        {
          name: 'bash',
          rawName: 'mcp__workspace__bash',
          source: 'mcp',
          server: 'workspace',
          arguments: {},
        },
        { name: 'TaskCreate', source: 'builtin', arguments: {} },
      ],
      servers
    );
    expect(calls.map((call) => [call.name, call.source])).toEqual([
      ['search', 'mcp'],
      ['read', 'mcp'],
      ['bash', 'builtin'],
      ['TaskCreate', 'builtin'],
    ]);
    // Its raw name stays, as evidence of what Cowork called.
    expect(calls[2]!.rawName).toBe('mcp__workspace__bash');
  });
});
