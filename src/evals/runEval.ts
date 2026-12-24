import { isDeepStrictEqual } from 'node:util';
import { RUN_FORMAT } from './resultFormat.js';
import { writeRunReport } from './runReport.js';
import {
  assertUniqueCaseIds,
  assertUniqueVariantNames,
  datasetContentHash,
  newRunId,
  runsDirectory,
  writeLatest,
  readLatestRunId,
  writeRun,
  writeTrial,
  type RunFacts,
  type RunRecord,
  type JudgeRecord,
  type PluginRecord,
  findRunDirectory,
  RUN_ID_PATTERN,
  type GradeShardRecord,
  nextRegradeId,
  readRunDirectory,
  readRunTrials,
  trialArtifactsPath,
} from './runFormat.js';
import {
  withCopiedArtifacts,
  withoutTrialArtifacts,
} from './trialArtifacts.js';
import { completeCases, endingOf, resumeCollects } from './trialEnding.js';
import {
  assertReplayedCases,
  assertStoredArtifacts,
  replayExecutor,
  replayedCases,
  replayedVariants,
  runReplay,
  type RunReplay,
} from './replay.js';
import { rejectRenamedOptions } from './renamedKeys.js';
import { configIdentity } from './configIdentity.js';
import { resolveConfigExtends } from './configExtends.js';
import { sumUsage } from '../utils/usageUtils.js';
import { sumJudgeUsage } from '../judge/judgeContract.js';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createMCPClientForConfig,
  closeMCPClient,
} from '../mcp/clientFactory.js';
import { createMCPFixture } from '../mcp/fixtures/mcpFixture.js';
import type { MCPConfig } from '../config/mcpConfig.js';
import {
  isHttpConfig,
  mcpServerLabel,
  usesClientResolvedFields,
} from '../config/mcpConfig.js';
import {
  variantEvalConfig,
  variantToolMetadata,
  loadEvalConfig,
  type DatasetConfig,
  type EvalVariant,
  type EvalConfig,
  type ClientConfig,
  type ModelPricing,
  type ConnectorServerConfig,
  type ExtensionConfig,
  transportServers,
} from './evalConfig.js';
import {
  DEFAULT_CLIENT,
  clientFieldsOf,
  clientOf,
  clientPatchOf,
} from './clientFields.js';
import { bareClientName, resolveClientName } from './clientNames.js';
import type {
  EvaluationVariantResult,
  EvaluationSummary,
  ClientDefinition,
  ClientRunResult,
  TranscriptEvidence,
  RunSelection,
  RunTelemetry,
} from './evalFrameworkTypes.js';
import {
  clientEnvironment,
  type ClientEnvironment,
} from './mstClient/clientOptions.js';
import { executedTrialResult, runEvalDataset } from './evalRunner.js';
import { passRate } from './evalRunComparison.js';
import { buildVariantDeltas } from './variantDeltas.js';
import {
  batchTranscriptExecution,
  createEvalCaseExecutor,
} from './caseExecution.js';
import {
  caseJudgeBuiltinSlots,
  caseJudgesWithModels,
  judgeEntryIdentity,
  mergeEvalJudges,
  preflightCaseJudges,
  storedJudgesCurrent,
} from './grading.js';
import {
  builtinJudgeSlot,
  configuredJudgeModel,
} from '../judge/judgeModelDefaults.js';
import {
  apiBuiltinSlot,
  BuiltinModelUses,
  warnBuiltinModels,
  type BuiltinModelUse,
  type ModelDefaults,
} from '../llm/modelDefaults.js';
import type { CaseJudge } from './datasetTypes.js';
import {
  contentHash,
  judgeIdentity,
  judgeVersionFields,
} from '../judge/judgeIdentity.js';
import { getJudge } from '../judge/builtinJudges.js';
import { WriteRecordLedger, withWriteRecords } from './writeRecord.js';
import {
  assertWriteModes,
  launchedWriteMode,
  resolveWriteModes,
  type WriteMode,
} from './writeModes.js';
import type { RecordMode } from './recordModes.js';
import { mixedWriteComparisonSkipReason } from './mixedWriteComparison.js';
import { batchRequests, prepareClientBatch } from './prepareClientBatch.js';
import { readinessRetryDelaysMs } from './readinessCheck.js';
import { clientSecretValues, redactedClientRun } from './clientSecrets.js';
import type { EvalRunnerResult } from './evalRunner.js';
import {
  assertDatasetInputs,
  type EvalCase,
  type EvalDataset,
} from './datasetTypes.js';
import {
  assertNamedCases,
  narrowEvalCases,
  type CaseNarrowing,
} from './buildEvalDataset.js';
import type { EvalCaseResult } from '../types/reporter.js';
import type { UsageMetrics } from '../types/index.js';
import type { Plugin } from '../plugins/plugin.js';
import {
  settingsOfNamespace,
  type SettingsSections,
} from '../plugins/settings.js';
import { optionKey } from './optionKey.js';
import { installedPlugin } from '../plugins/extensions.js';
import { resolvePluginPackage } from '../plugins/loadPlugins.js';
import { assertDatasetNamespaces, loadEvalPlugins } from './evalPlugins.js';
import { loadDataset } from './builtinDatasetSources.js';
import {
  assertClientSupports,
  builtinClientDefaults,
  getClient,
} from './builtinClients.js';
import type { ToolSurfaceProxy } from './toolSurfaceProxy.js';
import { startToolSurfaceProxy } from './toolSurfaceProxyServer.js';
import {
  ServedToolsChangedError,
  listServedTools,
  servedToolsChange,
} from './servedTools.js';
import type { ListedServerTools } from './toolSurface.js';
import type { RunOptimization } from './runFormat.js';
import { carryLabels } from './labels.js';
import {
  collectInRunner,
  gatheredQueues,
  requestGroups,
  type GatheredResults,
  type RequestGroup,
  type ShardRecord,
} from './runners/shardedCollect.js';
import { gradeInRunner } from './runners/shardedGrade.js';
import {
  createRunStore,
  getResultStore,
  parseResultsFlag,
  resolveStorePaths,
} from './builtinResultStores.js';
import {
  LOCAL_GRADING,
  gradingComplete,
  gradingToResume,
  previousGrades,
  resumedGrading,
  type GradingSource,
  type StoredJudgesCurrent,
  type PreviousGrades,
} from './gradingSource.js';
import {
  fetchRun,
  storedRunIds,
  storeRunHistory,
  uploadRun,
  type RunStore,
} from './runStore.js';
import { compareWithPrevious, findPreviousRun } from './runBaseline.js';
import {
  localHistoryLocation,
  recordInHistory,
  storeHistoryLocation,
} from './runHistory.js';
import { costSource, estimateCosts } from './pricing.js';
import {
  pairwiseJudgeSpec,
  parseClientConfig,
  resolveResultStoreConfig,
  validateEvalConfig,
  inheritClient,
} from './configValidation.js';
import {
  comparePairwise,
  getPairwiseJudge,
  preflightPairwiseJudges,
} from './pairwiseComparison.js';
import type { JudgeCaseSource } from '../judge/judgeContract.js';
import {
  CORE_METRICS,
  computeMetrics,
  type MetricSpec,
  countTrialToolCalls,
  resolveMetric,
} from './metrics.js';
import {
  REDACT_STORED_RESPONSES_BY_DEFAULT,
  redactStoredResponses,
} from './resultStore.js';
import { createTraceExporter } from './telemetry/otlp.js';
import packageJson from '../../package.json' with { type: 'json' };
import {
  connectorDeclarations,
  connectorTokenSource,
  expandConnectorServers,
  startConnectorCredentials,
  type ConnectorCredentials,
} from './connectorServers.js';
import { credentialStoreFor } from '../auth/grants/stores.js';
import { resolveServerSecrets } from './serverSecrets.js';
import { isFirstPartyCowork } from './cowork/firstParty.js';
import type { CredentialStore } from '../auth/grants/types.js';
import {
  LOCAL_RUNNER,
  runnerOS,
  resolveRunner,
  type RecordedRunner,
  type ResolvedRunner,
} from './runners/builtinRunners.js';

export interface RunEvalOptions {
  configPath: string;
  rootDir?: string;
  /** Plugin specifiers from the CLI, added to the eval config's `plugins`. */
  pluginPaths?: string[];
  /** Plugin objects, added to the eval config's `plugins`. */
  plugins?: readonly Plugin[];
  /**
   * The `mst.config.json` the eval config's settings replace (ADR 0008).
   * Default: the nearest at or above the eval config. `false` reads none: a
   * worker's eval config came with its settings in it.
   */
  settingsFile?: string | false;
  outputDir?: string;
  secretsFile?: string;
  mcpConfig?: MCPConfig;
  dryRun?: boolean;
  /** Variant names to run, instead of all of them (`--variant`). */
  variant?: string | readonly string[];
  /** Case ids to run, instead of the config's selection (`--case`). */
  cases?: CaseNarrowing['cases'];
  /** Tags to select cases by, instead of the config's `filterTags` (`--filter-tag`). */
  filterTags?: CaseNarrowing['filterTags'];
  /** Cases per dataset, instead of the config's `maxCases` (`--max-cases`). */
  maxCases?: number;
  /** Trials per case, instead of the config's or the case's (`--trials`). */
  trials?: number;
  /**
   * Variants to run instead of the eval config's, validated the same way: a
   * list, or a function of the eval config's variants (after shared configs
   * apply), baseline first. The first variant given is the baseline: the
   * config's `baseline` doesn't apply. For optimizations that generate variants,
   * such as runToolOptimization's eval mode.
   */
  variants?:
    | EvalVariant[]
    | ((configVariants: readonly EvalVariant[]) => EvalVariant[]);
  redactStoredResponses?: boolean;
  /**
   * Keep a recording of each trial's screen (`mst run --record`; ADR 0023),
   * as the eval config's `record` does.
   */
  record?: RecordMode;
  /**
   * Grade the trials: assertions, judges and pairwise judges. `false` only
   * collects (`mst run --no-grade`): the run keeps its transcripts, with no
   * scores, for `mst grade` to grade later.
   * @default true
   */
  grade?: boolean;
  /**
   * Let writes reach the service on servers the eval config declares
   * `"writes": { "<label>": "live" }` (`mst run --allow-live-writes`; ADR
   * 0014). Without it, such a run doesn't start.
   */
  allowLiveWrites?: boolean;
  /** Skip the eval config's pairwise judges (tool optimization ranks variants itself). */
  skipPairwise?: boolean;
  /**
   * List each variant's servers' tools once, before any client starts, and
   * keep them in the run (`servedTools` on each of run.json's variants, and
   * on the result). A tool optimization compares them across its runs.
   */
  recordServedTools?: boolean;
  /**
   * With `recordServedTools`: what every variant's servers must serve. The
   * run fails before any client starts when they serve other tool metadata
   * (a tool optimization's rounds must see its baseline's tools).
   */
  expectedServedTools?: readonly ListedServerTools[];
  /**
   * Called once before any client starts, with what run.json will record
   * about the run's datasets, judges and variants. Throwing stops the run
   * there, before it costs anything (a tool optimization's round refuses a
   * setup that differs from its baseline's).
   */
  beforeCollect?: (planned: PlannedRun) => void;
  /**
   * The tool optimization this run is for, recorded in run.json. Such a run
   * never becomes the eval's latest run.
   */
  optimization?: RunOptimization;
  /**
   * Write the run's report (`report/`, about 650 KB of reporter UI plus the
   * run's data). `mst open` writes a missing report when it opens a run.
   * @default true
   */
  report?: boolean;
  /**
   * Where connector servers' grants are (`mst auth` puts them there).
   * Default: the store `store` names.
   */
  credentialStore?: CredentialStore;
  /**
   * The eval config's datasets, already loaded where the run was started,
   * one per source in order (`--detach`, ADR 0007): a coordinator machine
   * then needs no dataset credentials. Each keeps the origin it loaded with.
   */
  loadedDatasets?: readonly EvalDataset[];
  /**
   * `--store`: a directory, or a plugin's `<namespace>/credential-store/<name>`,
   * resolved once the eval's plugins are loaded. Default:
   * `~/.mcp-server-tester/grants`.
   */
  store?: string;
  /** Where to collect trials (`--runner`). Default: `local`. */
  runner?: string;
  /** The runner's options (`--runner-option key=value`), as strings. */
  runnerOptions?: Readonly<Record<string, string>>;
  /**
   * The result store that keeps the run (`--results`), instead of the eval
   * config's `results.store`: `gs://<bucket>/<prefix>`, `file:<dir>`, or a
   * store extension, `<namespace>/result-store/<name>`.
   */
  results?: string;
}

/** What a run will record about its setup, before any client starts (`beforeCollect`). */
export interface PlannedRun {
  datasets: Array<{ name: string; contentHash: string }>;
  judges: Array<{ type: string; level: string; optionsHash: string }>;
  /** Each variant's setup, as run.json's variants record it. */
  variants: Array<{ name: string } & Record<string, unknown>>;
}

export interface RunEvalResult {
  evalConfig: EvalConfig;
  outputDir: string;
  /** The result store the run was saved to, when it has one. */
  storedIn?: string;
  /** Where the trials were (or, in a dry run, would be) collected. */
  runner: RecordedRunner;
  datasets: Array<{
    source: DatasetConfig;
    dataset?: EvalDataset;
    result?: EvalRunnerResult;
  }>;
  summary: EvaluationSummary;
  /** A regrade's source: the run whose transcripts it graded. */
  gradedFrom?: string;
  /** Each variant's servers' tools, by variant name, with `recordServedTools`. */
  servedTools?: Record<string, ListedServerTools[]>;
}

/** A secrets file's values: JSON, or dotenv-style `KEY=value` lines. */
export async function loadSecretsFile(
  secretsFile: string
): Promise<Record<string, string>> {
  const raw = await fs.readFile(secretsFile, 'utf8');
  let entries: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Secrets JSON must contain an object.');
    }
    entries = parsed as Record<string, unknown>;
  } catch {
    entries = {};
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const equals = line.indexOf('=');
      if (equals < 1) continue;
      const key = line.slice(0, equals).trim();
      const value = line
        .slice(equals + 1)
        .trim()
        .replace(/^['"]|['"]$/g, '');
      entries[key] = value;
    }
  }
  return Object.fromEntries(
    Object.entries(entries).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string'
    )
  );
}

function assertEvalEndpoint(server: MCPConfig, evalConfig: EvalConfig): void {
  if (!evalConfig.requireEvalEndpoint) return;
  // A client-resolved stdio server declares the endpoint it targets as `url`.
  const endpoint = isHttpConfig(server) ? server.serverUrl : server.url;
  if (endpoint === undefined) return;
  const pathname = new URL(endpoint).pathname;
  if (!/\/eval(?:\/|$)/.test(pathname)) {
    throw new Error(
      `Evaluation requires an /eval MCP endpoint; received "${endpoint}".`
    );
  }
}

function selectedVariants(
  evalConfig: EvalConfig,
  names?: string | readonly string[]
): EvalVariant[] {
  const variants = evalConfig.variants?.length
    ? evalConfig.variants
    : [{ name: 'default' } satisfies EvalVariant];
  const wanted = typeof names === 'string' ? [names] : (names ?? []);
  if (wanted.length === 0) return variants;
  const missing = wanted.filter(
    (name) => !variants.some((variant) => variant.name === name)
  );
  if (missing.length)
    throw new Error(
      `No variant ${missing.map((name) => `"${name}"`).join(', ')} in the eval config. Variants: ${variants.map((variant) => variant.name).join(', ')}.`
    );
  // In the config's order, so the baseline stays first when it is selected.
  return variants.filter((variant) => wanted.includes(variant.name));
}

/** What narrowed this run at run time, or undefined for a full run. */
function runSelection(options: RunEvalOptions): RunSelection | undefined {
  const variants =
    typeof options.variant === 'string'
      ? [options.variant]
      : options.variant?.length
        ? [...options.variant]
        : undefined;
  const selection: RunSelection = {
    ...(variants ? { variants: [...new Set(variants)].sort() } : {}),
    ...(options.cases?.length
      ? { cases: [...new Set(options.cases)].sort() }
      : {}),
    ...(options.filterTags?.length
      ? { filterTags: [...new Set(options.filterTags)].sort() }
      : {}),
    ...(options.maxCases !== undefined ? { maxCases: options.maxCases } : {}),
    ...(options.trials !== undefined ? { trials: options.trials } : {}),
  };
  return Object.keys(selection).length ? selection : undefined;
}

function selectionHashOf(selection: RunSelection): string {
  return createHash('sha256').update(JSON.stringify(selection)).digest('hex');
}

/** Warns about each variant whose trials can't keep a recording (ADR 0023). */
function warnUnrecordedVariants(
  evalConfig: EvalConfig,
  variants: readonly EvalVariant[],
  os: NodeJS.Platform | undefined
): void {
  for (const variant of variants) {
    const { type } = (clientPatchOf(variant) ??
      clientPatchOf(evalConfig) ?? { type: DEFAULT_CLIENT }) as ClientConfig;
    if (!getClient(type).recordsScreen)
      console.warn(
        `[mst] Variant "${variant.name}" runs client "${type}", which can't record its screen: its trials keep no recording.`
      );
    else if (os === 'darwin')
      console.warn(
        `[mst] Variant "${variant.name}" runs on macOS, where MST records no screen: its trials keep an unavailable recording.`
      );
  }
}

function resolveClient(
  evalConfig: EvalConfig,
  variant: EvalVariant,
  servers: MCPConfig[],
  env: ClientEnvironment
) {
  // Validated levels hold their resolved client, model included.
  const declaration = (clientPatchOf(variant) ??
    clientPatchOf(evalConfig) ?? { type: DEFAULT_CLIENT }) as ClientConfig;
  const definition: ClientDefinition = getClient(declaration.type);
  const config = builtinClientDefaults(
    declaration.type,
    {
      ...declaration,
      env: clientEnvironment(
        { env: declaration.env as ClientEnvironment | undefined },
        { env }
      ),
    },
    servers,
    evalConfig.models
  );
  return { definition, declaration, config };
}

/**
 * The built-in clients that run a variant's cases as one batch in one app
 * (`requireIdenticalClientSettings` checks it when the batch starts), so
 * every case runs with the variant's client settings. A case that names one
 * of them in a variant on another client runs on its own locally and in a
 * batch of the cases with its settings in a runner, so it needs no
 * check.
 */
const ONE_APP_PER_VARIANT: ReadonlySet<string> = new Set([
  'cowork',
  'chatgpt',
  'codex-app',
]);

/**
 * Throws when a case in a variant on a client that runs every case of a
 * variant in one app (ADR 0011) names another client, or sets client settings
 * that differ from the variant's. Both are as their schemas parsed them, so a
 * case that repeats the variant's settings passes. The message names the
 * fields that differ.
 */
function assertCaseUsesVariantClient(
  variantClient: ClientConfig,
  caseClient: ClientConfig,
  context: string
): void {
  const client = bareClientName(variantClient.type);
  if (!ONE_APP_PER_VARIANT.has(client)) return;
  // prepareClientBatch refuses to mix client types in a batch.
  if (bareClientName(caseClient.type) !== client)
    throw new Error(
      `${context} sets its own \`client\`, which client "${client}" can't honour: it runs a variant's cases in one app. Use a variant for a different client.`
    );
  const fields = [
    ...new Set([...Object.keys(variantClient), ...Object.keys(caseClient)]),
  ]
    .filter(
      (key) =>
        key !== 'type' &&
        !isDeepStrictEqual(variantClient[key], caseClient[key])
    )
    .map((key) => (key === 'model' ? 'model' : `clientOptions.${key}`));
  if (!fields.length) return;
  throw new Error(
    `${context} sets its own ${fields.map((field) => `\`${field}\``).join(', ')}, which client "${client}" can't honour: it runs a variant's cases in one app, with the variant's settings. Use a variant for a different setting.`
  );
}

/**
 * Every case that names its own client, in every variant: that client can honour the
 * variant's servers, tool variants and concurrency, and a client that runs a
 * variant's cases in one app gets the variant's settings. Checked before
 * anything runs.
 */
function assertCaseClients(
  evalConfig: EvalConfig,
  rawConfig: EvalConfig,
  variants: EvalVariant[],
  datasets: EvalDataset[],
  os: NodeJS.Platform | undefined,
  runner: string | undefined
): void {
  for (const variant of variants) {
    const rawVariant = rawConfig.variants?.find(
      (candidate) => candidate.name === variant.name
    );
    const declaration = inheritClient(
      clientOf(rawConfig),
      clientPatchOf(rawVariant) ?? {}
    );
    let variantClient: ClientConfig | undefined;
    for (const dataset of datasets) {
      for (const evalCase of dataset.cases) {
        const casePatch = clientPatchOf(evalCase);
        if (!casePatch) continue;
        const context = `Case "${evalCase.id}" in variant "${variant.name}"`;
        const caseClient = parseClientConfig(
          inheritClient(declaration, casePatch),
          rawConfig
        );
        assertClientSupports(caseClient, {
          servers: transportServers(variant.servers ?? evalConfig.servers),
          tools: variant.tools ?? evalConfig.tools,
          concurrency: evalConfig.concurrency,
          context,
          os,
          ...(runner !== undefined ? { runner } : {}),
        });
        variantClient ??= parseClientConfig(declaration, rawConfig);
        assertCaseUsesVariantClient(variantClient, caseClient, context);
      }
    }
  }
}

const EVIDENCE_STRENGTH: TranscriptEvidence[] = [
  'none',
  'observed',
  'structured',
];

/** The weakest evidence among a variant's cases: what its transcript metrics rest on. */
function variantEvidence(
  results: EvalCaseResult[]
): TranscriptEvidence | undefined {
  const levels = results
    .map((result) => result.transcriptEvidence)
    .filter((level): level is TranscriptEvidence => level !== undefined);
  return EVIDENCE_STRENGTH.find((level) => levels.includes(level));
}

/**
 * After every variant has run: compare each variant with the baseline, case
 * by case, with the eval config's `pairwiseJudges`, and record the result on
 * the variant. Skipped, with a note, when the baseline didn't run (`--variant`).
 * Returns the pairwise judges' usage.
 */
async function comparePairwiseVariants(
  evalConfig: EvalConfig,
  variantResults: EvaluationVariantResult[],
  cases: readonly EvalCase[],
  grading: GradingSource,
  writeModes: ReadonlyMap<string, Record<string, WriteMode>>
): Promise<Partial<UsageMetrics> | undefined> {
  const judges = (evalConfig.pairwiseJudges ?? [])
    .map((entry) => pairwiseJudgeWithModel(entry, evalConfig.models))
    .map(pairwiseJudgeSpec);
  if (judges.length === 0) return undefined;
  // Validation put the baseline first.
  const baselineName = evalConfig.variants?.[0]?.name ?? 'default';
  const baseline = variantResults.find(
    (variant) => variant.name === baselineName
  );
  if (!baseline) {
    console.warn(
      `[mst] The baseline "${baselineName}" didn't run, so no pairwise judge compared the variants with it.`
    );
    return undefined;
  }
  const candidates = variantResults.filter((variant) => variant !== baseline);
  const byId = new Map<string, JudgeCaseSource>(
    cases.map((evalCase) => [evalCase.id, evalCase])
  );
  // A case whose client errored on either side has nothing to compare; one
  // a grader couldn't score still has the client's answer.
  const ran = (variant: EvaluationVariantResult) =>
    (variant.result?.caseResults ?? []).filter(
      (result) => !result.error || result.gradingError !== undefined
    );
  for (const candidate of candidates)
    candidate.pairwise = await comparePairwise({
      baseline: { name: baseline.name, caseResults: ran(baseline) },
      candidate: { name: candidate.name, caseResults: ran(candidate) },
      judges,
      cases: byId,
      mixedWriteSkipReason: (baselineResult, candidateResult) =>
        mixedWriteComparisonSkipReason(
          baselineResult,
          candidateResult,
          writeModes.get(baseline.name),
          writeModes.get(candidate.name),
          evalConfig.allowMixedWriteModes === true
        ),
      concurrency: evalConfig.concurrency,
      ...(evalConfig.settings ? { settings: evalConfig.settings } : {}),
      ...(grading !== LOCAL_GRADING
        ? {
            judgeCase: (caseId, judges, judge) =>
              grading.pairwise(
                { kind: 'pairwise', candidate: candidate.name, caseId },
                judges,
                judge
              ),
          }
        : {}),
    });
  return sumJudgeUsage(candidates.map((variant) => variant.pairwise?.usage));
}

/**
 * What a variant runs with, for run.json and the report's "What differs":
 * its client, model and client options, tool metadata, input template and
 * judges. Client options whose names suggest credentials, and any that
 * aren't plain values, are replaced by a hash.
 */
function variantSetup(
  evalConfig: EvalConfig,
  declared: EvalVariant | undefined,
  runKey: Buffer
): Record<string, unknown> {
  const client = declared?.client ?? evalConfig.client;
  const model = declared?.model ?? evalConfig.model;
  // A variant's options add to the eval config's when it keeps the client.
  const options =
    declared?.client === undefined || declared.client === evalConfig.client
      ? { ...evalConfig.clientOptions, ...declared?.clientOptions }
      : { ...declared.clientOptions };
  const tools = declared?.tools ?? evalConfig.tools;
  const inputTemplate = declared?.inputTemplate ?? evalConfig.inputTemplate;
  const judges = (declared?.judges ?? evalConfig.judges ?? []).map((judge) =>
    typeof judge === 'string' ? judge : judge.type
  );
  return {
    ...(declared?.description ? { description: declared.description } : {}),
    ...(typeof client === 'string' ? { client } : {}),
    ...(typeof model === 'string' ? { model } : {}),
    ...(Object.keys(options).length
      ? { clientOptions: recordableOptions(options, runKey) }
      : {}),
    ...(tools ? { tools } : {}),
    ...(inputTemplate ? { inputTemplate } : {}),
    ...(judges.length ? { judges } : {}),
  };
}

/** What collected a variant's transcripts, which a regrade keeps from its source run. */
const COLLECTED_SETUP = [
  'servers',
  'client',
  'model',
  'clientOptions',
  'tools',
  'inputTemplate',
] as const;

/**
 * A regrade's record of a variant: `setup` as the eval config has it now,
 * with what collected the transcripts taken from the source run's record.
 * Its hashed options stay as the source hashed them, under the source's key.
 */
function collectedSetup(
  setup: Record<string, unknown>,
  source: RunRecord['variants'][number]
): Record<string, unknown> {
  const collected: Record<string, unknown> = { ...setup };
  for (const field of COLLECTED_SETUP) {
    delete collected[field];
    if (source[field] !== undefined) collected[field] = source[field];
  }
  // An rc.0 run on a runner recorded a connector's URL as declared, with
  // any credentials in it: they aren't copied into a new run.
  if (Array.isArray(collected.servers))
    collected.servers = collected.servers.map((server: unknown) =>
      server &&
      typeof server === 'object' &&
      'connector' in server &&
      typeof (server as { url?: unknown }).url === 'string'
        ? recordedDeclaration(server as ConnectorServerConfig)
        : server
    );
  return collected;
}

/**
 * A case's judges as its variant grades them: the case's and the variant's
 * eval config judges (a variant's replace the config's), the case's
 * settings winning for a judge in both, with the eval's configured default
 * models written in (ADR 0015). `rawJudges` are the config judges as
 * written. Empty when neither changes the case's judges.
 */
function variantCaseJudges(
  evalCase: EvalCase,
  configJudges: EvalConfig['judges'],
  rawJudges: EvalConfig['judges'],
  models: ModelDefaults | undefined
): Pick<EvalCase, 'judges'> {
  const judges = configJudges?.length
    ? mergeEvalJudges(
        evalCase,
        configJudges,
        (rawJudges ?? []) as Array<Record<string, unknown>>
      )
    : models
      ? evalCase.judges
      : undefined;
  return judges ? { judges: caseJudgesWithModels(judges, models) } : {};
}

/** The clients that drive a desktop app with the macOS Computer Use planner. */
const PLANNER_CLIENTS = new Set(['cowork', 'chatgpt', 'codex-app']);

/**
 * MST's built-in models a run uses because no option, eval config or
 * `mst.config.json` sets one (ADR 0015), from the clients and judges each
 * case runs on, the eval config's pairwise judges, and a regrade's source
 * run's client entries.
 */
function runBuiltinModels(input: {
  evalConfig: EvalConfig;
  cases: ReadonlyArray<{
    client: ClientConfig | undefined;
    judges: readonly CaseJudge[];
  }>;
  pairwise: boolean;
  plannerHere: boolean;
  env: Record<string, string | undefined>;
  source?: readonly BuiltinModelUse[];
}): BuiltinModelUse[] {
  const models = input.evalConfig.models;
  const uses = new BuiltinModelUses();
  const clients = new Set<string>();
  for (const { client, judges } of input.cases) {
    for (const { judge, slot } of caseJudgeBuiltinSlots(judges))
      uses.add(slot, `judge ${judge}`);
    if (!client) continue;
    // Each declaration once: most cases share their variant's.
    const key = JSON.stringify(client);
    if (clients.has(key)) continue;
    clients.add(key);
    const type = bareClientName(resolveClientName(client.type));
    if (type === 'api') {
      const slot = apiBuiltinSlot(
        client as { model?: unknown; provider?: unknown },
        models
      );
      if (slot) uses.add(slot, 'api client');
    }
    const clientEnv = client.env as Record<string, unknown> | undefined;
    if (
      PLANNER_CLIENTS.has(type) &&
      input.plannerHere &&
      client.computerUseModel === undefined &&
      models?.computerUse === undefined &&
      (clientEnv?.MST_COWORK_CUA_MODEL ?? input.env.MST_COWORK_CUA_MODEL) ===
        undefined
    )
      uses.add({ kind: 'computerUse' }, `${type} client`);
  }
  if (input.pairwise)
    for (const entry of input.evalConfig.pairwiseJudges ?? []) {
      const filled = pairwiseJudgeWithModel(entry, models);
      let definition: ReturnType<typeof getPairwiseJudge>;
      try {
        definition = getPairwiseJudge(filled.type);
      } catch {
        continue;
      }
      const slot = builtinJudgeSlot(
        definition,
        pairwiseJudgeSpec(filled).options
      );
      if (slot) uses.add(slot, `pairwise judge ${filled.type}`);
    }
  const own = uses.list();
  // A regrade grades again; its clients' entries are its source's.
  const fromSource = (input.source ?? []).filter(
    (use) =>
      !use.setting.startsWith('models.judge.') &&
      !use.setting.startsWith('models.agentJudge.')
  );
  return [...fromSource, ...own].sort((a, b) =>
    a.setting.localeCompare(b.setting)
  );
}

/**
 * An eval config pairwise judge entry with the configured default model
 * written in, when its options name none (ADR 0015).
 */
function pairwiseJudgeWithModel(
  entry: ExtensionConfig,
  models: ModelDefaults | undefined
): ExtensionConfig {
  if (!models) return entry;
  let definition: ReturnType<typeof getPairwiseJudge>;
  try {
    definition = getPairwiseJudge(entry.type);
  } catch {
    return entry;
  }
  const model = configuredJudgeModel(
    definition,
    pairwiseJudgeSpec(entry).options,
    models
  );
  return model === undefined ? entry : { ...entry, model };
}

/** A URL without its credentials, query and fragment; undefined when it isn't one. */
function strippedUrl(text: string): string | undefined {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return url.toString();
}

/**
 * A connector server as run.json records it: its declaration, with the
 * URL's credentials, query and fragment dropped (and a URL that doesn't
 * parse left out).
 */
export function recordedDeclaration(
  declaration: ConnectorServerConfig
): ConnectorServerConfig {
  if (!declaration.url) return declaration;
  const { url: declared, ...rest } = declaration;
  const url = strippedUrl(declared);
  return url ? { ...rest, url } : rest;
}

/** Option names that suggest a credential, a location or a header. */
const SENSITIVE_OPTION =
  /key|token|secret|password|passwd|auth|credential|cookie|bearer|session|jwt|sig|pat$|url|uri|header|env/i;

/** Values that look like a URL, a long token, or a key=value pair. */
const SENSITIVE_VALUE = /:\/\/|=|^[A-Za-z0-9_\-.~+/]{24,}$/;

/**
 * A variant's client options as run.json records them: numbers, booleans
 * and short strings whose name and value don't suggest a credential are
 * kept; everything else is replaced by an HMAC under the eval's option key
 * (`optionKey`), so the eval's runs and variants can be compared but values
 * can't be guessed without the key.
 */
export function recordableOptions(
  options: Record<string, unknown>,
  runKey: Buffer
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(options).map(([key, value]) => {
      const safe =
        !SENSITIVE_OPTION.test(key) &&
        (value === null ||
          typeof value === 'number' ||
          typeof value === 'boolean' ||
          (typeof value === 'string' &&
            value.length <= 64 &&
            !SENSITIVE_VALUE.test(value)));
      return [
        key,
        safe
          ? value
          : `hmac:${createHmac('sha256', runKey)
              .update(JSON.stringify(value) ?? '')
              .digest('hex')
              .slice(0, 16)}`,
      ];
    })
  );
}

/** The judges a run used, by name and level, each with a hash of its options. */
/**
 * `mst grade --resume` keeps a run's verdicts, so it grades with what gave
 * them: the same judges and pairwise judges, with the same options, and the
 * same cases (whose own judges, references and thresholds are in their
 * datasets). Throws, saying what changed, when anything did.
 */
function assertResumable(
  replay: RunReplay,
  judges: ReturnType<typeof judgeRecords>,
  datasets: readonly EvalDataset[]
): void {
  const { run } = replay;
  const fullRegrade = `Grade it again in full, without --resume: \`mst grade ${run.runId}\`.`;
  const recorded = run.judges ?? [];
  const withoutIdentity = (records: readonly JudgeRecord[]) =>
    // What older runs don't record: a run graded before MST recorded them
    // can still be resumed. A judge's version is only for reading: its
    // identity, compared below, covers it.
    records.map(
      ({
        identity: _identity,
        unversioned: _unversioned,
        version: _version,
        ...record
      }) => record
    );
  if (
    JSON.stringify(withoutIdentity(recorded)) !==
    JSON.stringify(withoutIdentity(judges))
  )
    throw new Error(
      `The eval config's judges or their options changed since run ${run.runId} was graded, so its verdicts can't be kept. ${fullRegrade}`
    );
  // A run graded before MST recorded identities has none to compare.
  if (
    recorded.some(
      (record, index) =>
        record.identity !== undefined &&
        record.identity !== judges[index]?.identity
    )
  )
    throw new Error(
      `A judge changed since run ${run.runId} was graded (its version, its plugin's version or settings, or its options' defaults), so its verdicts can't be kept. ${fullRegrade}`
    );
  for (const dataset of datasets) {
    const recorded = run.datasets.find((item) => item.name === dataset.name);
    if (!recorded) continue;
    // run.json records a dataset as the first variant that ran it selected
    // it: a regrade with each case's trial count, a run graded as it ran
    // with its cases as the dataset has them.
    const hashes = [...replay.trials.keys()].flatMap((variant) => {
      const replayed = replayedCases(dataset, replay, variant);
      const ids = new Set(replayed.cases.map((evalCase) => evalCase.id));
      return [
        datasetContentHash(replayed),
        datasetContentHash({
          ...dataset,
          cases: dataset.cases.filter((evalCase) => ids.has(evalCase.id)),
        }),
      ];
    });
    if (!hashes.includes(recorded.contentHash))
      throw new Error(
        `Dataset "${dataset.name}" changed since run ${run.runId} was graded (a case's input, expected answer or judges), so its verdicts can't be kept. ${fullRegrade}`
      );
  }
}

/**
 * The identity of the judge an eval config entry runs, as its scores record
 * it (ADR 0009). Undefined when the judge's plugin isn't loaded here.
 */
function entryIdentity(
  level: string,
  entry: unknown,
  settings: SettingsSections | undefined,
  models: ModelDefaults | undefined
): string | undefined {
  const config = (typeof entry === 'string' ? { type: entry } : entry) as {
    type: string;
  } & Record<string, unknown>;
  if (level !== 'pairwise')
    return judgeEntryIdentity(
      caseJudgesWithModels([config as CaseJudge], models)[0]!,
      settings
    );
  try {
    const { type, options, reps } = pairwiseJudgeSpec(
      pairwiseJudgeWithModel(config, models)
    );
    return judgeIdentity(
      type,
      getPairwiseJudge(type),
      options,
      { reps: Math.max(1, reps ?? 1) },
      settings
    );
  } catch {
    return undefined;
  }
}

/**
 * An eval config entry's judge version, which a person reads beside its
 * identity, and whether it has no version MST can see change. Scores record
 * `unversioned` for pointwise judges; run.json records both for every level,
 * so a pairwise judge's calibration can say so too. Nothing when the judge
 * isn't loaded.
 */
function entryVersion(
  level: string,
  entry: unknown
): { version?: string; unversioned?: true } {
  const config = (typeof entry === 'string' ? { type: entry } : entry) as {
    type: string;
  } & Record<string, unknown>;
  try {
    if (level === 'pairwise') {
      const { type } = pairwiseJudgeSpec(config);
      return judgeVersionFields(type, getPairwiseJudge(type));
    }
    return judgeVersionFields(config.type, getJudge(config.type));
  } catch {
    return {};
  }
}

/**
 * The judges run.json records. `evalConfig` has each judge's options as its
 * schema parsed them; `rawConfig` has them as written, which is what grading
 * parses (`mergeEvalJudges`), so each identity is the one the judge's scores
 * record. The options hash stays on the parsed options, as runs already
 * recorded it.
 */
function judgeRecords(
  evalConfig: EvalConfig,
  rawConfig: EvalConfig
): JudgeRecord[] {
  const record =
    (level: string, raw: readonly unknown[] | undefined) =>
    (entry: unknown, index: number) => {
      const { type, ...options } =
        typeof entry === 'string'
          ? { type: entry }
          : (entry as { type: string } & Record<string, unknown>);
      const identity = entryIdentity(
        level,
        raw?.[index] ?? entry,
        evalConfig.settings,
        evalConfig.models
      );
      return {
        type,
        level,
        optionsHash: createHash('sha256')
          .update(JSON.stringify(options))
          .digest('hex'),
        ...(identity !== undefined ? { identity } : {}),
        ...entryVersion(level, entry),
      };
    };
  const configJudges = JSON.stringify(evalConfig.judges ?? []);
  return [
    ...(evalConfig.judges ?? []).map(record('config', rawConfig.judges)),
    // A variant's judges, when they replace the config's.
    ...(evalConfig.variants ?? [])
      .filter(
        (variant) =>
          variant.judges !== undefined &&
          JSON.stringify(variant.judges) !== configJudges
      )
      .flatMap((variant) =>
        variant.judges!.map(
          record(
            `variant:${variant.name}`,
            rawConfig.variants?.find((raw) => raw.name === variant.name)?.judges
          )
        )
      ),
    // Kept as written: comparePairwise parses them itself.
    ...((evalConfig.pairwiseJudges ?? []) as unknown[]).map(
      record('pairwise', undefined)
    ),
  ];
}

/** The plugins run.json records: the eval's, by namespace, with their versions. */
function pluginRecords(
  namespaces: readonly string[],
  settings: SettingsSections | undefined
): PluginRecord[] {
  return namespaces.flatMap((namespace) => {
    const meta = installedPlugin(namespace)?.meta;
    // As the plugin's extensions get them, parsed with its defaults, so a
    // default written out or left out is the same settings.
    const section = settingsOfNamespace(settings, namespace);
    return meta
      ? [
          {
            namespace,
            name: meta.name,
            ...(meta.version !== undefined ? { version: meta.version } : {}),
            // Settings aren't secrets (ADR 0008), but only their hash is kept.
            ...(section && Object.keys(section).length
              ? { settings: contentHash(section) }
              : {}),
          },
        ]
      : [];
  });
}

function redactServerForReport(server: MCPConfig): MCPConfig {
  const label = server.label ? { label: server.label } : {};
  if (server.transport === 'stdio') {
    // Arguments and environment may both contain credentials.
    return { transport: 'stdio', command: server.command, ...label };
  }
  return {
    transport: 'http',
    serverUrl: strippedUrl(server.serverUrl) ?? '',
    ...label,
    ...(server.auth?.accessTokenEnv
      ? { auth: { accessTokenEnv: server.auth.accessTokenEnv } }
      : {}),
  };
}

function summarizeVariant(
  variant: EvalVariant,
  servers: MCPConfig[],
  results: Array<{ name: string; result: EvalRunnerResult }>
): EvaluationVariantResult {
  const caseResults: EvalCaseResult[] = [];
  let totalClientUsage: UsageMetrics | undefined;
  for (const { result } of results) {
    caseResults.push(...result.caseResults);
    if (result.totalClientUsage) {
      totalClientUsage = sumUsage(totalClientUsage, result.totalClientUsage);
    }
  }
  const totalJudgeUsage = sumJudgeUsage(
    results.map(({ result }) => result.totalJudgeUsage)
  );
  // Incomplete cases neither pass nor fail (ADR 0010).
  const complete = completeCases(caseResults);
  const incomplete = caseResults.length - complete.length;
  return {
    name: variant.name,
    servers: servers.map(redactServerForReport),
    result: {
      caseResults,
      total: caseResults.length,
      passed: complete.filter((result) => result.pass).length,
      failed: complete.filter((result) => !result.pass).length,
      ...(incomplete > 0 ? { incomplete } : {}),
      durationMs: results.reduce(
        (sum, item) => sum + item.result.durationMs,
        0
      ),
      totalClientUsage,
      ...(totalJudgeUsage !== undefined && { totalJudgeUsage }),
    },
  };
}

const SAVED_RUN = Symbol.for('mst.savedRun');

/**
 * Where a run that failed after it was saved is: its trials that came back
 * are there (and in its result store), so `mst run` still names it, and a
 * detached run's coordinator resumes or grades it.
 */
export function savedRunOf(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const saved = (error as Record<symbol, unknown>)[SAVED_RUN];
  return typeof saved === 'string' ? saved : undefined;
}

function markSaved<T>(error: T, outputDir: string): T {
  if (error !== null && typeof error === 'object')
    try {
      Object.defineProperty(error, SAVED_RUN, { value: outputDir });
    } catch {
      // A frozen error still fails the run, unnamed.
    }
  return error;
}

export async function runEval(options: RunEvalOptions): Promise<RunEvalResult> {
  return evaluate(options);
}

/** Run options ADR 0013 renamed: an environment is now a runner. */
const RENAMED_RUNNER_OPTIONS = {
  env: 'runner',
  envOptions: 'runnerOptions',
} as const;

/** What `mst grade` grades, and with which eval config. */
export interface GradeRunOptions extends Pick<
  RunEvalOptions,
  | 'configPath'
  | 'rootDir'
  | 'pluginPaths'
  | 'plugins'
  | 'settingsFile'
  | 'outputDir'
  | 'secretsFile'
  | 'report'
  | 'results'
  | 'loadedDatasets'
> {
  /**
   * The run to grade: its directory, its run ID, or the ID's short form (the
   * 6 hex characters) among the eval's runs.
   */
  run: string;
  /**
   * `--runner`: grade in this runner (ADR 0005), its shards holding whole
   * cases. Default `local`: in this process.
   */
  runner?: string;
  /** `--runner-option`s: `shards`, `keep`, and the runner's own. */
  runnerOptions?: Readonly<Record<string, string>>;
  /**
   * `--resume`: keep every verdict the run's grading has, and grade only the
   * judges and pairwise judges that failed to run (or never ran).
   */
  resume?: boolean;
}

/**
 * Grade a stored run again (`mst grade`): the eval config's current
 * assertions, judges and pairwise judges score the transcripts the run stored,
 * and the scores are a new run (`<run-id>.g<n>`) next to it, whose
 * `gradedFrom` names the run. No client runs, so it needs no tokens. The
 * datasets are loaded again: a case's `expected` and judges are today's.
 */
export async function gradeRun(
  options: GradeRunOptions
): Promise<RunEvalResult> {
  return gradeStoredRun(options, {});
}

/**
 * `gradeRun`, grading where `plan` says (ADR 0005): a grade worker records
 * what its grading produced; the coordinator of `mst grade --runner` grades
 * elsewhere and assembles the regrade from what came back.
 */
export async function gradeStoredRun(
  options: GradeRunOptions,
  given: GradingPlan
): Promise<RunEvalResult> {
  rejectRenamedOptions(options, RENAMED_RUNNER_OPTIONS, 'gradeRun');
  let plan: GradingPlan =
    given.datasets || !options.loadedDatasets
      ? given
      : { ...given, datasets: options.loadedDatasets };
  const rootDir = options.rootDir ?? process.cwd();
  const { name } = loadEvalConfig(options.configPath, {
    rootDir,
    ...(plan.datasets ? { skipDatasetValidation: true } : {}),
  });
  const evalDirectory =
    options.outputDir ?? path.join(rootDir, '.mcp-test-results', name);
  const store = await gradeResultStore(
    options,
    rootDir,
    plan.datasets !== undefined
  );
  // With the eval's plugins loaded, so a plugin runner resolves, and a
  // bad --runner-option fails before any dataset loads.
  const runner =
    options.runner !== undefined || options.runnerOptions !== undefined
      ? resolveRunner(
          options.runner ?? LOCAL_RUNNER,
          options.runnerOptions ?? {}
        )
      : undefined;
  if (runner && runner.name !== LOCAL_RUNNER && !plan.elsewhere)
    plan = {
      ...plan,
      elsewhere: (prepared) => gradeInShards(runner, prepared),
    };
  const directory = await locateRun(
    options,
    name,
    evalDirectory,
    rootDir,
    store
  );
  const { run, summary: stored } = await readRunDirectory(directory);
  if (run.evalName !== name)
    throw new Error(
      `Run ${run.runId} is a run of eval "${run.evalName}", not of "${name}" (${options.configPath}).`
    );
  if (options.resume) {
    if (run.phases.grade === 'skipped')
      throw new Error(
        `Run ${run.runId} was never graded, so there is no grading to resume. Grade it with \`mst grade ${run.runId}\`, without --resume.`
      );
    plan = { ...plan, previous: previousGrades(run.runId, stored) };
  }
  const replay = runReplay(
    run,
    directory,
    await readRunTrials(directory),
    await unusedRegradeId(
      await nextRegradeId(path.dirname(directory), run.runId),
      name,
      store
    ),
    stored.collectedAt ?? stored.timestamp
  );
  await assertStoredArtifacts(replay);
  const { run: _run, ...evalOptions } = options;
  return evaluate(
    {
      ...evalOptions,
      rootDir,
      // The regrade goes next to the run it grades.
      outputDir: path.dirname(path.dirname(directory)),
      redactStoredResponses: run.redactStoredResponses,
      grading: plan,
    },
    replay
  );
}

/**
 * Where a run is kept besides its directory: `--results`, else the eval
 * config's `results.store`. Needs the eval's plugins loaded.
 */
function openResultStore(
  results: string | undefined,
  evalConfig: EvalConfig,
  namespaces: string[],
  dirs: { configDir: string; rootDir: string }
): RunStore | undefined {
  if (results !== undefined) {
    const { config, definition } = resolveResultStoreConfig(
      parseResultsFlag(results),
      { namespaces }
    );
    return createRunStore(config.type, definition, config, evalConfig.settings);
  }
  return evalConfig.results?.store
    ? createRunStore(
        evalConfig.results.store.type,
        getResultStore(evalConfig.results.store.type),
        resolveStorePaths(evalConfig.results.store, dirs),
        evalConfig.settings
      )
    : undefined;
}

/**
 * The eval config's datasets, loaded as a run loads them, one per source in
 * order: what `--detach` ships to its coordinator machine.
 */
export async function loadEvalDatasets(options: {
  configPath: string;
  rootDir?: string;
}): Promise<EvalDataset[]> {
  const rootDir = options.rootDir ?? process.cwd();
  const configDir = path.dirname(path.resolve(options.configPath));
  const loaded = loadEvalConfig(options.configPath, { rootDir });
  const namespaces = await loadEvalPlugins({
    configPath: options.configPath,
    evalConfig: loaded,
    rootDir,
  });
  const resolved = resolveConfigExtends(loaded, namespaces);
  const evalConfig = validateEvalConfig(
    { ...resolved, client: resolved.client ?? DEFAULT_CLIENT },
    { namespaces }
  );
  const sourceConfig: EvalConfig = {
    ...evalConfig,
    maxCases: undefined,
    filterTags: undefined,
    run: undefined,
  };
  return Promise.all(
    (evalConfig.datasets ?? []).map((source) =>
      loadDataset(source, { rootDir, configDir, evalConfig: sourceConfig })
    )
  );
}

/**
 * The eval's name and the result store its runs are kept in (`--results`,
 * else the eval config's), with its plugins loaded: for `--detach` and
 * `mst runs`.
 */
export async function evalResultStore(options: {
  configPath: string;
  rootDir?: string;
  pluginPaths?: string[];
  results?: string;
  /**
   * The datasets were loaded elsewhere (a detached run's coordinator): a
   * `file` dataset's path isn't checked, as it needn't exist here.
   */
  skipDatasetValidation?: boolean;
}): Promise<{ evalName: string; store: RunStore | undefined }> {
  const rootDir = options.rootDir ?? process.cwd();
  const skipDatasetValidation = options.skipDatasetValidation === true;
  const { name } = loadEvalConfig(options.configPath, {
    rootDir,
    skipDatasetValidation,
  });
  const store = await gradeResultStore(
    {
      configPath: options.configPath,
      run: '',
      ...(options.pluginPaths ? { pluginPaths: options.pluginPaths } : {}),
      ...(options.results ? { results: options.results } : {}),
    },
    rootDir,
    skipDatasetValidation
  );
  return { evalName: name, store };
}

/** The result store `mst grade` or `--resume` would keep the run in, with the eval's plugins loaded. */
async function gradeResultStore(
  options: GradeRunOptions,
  rootDir: string,
  skipDatasetValidation = false
): Promise<RunStore | undefined> {
  const loaded = loadEvalConfig(options.configPath, {
    rootDir,
    skipDatasetValidation,
    ...(options.settingsFile !== undefined
      ? { settingsFile: options.settingsFile }
      : {}),
  });
  const namespaces = await loadEvalPlugins({
    configPath: options.configPath,
    evalConfig: loaded,
    rootDir,
    pluginPaths: options.pluginPaths,
    plugins: options.plugins,
  });
  return openResultStore(
    options.results,
    resolveConfigExtends(loaded, namespaces),
    namespaces,
    { configDir: path.dirname(path.resolve(options.configPath)), rootDir }
  );
}

/**
 * The directory of the run `options.run` names: among the eval's local runs,
 * else fetched from the result store into them, by its run ID or short form.
 */
async function locateRun(
  options: GradeRunOptions,
  evalName: string,
  evalDirectory: string,
  rootDir: string,
  store: RunStore | undefined
): Promise<string> {
  const runs = runsDirectory(evalDirectory);
  try {
    return await findRunDirectory(runs, options.run, rootDir);
  } catch (error) {
    if (!store) throw error;
    const stored = await storedRunIds(store, evalName);
    const matches = RUN_ID_PATTERN.test(options.run)
      ? stored.filter((id) => id === options.run)
      : stored.filter((id) => id.endsWith(`-${options.run}`));
    if (matches.length > 1)
      throw new Error(
        `"${options.run}" matches ${matches.length} runs in the result store ${store.location}: ${matches.join(', ')}. Give the full run ID.`
      );
    if (matches.length === 0)
      throw new Error(
        `${error instanceof Error ? error.message : String(error)} The result store ${store.location} hasn't it either.`,
        { cause: error }
      );
    const runId = matches[0]!;
    const directory = path.join(runs, runId);
    const fetched = await fetchRun(store, { evalName, runId, directory });
    console.log(
      `[mst] Fetched run ${runId} from the result store ${store.location} (${fetched.files} files, ${formatBytes(fetched.bytes)}).`
    );
    return directory;
  }
}

/**
 * `id`, or the next regrade ID after it the result store hasn't: a regrade
 * on another machine may have stored `<run>.g2` that this one hasn't.
 */
async function unusedRegradeId(
  id: string,
  evalName: string,
  store: RunStore | undefined
): Promise<string> {
  if (!store) return id;
  const taken = new Set(await storedRunIds(store, evalName));
  const [collected, n] = id.split('.g') as [string, string];
  let next = Number(n);
  while (taken.has(`${collected}.g${next}`)) next++;
  return `${collected}.g${next}`;
}

function formatBytes(bytes: number): string {
  return bytes < 1024 * 1024
    ? `${Math.ceil(bytes / 1024)} KiB`
    : `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/**
 * The plugins a worker loads (ADR 0004): the eval config's, then the CLI's,
 * as specifiers a worker can load, and the coordinator's versions of the
 * plugin packages among them, which a worker must run too.
 */
function workerPluginsOf(
  loadedConfig: EvalConfig,
  pluginPaths: readonly string[] | undefined,
  dirs: { configDir: string; rootDir: string }
): {
  plugins: string[];
  pluginPackages: Array<{ specifier: string; name: string; version: string }>;
} {
  const plugins = [
    ...(loadedConfig.plugins ?? []).map((specifier) =>
      specifier.startsWith('.')
        ? path.resolve(dirs.configDir, specifier)
        : specifier
    ),
    ...(pluginPaths ?? []).map((specifier) =>
      specifier.startsWith('.')
        ? path.resolve(dirs.rootDir, specifier)
        : specifier
    ),
  ];
  const pluginPackages = [
    ...(loadedConfig.plugins ?? []).map((specifier) =>
      resolvePluginPackage(specifier, {
        baseDir: dirs.configDir,
        fallbackDir: dirs.rootDir,
      })
    ),
    ...(pluginPaths ?? []).map((specifier) =>
      resolvePluginPackage(specifier, { baseDir: dirs.rootDir })
    ),
  ].flatMap((found) =>
    found
      ? [
          {
            specifier: found.specifier,
            name: found.name,
            version: found.version,
          },
        ]
      : []
  );
  return { plugins, pluginPackages };
}

/**
 * What the coordinator of `mst grade --runner` has once the run's datasets are
 * loaded (ADR 0005): what every grade shard grades with.
 */
export interface PreparedGrading {
  /** The eval config as its file has it, for the workers to load. */
  configFile: { name: string } & Record<string, unknown>;
  /** Its client, as its shared configs (`extends`) set it: the runner runs that client's image. */
  client?: string;
  /** The datasets, as loaded: one per eval config source, in order. */
  datasets: EvalDataset[];
  /** The stored run being graded. */
  replay: RunReplay;
  /** The plugins workers load, and the versions they must have. */
  plugins: string[];
  pluginPackages: Array<{ specifier: string; name: string; version: string }>;
  /** The run's secrets (`--secrets-file`): what workers are sent. */
  secrets: Record<string, string>;
  /**
   * `mst grade --resume`: the earlier grading the workers reuse, and the
   * cases with something it has no verdict for, the only ones to send.
   */
  resume?: { previous: PreviousGrades; cases: ReadonlySet<string> };
}

/** Where a regrade's grading came from, when not this process. */
export interface GradedElsewhere {
  source: GradingSource;
  runner: RecordedRunner;
  machines: GradeShardRecord[];
}

/**
 * Where `evaluate` grades, beyond a run's options (ADR 0005). Internal: a
 * worker's and a coordinator's `mst grade --runner` set it.
 */
export interface GradingPlan {
  /** Where each trial and case is graded. Default: here. */
  source?: GradingSource;
  /**
   * `mst grade --resume`: the stored run's own grading, whose verdicts are
   * kept; only what has none is graded.
   */
  previous?: PreviousGrades;
  /**
   * The datasets as already loaded, one per eval config source, in order:
   * none is loaded again (a worker's, from its bundle).
   */
  datasets?: readonly EvalDataset[];
  /**
   * Grades elsewhere once the datasets are loaded, and returns where the
   * grading came from: the coordinator of `mst grade --runner`.
   */
  elsewhere?: (prepared: PreparedGrading) => Promise<GradedElsewhere>;
}

/**
 * `mst grade --runner`: the stored run's cases graded in the runner's
 * shards (ADR 0005), stopped by Ctrl-C as collecting's shards are.
 */
async function gradeInShards(
  runner: ResolvedRunner,
  prepared: PreparedGrading
): Promise<GradedElsewhere> {
  const controller = new AbortController();
  let interrupts = 0;
  const onInterrupt = () => {
    if (++interrupts > 1) process.exit(130);
    console.error(
      "[mst] Stopping the grade shards; the grading that came back is kept, and `mst grade <regrade> --resume` grades what didn't (Ctrl-C again to quit now)."
    );
    controller.abort();
  };
  process.on('SIGINT', onInterrupt);
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-grade-shards-'));
  try {
    return await gradeInRunner({
      runner,
      prepared,
      workDir,
      signal: controller.signal,
      log: (line) => console.error(`[mst] ${line}`),
    });
  } finally {
    process.off('SIGINT', onInterrupt);
    await fs.rm(workDir, { recursive: true, force: true });
  }
}

/** What `mst run --resume` completes, and where. */
export interface ResumeRunOptions extends GradeRunOptions {
  /** The runner to collect in. Default: the one the run used. */
  runner?: string;
  /** Its options. Default: the run's (`shards`, `keep` and its own). */
  runnerOptions?: Readonly<Record<string, string>>;
  credentialStore?: CredentialStore;
  /** `--store`, as for `runEval`. */
  store?: string;
  /** `--allow-live-writes`, as for `runEval`: the collected trials write too. */
  allowLiveWrites?: boolean;
  /**
   * `--no-grade` (`false`): the run was collected with `--no-grade`, and
   * stays ungraded, as it does without it. A run that was graded is refused,
   * as a resume grades it as it was started.
   */
  grade?: false;
}

/**
 * Complete a run whose shards ended early (`mst run --resume`, ADR 0004):
 * collect only its missing trials, in its runner, and grade the run
 * again into its own directory, with every other trial graded from its
 * stored transcript. Needs transcripts stored unredacted, as `mst grade`
 * does.
 */
export async function resumeRun(
  options: ResumeRunOptions
): Promise<RunEvalResult> {
  rejectRenamedOptions(options, RENAMED_RUNNER_OPTIONS, 'resumeRun');
  const rootDir = options.rootDir ?? process.cwd();
  // Datasets loaded where a detached run started: their paths aren't here.
  const loadedElsewhere = options.loadedDatasets !== undefined;
  const { name } = loadEvalConfig(options.configPath, {
    rootDir,
    skipDatasetValidation: loadedElsewhere,
  });
  const evalDirectory =
    options.outputDir ?? path.join(rootDir, '.mcp-test-results', name);
  const directory = await locateRun(
    options,
    name,
    evalDirectory,
    rootDir,
    await gradeResultStore(options, rootDir, loadedElsewhere)
  );
  const { run, summary: stored } = await readRunDirectory(directory);
  if (run.evalName !== name)
    throw new Error(
      `Run ${run.runId} is a run of eval "${run.evalName}", not of "${name}" (${options.configPath}).`
    );
  if (run.gradedFrom)
    throw new Error(
      `Run ${run.runId} is a regrade of ${run.gradedFrom}: resume ${run.gradedFrom} instead.`
    );
  // Resumed trials would run against whatever the servers serve now,
  // unchecked against the optimization's baseline.
  if (run.optimization)
    throw new Error(
      `Run ${run.runId} is the ${run.optimization.role} of tool optimization ${run.optimization.id}, so it isn't resumed: its servers' tools must be checked again. ${
        run.optimization.role === 'round'
          ? 'Run the round again with mst optimize try --retry.'
          : 'Start the optimization again with mst optimize start.'
      }`
    );
  const collectOnly = run.phases?.grade === 'skipped';
  if (options.grade === false && !collectOnly)
    throw new Error(
      `Run ${run.runId} was started with grading, and --resume completes a run as it was started, so it grades the run again: drop --no-grade.`
    );
  const trials = await readRunTrials(directory);
  const missing = trials.filter((trial) => resumeCollects(trial)).length;
  if (missing === 0) {
    const needsFix = trials.filter((trial) => {
      const ending = endingOf(trial);
      return ending.kind === 'infrastructure' && !ending.retryable;
    }).length;
    throw new Error(
      `Run ${run.runId} has no trials to collect again: there is nothing to resume.${
        needsFix > 0
          ? ` ${needsFix} trials ended in infrastructure failures a retry can't help: fix the eval, the case or the setup, and run it again.`
          : ''
      }`
    );
  }
  const recorded = run.runner as {
    name?: string;
    shards?: number;
    keep?: string;
    split?: string;
    options?: Record<string, unknown>;
  };
  const runner = options.runner ?? recorded.name ?? LOCAL_RUNNER;
  // Only a runner with machines collects a run's trials (ADR 0004). In the
  // local runner a resume would grade the stored failures again and collect
  // nothing.
  if (runner === LOCAL_RUNNER)
    throw new Error(
      `Run ${run.runId} has ${missing} trial${missing === 1 ? '' : 's'} to collect, but a resume collects trials only in a runner with machines, and this one would run locally. Name one with --runner, or run those cases again with mst run --case.`
    );
  const runnerOptions =
    options.runnerOptions ??
    Object.fromEntries(
      Object.entries({
        ...recorded.options,
        shards: recorded.shards,
        keep: recorded.keep,
        split: recorded.split,
      }).flatMap(([key, value]) =>
        value === undefined ? [] : [[key, String(value)]]
      )
    );
  const {
    run: _run,
    runner: _runner,
    runnerOptions: _runnerOptions,
    grade: _grade,
    ...rest
  } = options;
  const replay = runReplay(
    run,
    directory,
    trials,
    run.runId,
    stored.collectedAt ?? stored.timestamp
  );
  await assertStoredArtifacts(replay);
  return evaluate(
    {
      ...rest,
      rootDir,
      outputDir: evalDirectory,
      redactStoredResponses: run.redactStoredResponses,
      // The trials it collects again are recorded as the run's were.
      ...(run.record ? { record: run.record } : {}),
      runner,
      runnerOptions,
      // A run collected with --no-grade stays ungraded: grade it with
      // `mst grade` (and its --runner) once it's complete.
      ...(collectOnly ? { grade: false } : {}),
    },
    { ...replay, resume: true }
  );
}

/**
 * Whether a regrade becomes the eval's latest run: only a regrade of a run
 * that collected every trial, and only when the latest run collected its
 * transcripts no later. A regrade of an older run leaves a newer run the latest.
 */
async function regradeTakesLatest(
  evalDirectory: string,
  replay: RunReplay
): Promise<boolean> {
  if (replay.run.phases.collect !== 'complete') return false;
  const latest = await readLatestRunId(evalDirectory);
  // Missing, or already a grading of these transcripts.
  if (
    latest === undefined ||
    latest.replace(/\.g\d+$/, '') === replay.gradedFrom
  )
    return true;
  let latestCollectedAt: string;
  try {
    const summary = JSON.parse(
      await fs.readFile(
        path.join(runsDirectory(evalDirectory), latest, 'summary.json'),
        'utf8'
      )
    ) as EvaluationSummary;
    latestCollectedAt = summary.collectedAt ?? summary.timestamp;
  } catch {
    // latest.json names a run that's gone: nothing newer to keep.
    return true;
  }
  return latestCollectedAt <= replay.collectedAt;
}

/**
 * Run an eval, or (with `replay`) grade the trials a run stored: the same
 * pipeline from datasets to report, with each trial's stored transcript in place
 * of a client run.
 */
async function evaluate(
  options: RunEvalOptions & { grading?: GradingPlan },
  replay?: RunReplay
): Promise<RunEvalResult> {
  rejectRenamedOptions(
    options,
    {
      manifestPath: 'configPath',
      arm: 'variant',
      arms: 'variants',
      ...RENAMED_RUNNER_OPTIONS,
    },
    'runEval'
  );
  // A regrade grades stored transcripts into a new run; a resume completes its run.
  const regrade = replay?.resume ? undefined : replay;
  const runStartTime = Date.now();
  const rootDir = options.rootDir ?? process.cwd();
  const configDir = path.dirname(path.resolve(options.configPath));
  // Datasets loaded elsewhere: by a grade worker's coordinator, or where a
  // detached run was started.
  const givenDatasets = options.grading?.datasets ?? options.loadedDatasets;
  const loadedConfig = loadEvalConfig(options.configPath, {
    rootDir,
    // Datasets given as loaded aren't read from the config's paths.
    ...(givenDatasets ? { skipDatasetValidation: true } : {}),
    ...(options.settingsFile !== undefined
      ? { settingsFile: options.settingsFile }
      : {}),
  });
  // Whether judges run in this process: then their preflight runs here.
  const judgesRunHere =
    !options.grading?.elsewhere &&
    (options.grading?.source?.judgesRunHere ?? true);
  // MST's built-in models the run uses because nothing set one (ADR 0015),
  // worked out before it collects anything; run.json records them.
  let builtinModels: BuiltinModelUse[] = [];
  let grading: GradingSource = options.grading?.source ?? LOCAL_GRADING;
  let gradedElsewhere: GradedElsewhere | undefined;
  const ambientEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string'
    )
  );
  // The secrets file's values: all a worker in a runner is sent.
  const fileSecrets = options.secretsFile
    ? await loadSecretsFile(
        path.isAbsolute(options.secretsFile)
          ? options.secretsFile
          : path.resolve(rootDir, options.secretsFile)
      )
    : {};
  const env = { ...ambientEnv, ...fileSecrets };
  // A malformed or retired readiness setting fails the run now, before any
  // trial. A regrade runs no client.
  if (!regrade) readinessRetryDelaysMs(env);

  const namespaces = await loadEvalPlugins({
    configPath: options.configPath,
    evalConfig: loadedConfig,
    rootDir,
    pluginPaths: options.pluginPaths,
    plugins: options.plugins,
  });
  // The eval config with its shared configs applied, before parsing: what the
  // eval is identified by, and the raw settings variants and cases merge with.
  const resolvedConfig = resolveConfigExtends(loadedConfig, namespaces);
  const rawConfig: EvalConfig =
    options.variants === undefined ? resolvedConfig : replaceVariants();
  // Generated variants are listed baseline first, so the config's own
  // `baseline` (which may name none of them) gives way.
  function replaceVariants(): EvalConfig {
    const { baseline, ...rest } = resolvedConfig;
    const configVariants = resolvedConfig.variants ?? [];
    const index =
      baseline === undefined
        ? -1
        : configVariants.findIndex((variant) => variant.name === baseline);
    const ordered =
      index < 0
        ? configVariants
        : [
            configVariants[index]!,
            ...configVariants.filter((_, i) => i !== index),
          ];
    return {
      ...rest,
      variants:
        typeof options.variants === 'function'
          ? options.variants(ordered)
          : options.variants!,
    };
  }
  // Identity is the config as written: connector names, not machine paths.
  const identity = configIdentity(rawConfig);
  // Connector servers become the entries their connectors launch. Paths and
  // env names only; tokens arrive when the run starts.
  // A resume collects the missing trials as its run collected the others.
  const configSimulatesWrites =
    (rawConfig as { simulateWrites?: unknown }).simulateWrites === true;
  const simulateWrites = replay?.resume
    ? replay.run.simulateWrites === true
    : configSimulatesWrites;
  if (replay?.resume && simulateWrites !== configSimulatesWrites)
    console.warn(
      `[mst] Run ${replay.run.runId} was collected with simulateWrites ${simulateWrites}; its missing trials are collected the same way, not as the eval config now says.`
    );
  // The dry-run proxies record every write they see here (ADR 0014).
  const writesDirectory = path.join(
    await fs.realpath(os.tmpdir()),
    `mst-writes-${randomUUID()}`
  );
  // The run's ID, known before connectors launch so they can tag requests with it.
  const executionId = replay?.runId ?? newRunId();
  const connectors = await expandConnectorServers(rawConfig, {
    runId: executionId,
    writes: {
      directory: writesDirectory,
      simulate: simulateWrites,
    },
  });
  const writeLedger = new WriteRecordLedger(connectors.writeRecordFiles);
  // Workers read the mode from the eval config they're sent.
  let evalConfig: EvalConfig =
    simulateWrites === configSimulatesWrites
      ? connectors.evalConfig
      : { ...connectors.evalConfig, simulateWrites };
  // Workers read `record` from the eval config too.
  if (options.record) evalConfig = { ...evalConfig, record: options.record };

  // With the plugins loaded, so a plugin runner resolves too.
  const resolvedRunner = resolveRunner(
    options.runner ?? LOCAL_RUNNER,
    options.runnerOptions ?? {}
  );
  // The OS the trials run on, when the runner says: a desktop client's
  // options it can't use fail now. Otherwise the worker checks its own. A
  // regrade runs no client, so its transcripts' OS doesn't matter.
  const trialOS = regrade ? undefined : runnerOS(resolvedRunner.name);
  // Nor does the runner it grades in: a client's limits on where it runs
  // (first-party Cowork's, say) don't apply to grading its transcripts.
  const trialRunner = regrade ? undefined : resolvedRunner.name;
  evalConfig = validateEvalConfig(
    {
      ...evalConfig,
      client: evalConfig.client ?? DEFAULT_CLIENT,
    },
    {
      namespaces,
      os: trialOS,
      ...(trialRunner !== undefined ? { runner: trialRunner } : {}),
    }
  );
  const { definition: _definition, ...runner } = resolvedRunner;
  const onMachines = runner.name !== LOCAL_RUNNER;
  // Where the run is kept besides its directory: --results, else the eval
  // config's store. Resolved before any trial runs, so a bad store fails first.
  const resultStore = openResultStore(options.results, evalConfig, namespaces, {
    configDir,
    rootDir,
  });
  // A variant's connector servers as declared, by label; none when
  // `mcpConfig` replaces every variant's servers.
  const declarationsOf = (variant: string) =>
    options.mcpConfig
      ? new Map<string, ConnectorServerConfig>()
      : connectorDeclarations(connectors, variant);
  // What each shard ran on, for run.json.
  let shardRecords: ShardRecord[] | undefined;
  // Why the runner couldn't close after collecting: the run fails once saved.
  let runnerCloseFailure: string | undefined;
  // What each variant's servers served, with `recordServedTools`: listed
  // here, or kept from the run a resume or regrade continues.
  const servedTools = new Map<string, ListedServerTools[]>();
  for (const variant of replay?.run.variants ?? [])
    if (variant.servedTools)
      servedTools.set(
        variant.name,
        variant.servedTools as unknown as ListedServerTools[]
      );
  // Each variant's servers' write modes (ADR 0014), for run.json.
  const writeModes = new Map<string, Record<string, WriteMode>>();
  for (const variant of replay?.run.variants ?? [])
    if (variant.writeModes) writeModes.set(variant.name, variant.writeModes);
  const optimization = options.optimization ?? replay?.run.optimization;

  // Which run a host's own telemetry belongs to (`telemetry.host`).
  if (evalConfig.telemetry?.host) env.MST_RUN_ID ??= executionId;
  // The run's traces, sent as trials finish and grades come in. A regrade's
  // verdicts join the traces of the run it grades.
  const traceExporter = evalConfig.telemetry?.otlp
    ? createTraceExporter(
        evalConfig.telemetry.otlp,
        {
          eval: evalConfig.name,
          runId: regrade?.gradedFrom ?? executionId,
          gradingRunId: executionId,
          client: evalConfig.client ?? DEFAULT_CLIENT,
          // As run.json records it (variantSetup), so a stored run's
          // traces (storedRunTraces) match what was sent.
          clientOf: (name) =>
            evalConfig.variants?.find((variant) => variant.name === name)
              ?.client ??
            evalConfig.client ??
            DEFAULT_CLIENT,
        },
        env
      )
    : undefined;
  // The eval's directory holds its runs (runs/<run-id>/) and latest.json.
  const evalDirectory =
    options.outputDir ??
    path.join(rootDir, '.mcp-test-results', evalConfig.name);
  const outputDir = path.join(runsDirectory(evalDirectory), executionId);
  const variants = replay
    ? replayedVariants(evalConfig, replay)
    : selectedVariants(evalConfig, options.variant);
  const datasets = evalConfig.datasets;
  const redact =
    options.redactStoredResponses ??
    (evalConfig.redactStoredResponses as boolean | undefined) ??
    REDACT_STORED_RESPONSES_BY_DEFAULT;
  if (evalConfig.record && !regrade) {
    // A recording shows everything the trial's screen did: a redacted run
    // keeps no artifacts, so it would keep none.
    if (redact)
      throw new Error(
        `Recording trials' screens (record: "${evalConfig.record}") keeps the recordings in the run, beside its full transcripts: set "redactStoredResponses": false in the eval config.`
      );
    warnUnrecordedVariants(evalConfig, variants, trialOS);
  }
  /** The summary as the run stores it: redacted or not, never with local paths. */
  const storedSummaryOf = (summary: EvaluationSummary): EvaluationSummary =>
    withoutTrialArtifacts(
      redact ? redactStoredResponses(summary) : structuredClone(summary)
    );
  // Trials' client artifacts are copied before grading: into the run when it
  // keeps full transcripts, else into a directory removed once graders are done.
  let temporaryArtifacts: string | undefined;
  const artifactsRoot = async (): Promise<string> =>
    redact
      ? (temporaryArtifacts ??= await fs.mkdtemp(
          path.join(os.tmpdir(), 'mst-artifacts-')
        ))
      : outputDir;
  const removeArtifacts = async (): Promise<void> => {
    if (temporaryArtifacts)
      await fs.rm(temporaryArtifacts, { recursive: true, force: true });
    temporaryArtifacts = undefined;
  };
  // Before any client starts: an ungraded run is only worth its transcripts.
  if (options.grade === false && redact)
    throw new Error(
      'mst run --no-grade keeps the transcripts for mst grade, but this eval redacts stored responses, which leaves the answers and tool outputs out of them. Set "redactStoredResponses": false in the eval config.'
    );

  // Datasets load with the eval's selection controls removed: each variant
  // selects its own cases below.
  const sourceConfig: EvalConfig = {
    ...evalConfig,
    maxCases: undefined,
    filterTags: undefined,
    run: undefined,
  };

  if (options.dryRun) {
    // A dry run checks the datasets too, without the client (and its secrets).
    const loaded = await Promise.all(
      datasets.map((source) =>
        loadDataset(source, {
          rootDir,
          configDir,
          evalConfig: sourceConfig,
        })
      )
    );
    for (const dataset of loaded) assertDatasetNamespaces(dataset, namespaces);
    assertNamedCases(loaded, options.cases);
    assertCaseClients(
      evalConfig,
      rawConfig,
      variants,
      loaded,
      trialOS,
      trialRunner
    );
    return {
      evalConfig,
      outputDir,
      runner,
      datasets: datasets.map((source, index) => ({
        source,
        dataset: loaded[index],
      })),
      summary: {
        format: RUN_FORMAT,
        ...identity,
        timestamp: new Date().toISOString(),
        durationMs: 0,
        configName: evalConfig.name,
        variants: [],
        metrics: {},
        variantDeltas: {},
        results: [],
      },
    };
  }

  // Keys the hashes of client options in run.json: the eval's, so its runs
  // record an unchanged option alike and its history can say so. Saved
  // with the run's first run.json.
  const optionKeyOfEval = await optionKey(evalDirectory);
  const runKey = optionKeyOfEval.key;
  const variantResults: EvaluationVariantResult[] = [];
  // Judge settings whose preflight passed, across variants.
  const checkedJudges = new Set<string>();
  // Before any client starts: a pairwise judge that can't run (no SDK, no
  // credential) fails the run now, not after every trial is collected.
  if (!options.skipPairwise && options.grade !== false && judgesRunHere)
    await preflightPairwiseJudges(
      (evalConfig.pairwiseJudges ?? []).map(pairwiseJudgeSpec),
      evalConfig.settings
    );
  const allDatasets: RunEvalResult['datasets'] = [];
  const allResults: EvalCaseResult[] = [];
  // Saved with the first trial: from then on, run.json says how far the run got.
  let started: Promise<boolean> | undefined;
  // Trials a runner's shards didn't bring back: the run is partial.
  let missingTrials = 0;
  const sourceVariant = variants[0] ?? { name: 'default' };
  if (givenDatasets && givenDatasets.length !== datasets.length)
    throw new Error(
      `The eval config has ${datasets.length} datasets, but ${givenDatasets.length} were given as loaded.`
    );
  const canonicalDatasets = await Promise.all(
    datasets.map(async (source, index) => ({
      source,
      dataset:
        givenDatasets?.[index] ??
        (await loadDataset(source, {
          rootDir,
          configDir,
          evalConfig: sourceConfig,
        })),
    }))
  );
  for (const { dataset } of canonicalDatasets) {
    assertDatasetInputs(dataset);
    assertDatasetNamespaces(dataset, namespaces);
  }
  assertUniqueCaseIds(canonicalDatasets.map(({ dataset }) => dataset));
  assertUniqueVariantNames(variants.map((variant) => variant.name));
  assertNamedCases(
    canonicalDatasets.map(({ dataset }) => dataset),
    options.cases
  );
  if (replay)
    assertReplayedCases(
      replay,
      canonicalDatasets.map(({ dataset }) => dataset)
    );
  // `mst grade --resume`: what the run's grading has no verdict for.
  const previous = options.grading?.previous;
  let toResume: ReturnType<typeof gradingToResume> | undefined;
  // A case judge that changed since (its version, options or plugin
  // settings) judges again, so its trial is graded where the rest are: on a
  // grade shard with --runner. The judges are the case's merged with its
  // variant's eval config judges, as the trial is graded with; the eval
  // config's are also checked whole.
  const resumedCases = new Map(
    canonicalDatasets.flatMap(({ dataset }) =>
      dataset.cases.map((evalCase) => [evalCase.id, evalCase] as const)
    )
  );
  const judgesCurrent: StoredJudgesCurrent = (variantName, caseId, stored) => {
    const evalCase = resumedCases.get(caseId);
    if (!evalCase) return true;
    const variant = variants.find((v) => v.name === variantName);
    const configJudges = variant
      ? variantEvalConfig(evalConfig, variant).judges
      : evalConfig.judges;
    const rawVariant = rawConfig.variants?.find((v) => v.name === variantName);
    return storedJudgesCurrent(
      {
        ...evalCase,
        ...variantCaseJudges(
          evalCase,
          configJudges,
          rawVariant?.judges ?? rawConfig.judges,
          evalConfig.models
        ),
      },
      stored,
      evalConfig.settings
    );
  };
  if (previous) {
    if (!regrade)
      throw new Error('Only a regrade of a stored run resumes its grading.');
    // A grade worker has its shard's cases only: its coordinator checked.
    if (!options.grading?.source)
      assertResumable(
        regrade,
        judgeRecords(evalConfig, rawConfig),
        canonicalDatasets.map(({ dataset }) => dataset)
      );
    const pairwiseJudges = options.skipPairwise
      ? []
      : (evalConfig.pairwiseJudges ?? []).map(
          (entry) => pairwiseJudgeSpec(entry).type
        );
    toResume = gradingToResume(
      previous,
      new Map(
        [...regrade.trials].map(([variant, byCase]) => [
          variant,
          new Map(
            [...byCase].map(([caseId, trials]) => [
              caseId,
              trials.map((trial) => ({
                clientFailed:
                  trial.error !== undefined && trial.gradingError === undefined,
              })),
            ])
          ),
        ])
      ),
      {
        baseline: evalConfig.variants?.[0]?.name ?? 'default',
        judges: pairwiseJudges,
      },
      judgesCurrent
    );
    console.error(
      `[mst] Resuming the grading of ${previous.runId}: ${toResume.trials} trials and ${toResume.comparisons} pairwise comparisons have a judge without a verdict, or one that changed, in ${toResume.cases.size} cases. Every other verdict is kept.`
    );
  }
  // `mst grade --runner`: the shards grade with these datasets, and the regrade
  // below reads what they brought back (ADR 0005).
  if (options.grading?.elsewhere) {
    if (!regrade)
      throw new Error('Only a regrade of a stored run grades elsewhere.');
    gradedElsewhere = await options.grading.elsewhere({
      // As written, not as loaded: a worker loads it as this process did,
      // with the settings and models this process merged in (ADR 0008,
      // ADR 0015). The worker reads no mst.config.json of its own.
      configFile: {
        ...(JSON.parse(
          await fs.readFile(path.resolve(options.configPath), 'utf8')
        ) as PreparedGrading['configFile']),
        ...(loadedConfig.settings ? { settings: loadedConfig.settings } : {}),
        ...(loadedConfig.models ? { models: loadedConfig.models } : {}),
      },
      ...(resolvedConfig.client ? { client: resolvedConfig.client } : {}),
      datasets: canonicalDatasets.map(({ dataset }) => dataset),
      replay: regrade,
      ...workerPluginsOf(loadedConfig, options.pluginPaths, {
        configDir,
        rootDir,
      }),
      secrets: fileSecrets,
      ...(previous && toResume
        ? { resume: { previous, cases: toResume.cases } }
        : {}),
    });
    grading = gradedElsewhere.source;
  }
  const resumed = previous
    ? resumedGrading(previous, grading, judgesCurrent)
    : undefined;
  if (resumed) grading = resumed;
  const narrowing: CaseNarrowing = {
    cases: options.cases,
    filterTags: options.filterTags,
    maxCases: options.maxCases,
    trials: options.trials,
  };
  // Before any client starts: a fresh token for every connector server, kept
  // fresh until the run ends.
  // Grading stored transcripts starts no client, so it needs no tokens.
  const credentials: ConnectorCredentials = replay
    ? { env: {}, secrets: () => [], stop: async () => {} }
    : await startConnectorCredentials(
        connectors,
        options.credentialStore ??
          credentialStoreFor(options.store, evalConfig.settings),
        {
          configPath: options.configPath,
          variants: variants.map((variant) => variant.name),
        }
      );
  // The connector tokens a shard's workers ask this machine for, once the
  // run collects in a runner with machines (a resume's included).
  let workerTokens: ReturnType<typeof connectorTokenSource> | undefined;
  // What MST replaces in every client result besides the secrets in `env`
  // (the secrets file's included) and the servers': the connector tokens,
  // every one delivered or handed to a worker, since they renew while the
  // run goes on.
  const runSecrets = (): string[] => [
    ...credentials.secrets(),
    ...(workerTokens?.secrets() ?? []),
  ];
  // A transcript a worker sent back, with this machine's secrets replaced too
  // before it is saved, exported or graded: the worker knows only its own.
  const receivedTranscript = (
    transcript: ClientRunResult,
    servers: readonly MCPConfig[]
  ): ClientRunResult =>
    redactedClientRun(transcript, [
      ...clientSecretValues(env, servers),
      ...runSecrets(),
    ]);
  // A replay's servers only name the transcript's tools: no secrets, no endpoint.
  const serverFor = (server: MCPConfig): MCPConfig =>
    replay ? server : resolveServerSecrets(server, env);
  try {
    Object.assign(env, credentials.env);
    // Private, like the token files: it holds what the client tried to write.
    if (writeLedger.recording) await fs.mkdir(writesDirectory, { mode: 0o700 });
    const sourceServers = (
      options.mcpConfig
        ? [options.mcpConfig]
        : transportServers(sourceVariant.servers ?? evalConfig.servers)
    ).map(serverFor);
    if (!replay)
      sourceServers.forEach((server) => assertEvalEndpoint(server, evalConfig));
    const sourceClient = resolveClient(
      evalConfig,
      sourceVariant,
      sourceServers,
      env
    );
    // Before any variant runs: a case client that can't honour its variant fails now,
    // not after earlier variants have run.
    assertCaseClients(
      evalConfig,
      rawConfig,
      variants,
      canonicalDatasets.map(({ dataset }) => dataset),
      trialOS,
      trialRunner
    );

    // What a variant's cases are, with no side effects: its config, and its
    // raw variant and client as written.
    const variantShapeOf = (variant: EvalVariant) => {
      const effectiveConfig = variantEvalConfig(evalConfig, variant);
      const rawVariant = rawConfig.variants?.find(
        (candidate) => candidate.name === variant.name
      ) ?? { name: variant.name };
      const rawDeclaration = inheritClient(
        clientOf(rawConfig),
        clientPatchOf(rawVariant) ?? {}
      );
      return { effectiveConfig, rawVariant, rawDeclaration };
    };
    // A variant's servers, client and settings, worked out once.
    const setups = new Map<string, ReturnType<typeof variantSetupOf>>();
    const variantSetupOf = (variant: EvalVariant) => {
      const servers = options.mcpConfig
        ? [options.mcpConfig]
        : transportServers(variant.servers ?? evalConfig.servers);
      const resolvedServers = servers.map(serverFor);
      if (!replay)
        resolvedServers.forEach((server) =>
          assertEvalEndpoint(server, evalConfig)
        );
      // The first variant's client was resolved before the datasets loaded (to
      // check its servers); reuse it rather than resolve it twice.
      const clientConfig =
        variant === sourceVariant
          ? sourceClient
          : resolveClient(evalConfig, variant, resolvedServers, env);
      return {
        servers,
        resolvedServers,
        clientConfig,
        ...variantShapeOf(variant),
      };
    };
    const setupVariant = (variant: EvalVariant) => {
      let setup = setups.get(variant.name);
      if (!setup) setups.set(variant.name, (setup = variantSetupOf(variant)));
      return setup;
    };
    /** A dataset's cases as `variant` runs them; undefined when it runs none. */
    const variantDataset = (
      variant: EvalVariant,
      setup: ReturnType<typeof variantShapeOf>,
      dataset: EvalDataset
    ) => {
      const { effectiveConfig, rawVariant, rawDeclaration } = setup;
      // A regrade runs the stored run's cases; a run, the narrowed ones.
      const executionDataset = replay
        ? replayedCases(dataset, replay, variant.name)
        : narrowEvalCases(dataset, evalConfig, narrowing);
      if (executionDataset.cases.length === 0) return undefined;
      const template = variant.inputTemplate ?? evalConfig.inputTemplate;
      const effectiveDataset: EvalDataset = {
        ...executionDataset,
        cases: executionDataset.cases.map((evalCase) => ({
          ...evalCase,
          // A case's own client, resolved in full on the case itself.
          ...(clientPatchOf(evalCase)
            ? clientFieldsOf(
                parseClientConfig(
                  inheritClient(rawDeclaration, clientPatchOf(evalCase)!),
                  rawConfig
                )
              )
            : {}),
          ...variantCaseJudges(
            evalCase,
            effectiveConfig.judges,
            rawVariant.judges ?? rawConfig.judges,
            evalConfig.models
          ),
          ...(template && evalCase.input
            ? { input: template.replaceAll('{{input}}', evalCase.input) }
            : {}),
        })),
      };
      return { executionDataset, effectiveDataset };
    };

    /**
     * Collects every variant's trials in the runner, `shards` machines
     * at a time, saving each trial as it comes back. Ctrl-C stops the shards
     * and keeps what came back; a second Ctrl-C quits.
     */
    const collectRunnerTrials = async (): Promise<GatheredResults> => {
      // A connector server goes to a worker as its declaration: the worker
      // expands it with its own paths, and asks for its tokens.
      const workerServers = (
        variant: string,
        servers: MCPConfig[]
      ): MCPConfig[] => {
        const declarations = declarationsOf(variant);
        return servers.map(
          (server) =>
            (declarations.get(server.label ?? '') as MCPConfig | undefined) ??
            server
        );
      };
      const groups: RequestGroup[] = [];
      const trialCases = new Map<
        string,
        { evalCase: EvalCase; datasetName: string; variant: EvalVariant }
      >();
      for (const variant of variants) {
        const setup = setupVariant(variant);
        for (const { dataset } of canonicalDatasets) {
          const prepared = variantDataset(variant, setup, dataset);
          if (!prepared) continue;
          // Before any shard starts: a judge that can't run fails the run
          // now, not after the shards have collected every trial.
          if (options.grade !== false && judgesRunHere)
            await preflightCaseJudges(
              prepared.effectiveDataset.cases,
              checkedJudges,
              evalConfig.settings
            );
          for (const evalCase of prepared.effectiveDataset.cases)
            trialCases.set(`${variant.name}\u0000${evalCase.id}`, {
              evalCase,
              datasetName: prepared.effectiveDataset.name,
              variant,
            });
          // Servers as declared: a worker resolves their secrets itself. A
          // resume collects only the trials its run is missing.
          const requests = batchRequests(
            prepared.effectiveDataset.cases,
            setup.clientConfig.declaration,
            workerServers(variant.name, setup.servers),
            { evalConfig: setup.effectiveConfig }
          ).filter(
            (request) =>
              !replay ||
              resumeCollects(
                replay.trials.get(variant.name)?.get(request.caseId)?.[
                  request.trial
                ]
              )
          );
          groups.push(...requestGroups(variant, requests));
        }
      }
      const { plugins: workerPlugins, pluginPackages } = workerPluginsOf(
        loadedConfig,
        options.pluginPaths,
        { configDir, rootDir }
      );
      const controller = new AbortController();
      let interrupts = 0;
      const onInterrupt = () => {
        if (++interrupts > 1) process.exit(130);
        console.error(
          '[mst] Stopping the shards; the trials that came back are kept (Ctrl-C again to quit now).'
        );
        controller.abort();
      };
      process.on('SIGINT', onInterrupt);
      const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-shards-'));
      try {
        const result = await collectInRunner({
          runner: resolvedRunner,
          runId: executionId,
          evalConfig,
          plugins: workerPlugins,
          pluginPackages,
          groups,
          secrets: fileSecrets,
          ...(connectors.slots.length
            ? {
                connectorTokens: (workerTokens = connectorTokenSource(
                  connectors,
                  options.credentialStore ??
                    credentialStoreFor(options.store, evalConfig.settings)
                )),
              }
            : {}),
          workDir,
          // Where grading reads a trial's artifacts: workDir goes before then.
          artifactsDir: async (key) =>
            path.join(
              await artifactsRoot(),
              trialArtifactsPath(key.variant, key.caseId, key.trial)
            ),
          ...(evalConfig.limits ? { limits: evalConfig.limits } : {}),
          signal: controller.signal,
          log: (line) => console.error(`[mst] ${line}`),
          onResult: async (key, transcript) => {
            const entry = trialCases.get(`${key.variant}\u0000${key.caseId}`);
            if (!entry) return;
            const { clientConfig, resolvedServers } = setupVariant(
              entry.variant
            );
            await saveTrial(
              {
                ...executedTrialResult(
                  entry.evalCase,
                  batchTranscriptExecution(
                    receivedTranscript(transcript, resolvedServers),
                    clientConfig.definition,
                    resolvedServers
                  ),
                  { datasetName: entry.datasetName },
                  0
                ),
                variant: key.variant,
              },
              key.trial
            );
          },
        });
        if (result.missing.length)
          console.error(
            `[mst] ${result.missing.length} trials are missing: the run is partial.`
          );
        shardRecords = result.shards;
        runnerCloseFailure = result.closeFailure;
        return result;
      } finally {
        process.off('SIGINT', onInterrupt);
        await fs.rm(workDir, { recursive: true, force: true });
      }
    };

    // Listed before any client starts, once per set of servers.
    if (options.recordServedTools && !replay) {
      const listings = new Map<string, Promise<ListedServerTools[]>>();
      for (const variant of variants) {
        const { servers, resolvedServers, clientConfig } =
          setupVariant(variant);
        if (isFirstPartyCowork(clientConfig.declaration))
          throw new Error(
            'First-party mode records its account tool inventory in connector-policy.json; direct recordServedTools probes are unsupported.'
          );
        const key = JSON.stringify(servers);
        let listing = listings.get(key);
        if (!listing)
          listings.set(key, (listing = listServedTools(resolvedServers)));
        const listed = await listing;
        const change = options.expectedServedTools
          ? servedToolsChange(options.expectedServedTools, listed)
          : undefined;
        if (change)
          throw new ServedToolsChangedError(
            `Variant "${variant.name}"'s servers serve different tool metadata from what was expected: ${change}.`
          );
        servedTools.set(variant.name, listed);
      }
    }

    // Every server's write mode is known before any client starts, or the
    // run doesn't start (ADR 0014). A regrade keeps the modes it ran with;
    // a resume collects, so it checks again.
    if (!regrade) {
      const declared = evalConfig.writes ?? {};
      const checked = variants.map((variant) => {
        const { resolvedServers, clientConfig } = setupVariant(variant);
        const established = new Map<string, WriteMode>();
        resolvedServers.forEach((server, index) => {
          const label = mcpServerLabel(server, index);
          const mode = launchedWriteMode(server, label);
          if (mode) established.set(label, mode);
        });
        return {
          ...resolveWriteModes(
            variant.name,
            resolvedServers,
            established,
            declared
          ),
          servers: resolvedServers,
          toolsCheckedAfterPrepare: isFirstPartyCowork(
            clientConfig.declaration
          ),
        };
      });
      await assertWriteModes({
        variants: checked,
        allowLiveWrites: options.allowLiveWrites === true,
        allowMixedWriteModes: evalConfig.allowMixedWriteModes,
        declared,
        writeCases: canonicalDatasets.flatMap(({ dataset }) =>
          dataset.cases
            .filter((evalCase) => evalCase.expected?.writes !== undefined)
            .map((evalCase) => ({
              id: evalCase.id,
              servers: [
                ...new Set(
                  (evalCase.expected?.writes?.calls ?? []).flatMap((call) =>
                    call.server !== undefined ? [call.server] : []
                  )
                ),
              ],
            }))
        ),
        // A server only its client can launch is checked after it prepares,
        // and one a runner's machines launch is checked there.
        listTools: async (server) =>
          onMachines || usesClientResolvedFields(server)
            ? undefined
            : ((await listServedTools([server]))[0]?.tools ?? []),
      });
      for (const { variant, modes } of checked) writeModes.set(variant, modes);
    }

    builtinModels = runBuiltinModels({
      evalConfig,
      // A regrade's clients ran in its source run, which recorded theirs.
      cases: variants.flatMap((variant) => {
        const shape = variantShapeOf(variant);
        const declaration = (clientPatchOf(variant) ??
          clientPatchOf(evalConfig) ?? {
            type: DEFAULT_CLIENT,
          }) as ClientConfig;
        return canonicalDatasets.flatMap(
          ({ dataset }) =>
            variantDataset(variant, shape, dataset)?.effectiveDataset.cases.map(
              (evalCase) => ({
                client: replay
                  ? undefined
                  : ((clientPatchOf(evalCase) as ClientConfig | undefined) ??
                    declaration),
                judges: options.grade === false ? [] : (evalCase.judges ?? []),
              })
            ) ?? []
        );
      }),
      pairwise: options.grade !== false && !options.skipPairwise,
      // Only a Mac has the planner; a runner's machines may not be one.
      plannerHere: process.platform === 'darwin' && !onMachines,
      env,
      ...(regrade?.run.builtinModels
        ? { source: regrade.run.builtinModels }
        : {}),
    });
    warnBuiltinModels(builtinModels);

    if (options.beforeCollect && !replay)
      options.beforeCollect({
        // As run.json records them: the narrowed cases, once per dataset.
        datasets: canonicalDatasets
          .map(({ dataset }) => narrowEvalCases(dataset, evalConfig, narrowing))
          .filter((dataset) => dataset.cases.length > 0)
          .map((dataset) => ({
            name: dataset.name,
            contentHash: datasetContentHash(dataset),
          })),
        judges: judgeRecords(evalConfig, rawConfig),
        variants: variants.map((variant) => ({
          name: variant.name,
          ...variantSetup(evalConfig, variant, runKey),
        })),
      });

    // In a runner with machines, every variant's trials are collected first,
    // on shards that each hold whole cases (ADR 0004); the loop below grades
    // them.
    const gathered =
      onMachines && !regrade ? await collectRunnerTrials() : undefined;
    missingTrials = gathered?.missing.length ?? 0;

    // Where the running variant's results start, to drop them if it fails.
    let variantStart = { results: 0, datasets: 0 };
    try {
      for (const variant of variants) {
        variantStart = {
          results: allResults.length,
          datasets: allDatasets.length,
        };
        const setup = setupVariant(variant);
        const { servers, resolvedServers, clientConfig, effectiveConfig } =
          setup;
        const sourceResults: Array<{
          name: string;
          result: EvalRunnerResult;
        }> = [];
        const appliedPricing: Record<string, ModelPricing> = {};
        const unpricedModels = new Set<string>();
        const client =
          replay || clientConfig.definition.run || clientConfig.definition.open
            ? undefined
            : resolvedServers.length === 1
              ? await createMCPClientForConfig(resolvedServers[0]!)
              : undefined;
        const mcp = client
          ? createMCPFixture(client, undefined, { authType: 'api-token' })
          : undefined;
        // Started on first use, for hosts that connect to their servers
        // themselves. A start that fails is tried again by the next batch.
        const toolMetadata = variantToolMetadata(evalConfig, variant);
        let proxy: Promise<ToolSurfaceProxy> | undefined;
        const toolVariant =
          toolMetadata && !replay
            ? {
                id: toolMetadata.id,
                proxy: () =>
                  (proxy ??= startToolSurfaceProxy(
                    resolvedServers,
                    toolMetadata
                  ).catch((error: unknown) => {
                    proxy = undefined;
                    throw error;
                  })),
              }
            : undefined;

        try {
          for (const { source, dataset } of canonicalDatasets) {
            const prepared = variantDataset(variant, setup, dataset);
            if (!prepared) continue;
            const { executionDataset, effectiveDataset } = prepared;
            // Before this variant's client starts: a judge that can't run
            // (no SDK, no credential) fails the run, not every trial.
            if (options.grade !== false && judgesRunHere)
              await preflightCaseJudges(
                effectiveDataset.cases,
                checkedJudges,
                evalConfig.settings
              );
            const sourceConfig = source;
            const runClient =
              typeof clientConfig.definition.run === 'function' ||
              typeof clientConfig.definition.open === 'function';
            if (!replay && !runClient && effectiveDataset.cases.length > 0)
              throw new Error(
                `Client "${clientConfig.declaration.type}" has neither run() nor open(), so it can't run cases.`
              );
            // The model each case runs on prices its usage and labels its result:
            // a case client's own, or the variant client's (including its default).
            const variantModel =
              clientConfig.declaration.model ??
              (clientConfig.config as { model?: unknown } | undefined)?.model;
            const batchStartTime = Date.now();
            const casesById = new Map(
              effectiveDataset.cases.map((evalCase) => [evalCase.id, evalCase])
            );
            const caseOptions = {
              datasetName: effectiveDataset.name,
              toolVariantId: toolMetadata?.id,
            };
            const batchTranscripts = replay
              ? undefined
              : gathered
                ? gatheredQueues(
                    gathered,
                    variant.name,
                    batchRequests(
                      effectiveDataset.cases,
                      clientConfig.declaration,
                      servers,
                      { evalConfig: effectiveConfig }
                    )
                  )
                : await prepareClientBatch(
                    clientConfig.definition,
                    effectiveDataset.cases,
                    clientConfig.declaration,
                    resolvedServers,
                    { evalConfig: effectiveConfig, variant, env },
                    toolVariant,
                    {
                      secrets: runSecrets,
                      writeRecords: writeLedger,
                      // A transcript the client reports before its batch ends is saved
                      // as the trial it will be graded as.
                      onTranscript: async (request, transcript) => {
                        const evalCase = casesById.get(request.caseId);
                        if (!evalCase) return;
                        const execution = batchTranscriptExecution(
                          transcript,
                          clientConfig.definition,
                          resolvedServers
                        );
                        await saveTrial(
                          {
                            ...executedTrialResult(
                              evalCase,
                              execution,
                              caseOptions,
                              0
                            ),
                            variant: variant.name,
                          },
                          request.trial
                        );
                      },
                    }
                  );
            // Batch execution (including shared setup/cleanup) precedes the runner's
            // wall clock. Count its elapsed time once, not the sum of request times.
            const batchDurationMs = batchTranscripts
              ? Date.now() - batchStartTime
              : 0;
            const result = await runEvalDataset(
              {
                dataset: effectiveDataset,
                client: clientConfig.declaration.type,
                ...(typeof variantModel === 'string'
                  ? { model: variantModel }
                  : {}),
                // The eval writes its own run directory, each trial as it
                // finishes.
                reporting: 'none',
                onTrialComplete: (caseResult, trial) =>
                  saveTrial({ ...caseResult, variant: variant.name }, trial),
                concurrency: evalConfig.concurrency ?? 1,
                defaultTrials: evalConfig.trials,
                defaultPassThreshold: evalConfig.passThreshold,
                toolOverrides: toolMetadata,
                toolMap: variant.toolMap ?? evalConfig.toolMap,
                ...(evalConfig.settings
                  ? { settings: evalConfig.settings }
                  : {}),
                ...(options.grade === false ? { grade: false } : {}),
                ...(grading !== LOCAL_GRADING
                  ? {
                      gradeTrial: (evalCase, trial, grade) =>
                        grading.trial(
                          {
                            kind: 'trial',
                            variant: variant.name,
                            caseId: evalCase.id,
                            trial,
                          },
                          grade
                        ),
                    }
                  : {}),
                ...(replay || runClient
                  ? {
                      // Graders read a copy of the trial's client artifacts.
                      executeCase: withCopiedArtifacts(
                        replay
                          ? replayExecutor(
                              replay,
                              variant.name,
                              resolvedServers,
                              clientConfig.definition.evidence ?? 'none',
                              // A resume's missing trials, as collected again.
                              gathered
                                ? (caseId, trial) =>
                                    batchTranscriptExecution(
                                      receivedTranscript(
                                        gathered.result({
                                          variant: variant.name,
                                          caseId,
                                          trial,
                                        }),
                                        resolvedServers
                                      ),
                                      clientConfig.definition,
                                      resolvedServers
                                    )
                                : undefined
                            )
                          : batchTranscripts
                            ? // A batch's transcripts have their write records.
                              createEvalCaseExecutor({
                                servers: resolvedServers,
                                client: clientConfig.declaration,
                                evalConfig: effectiveConfig,
                                variant,
                                env,
                                batchTranscripts,
                                toolVariant,
                                secrets: runSecrets,
                              })
                            : // Each trial gets the writes its proxies recorded.
                              withWriteRecords(
                                createEvalCaseExecutor({
                                  servers: resolvedServers,
                                  client: clientConfig.declaration,
                                  evalConfig: effectiveConfig,
                                  variant,
                                  env,
                                  toolVariant,
                                  secrets: runSecrets,
                                }),
                                writeLedger,
                                // What the executor redacts its transcripts with.
                                () => [
                                  ...clientSecretValues(env, resolvedServers),
                                  ...runSecrets(),
                                ]
                              ),
                        await artifactsRoot(),
                        variant.name
                      ),
                    }
                  : {}),
              },
              { mcp }
            );
            result.durationMs += batchDurationMs;
            allDatasets.push({
              source: sourceConfig,
              dataset: executionDataset,
              result,
            });
            for (const caseResult of result.caseResults)
              caseResult.variant = variant.name;
            // Price usage the client reported without a cost, at the model each
            // case ran (a case client doesn't take the variant's model).
            const caseModels = new Map(
              effectiveDataset.cases.map((evalCase) => [
                evalCase.id,
                clientPatchOf(evalCase) ? evalCase.model : variantModel,
              ])
            );
            const priced = estimateCosts(
              result.caseResults,
              (caseResult) => {
                const model = caseModels.get(caseResult.id);
                return typeof model === 'string' ? model : undefined;
              },
              evalConfig.pricing
            );
            Object.assign(appliedPricing, priced.applied);
            for (const model of priced.unpriced) unpricedModels.add(model);
            // The run's totals include the estimates.
            result.totalClientUsage = result.caseResults.reduce<
              UsageMetrics | undefined
            >(
              (sum, caseResult) => sumUsage(sum, caseResult.clientUsage),
              undefined
            );
            sourceResults.push({ name: executionDataset.name, result });
            allResults.push(...result.caseResults);
          }
        } finally {
          if (client) await closeMCPClient(client);
          if (proxy) await (await proxy.catch(() => undefined))?.close();
        }

        const summary = summarizeVariant(variant, servers, sourceResults);
        if (Object.keys(appliedPricing).length > 0)
          summary.pricing = appliedPricing;
        if (unpricedModels.size > 0)
          summary.unpricedModels = [...unpricedModels].sort();
        variantResults.push(summary);
        // A long run (a desktop client takes hours) keeps what it has so far:
        // a crash or a kill later loses at most the variant that was running.
        if (variantResults.length < variants.length)
          await checkpoint('partial');
      }
    } catch (error) {
      // Keep the variants that finished, then report the failure. The
      // variant that failed is left out: run.json wouldn't list it.
      allResults.length = variantStart.results;
      allDatasets.length = variantStart.datasets;
      // Its trials that finished are already saved, and stay.
      if (
        (variantResults.length > 0 || started) &&
        (await checkpoint('failed'))
      )
        markSaved(error, outputDir);
      throw error;
    }
  } catch (error) {
    await removeArtifacts();
    throw error;
  } finally {
    await credentials.stop();
    if (writeLedger.recording)
      await fs.rm(writesDirectory, { recursive: true, force: true });
  }

  /**
   * Writes the run as it stands, before pairwise judging and the run's
   * comparisons: `collect: partial` while variants remain, `failed` when the
   * run stopped. The final write replaces it. Never costs the run its error.
   * A failed run goes to the result store too, as a finished one would: its
   * machine may not outlive it (a detached run's coordinator). Resolves
   * whether the run was saved.
   */
  async function checkpoint(phase: 'partial' | 'failed'): Promise<boolean> {
    // A resume's run already says it is partial, and holds every trial
    // collected before. Saved before the stored trials are read back, the
    // run would list none of them until the resume's final write, and a
    // resume stopped before then would leave it so.
    if (replay?.resume) return false;
    try {
      const summary = buildSummary(undefined);
      const stored = storedSummaryOf(summary);
      await fs.mkdir(outputDir, { recursive: true });
      await optionKeyOfEval.save();
      await writeRun(
        outputDir,
        executionId,
        runFacts(
          stored,
          // A regrade collected nothing: its transcripts are the source run's.
          regrade
            ? {
                collect: regrade.run.phases.collect,
                grade: phase === 'failed' ? 'failed' : 'partial',
              }
            : { collect: phase, grade: 'partial' }
        ),
        stored
      );
      if (options.report !== false) await writeRunReport(outputDir);
    } catch (error) {
      console.warn(
        `[mst] Couldn't save the run so far: ${error instanceof Error ? error.message : String(error)}`
      );
      return false;
    }
    if (phase === 'failed' && resultStore)
      try {
        await uploadRun(resultStore, {
          evalName: evalConfig.name,
          runId: executionId,
          runDirectory: outputDir,
        });
      } catch (error) {
        console.warn(
          `[mst] Couldn't save the failed run to the result store ${resultStore.location}; it is in ${outputDir}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    return true;
  }

  /**
   * Saves one trial's transcript when it finishes, as the run stores it. The
   * first also saves the run as it stands (`collect: partial`), so a run
   * that is killed says it didn't finish. Never costs the run its results.
   */
  async function saveTrial(
    result: EvalCaseResult,
    trial: number
  ): Promise<void> {
    // A replayed trial was traced by the run that collected it.
    if (!replay) traceExporter?.trial(result, trial);
    try {
      await (started ??= checkpoint('partial'));
      await writeTrial(
        outputDir,
        executionId,
        redact ? redactStoredResponses(result) : result,
        trial
      );
    } catch (error) {
      console.warn(
        `[mst] Couldn't save trial ${trial} of ${result.id}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  // Like the previous-run comparison, pairwise judging must never cost the
  // run its results.
  let pairwiseUsage: Partial<UsageMetrics> | undefined;
  if (!options.skipPairwise && options.grade !== false) {
    try {
      pairwiseUsage = await comparePairwiseVariants(
        evalConfig,
        variantResults,
        canonicalDatasets.flatMap(({ dataset }) => dataset.cases),
        grading,
        writeModes
      );
    } catch (error) {
      console.warn(
        `[mst] Pairwise judges didn't run: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  if (traceExporter && options.grade !== false)
    for (const variant of variantResults) {
      for (const caseResult of variant.result?.caseResults ?? [])
        traceExporter.graded({ ...caseResult, variant: variant.name });
      if (variant.pairwise) traceExporter.pairwise(variant.pairwise);
    }

  // Graders are done with the artifacts' copies; a run that redacts its
  // transcripts doesn't keep them.
  await removeArtifacts();

  const summary = buildSummary(pairwiseUsage);

  /** The run's summary from the variants that have run so far. */
  function buildSummary(
    pairwiseUsage: Partial<UsageMetrics> | undefined
  ): EvaluationSummary {
    const variantMetrics = variantResults.map((variant, index) => {
      const listed = (variants[index]?.metrics ??
        evalConfig.metrics ??
        []) as MetricSpec[];
      const listedNames = new Set(
        listed.map((spec) => resolveMetric(spec).outName)
      );
      const specs: MetricSpec[] = [
        ...CORE_METRICS.filter((core) => !listedNames.has(core)),
        ...listed,
      ];
      return computeMetrics(
        specs,
        variant.result?.caseResults ?? [],
        evalConfig.settings
      );
    });
    variantResults.forEach((variant, index) => {
      const caseResults = variant.result?.caseResults ?? [];
      variant.metrics = variantMetrics[index]!.aggregated;
      const evidence = variantEvidence(caseResults);
      if (evidence !== undefined) variant.evidence = evidence;
      // Core metrics are reported when they apply; only listed ones are missed.
      const listed = new Set(
        (
          (variants[index]?.metrics ?? evalConfig.metrics ?? []) as MetricSpec[]
        ).map((spec) => resolveMetric(spec).outName)
      );
      const unavailable = variantMetrics[index]!.unavailable.filter((name) =>
        listed.has(name)
      );
      if (unavailable.length > 0) variant.unavailableMetrics = unavailable;
      const source = costSource(caseResults);
      if (source) variant.costSource = source;
    });
    // Top-level metrics describe the baseline variant. Comparison-variant metrics remain
    // attached to their variant, avoiding case-id collisions across variants.
    const computedMetrics = variantMetrics[0]?.aggregated ?? {};
    let totalClientUsage: UsageMetrics | undefined;
    for (const variant of variantResults) {
      totalClientUsage = sumUsage(
        totalClientUsage,
        variant.result?.totalClientUsage
      );
    }
    // Every judge's usage, pairwise included; pairwise is also reported alone.
    const totalJudgeUsage = sumJudgeUsage([
      ...variantResults.map((variant) => variant.result?.totalJudgeUsage),
      pairwiseUsage,
    ]);
    const complete = completeCases(allResults);
    const incomplete = allResults.length - complete.length;
    const telemetry: RunTelemetry = {
      cases: allResults.length,
      toolCalls: countTrialToolCalls(allResults),
      failedCases: complete.filter((result) => !result.pass).length,
      totalClientUsage,
      ...(totalJudgeUsage !== undefined && { totalJudgeUsage }),
      ...(pairwiseUsage !== undefined && { pairwiseJudgeUsage: pairwiseUsage }),
    };
    const summary: EvaluationSummary = {
      format: RUN_FORMAT,
      ...identity,
      timestamp: new Date().toISOString(),
      durationMs: Date.now() - runStartTime,
      configName: evalConfig.name,
      variants: variantResults,
      metrics: {
        // A case short a trial, or with one ungraded, is incomplete: neither
        // passed nor failed (ADR 0010).
        total: complete.length,
        passed: complete.filter((result) => result.pass).length,
        failed: complete.filter((result) => !result.pass).length,
        passRate: passRate({
          passed: complete.filter((result) => result.pass).length,
          total: complete.length,
        }),
        ...(incomplete > 0 ? { incomplete } : {}),
        ...computedMetrics,
      },
      telemetry,
      variantDeltas: buildVariantDeltas(variantResults),
      results: allResults,
    };

    summary.runId = executionId;
    // A regrade is as partial as the run whose transcripts it graded.
    const selection = replay
      ? (replay.run.selection as RunSelection | undefined)
      : runSelection(options);
    summary.partial = replay ? replay.run.partial : selection !== undefined;
    if (regrade) summary.collectedAt = regrade.collectedAt;
    if (options.grade === false) {
      summary.graded = false;
      // Nothing judged the answers, so there is no pass rate: only how many
      // cases collected every trial.
      const failedToCollect = allResults.filter((result) =>
        result.trialResults?.length
          ? result.trialResults.some((trial) => trial.error !== undefined)
          : result.error !== undefined
      ).length;
      summary.metrics = {
        total: allResults.length,
        collected: allResults.length - failedToCollect,
        failedToCollect,
      };
    }
    if (selection) {
      summary.selection = selection;
      summary.selectionHash = selectionHashOf(selection);
    }
    return summary;
  }

  /** What run.json records beyond the summary. */
  function runFacts(
    storedSummary: EvaluationSummary,
    phases: NonNullable<RunFacts['phases']>
  ): RunFacts {
    return {
      evalName: evalConfig.name,
      createdAt: new Date(runStartTime).toISOString(),
      finishedAt: new Date().toISOString(),
      mstVersion: packageJson.version,
      // Validation put the baseline first; a --variant run may leave it out.
      baseline: evalConfig.variants?.[0]?.name ?? 'default',
      variants: storedSummary.variants.map((variant) => {
        const declared = variants.find(
          (candidate) => candidate.name === variant.name
        );
        const setup = variantSetup(evalConfig, declared, runKey);
        const source = regrade?.run.variants.find(
          (candidate) => candidate.name === variant.name
        );
        return {
          name: variant.name,
          // A connector server is recorded as declared, not as launched: a
          // worker expands it on its own machine, and a local launch is a
          // proxy whose command is this machine's Node.
          servers: variant.servers.map((server) => {
            const declaration = declarationsOf(variant.name).get(
              server.label ?? ''
            );
            return declaration ? recordedDeclaration(declaration) : server;
          }),
          // A regrade collected nothing: what collected its transcripts is
          // what its source run recorded, hashes included.
          ...(source ? collectedSetup(setup, source) : setup),
          ...(servedTools.has(variant.name)
            ? { servedTools: servedTools.get(variant.name) }
            : {}),
          ...(writeModes.has(variant.name)
            ? { writeModes: writeModes.get(variant.name) }
            : {}),
        };
      }),
      ...(optimization ? { optimization } : {}),
      // The cases each dataset ran (the first variant's selection).
      datasets: allDatasets
        .map((item) => item.dataset)
        .filter(
          (dataset, index, all): dataset is EvalDataset =>
            dataset !== undefined &&
            all.findIndex((other) => other?.name === dataset.name) === index
        )
        .map((dataset) => ({
          name: dataset.name,
          caseCount: dataset.cases.length,
          contentHash: datasetContentHash(dataset),
          // Which plugin dataset, and which copy of it.
          ...dataset.origin,
        })),
      // Judges by name, with a hash of their options: options can hold
      // settings that shouldn't be stored.
      judges: judgeRecords(evalConfig, rawConfig),
      ...(builtinModels.length > 0 ? { builtinModels } : {}),
      // A regrade's are its source's: the plugins that collected its
      // transcripts. Its judges' plugins are in their identities.
      ...(regrade
        ? {
            ...(regrade.run.plugins ? { plugins: regrade.run.plugins } : {}),
            ...(regrade.run.optionKey
              ? { optionKey: regrade.run.optionKey }
              : {}),
          }
        : {
            plugins: pluginRecords(namespaces, evalConfig.settings),
            optionKey: optionKeyOfEval.id,
          }),
      redactStoredResponses: redact,
      // A regrade or a resume keeps what its trials were recorded with.
      ...((replay ? replay.run.record : evalConfig.record)
        ? { record: replay ? replay.run.record : evalConfig.record }
        : {}),
      // A regrade or a resume keeps the setting its transcripts were collected
      // with.
      ...((replay ? replay.run.simulateWrites : simulateWrites)
        ? { simulateWrites: true as const }
        : {}),
      runner,
      ...(shardRecords?.length ? { machines: shardRecords } : {}),
      ...(gradedElsewhere
        ? {
            grading: {
              runner: gradedElsewhere.runner,
              machines: gradedElsewhere.machines,
            },
          }
        : {}),
      // A collect-only run is never graded; the run's grading says so.
      phases:
        options.grade === false ? { ...phases, grade: 'skipped' } : phases,
      ...(regrade ? { gradedFrom: regrade.gradedFrom } : {}),
      ...(previous && resumed
        ? { resumedGrading: { from: previous.runId, ...resumed.counts } }
        : {}),
    };
  }
  // The comparison is a convenience: it must never cost the run its results.
  // An ungraded run has no results to compare.
  if (options.grade !== false)
    try {
      const previous = await findPreviousRun({
        configId: summary.configId,
        runId: executionId,
        // A regrade compares with the same transcripts' last grading.
        ...(regrade
          ? {
              regradeOf: {
                runId: regrade.gradedFrom,
                collectedAt: regrade.collectedAt,
              },
            }
          : {}),
        variants: summary.variants.map((variant) => variant.name),
        partial: summary.partial,
        selectionHash: summary.selectionHash,
        // With a store, the store's runs are the history (a CI machine has
        // no earlier local runs).
        ...(resultStore
          ? { history: storeRunHistory(resultStore, evalConfig.name) }
          : {}),
        outputRoot: runsDirectory(evalDirectory),
      });
      if (previous)
        summary.previousRun = compareWithPrevious(previous, summary);
    } catch (error) {
      console.warn(
        `[mst] Couldn't compare with the previous run: ${error instanceof Error ? error.message : String(error)}`
      );
    }

  const storedSummary = storedSummaryOf(summary);
  await fs.mkdir(outputDir, { recursive: true });
  await optionKeyOfEval.save();
  // A regrade or a resume is measured against its source run's labels.
  if (replay) await carryLabels(replay.directory, outputDir);
  await writeRun(
    outputDir,
    executionId,
    runFacts(storedSummary, {
      collect: regrade
        ? regrade.run.phases.collect
        : missingTrials > 0
          ? 'partial'
          : 'complete',
      // Trials and comparisons with a judge without a verdict are what
      // `mst grade --resume` would finish: the same rule decides both.
      grade: gradingComplete(storedSummary, {
        baseline: evalConfig.variants?.[0]?.name ?? 'default',
        judges: options.skipPairwise
          ? []
          : (evalConfig.pairwiseJudges ?? []).map(
              (entry) => pairwiseJudgeSpec(entry).type
            ),
      })
        ? 'complete'
        : 'partial',
    }),
    storedSummary
  );
  // The eval's history (history.json) has a row for this run. A tool
  // optimization's runs aren't in it (ADR 0008).
  if (!optimization)
    await recordInHistory(localHistoryLocation(evalDirectory), evalConfig.name);
  // The report is rebuilt from the run's files, so it shows what was stored.
  // It must never cost the run its results.
  try {
    if (options.report !== false) await writeRunReport(outputDir);
  } catch (error) {
    console.warn(
      `[mst] The run's report wasn't written: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  // Last, so a crash leaves latest.json at the previous run; a partial or
  // ungraded run never becomes the latest, nor does a regrade of an older
  // run, nor a run with missing trials, nor a tool optimization's run.
  const takesLatest =
    !summary.partial &&
    !optimization &&
    missingTrials === 0 &&
    options.grade !== false &&
    (!regrade || (await regradeTakesLatest(evalDirectory, regrade)));
  if (takesLatest)
    await writeLatest(evalDirectory, executionId, summary.timestamp);
  await traceExporter?.flush();
  // The store gets the run as it is on disk, report included. It becomes the
  // store's latest run when it became the local one.
  if (resultStore)
    try {
      await uploadRun(resultStore, {
        evalName: evalConfig.name,
        runId: executionId,
        runDirectory: outputDir,
        ...(takesLatest ? { latest: { createdAt: summary.timestamp } } : {}),
      });
    } catch (error) {
      throw new Error(
        `Run ${executionId} wasn't saved to the result store ${resultStore.location}: ${error instanceof Error ? error.message : String(error)}. The run is in ${outputDir}.`,
        { cause: error }
      );
    }
  // The store's history, from the store's runs: a CI machine's local runs
  // are only its own.
  if (resultStore && !optimization)
    await recordInHistory(
      storeHistoryLocation(resultStore, evalConfig.name),
      evalConfig.name
    );
  // Saved first, so the trials that came back outlive the runner's failure.
  if (runnerCloseFailure !== undefined)
    throw markSaved(
      new Error(
        `The runner couldn't close after collecting: ${runnerCloseFailure} Run ${executionId} was saved to ${resultStore ? resultStore.location : outputDir}.`
      ),
      outputDir
    );
  return {
    evalConfig,
    outputDir,
    ...(resultStore ? { storedIn: resultStore.location } : {}),
    runner,
    datasets: allDatasets,
    summary,
    ...(regrade ? { gradedFrom: regrade.gradedFrom } : {}),
    ...(servedTools.size
      ? { servedTools: Object.fromEntries(servedTools) }
      : {}),
  };
}
