import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  extensionReferenceSchema,
  referenceSchema,
} from './referenceSchemas.js';
import { checkReferenceKind } from '../plugins/extensions.js';
import { parseExtensionReference } from '../plugins/plugin.js';
import { removedKeys, renamedKeys } from './renamedKeys.js';
import { RECORD_MODES, type RecordMode } from './recordModes.js';
import { clientFieldSchemas, type ClientFields } from './clientFields.js';
import { MCPConfigSchema, type MCPConfig } from '../config/mcpConfig.js';
import type { DeclaredWriteMode } from '../types/index.js';
import type {
  ToolMetadataOverride,
  ToolOverrideVariant,
} from '../types/index.js';
import {
  CoworkSetupConfigSchema,
  resolveCoworkSetupConfig,
  type CoworkSetupConfig,
} from './coworkSetup/options.js';
import {
  SettingsSectionsSchema,
  mergeSettings,
  type SettingsSections,
} from '../plugins/settings.js';
import {
  configOverrideFile,
  findSettingsFile,
  readConfigFile,
  readUserConfigFile,
  type ConfigFile,
} from '../plugins/settingsFile.js';
import {
  mergeModelDefaults,
  ModelDefaultsSchema,
  type ModelDefaults,
} from '../llm/modelDefaults.js';

/** USD per million tokens for one model. Cache rates default to the input rate. */
export interface ModelPricing {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** A tagged configuration block: `type` names a built-in or a plugin's `<namespace>/<kind>/<name>` extension. */
export interface TaggedConfig {
  type: string;
  [key: string]: unknown;
}

/** A dataset source declaration in an eval config. */
export interface DatasetConfig extends TaggedConfig {
  path?: string;
  recursive?: boolean;
  /** For a dataset source with snapshots: a snapshot id. Absent: its latest. */
  snapshot?: string;
  /** For a dataset source with snapshots: `snapshot` (the default) or `live`. */
  source?: 'snapshot' | 'live';
}

/**
 * Whether a string in `datasets` names a plugin's dataset rather than a
 * file: `<namespace>/dataset/<name>` not ending in `.json` or `.jsonl`.
 */
export function isDatasetReference(value: string): boolean {
  const { namespace, kind } = parseExtensionReference(value);
  return (
    namespace !== undefined &&
    kind === 'dataset' &&
    !value.startsWith('.') &&
    !/\.jsonl?$/i.test(value)
  );
}

/** A client implementation declaration. Client-specific options are plugin-owned. */
export type ClientConfig = TaggedConfig;

/** A judge, metric, or other named extension declaration. */
export interface ExtensionConfig extends TaggedConfig {
  name?: string;
}

/**
 * A server named by a plugin connector instead of a transport. `mst run`
 * expands it (see `expandConnectorServers`); `mst auth` signs in to it.
 */
export interface ConnectorServerConfig {
  /** `<namespace>/connector/<name>` of a plugin connector. */
  connector: string;
  /** The server's label. Default: the connector's name. */
  label?: string;
  /** Overrides the connector's endpoint. */
  url?: string;
}

/** A server in an eval config: a transport, or a connector. */
export type EvalServerConfig = MCPConfig | ConnectorServerConfig;

/** Whether `server` names a connector. */
export function isConnectorServer(
  server: EvalServerConfig
): server is ConnectorServerConfig {
  return 'connector' in server && !('transport' in server);
}

/** The servers a client gets: connector entries must be expanded first. */
export function transportServers(
  servers: readonly EvalServerConfig[] | undefined,
  context = 'This client'
): MCPConfig[] {
  return (servers ?? []).map((server) => {
    if (isConnectorServer(server))
      throw new Error(
        `${context} got connector server "${server.connector}" before it was expanded.`
      );
    return server;
  });
}

/**
 * The tool metadata a variant shows its client, by the tool's name on its
 * server: a new name, description or input schema.
 */
export type ToolMetadata = Record<string, ToolMetadataOverride>;

/**
 * One setup the eval tests. Unspecified values inherit from the eval
 * config; a different `client` doesn't inherit the config's
 * `clientOptions`.
 */
export interface EvalVariant extends ClientFields {
  name: string;
  description?: string;
  /**
   * The variant's servers. An eval config file names them by label
   * (`"servers": ["acme"]`), which loading keeps in `serverLabels`;
   * `validateEvalConfig` resolves those labels into this list. Omitted: every
   * server of the eval config.
   */
  servers?: EvalServerConfig[];
  /** The labels of the eval config's servers this variant uses, as written in the file. */
  serverLabels?: string[];
  toolMap?: Record<string, string[]>;
  /** The tool metadata this variant shows its client. */
  tools?: ToolMetadata;
  inputTemplate?: string;
  metrics?: ExtensionConfig[];
  judges?: ExtensionConfig[];
  coworkSetup?: CoworkSetupConfig;
}

/** An eval config: what to evaluate and how. */
export interface EvalConfig {
  name: string;
  datasets: DatasetConfig[];
  /**
   * The servers under test, each with its `label`. An eval config file
   * writes them as a map keyed by label: `"servers": { "acme": { ... } }`.
   */
  servers?: EvalServerConfig[];
  /**
   * The client under test: `api`, `claude-code`, `codex-cli`, `cowork`, `chatgpt`,
   * `codex-app`, or a plugin's `<namespace>/client/<name>`. @default 'claude-code'
   */
  client?: string;
  /** The client's own options, such as Cowork's `appVersion`. */
  clientOptions?: Record<string, unknown>;
  toolMap?: Record<string, string[]>;
  /** Tool metadata every variant shows its client, unless it sets its own. */
  tools?: ToolMetadata;
  inputTemplate?: string;
  /** The setups the eval compares. Without any, one variant runs the config as written. */
  variants?: EvalVariant[];
  /** The variant the others are compared with. @default the first */
  baseline?: string;
  metrics?: ExtensionConfig[];
  /** Judges every case runs, on top of each case's own `judges`. */
  judges?: ExtensionConfig[];
  /**
   * Pairwise judges (the built-in `preference`, or
   * `<namespace>/pairwise-judge/<name>`): after every variant
   * runs, each compares each other variant with the baseline, case by case.
   */
  pairwiseJudges?: ExtensionConfig[];
  coworkSetup?: CoworkSetupConfig;
  /**
   * Connector servers' dry-run proxies answer writes with a success reply,
   * instead of a planned-write result, and record them; each trial's tool
   * calls they answered are marked `simulatedWrite`. Writes still never
   * reach the server. Default false.
   */
  simulateWrites?: boolean;
  allowMixedWriteModes?: boolean;
  /**
   * Write modes for servers no dry-run proxy guards, by server label (ADR
   * 0014). `unguarded`: MST can't see the server's writes, and the run
   * accepts that; its results are marked. `live`: writes reach the service,
   * which also needs `--allow-live-writes`. A server with neither and no
   * proxy must list no tool that isn't read-only, or the run doesn't start.
   */
  writes?: Record<string, DeclaredWriteMode>;
  results?: {
    store: ExtensionConfig;
  };
  /**
   * Where to send the run's traces as they happen, and whether to record the
   * host's own OpenTelemetry with each trial (docs/telemetry.md).
   */
  telemetry?: { otlp?: OtlpTelemetryConfig; host?: HostTelemetryConfig };
  plugins?: string[];
  /**
   * Shared configs (`<namespace>/config/<name>`) from listed plugins, applied in order
   * under the eval config's own settings.
   */
  extends?: string[];
  /**
   * Plugin settings, by plugin namespace (ADR 0008). Each section replaces
   * the same namespace's section of the repo's `mst.config.json`, which
   * `loadEvalConfig` merges in here.
   */
  settings?: SettingsSections;
  /**
   * The models MST uses where nothing names one: the api client's, LLM
   * judges', agentic judges' and the Computer Use planner's (ADR 0015).
   * `loadEvalConfig` merges the user's and the repo's `mst.config.json`
   * under it, entry by entry, and `mst --mst-config` over it.
   */
  models?: ModelDefaults;
  /** The model the client uses: a default for every variant and case. */
  model?: string;
  provider?: string;
  concurrency?: number;
  trials?: number;
  maxCases?: number;
  timeout?: number;
  maxToolCalls?: number;
  /** Require HTTP server URLs to use an explicit /eval endpoint. */
  requireEvalEndpoint?: boolean;
  /** USD per million tokens, by model: estimates cost for clients that don't report it. */
  pricing?: Record<string, ModelPricing>;
  /** Generation defaults for clients that call a model API (api). */
  temperature?: number;
  maxTokens?: number;
  /** Default share of a client case's trials that must pass (cases may set their own). */
  passThreshold?: number;
  /** What to record of each trial (ADR 0023); `run.record` before validation. */
  record?: RecordMode;
  [key: string]: unknown;
}

/**
 * The tool metadata a variant shows its client (its own `tools`, else the
 * config's), as the runtime's tool variant, identified by the variant's name.
 * Undefined when neither sets any.
 */
export function variantToolMetadata(
  evalConfig: Pick<EvalConfig, 'name' | 'tools'>,
  variant?: Pick<EvalVariant, 'name' | 'tools' | 'description'>
): ToolOverrideVariant | undefined {
  const tools = variant?.tools ?? evalConfig.tools;
  if (!tools) return undefined;
  return {
    id: variant?.name ?? evalConfig.name,
    ...(variant?.tools && variant.description !== undefined
      ? { description: variant.description }
      : {}),
    tools,
  };
}

/**
 * The eval config a variant's client runs with: the variant's settings over
 * the config's, with `coworkSetup` merged field by field. A local run and a
 * shard's `mst collect` both give a client this, so a variant's settings
 * apply wherever its trials run.
 */
export function variantEvalConfig(
  evalConfig: EvalConfig,
  variant: EvalVariant
): EvalConfig {
  return {
    ...evalConfig,
    ...variant,
    coworkSetup: resolveCoworkSetupConfig(
      evalConfig.coworkSetup,
      variant.coworkSetup
    ),
    name: evalConfig.name,
    datasets: evalConfig.datasets,
  };
}

// A bare dataset string is a path or a plugin's dataset; an object names its
// source in `type`, with MST's `snapshot` and `source` and the source's own
// options.
const DatasetObjectSchema = z
  .object({
    type: referenceSchema('dataset'),
    snapshot: z.string().min(1).optional(),
    source: z.enum(['snapshot', 'live']).optional(),
    ...removedKeys({
      ref: 'name the dataset in `type`: { "type": "acme/dataset/x", "snapshot"?, "source"? }',
    }),
  })
  .passthrough();
const DatasetStringSchema = z.string().min(1);
// One branch per input type rather than a union, so an error names the
// object's problem (a removed `ref`, a bad `source`), not "Invalid input".
// Typed as the union it checks, so `EvalConfigInput` keeps both forms.
type DatasetEntry =
  | z.output<typeof DatasetStringSchema>
  | z.output<typeof DatasetObjectSchema>;
type DatasetEntryInput =
  | z.input<typeof DatasetStringSchema>
  | z.input<typeof DatasetObjectSchema>;
const DatasetConfigSchema = z
  .unknown()
  .transform((value, context): DatasetEntry => {
    const result =
      typeof value === 'string'
        ? DatasetStringSchema.safeParse(value)
        : DatasetObjectSchema.safeParse(value);
    if (result.success) return result.data;
    for (const issue of result.error.issues)
      context.addIssue({
        code: 'custom',
        message: issue.message,
        path: issue.path,
      });
    return z.NEVER;
  }) as unknown as z.ZodType<DatasetEntry, DatasetEntryInput>;
const MetricConfigSchema = extensionReferenceSchema('metric');
const JudgeConfigSchema = extensionReferenceSchema('judge');
const PairwiseJudgeConfigSchema = extensionReferenceSchema('pairwise-judge');
const ResultStoreConfigSchema = extensionReferenceSchema('result-store');

/**
 * A server an eval config names by connector (`{ "connector": "acme/slack" }`)
 * instead of by transport. `mst run` expands it into the connector's server
 * entry with a fresh token; `mst auth` signs in to it.
 */
const ConnectorServerSchema = z
  .object({
    connector: z.string().superRefine((reference, context) => {
      if (!reference.includes('/')) {
        context.addIssue({
          code: 'custom',
          message: `A connector is \`<namespace>/connector/<name>\`: use "<namespace>/connector/${reference}".`,
        });
        return;
      }
      try {
        checkReferenceKind(reference, 'connector');
      } catch (error) {
        context.addIssue({ code: 'custom', message: (error as Error).message });
      }
    }),
    /** The server's label. Default: the connector's name. */
    label: z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/)
      .optional(),
    /** Overrides the connector's endpoint. */
    url: z.string().url().optional(),
  })
  .strict();

const ServerConfigSchema = z.union([MCPConfigSchema, ConnectorServerSchema]);

const SERVERS_ARE_A_MAP =
  '`servers` is a map keyed by label: { "acme": { "transport": "http", ... } }; variants pick servers by label: "servers": ["acme"]. See docs/migrations/migration-2.0.md#servers-are-a-map-keyed-by-label';

/**
 * Top-level `servers`: a map keyed by label, read into labelled configs.
 * The key is the label, so an entry may not set one.
 */
const ServerMapSchema = z
  .record(
    z.string().min(1, { error: 'a server label (the map key) is empty' }),
    ServerConfigSchema,
    {
      error: (issue) =>
        Array.isArray(issue.input) ? SERVERS_ARE_A_MAP : undefined,
    }
  )
  .superRefine((servers, context) => {
    for (const [label, server] of Object.entries(servers)) {
      // A connector's label names its token env var, so it is an identifier.
      if ('connector' in server && !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(label))
        context.addIssue({
          code: 'custom',
          path: [label],
          message: `a connector server's label starts with a letter and has only letters, digits, "_" and "-": "${label}"`,
        });
      if (server.label !== undefined)
        context.addIssue({
          code: 'custom',
          path: [label, 'label'],
          message: `the key is the server's label; remove "label" from "${label}"`,
        });
    }
  })
  .transform((servers): EvalServerConfig[] =>
    Object.entries(servers).map(([label, server]) => ({ ...server, label }))
  );

/** A variant's `servers`: labels of the eval config's servers. */
const SERVER_LABEL = (issue: { input?: unknown }) =>
  typeof issue.input === 'object' && issue.input !== null
    ? "define this server under the eval config's top-level `servers`, keyed by its label, and list the label here"
    : 'a server label';
const ServerLabelsSchema = z.array(
  z.string({ error: SERVER_LABEL }).min(1, { error: SERVER_LABEL }),
  {
    error: (issue) =>
      typeof issue.input === 'object' && issue.input !== null
        ? 'a variant names its servers by label: "servers": ["acme"]'
        : typeof issue.input === 'string'
          ? `a variant lists its servers' labels: "servers": ["${issue.input}"]`
          : undefined,
  }
);

const ToolMapSchema = z.record(z.string(), z.array(z.string()));

/** A variant's input template: `{{input}}` is replaced by the case's input. */
const InputTemplateSchema = z
  .string()
  .refine((template) => !template.includes('{{scenario}}'), {
    message: '`{{scenario}}` is now `{{input}}`',
  });

// One schema for a variant's tool metadata and the config's default.
const ToolMetadataSchema = z.record(
  z.string(),
  z
    .object({
      name: z
        .string()
        .regex(/^[A-Za-z0-9_.-]{1,128}$/, 'Not a valid MCP tool name.')
        .optional(),
      description: z.string().optional(),
      inputSchema: z.record(z.string(), z.unknown()).optional(),
    })
    .strict(),
  {
    error: (issue) =>
      typeof issue.input === 'string'
        ? "`tools` is tool metadata: a new name, description or input schema per tool, keyed by the tool's name"
        : undefined,
  }
) satisfies z.ZodType<ToolMetadata>;

const TOOL_OVERRIDES_MOVED =
  "set the tool metadata itself in `tools`, keyed by tool name (what was `toolOverrides.tools`); the variant's name identifies it";

const EvalVariantSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    servers: ServerLabelsSchema.optional(),
    ...clientFieldSchemas,
    toolMap: ToolMapSchema.optional(),
    tools: ToolMetadataSchema.optional(),
    inputTemplate: InputTemplateSchema.optional(),
    metrics: z.array(MetricConfigSchema).optional(),
    judges: z.array(JudgeConfigSchema).optional(),
    coworkSetup: CoworkSetupConfigSchema.optional(),
    pairwiseJudges: z
      .never({
        message:
          "pairwise judges compare each variant with the baseline: list them in the eval config's top-level `pairwiseJudges`, not on a variant",
      })
      .optional(),
    ...renamedKeys({ scenarioTemplate: 'inputTemplate' }),
    ...removedKeys({ toolOverrides: TOOL_OVERRIDES_MOVED }),
  })
  .strict()
  .transform(({ servers, ...variant }) =>
    servers === undefined ? variant : { ...variant, serverLabels: servers }
  );

/** Eval config keys that 2.0 renamed (ADR 0002); each fails naming its replacement. */
export const RENAMED_CONFIG_KEYS = {
  scenarioTemplate: 'inputTemplate',
  iterations: 'trials',
  accuracyThreshold: 'passThreshold',
  arms: 'variants',
} as const;

/**
 * Where MST sends a run's traces: OTLP over HTTP (JSON), one trace per trial
 * (see docs/telemetry.md).
 */
/** A collector's URL: HTTPS, or HTTP to this machine. */
const CollectorEndpointSchema = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (
      url.protocol === 'https:' ||
      (url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    );
  }, 'must be HTTPS, or HTTP to localhost');

/** Headers to send, such as a tenant. Not for secrets: see `bearerTokenEnv`. */
const CollectorHeadersSchema = z.record(z.string().min(1), z.string());

/**
 * The environment variable (or secrets-file key) holding a bearer token for
 * the collector. The token is never written to results.
 */
const BearerTokenEnvSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);

const OtlpTelemetryConfigSchema = z
  .object({
    /**
     * The collector: its base URL (MST posts to `<endpoint>/v1/traces`) or
     * its traces URL. HTTPS, or HTTP to this machine.
     */
    endpoint: CollectorEndpointSchema,
    headers: CollectorHeadersSchema.optional(),
    bearerTokenEnv: BearerTokenEnvSchema.optional(),
    /** Added to every trace's resource, as `service.namespace`. */
    resourceAttributes: z.record(z.string().min(1), z.string()).optional(),
    /**
     * Send what the trial said, not just what it did: prompts, answers, model
     * text, tool arguments and results, judges' reasoning. Off by default.
     * They can hold data from the servers under test.
     */
    content: z.boolean().optional(),
    /** The most characters of one content attribute (default 16384). */
    maxAttributeChars: z.number().int().positive().optional(),
  })
  .strict();

export type OtlpTelemetryConfig = z.infer<typeof OtlpTelemetryConfigSchema>;

/**
 * The host's own OpenTelemetry, recorded with each trial: MST runs an OTLP
 * receiver beside the client, points the host's exporter at it, and keeps
 * each trial's events, spans and metrics in its record (and its trace).
 * Claude Code and Cowork on Linux; a plugin client can use the receiver
 * too (docs/telemetry.md).
 */
const HostTelemetryConfigSchema = z
  .object({
    /**
     * Keep the host's content attributes (prompts, answers, tool input and
     * output), and ask the host to send them. Off by default.
     */
    content: z.boolean().optional(),
    /** Ask the host for its spans too, where it has them (beta in Claude Code). */
    traces: z.boolean().optional(),
    /**
     * Also pass what the host sent, as it sent it, on to this collector:
     * where the host's telemetry went before MST took it.
     */
    forward: z
      .object({
        /** The collector's base URL: MST posts to `<endpoint>/v1/<signal>`. */
        endpoint: CollectorEndpointSchema,
        headers: CollectorHeadersSchema.optional(),
        bearerTokenEnv: BearerTokenEnvSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type HostTelemetryConfig = z.infer<typeof HostTelemetryConfigSchema>;

const TelemetryConfigSchema = z
  .object({
    otlp: OtlpTelemetryConfigSchema.optional(),
    host: HostTelemetryConfigSchema.optional(),
  })
  .strict();

export const EvalConfigSchema = z
  .object({
    /** The editor schema an eval config file may point to. */
    $schema: z.string().optional(),
    name: z.string().min(1),
    datasets: z.array(DatasetConfigSchema).min(1),
    servers: ServerMapSchema.optional(),
    ...clientFieldSchemas,
    toolMap: ToolMapSchema.optional(),
    tools: ToolMetadataSchema.optional(),
    inputTemplate: InputTemplateSchema.optional(),
    variants: z.array(EvalVariantSchema).optional(),
    baseline: z.string().min(1).optional(),
    metrics: z.array(MetricConfigSchema).optional(),
    judges: z.array(JudgeConfigSchema).optional(),
    pairwiseJudges: z.array(PairwiseJudgeConfigSchema).optional(),
    coworkSetup: CoworkSetupConfigSchema.optional(),
    results: z.object({ store: ResultStoreConfigSchema }).strict().optional(),
    telemetry: TelemetryConfigSchema.optional(),
    plugins: z.array(z.string().min(1)).optional(),
    extends: z.array(z.string().min(1)).optional(),
    settings: SettingsSectionsSchema.optional(),
    models: ModelDefaultsSchema.optional(),
    provider: z.string().optional(),
    concurrency: z.number().int().positive().optional(),
    trials: z.number().int().positive().optional(),
    maxCases: z.number().int().positive().optional(),
    timeout: z.number().int().positive().optional(),
    maxToolCalls: z.number().int().nonnegative().optional(),
    requireEvalEndpoint: z.boolean().optional(),
    /** Generation defaults for API clients; the client validates their range. */
    temperature: z.number().optional(),
    maxTokens: z.number().optional(),
    passThreshold: z.number().min(0).max(1).optional(),
    filterTags: z.array(z.string().min(1)).optional(),
    /**
     * Keep a recording of each trial's screen, on the clients that can
     * (ADR 0023): `"screen"`. Off by default. Needs
     * `"redactStoredResponses": false`.
     */
    record: z.enum(RECORD_MODES).optional(),
    /** The same controls, grouped: `run.trials`, `run.passThreshold`, ... */
    run: z
      .object({
        trials: z.number().int().positive().optional(),
        maxCases: z.number().int().positive().optional(),
        concurrency: z.number().int().positive().optional(),
        filterTags: z.array(z.string().min(1)).optional(),
        passThreshold: z.number().min(0).max(1).optional(),
        record: z.enum(RECORD_MODES).optional(),
        ...renamedKeys({
          iterations: 'trials',
          accuracyThreshold: 'passThreshold',
        }),
      })
      .strict()
      .optional(),
    redactStoredResponses: z.boolean().optional(),
    simulateWrites: z.boolean().optional(),
    allowMixedWriteModes: z.boolean().optional(),
    writes: z
      .record(z.string().min(1), z.enum(['unguarded', 'live']))
      .optional(),
    /**
     * USD per million tokens, by model, for clients that report tokens but not
     * cost. MST ships no prices: they change, and every estimate should be
     * traceable to a table someone chose.
     */
    /**
     * The most trials that may run at once across a runner's shards,
     * per LLM provider (`anthropic`, `openai`, ...) and per server label, so
     * shards don't trip rate limits (ADR 0004).
     */
    limits: z
      .object({
        providers: z
          .record(z.string().min(1), z.number().int().positive())
          .optional(),
        servers: z
          .record(z.string().min(1), z.number().int().positive())
          .optional(),
      })
      .strict()
      .optional(),
    pricing: z
      .record(
        z.string().min(1),
        z
          .object({
            input: z.number().nonnegative(),
            output: z.number().nonnegative(),
            cacheRead: z.number().nonnegative().optional(),
            cacheWrite: z.number().nonnegative().optional(),
          })
          .strict()
      )
      .optional(),
    /** Removed; kept so validation can say what replaced it. */
    profile: z.unknown().optional(),
    ...renamedKeys(RENAMED_CONFIG_KEYS),
    ...removedKeys({ toolOverrides: TOOL_OVERRIDES_MOVED }),
  })
  // Unknown keys are mistakes (a misspelt control would be silently ignored).
  .strict();

export type EvalConfigInput = z.input<typeof EvalConfigSchema>;

/** Keys that belong to the eval config itself; a shared config can't set them. */
const CONFIG_OWN_KEYS = [
  'name',
  'datasets',
  'variants',
  'baseline',
  'plugins',
  'extends',
  'settings',
  'models',
] as const;

/**
 * The eval config settings a plugin shares in `configs`. An eval config applies one
 * with `extends: ["<namespace>/config/<name>"]`. Unknown keys are rejected.
 */
const PluginConfigSchema = EvalConfigSchema.pick({
  servers: true,
  client: true,
  model: true,
  clientOptions: true,
  host: true,
  toolMap: true,
  inputTemplate: true,
  metrics: true,
  judges: true,
  pairwiseJudges: true,
  coworkSetup: true,
  results: true,
  telemetry: true,
  provider: true,
  concurrency: true,
  trials: true,
  maxCases: true,
  record: true,
  timeout: true,
  maxToolCalls: true,
  tools: true,
  requireEvalEndpoint: true,
  pricing: true,
  limits: true,
  passThreshold: true,
  temperature: true,
  maxTokens: true,
  redactStoredResponses: true,
  simulateWrites: true,
  allowMixedWriteModes: true,
  writes: true,
}).strict();

/** A plugin's shared config: any eval config setting but its name, datasets, variants, plugins and extends. */
export type PluginConfig = z.input<typeof PluginConfigSchema>;

/** A parsed shared config: judge, metric and store shorthands are tagged configs. */
export type ParsedPluginConfig = Omit<
  z.output<typeof PluginConfigSchema>,
  'judges' | 'pairwiseJudges' | 'metrics' | 'results'
> & {
  judges?: ExtensionConfig[];
  pairwiseJudges?: ExtensionConfig[];
  metrics?: ExtensionConfig[];
  results?: { store: ExtensionConfig };
};

/** Parse a shared config; `label` names it in errors. */
export function parsePluginConfig(
  value: unknown,
  label: string
): ParsedPluginConfig {
  if (value && typeof value === 'object') {
    const own = CONFIG_OWN_KEYS.filter((key) => key in value);
    if ('arms' in value)
      throw new Error(
        `${label}: \`arms\` is now \`variants\`, which a shared config can't set.`
      );
    if (own.length > 0) {
      throw new Error(
        `${label} can't set ${own.map((key) => `"${key}"`).join(', ')}: an eval config's ${CONFIG_OWN_KEYS.join(', ')} are its own.`
      );
    }
  }
  const result = PluginConfigSchema.safeParse(value);
  if (!result.success)
    throw new Error(`Invalid ${label}: ${result.error.message}`);
  const { judges, pairwiseJudges, metrics, results, ...settings } = result.data;
  return {
    ...settings,
    ...(judges ? { judges: judges.map(normalizeExtension) } : {}),
    ...(pairwiseJudges
      ? { pairwiseJudges: pairwiseJudges.map(normalizeExtension) }
      : {}),
    ...(metrics ? { metrics: metrics.map(normalizeExtension) } : {}),
    ...(results
      ? { results: { store: normalizeExtension(results.store) } }
      : {}),
  };
}

function normalizeDataset(
  value: z.output<typeof DatasetConfigSchema>
): DatasetConfig {
  if (typeof value === 'string')
    return isDatasetReference(value)
      ? { type: value }
      : { type: 'file', path: value };
  return value as DatasetConfig;
}

function normalizeExtension(value: string | TaggedConfig): ExtensionConfig {
  return typeof value === 'string' ? { type: value } : value;
}

function normalizeConfig(value: z.output<typeof EvalConfigSchema>): EvalConfig {
  return {
    ...value,
    datasets: value.datasets.map(normalizeDataset),
    metrics: value.metrics?.map(normalizeExtension),
    judges: value.judges?.map(normalizeExtension),
    pairwiseJudges: value.pairwiseJudges?.map(normalizeExtension),
    results: value.results
      ? { ...value.results, store: normalizeExtension(value.results.store) }
      : undefined,
    variants: value.variants?.map((variant) => ({
      ...variant,
      metrics: variant.metrics?.map(normalizeExtension),
      judges: variant.judges?.map(normalizeExtension),
    })),
  } as EvalConfig;
}

/** Where an eval config's relative paths are looked up. */
export interface ConfigDirs {
  /** The eval config's own directory: relative paths resolve here first. */
  configDir?: string;
  /** The run's root (`--root-dir`): the fallback for paths not found by the eval config. */
  rootDir?: string;
}

/**
 * An input an eval config names (a dataset, a plugin): relative to the
 * eval config's directory, then to `rootDir`, whichever has it; the eval config's
 * directory when neither does, so the error names the expected place.
 */
export function resolveConfigPath(target: string, dirs: ConfigDirs): string {
  if (path.isAbsolute(target)) return target;
  const candidates = [dirs.configDir, dirs.rootDir]
    .filter((dir): dir is string => dir !== undefined)
    .map((dir) => path.resolve(dir, target));
  return (
    candidates.find((candidate) => fs.existsSync(candidate)) ??
    candidates[0] ??
    path.resolve(target)
  );
}

/** Resolve paths for the built-in file and directory dataset sources. */
export function resolveDatasetPaths(
  evalConfig: EvalConfig,
  rootDir = process.cwd(),
  configDir?: string
): string[] {
  return evalConfig.datasets.flatMap((dataset) => {
    if (dataset.type !== 'file' && dataset.type !== 'dir') return [];
    if (typeof dataset.path !== 'string') {
      throw new Error(`Dataset source "${dataset.type}" requires a path.`);
    }
    return [resolveConfigPath(dataset.path, { configDir, rootDir })];
  });
}

export interface LoadEvalConfigOptions {
  rootDir?: string;
  /** The eval config's directory; `loadEvalConfig` sets it from the path. */
  configDir?: string;
  skipDatasetValidation?: boolean;
  /**
   * For `loadEvalConfig`: the repo's `mst.config.json`, whose settings and
   * models the eval config's own replace. Default: the nearest one at or
   * above the eval config's directory, up to the repository root. `false`
   * reads no file at all (not the user's, nor `--mst-config`), as for an
   * eval config a run sent with its settings and models already in it.
   */
  settingsFile?: string | false;
}

export function loadEvalConfigFromObject(
  value: unknown,
  options: LoadEvalConfigOptions = {}
): EvalConfig {
  const evalConfig = normalizeConfig(EvalConfigSchema.parse(value));
  if (options.skipDatasetValidation) return evalConfig;

  for (const datasetPath of resolveDatasetPaths(
    evalConfig,
    options.rootDir,
    options.configDir
  )) {
    if (!fs.existsSync(datasetPath)) {
      throw new Error(`Dataset path not found: ${datasetPath}`);
    }
  }
  return evalConfig;
}

export function loadEvalConfig(
  configPath: string,
  options: LoadEvalConfigOptions = {}
): EvalConfig {
  const absolutePath = path.isAbsolute(configPath)
    ? configPath
    : path.resolve(process.cwd(), configPath);
  if (!fs.existsSync(absolutePath)) {
    throw new Error(`Eval config not found: ${absolutePath}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(absolutePath, 'utf8'));
  } catch (error) {
    throw new Error(
      `Eval config ${absolutePath} isn't valid JSON: ${(error as Error).message}`,
      { cause: error }
    );
  }
  const evalConfig = loadEvalConfigFromObject(raw, {
    ...options,
    rootDir: options.rootDir ?? path.dirname(absolutePath),
    configDir: path.dirname(absolutePath),
  });
  if (options.settingsFile === false) return evalConfig;
  const settingsFile =
    options.settingsFile ?? findSettingsFile(path.dirname(absolutePath));
  return withConfigFiles(evalConfig, {
    user: readUserConfigFile(),
    repo: settingsFile ? readConfigFile(settingsFile) : undefined,
    override: configOverrideFile()
      ? readConfigFile(configOverrideFile()!)
      : undefined,
  });
}

/**
 * An eval config with its `mst.config.json` files applied: settings by
 * namespace and models entry by entry, the repo's under the eval config's
 * own and the `--mst-config` file's over them; the user's models under
 * everything (ADR 0008, ADR 0015).
 */
function withConfigFiles(
  evalConfig: EvalConfig,
  files: { user?: ModelDefaults; repo?: ConfigFile; override?: ConfigFile }
): EvalConfig {
  // Unchanged when no file sets anything, so its contentHash stays the same.
  let result = evalConfig;
  if (files.repo?.settings || files.override?.settings) {
    const settings = mergeSettings(
      mergeSettings(files.repo?.settings, evalConfig.settings),
      files.override?.settings
    );
    if (settings) result = { ...result, settings };
  }
  if (files.user || files.repo?.models || files.override?.models) {
    const models = mergeModelDefaults(
      files.user,
      files.repo?.models,
      evalConfig.models,
      files.override?.models
    );
    if (models) result = { ...result, models };
  }
  return result;
}
