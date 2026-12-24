import { readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { variantToolMetadata } from './evalConfig.js';
import type {
  ClientDefinition,
  ClientRunContext,
  ClientRunResult,
  ClientSessionOptions,
} from './evalFrameworkTypes.js';
import { toolCallEvents } from './clientTranscript.js';
import { runChatgptTurn, type ChatgptTurn } from './chatgpt/turn.js';
import type { ChatgptAppConfig } from './chatgpt/config.js';
import { chatgptDesktopEnvironment } from './chatgpt/driver.js';
import { ChatgptAppSession } from './chatgptSetup/session.js';
import { chatgptServers } from './chatgptSetup/config.js';
import {
  MarketplacePluginsSchema,
  clientPluginMcpServers,
  resolveClientPluginCredentials,
} from './clientPlugins.js';
import type { MCPConfig } from '../config/mcpConfig.js';
import { endingOf } from './trialEnding.js';
import { clientSecretValues, redactClientSecrets } from './clientSecrets.js';
import {
  collectClientBatch,
  openDesktopSession,
  requireIdenticalClientSettings,
  type DesktopClientAdapter,
} from './desktopBatch.js';
import {
  CHATGPT_MAX_ACTIONS,
  chatgptMaxActionsSummary,
} from './chatgpt/maxActions.js';
import { CHATGPT_STALL_MS } from './chatgpt/stallScreenshot.js';
import {
  CHATGPT_APP_REASONING_EFFORTS,
  reasoningEffortOption,
} from './reasoningEffort.js';
import type { ChatgptDesktop } from './chatgpt/desktop.js';
import { chatgptMacos } from './chatgpt/macos.js';
import { chatgptLinux } from './chatgpt/linux.js';
import { codexAppMacos } from './codex-app/macos.js';
import { codexAppLinux } from './codex-app/linux.js';
import {
  CHATGPT_PRODUCT,
  CODEX_APP_PRODUCT,
  type DesktopProduct,
} from './chatgpt/product.js';
import {
  COMPUTER_USE_PROVIDER_GONE,
  fixedProviderGone,
  maxActionsRenamed,
  osName,
} from './desktopOS.js';
import { removedClientOptions } from './renamedKeys.js';
import { DEFAULT_COMPUTER_USE_MODEL } from './cowork/computerUseLoop.js';
import { withClientApp } from './installedApp.js';
import { keepRolloutTrace, type ArtifactLimits } from './rolloutTraceCopy.js';
import {
  keepTrialEvidence,
  snapshotWorkspace,
  type WorkspaceBaseline,
} from './workspaceFiles.js';

/**
 * Why `clientOptions.surface` fails: the surface is the client now (ADR
 * 0011), and the message names the client to use for `value`.
 */
function surfaceGone(product: DesktopProduct, value: unknown): string {
  const wanted =
    value === 'codex'
      ? CODEX_APP_PRODUCT
      : value === 'chatgpt-work'
        ? CHATGPT_PRODUCT
        : undefined;
  const gone = '`clientOptions.surface` is gone:';
  if (!wanted)
    return `${gone} use the \`chatgpt\` client for ChatGPT Work, or \`codex-app\` for the Codex surface.`;
  const surface =
    wanted === CODEX_APP_PRODUCT ? 'the Codex surface' : 'ChatGPT Work';
  return wanted === product
    ? `${gone} remove it. \`${product.client}\` always drives ${surface}.`
    : `${gone} use the \`${wanted.client}\` client for ${surface}, and remove \`surface\`.`;
}

const schemaOf = (product: DesktopProduct) =>
  z
    .object({
      type: z.string(),
      model: z.string().min(1),
      /** How hard the model reasons, selected in the app. */
      reasoningEffort: reasoningEffortOption(
        product.client,
        CHATGPT_APP_REASONING_EFFORTS
      ).meta({ 'x-defaultDescription': 'app default' }),
      /** Gone: the client fixes its provider. */
      ...removedClientOptions({
        provider: fixedProviderGone(product.client, 'openai'),
      }),
      /** The trial's time limit in ms (default 300000). */
      timeout: z.number().int().positive().default(300_000),
      env: z.record(z.string(), z.string()).optional().meta({
        'x-defaultDescription': 'inherited environment; no extra variables',
      }),
      /** Client-owned: plugins installed into the fresh Linux profile. */
      plugins: MarketplacePluginsSchema.optional()
        .refine(
          (plugins) => !plugins?.some((p) => p.blockMcpServers?.length),
          'ChatGPT does not support plugins[].blockMcpServers; use plugins[].mcp.'
        )
        .meta({
          'x-defaultDescription': 'no marketplace plugins (Linux only)',
        }),
      configPath: z.string().min(1).optional().meta({
        'x-defaultDescription':
          'app profile config.toml on the trial machine (OS-specific)',
      }),
      requireMcpCalls: z.boolean().optional().meta({ default: false }),
      /** Keep the native model requests, responses and tool results as trial artifacts. */
      rolloutTrace:
        product.client === 'chatgpt'
          ? z.boolean().default(true)
          : z.never().optional(),
      /** Gone: the surface is the client (`chatgpt` or `codex-app`). */
      surface: z
        .never({ error: (issue) => surfaceGone(product, issue.input) })
        .optional(),
      correlation: z
        .enum(['exact_prompt', 'prompt_marker'])
        .default('exact_prompt'),
      /** Gone: the trial's OS decides (ADR 0011). */
      computerUseProvider: z
        .never({ message: COMPUTER_USE_PROVIDER_GONE })
        .optional(),
      /**
       * The most actions the desktop automation may take to send a case's
       * prompt. Its range and default depend on the OS the trial runs on
       * (`CHATGPT_MAX_ACTIONS`), so it is checked against that OS, when the
       * eval config loads if MST knows it, and on the trial's machine.
       */
      maxActions: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          `The most actions the desktop automation may take to send a case's prompt: ${chatgptMaxActionsSummary()}.`
        )
        .meta({
          'x-defaultDescription': `macOS: ${CHATGPT_MAX_ACTIONS.darwin.default}; Linux: ${CHATGPT_MAX_ACTIONS.linux.default}`,
        }),
      /**
       * How long a bound turn's native transcript may stay silent before the
       * turn is a stalled, retryable infrastructure failure.
       */
      stallTimeout: z
        .number()
        .int()
        .min(30_000)
        .max(3_600_000)
        .optional()
        .describe(
          "Milliseconds a bound turn's native transcript may stay silent before MST fails it as stalled (retryable). The transcript records an item only when it completes, so raise this when the model may spend longer on one item, such as a long final answer."
        )
        .meta({ 'x-defaultDescription': `${CHATGPT_STALL_MS}` }),
      /**
       * How exactly Linux must reproduce the prompt (`ChatgptPromptWhitespace`).
       * `lineEdges` is opt-in and Linux only: it is checked on the trial's OS.
       */
      promptWhitespace: z
        .enum(['exact', 'lineEdges', 'renderedText'])
        .default('exact')
        .describe(
          "Linux only. `exact` requires the composer and native transcript to reproduce the prompt, allowing only the observed serializations. `lineEdges` also accepts lines that differ only in leading or trailing spaces and tabs, or in blank lines: what the Linux editor does to a prompt it parses as Markdown. `renderedText` also accepts the editor's rendering of a Markdown prompt (lists, headings, code, emphasis, escapes) when it keeps every letter and digit in order; the native match is then `native_markdown_rendered`."
        ),
      /** Gone: the action budget is `maxActions`. */
      nativeMaxActions: z
        .never({ message: maxActionsRenamed('nativeMaxActions') })
        .optional(),
      computerUseModel: z
        .string()
        .regex(/^[A-Za-z0-9._:-]+$/)
        .optional()
        .meta({
          'x-defaultDescription': `macOS: models.computerUse (mst.config.json), else MST_COWORK_CUA_MODEL, else ${DEFAULT_COMPUTER_USE_MODEL}; Linux: no planner`,
        }),
      /** Gone: the action budget is `maxActions`. */
      computerUseMaxActions: z
        .never({ message: maxActionsRenamed('computerUseMaxActions') })
        .optional(),
      options: z
        .never({
          message:
            '`clientOptions.options` is gone: set its keys in `clientOptions` directly (`clientOptions.model`, not `clientOptions.options.model`).',
        })
        .optional(),
    })
    .strict();

const SCHEMAS = {
  chatgpt: schemaOf(CHATGPT_PRODUCT),
  'codex-app': schemaOf(CODEX_APP_PRODUCT),
};

/**
 * The ChatGPT app's options that the OS a trial runs on can't use, or can't
 * use as set. macOS runs Computer Use (with `computerUseModel` as its
 * planner) on the installed app; Linux runs the accessibility automation in a
 * fresh profile, the only one `plugins` install into. `maxActions` is either
 * one's budget, with that OS's range. Checked when the eval config loads,
 * when MST knows the OS its trials run on, and again on the machine that
 * runs them.
 */
export function chatgptOptionIssues(
  options: {
    computerUseModel?: unknown;
    maxActions?: unknown;
    plugins?: readonly unknown[];
    promptWhitespace?: unknown;
  },
  os: NodeJS.Platform
): string[] {
  const issues: string[] = [];
  const on = osName(os);
  if (os !== 'darwin' && options.computerUseModel !== undefined)
    issues.push(
      `computerUseModel is the planner of Computer Use on macOS, and this trial runs on ${on}, which has no planner.`
    );
  const budget =
    os === 'darwin' || os === 'linux' ? CHATGPT_MAX_ACTIONS[os] : undefined;
  if (
    budget &&
    options.maxActions !== undefined &&
    !(
      Number.isInteger(options.maxActions) &&
      (options.maxActions as number) >= 1 &&
      (options.maxActions as number) <= budget.max
    )
  )
    issues.push(
      `maxActions is ${JSON.stringify(options.maxActions)}, and on ${on}, where this trial runs, it is 1 to ${budget.max} (default ${budget.default}).`
    );
  if (os !== 'linux' && options.plugins?.length)
    issues.push(
      `plugins install into the fresh profile ChatGPT runs on Linux, and this trial runs on ${on}, which runs the installed app.`
    );
  if (
    os !== 'linux' &&
    (options.promptWhitespace === 'lineEdges' ||
      options.promptWhitespace === 'renderedText')
  )
    issues.push(
      `promptWhitespace "${options.promptWhitespace}" matches what the Linux editor does to a Markdown prompt, and this trial runs on ${on}.`
    );
  return issues;
}

/**
 * The trial's result from its native turn: the answer, or the turn's error,
 * with its native calls as events. A call names its server; on a one-server
 * trial, an MCP call that names none came from that server.
 */
function turnRunResult(
  turn: ChatgptTurn,
  servers: MCPConfig[]
): ClientRunResult {
  return {
    finalText: (turn.success ? turn.response : undefined) ?? '',
    error: turn.success ? undefined : turn.error,
    ...(!turn.success && turn.ending ? { ending: turn.ending } : {}),
    usage: turn.usage,
    ...(turn.modelCalls?.length ? { modelCalls: turn.modelCalls } : {}),
    events: toolCallEvents(turn.toolCalls, servers),
  };
}

function desktopAdapter(
  requests: ClientSessionOptions[],
  context: ClientRunContext,
  platform: ChatgptDesktop
): DesktopClientAdapter<ChatgptAppSession> {
  requests = structuredClone(requests);
  const { product } = platform;
  const { label } = product;
  if ((context.evalConfig.concurrency ?? 1) !== 1)
    throw new Error(`${label} desktop requires concurrency 1.`);
  if (variantToolMetadata(context.evalConfig, context.variant))
    throw new Error(
      `${label} desktop does not support tool metadata (\`tools\`).`
    );
  const schema = SCHEMAS[product.client];
  const configs = requests.map((request) => schema.parse(request.config));
  requireIdenticalClientSettings(label, configs);
  const osIssues = chatgptOptionIssues(configs[0]!, platform.os);
  if (osIssues.length)
    throw new Error(`${label} can't run this trial: ${osIssues.join(' ')}`);
  const credentialEnv = requests.map((request, index) => ({
    ...process.env,
    ...context.env,
    ...request.input.env,
    ...configs[index]!.env,
  }));
  const prepared = requests.map((request, index) =>
    chatgptServers(request.input.servers, credentialEnv[index]!)
  );
  // Plugin credentials use the same environment lookup as direct servers.
  const pluginCredentials = configs.map((config, index) =>
    resolveClientPluginCredentials(config.plugins ?? [], credentialEnv[index]!)
  );
  // Every error this batch surfaces is redacted against these values.
  const secrets = [
    ...new Set(
      requests.flatMap((request, index) =>
        clientSecretValues(credentialEnv[index]!, request.input.servers, [
          ...Object.values(prepared[index]!.environment),
          ...Object.values(pluginCredentials[index]!),
        ])
      )
    ),
  ];
  const appConfigs: ChatgptAppConfig[] = requests.map((request, index) => {
    const config = configs[index]!;
    const serverConfig = prepared[index]!;
    const environment = Object.fromEntries(
      Object.entries({
        ...context.env,
        ...request.input.env,
        ...config.env,
      }).filter((entry): entry is [string, string] => entry[1] !== undefined)
    );
    return {
      os: platform.os,
      model: config.model,
      reasoningEffort: config.reasoningEffort,
      timeoutMs: config.timeout,
      rolloutTrace: config.rolloutTrace ?? false,
      correlation: {
        strategy: config.correlation,
        includeInPrompt: config.correlation === 'prompt_marker',
      },
      codexSetup: {
        configPath: config.configPath,
        servers: serverConfig.servers,
      },
      ...(config.plugins?.length
        ? {
            plugins: config.plugins,
            pluginCredentials: pluginCredentials[index]!,
          }
        : {}),
      options: {
        environment: { ...config.env, ...serverConfig.environment },
        // macOS's planner: the option, else the eval's `models.computerUse`
        // (ADR 0015), else MST_COWORK_CUA_MODEL or the built-in one.
        computerUseModel:
          config.computerUseModel ??
          (platform.os === 'darwin'
            ? context.evalConfig.models?.computerUse
            : undefined),
        surface: product.surface,
        // The budget of the OS's automation: Computer Use on macOS, the
        // accessibility automation on Linux.
        maxActions:
          config.maxActions ?? CHATGPT_MAX_ACTIONS[platform.os].default,
        ...(config.stallTimeout !== undefined
          ? { stallTimeout: config.stallTimeout }
          : {}),
        promptWhitespace: config.promptWhitespace,
        // Linux launches the app in the environment it is given.
        ...(platform.os === 'linux' ? { desktopEnvironment: environment } : {}),
        computerUseEnvironment: environment,
      },
    };
  });
  if (appConfigs.some((config) => !isDeepStrictEqual(config, appConfigs[0])))
    throw new Error(
      `${label} batch requires identical MCP servers, credentials, and environment.`
    );
  // One desktop per run: claimed before any lifecycle operation, because
  // another process must not stop the active app. `chatgpt` and
  // `codex-app` drive the same app, so they claim the same lease.
  const appSession = new ChatgptAppSession(platform, 'batch');
  return {
    name: label,
    lease: {
      directory: join(platform.lockHome(appConfigs[0]!), '.mcp-server-tester'),
      file: 'chatgpt-desktop.lock',
    },
    secrets,
    resetVerb: 'restarted',
    async prepare() {
      await appSession.prepare(appConfigs[0]!);
      return appSession;
    },
    reset: () => appSession.restart(),
    dispose: () => appSession.dispose(),
    batchTelemetry: () => appSession.telemetry,
    // Linux runs the app on the X display of the environment it is given.
    ...(platform.os === 'linux'
      ? {
          display: () => chatgptDesktopEnvironment(appConfigs[0]!).DISPLAY,
        }
      : {}),
    async runCase(_session, request, _index, ledger) {
      const config = configs[0]!;
      const serverConfig = prepared[0]!;
      const started = Date.now();
      // Plugin MCP servers are eval servers under their own names.
      const serverLabels = new Set([
        ...serverConfig.servers.map((server) => server.label),
        ...clientPluginMcpServers(config.plugins ?? []).map(
          (target) => target.server
        ),
      ]);
      // Trials run one at a time in the task folder, so what changes there
      // during the turn is this trial's (workspaceFiles.ts).
      const baseline = await snapshotWorkspace(appSession.taskFolder);
      // Eval prompts stay unchanged. Server selection is verified from native calls,
      // not enforced by adding evaluator instructions to the model's context.
      const result = await runChatgptTurn(
        request.input.prompt,
        appConfigs[0]!,
        appSession,
        { caseId: request.caseId }
      );
      const transcript = turnRunResult(result, requests[0]!.input.servers);
      if (transcript.error)
        transcript.error = redactClientSecrets(transcript.error, secrets);
      // A bound turn, completed or failed, is attributed only to a distinct
      // native session and turn that no earlier trial of the batch claimed.
      const { id: sessionId, turnId } = result.clientMetadata.session;
      const claimed = Boolean(sessionId && turnId && ledger.claim(sessionId));
      const refused = result.success && !claimed;
      if (refused)
        transcript.error = `${label} requires a distinct native session and turn for each fresh query; refusing duplicate attribution.`;
      if (transcript.usage) {
        // Native OpenAI input totals include cache reads; V2 counts cache separately.
        const uncached =
          transcript.usage.inputTokens -
          (transcript.usage.cacheReadInputTokens ?? 0) -
          (transcript.usage.cacheCreationInputTokens ?? 0);
        if (uncached < 0)
          transcript.error = 'Native cached input exceeds total input tokens.';
        else transcript.usage = { ...transcript.usage, inputTokens: uncached };
      }
      // Native/controller/evidence failures restart the app before the next case.
      // A completed, attributed turn can fail the MCP measurement without a restart.
      const executionTrusted = result.success && !transcript.error;
      const mcpCalls = result.toolCalls.filter(
        (call) => call.source !== 'builtin'
      );
      const selectedCalls = mcpCalls.filter(
        (call) => call.server && serverLabels.has(call.server)
      );
      const unexpectedServers = [
        ...new Set(
          mcpCalls
            .filter((call) => !call.server || !serverLabels.has(call.server))
            .map((call) => call.server ?? '(unattributed)')
        ),
      ];
      let measurementError: string | undefined;
      if (executionTrusted && unexpectedServers.length)
        measurementError = `${label} called an MCP server outside the configured evaluation server selection.`;
      else if (
        executionTrusted &&
        config.requireMcpCalls &&
        !selectedCalls.length
      )
        measurementError = `${label} completed without calling a required evaluation MCP tool on the configured server selection.`;
      if (measurementError) transcript.error = measurementError;
      const session = result.clientMetadata?.session;
      // How a failed turn ended, from the failure kind the turn typed
      // (ADR 0010): the metadata goes under telemetry, where no reader
      // looks. A completed turn that missed the servers is a trial.
      const ending =
        transcript.ending ??
        (result.success
          ? undefined
          : endingOf({
              error: transcript.error,
              clientMetadata: result.clientMetadata,
            }));
      // The batch's backend writes every chat's trace in one root, so a
      // trial keeps only the bundles of the native thread it claimed. A
      // failed bound turn, or a claimed one whose evidence failed a later
      // check, may still have requests worth preserving; a thread an earlier
      // trial claimed must never give this trial that trial's prompts.
      const traceThread = claimed ? sessionId : undefined;
      // The same holds for the files the turn left and its native session.
      const native = claimed ? nativeSessionPath(result) : undefined;
      const nativeSession = native
        ? await readFile(native).catch(() => undefined)
        : undefined;
      // Never fails: a turn that finished keeps its result.
      const traceRoot = appSession.rolloutTraceRoot;
      const kept = await keepTrialEvidence({
        baseline: claimed
          ? await ranInFolder(baseline, nativeSession)
          : {
              unavailable:
                'no unique native thread was attributed to this trial',
            },
        ...(nativeSession ? { nativeSession } : {}),
        secrets,
        ...(traceRoot
          ? {
              keepTrace: async (limits: ArtifactLimits) =>
                traceThread
                  ? keepRolloutTrace(traceRoot, {
                      rootThreadId: traceThread,
                      noTrace:
                        'The desktop backend wrote no rollout trace for the attributed native thread.',
                      // As the transcript is redacted.
                      secrets,
                      limits,
                    })
                  : {
                      telemetry: {
                        bundles: 0,
                        notKept:
                          'No unique native thread was attributed to this trial.',
                      },
                    },
            }
          : {}),
      });
      const caseResult: ClientRunResult = {
        ...transcript,
        ...(kept.artifacts ? { artifacts: kept.artifacts } : {}),
        ...(ending ? { ending } : {}),
        // The native turn's own times, when it was bound.
        ...(session?.startedAt ? { startedAt: session.startedAt } : {}),
        ...(session?.completedAt ? { completedAt: session.completedAt } : {}),
        durationMs: Date.now() - started,
        ...(result.success ? { llmDurationMs: result.llmDurationMs } : {}),
        telemetry: {
          ...(kept.rolloutTrace ? { rolloutTrace: kept.rolloutTrace } : {}),
          workspaceFiles: kept.workspaceFiles,
          caseExecution: {
            status: executionTrusted ? 'completed' : 'failed',
            continuation: executionTrusted ? 'allowed' : 'restart',
          },
          mcpSelection: {
            status: !executionTrusted
              ? 'not-evaluated'
              : measurementError
                ? 'failed'
                : 'passed',
            required: config.requireMcpCalls === true,
            selectedServers: [...serverLabels],
            configuredMcpCallCount: selectedCalls.length,
            externalMcpCallCount: mcpCalls.length,
            builtinToolCallCount: result.toolCalls.filter(
              (call) => call.source === 'builtin'
            ).length,
            unexpectedServers,
            ...(measurementError ? { error: measurementError } : {}),
          },
          ...withClientApp(appSession.app),
          clientMetadata: result.clientMetadata,
          computerUse: result.clientMetadata.computerUse,
          nativeController: result.clientMetadata.nativeController,
          // Failed bound turns keep their partial native history. It
          // quotes the prompt and the answer, so it is content, which
          // stored results drop unless they keep full transcripts.
          ...(result.conversationHistory
            ? { content: { conversationHistory: result.conversationHistory } }
            : {}),
          ...(result.success ? { mcpDurationMs: result.mcpDurationMs } : {}),
        },
      };
      return {
        result: caseResult,
        continuation: executionTrusted ? 'continue' : 'reset',
        // A missed MCP measurement is the model's, not the desktop's.
        completed: executionTrusted,
      };
    },
  };
}

/** What each product is and what a machine needs to run it (`mst clients`). */
const PRODUCT_DEFINITIONS: Record<
  DesktopProduct['client'],
  Pick<ClientDefinition, 'description' | 'requirements'>
> = {
  chatgpt: {
    description: 'The ChatGPT desktop app',
    requirements: {
      os: ['macos', 'linux'],
      install: [
        'macOS: the ChatGPT app, signed in, the Xcode Command Line Tools, and Accessibility and Screen Recording permission for the terminal that runs MST',
        "Linux: MST's ChatGPT image (`--runner docker`)",
      ],
      credentials: [
        'macOS: `ANTHROPIC_API_KEY` or an LLM gateway, for the Computer Use planner',
        'Linux image: `OPENAI_API_KEY`, or a gateway that serves the Responses API (`OPENAI_BASE_URL` with `OPENAI_API_KEY` or `MST_LLM_AUTH_COMMAND`)',
      ],
      setup: ['Docker: `mst runner setup docker --config <a ChatGPT eval>`'],
    },
  },
  'codex-app': {
    description: 'The Codex surface of the ChatGPT desktop app',
    requirements: {
      os: ['macos', 'linux'],
      install: [
        'macOS: the ChatGPT app, signed in with access to Codex, the Xcode Command Line Tools, and Accessibility and Screen Recording permission for the terminal that runs MST',
        "Linux: MST's ChatGPT image (`--runner docker`), which runs Codex in the ChatGPT app",
      ],
      credentials: [
        'macOS: `ANTHROPIC_API_KEY` or an LLM gateway, for the Computer Use planner',
        'Linux image: `OPENAI_API_KEY`, or a gateway that serves the Responses API (`OPENAI_BASE_URL` with `OPENAI_API_KEY` or `MST_LLM_AUTH_COMMAND`)',
      ],
      setup: ['Docker: `mst runner setup docker --config <a Codex app eval>`'],
    },
  },
};

/**
 * A client of the ChatGPT app. Without `platform`, how it runs follows from
 * the OS of the machine that runs the batch, read when the batch starts.
 */
function desktopClient(
  product: DesktopProduct,
  platform?: ChatgptDesktop
): ClientDefinition {
  // Resolve once when the batch opens, never while loading coordinator config.
  function desktopNow(): ChatgptDesktop {
    if (platform) return platform;
    const os = process.platform;
    if (os === 'darwin')
      return product.client === 'chatgpt' ? chatgptMacos : codexAppMacos;
    if (os === 'linux')
      return product.client === 'chatgpt' ? chatgptLinux : codexAppLinux;
    throw new Error(`The ChatGPT app runs on macOS or Linux, not ${os}.`);
  }
  const definition: ClientDefinition = {
    schema: SCHEMAS[product.client],
    ...PRODUCT_DEFINITIONS[product.client],
    evidence: 'structured',
    // On Linux: the app's X display (ADR 0023).
    recordsScreen: true,
    // Not verified against MST's local tool-variant proxy.
    toolSurfaceProxy: false,
    // One ChatGPT app window drives one conversation at a time.
    maxConcurrency: 1,
    async open(options, context) {
      return openDesktopSession(
        desktopAdapter([options], context, desktopNow())
      );
    },
    async run(input, config, context) {
      if (!input.prompt.trim())
        throw new Error(`${product.label} requires a non-empty input.`);
      return (
        await collectClientBatch(
          definition,
          [{ caseId: 'single', trial: 0, input, config }],
          context
        )
      )[0]!;
    },
  };
  return definition;
}

/** The built-in `chatgpt` and `codex-app`: the trial's machine picks the OS. */
export const CHATGPT_APP_CLIENTS = {
  chatgpt: desktopClient(CHATGPT_PRODUCT),
  'codex-app': desktopClient(CODEX_APP_PRODUCT),
} as const;

// Each product pinned to one OS, whatever this machine runs.
export const CHATGPT_LINUX_CLIENT = desktopClient(
  CHATGPT_PRODUCT,
  chatgptLinux
);
export const CHATGPT_CLIENT = desktopClient(CHATGPT_PRODUCT, chatgptMacos);
export const CODEX_APP_LINUX_CLIENT = desktopClient(
  CODEX_APP_PRODUCT,
  codexAppLinux
);
export const CODEX_APP_CLIENT = desktopClient(CODEX_APP_PRODUCT, codexAppMacos);

/**
 * The native session file a turn was matched to: on Linux MST's copy of it
 * (chatgpt/evidence.ts), on macOS the app's own file.
 */
function nativeSessionPath(turn: ChatgptTurn): string | undefined {
  return turn.clientMetadata?.artifacts.find(
    (artifact) => artifact.kind === 'transcript'
  )?.path;
}

/**
 * `baseline`, if the native session says each of its turns ran in the
 * baseline's folder (`turn_context.cwd`); otherwise why its files are
 * unknown. A task the app opened elsewhere wrote its files there.
 */
async function ranInFolder(
  baseline: WorkspaceBaseline,
  session: Buffer | undefined
): Promise<WorkspaceBaseline> {
  if (!('root' in baseline)) return baseline;
  const folders = new Set<string>();
  for (const line of session?.toString('utf8').split('\n') ?? []) {
    if (!line.includes('"turn_context"')) continue;
    try {
      const record = JSON.parse(line) as {
        type?: unknown;
        payload?: { cwd?: unknown };
      };
      if (
        record.type === 'turn_context' &&
        typeof record.payload?.cwd === 'string'
      )
        folders.add(record.payload.cwd);
    } catch {
      // A torn line names no folder.
    }
  }
  if (!folders.size)
    return {
      unavailable:
        "the native session doesn't say which folder the turn ran in",
    };
  const canonical = (folder: string) =>
    realpath(folder).catch(() => resolve(folder));
  const root = await canonical(baseline.root);
  for (const folder of folders)
    if ((await canonical(folder)) !== root)
      return { unavailable: `the turn ran in ${folder}, not the task folder` };
  return baseline;
}
