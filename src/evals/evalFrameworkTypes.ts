import type { MCPToolOptimizationData } from '../types/reporter.js';
import type { Plugin, SettingsContext } from '../plugins/plugin.js';
import type { RUN_FORMAT } from './resultFormat.js';
import type { ZodType } from 'zod';
import type { EvalDataset, EvalCase } from './datasetTypes.js';
import type { EvalCaseResult, PairedChange } from '../types/reporter.js';
import type {
  ClientDiagnostics,
  UsageMetrics,
  WriteRecord,
} from '../types/index.js';
import type { TrialEnding } from '../types/trialEnding.js';
import type { MCPConfig } from '../config/mcpConfig.js';
import type {
  DatasetConfig,
  EvalVariant,
  EvalConfig,
  ExtensionConfig,
  ClientConfig,
  ModelPricing,
} from './evalConfig.js';
import type { RunStore } from './runStore.js';
import type { EvalRunnerResult } from './evalRunner.js';
import type { JudgeInput, JudgeScore } from '../judge/judgeContract.js';
import type { JudgeModelSlot } from '../llm/modelDefaults.js';
import type { PairwiseComparisonResult } from './pairwiseComparison.js';
import type { ShardTokens, TrialKey } from './runners/protocol.js';
import type { GradeKey } from './gradingSource.js';

/** Which copy of a dataset with snapshots to read. */
export interface DatasetRequest {
  /** `snapshot` (the default): a frozen copy. `live`: the current data. */
  source: 'snapshot' | 'live';
  /** A snapshot's id, such as `2026-10-01`. Absent: the source's latest. */
  snapshot?: string;
}

/** Context provided to a dataset source implementation. */
export interface DatasetSourceContext extends SettingsContext {
  rootDir: string;
  /** The eval config's directory; relative paths resolve here before `rootDir`. */
  configDir?: string;
  evalConfig: EvalConfig;
  /** For a source with `snapshots`: which copy to read. */
  request?: DatasetRequest;
}

/** What `mst datasets` shows about a dataset without loading its cases. */
export interface DatasetSummary {
  cases?: number;
  /** The snapshot `load` reads by default. */
  snapshot?: string;
  tags?: string[];
}

/**
 * Public dataset-source extension point. A source whose schema accepts no
 * options is a named dataset: an eval config lists it as
 * `"acme/dataset/info-seeking"`, and `mst datasets` lists it.
 */
export interface DatasetSource {
  readonly schema: ZodType;
  /** What the dataset holds, for `mst datasets`. */
  readonly description?: string;
  /**
   * Whether the source keeps snapshots. It then reads `context.request`, and
   * an eval config may ask for `"snapshot": "<id>"` or `"source": "live"`.
   * MST takes those two keys off the config before `schema` sees it.
   */
  readonly snapshots?: boolean;
  /**
   * The cases. A source with `snapshots` sets the dataset's `snapshot` to the
   * one it read (none for live data).
   */
  load(
    config: DatasetConfig,
    context: DatasetSourceContext
  ): Promise<EvalDataset>;
  /** A cheap summary for `mst datasets`, without loading cases. */
  describe?(
    context: Pick<DatasetSourceContext, 'rootDir' | 'configDir' | 'settings'>
  ): Promise<DatasetSummary>;
}

/** Options supplied to a client implementation. */
export interface ClientRunOptions {
  dataset: EvalDataset;
  cases: EvalCase[];
  servers: MCPConfig[];
  client: ClientConfig;
  evalConfig: EvalConfig;
  variant?: EvalVariant;
  dryRun?: boolean;
}

export interface ClientRunInput {
  /** The case's input, sent to the client as its prompt. */
  prompt: string;
  servers: MCPConfig[];
  /**
   * Set only when `servers` go through MST's tool-variant proxy: the same
   * servers on an endpoint for the client's own checks, so that traffic
   * isn't taken for the client's. MST's readiness check doesn't use it: it
   * checks the declared servers before the proxy starts. Connect the client
   * itself only to `servers`.
   */
  checkServers?: MCPConfig[];
  /** Execution-local environment; never persisted. */
  env?: Record<string, string | undefined>;
}

export interface ClientRunContext extends SettingsContext {
  evalConfig: EvalConfig;
  variant?: EvalVariant;
  /** Runtime-only environment isolated per eval. */
  env?: Record<string, string | undefined>;
  /**
   * MST-internal: MST's collection callback, which saves a trial as soon as
   * it finishes, with its index in the collection batch. A client never calls
   * it; session operations return their result, MST calls this callback,
   * then finalizes lifecycle metadata after close. It may change in a minor.
   */
  reportResult?: (index: number, result: ClientRunResult) => Promise<void>;
  /**
   * MST-internal: MST waits for room under the run's limits before trial
   * `index` starts (ADR 0004). A client never calls it; session operations
   * do not acquire or schedule trials. It may change in a minor.
   */
  acquire?: (index: number) => Promise<void>;
}

/**
 * How a transcript was observed: `structured` from the client's own record,
 * `observed` on a best-effort basis (calls may be missing), `none` not at all.
 */
export type TranscriptEvidence = 'structured' | 'observed' | 'none';
/** One event of a transcript: a tool call, skill load, command, subagent or tool search. */
export interface TranscriptEvent {
  /**
   * `tool_call` for MCP and host tools; host-native `skill` loads, `command`
   * runs, `subagent` starts, and `tool_search` catalog searches.
   */
  kind: 'tool_call' | 'skill' | 'command' | 'subagent' | 'tool_search';
  source: 'mcp' | 'builtin';
  /**
   * The tool's name. With `server`, exactly as that server lists it: MST
   * never reads a `<server>.` prefix off it, so a tool named `docs.search`
   * stays `docs.search`.
   */
  name: string;
  /**
   * The label of the MCP server the call went to. A client that knows it
   * sets it; on a one-server run MST fills it in.
   */
  server?: string;
  arguments?: Record<string, unknown>;
  output?: string;
  /** Explicit tool-result error status, absent when not observed. */
  isError?: boolean;
  rawName?: string;
  id?: string;
  durationMs?: number;
  startedAt?: string;
  completedAt?: string;
  /** `tool_search` only: the tools the search returned, by name and server. */
  results?: Array<{ name: string; server?: string }>;
  /**
   * The dry-run proxy answered this write with a success reply it made up
   * (eval config `simulateWrites`): `output` is that reply, and the write
   * never reached the server.
   */
  simulatedWrite?: boolean;
}

/**
 * One model request a client made in a trial, from the client's own record
 * of it (a native session log, an SDK step). Clients report what they saw:
 * every field is optional, and a client that can't see its model requests
 * reports none. `usage` stays the trial's total.
 */
export interface ModelCall {
  /** The model that answered, as the provider named it. */
  model?: string;
  /** The provider's ID for the request or its response. */
  id?: string;
  /**
   * The provider's request ID (Anthropic's `request-id`, `req_…`), when it
   * differs from `id`: what a host's own telemetry names the request by.
   */
  requestId?: string;
  /**
   * The client's IDs for the records of this request's message (Claude's
   * transcript entry `uuid`s): how a host's own telemetry can name it.
   */
  entryIds?: string[];
  /** ISO 8601. */
  startedAt?: string;
  /** ISO 8601. */
  completedAt?: string;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  reasoningOutputTokens?: number;
  /** Why the model stopped (`end_turn`, `tool_use`, `stop`, ...). */
  finishReason?: string;
  /** The text the model returned. Stored results drop it, as `finalText`. */
  text?: string;
  /**
   * The model's reasoning as the provider returned it (Claude's thinking
   * summaries), when it returned any. Stored results drop it, as `text`.
   */
  reasoningText?: string;
  /** The `TranscriptEvent.id`s of the tool calls the model asked for. */
  toolCallIds?: string[];
  /** The tool call that launched the subagent making this request. */
  parentToolCallId?: string;
}

/** An attribute of a host's telemetry record. */
export type HostAttributeValue =
  | string
  | number
  | boolean
  | Array<string | number | boolean>;

/** A host's log record: one of its events, such as `api_request`. */
export interface HostTelemetryEvent {
  /** The event's name (`event.name`), or else its body. */
  name: string;
  /** ISO 8601. */
  time: string;
  attributes: Record<string, HostAttributeValue>;
}

/** A span the host exported. */
export interface HostTelemetrySpan {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  /** OTLP's span kind. */
  kind?: number;
  /** ISO 8601. */
  startTime: string;
  /** ISO 8601. */
  endTime: string;
  attributes: Record<string, HostAttributeValue>;
  status?: { code: number; message?: string };
  events?: Array<{
    name: string;
    time: string;
    attributes: Record<string, HostAttributeValue>;
  }>;
}

/** A metric's latest data point in the trial, per attribute set. */
export interface HostTelemetryMetric {
  name: string;
  unit?: string;
  /** ISO 8601. */
  time: string;
  value: number;
  attributes: Record<string, HostAttributeValue>;
}

/**
 * What the host itself reported about a trial over OpenTelemetry, as MST's
 * receiver got it (`telemetry.host`, docs/telemetry.md): the host's events,
 * spans and metrics for the trial's session. Content attributes (prompts,
 * answers, tool input and output) are dropped unless `telemetry.host.content`.
 */
export interface HostTelemetry {
  /** The host's resource attributes: its service, version, platform. */
  resource?: Record<string, HostAttributeValue>;
  events: HostTelemetryEvent[];
  spans?: HostTelemetrySpan[];
  metrics?: HostTelemetryMetric[];
  /** Records past the per-trial cap, not kept. */
  dropped?: number;
}

/** What a client reports for one trial. Clients never return evaluation scores. */
export interface ClientRunResult {
  diagnostics?: ClientDiagnostics;
  finalText: string;
  events: TranscriptEvent[];
  /** The trial's model requests, in order (see `ModelCall`). */
  modelCalls?: ModelCall[];
  /**
   * When the trial's task started and ended (ISO 8601), when the client
   * knows: a batch client's requests can wait on one another, so MST's own
   * clock can't say. MST times a `run` itself.
   */
  startedAt?: string;
  completedAt?: string;
  error?: string;
  /**
   * How the attempt ended, when the client knows (ADR 0010). Set it when
   * something around the client broke: `{ kind: 'infrastructure', broke:
   * 'provider', retryable: true, reason }` for a provider's `429`, say.
   * Without it, a `diagnostics.failureKind` says what broke, and an `error`
   * alone is a trial that failed. MST never reads an error's words to decide.
   */
  ending?: TrialEnding;
  usage?: UsageMetrics;
  /**
   * What the client observed: counts, ids, statuses, timings. Put anything
   * that may quote the prompt, the model or the server (a conversation, app
   * text) under `telemetry.content`: stored results drop it unless they keep
   * full transcripts (`redactStoredResponses: false`). UI actions are not LLM
   * usage.
   */
  telemetry?: Record<string, unknown>;
  /**
   * The host's own OpenTelemetry for the trial, from MST's receiver
   * (`telemetry.host`). A plugin client can fill it with
   * `hostTelemetryReceiver` (docs/telemetry.md).
   */
  hostTelemetry?: HostTelemetry;
  /** Per-request wall time, excluding shared batch setup and cleanup. */
  durationMs?: number;
  llmDurationMs?: number;
  /**
   * The client's own record of this trial, such as a desktop session folder
   * with its audit log, transcripts, spilled tool output and the files it
   * wrote. MST copies what `include` names before grading, and judges read
   * the copy. A run that keeps full transcripts (`redactStoredResponses: false`)
   * keeps the copy, so `mst grade` reads it later. Never stored as a path.
   */
  artifacts?: ClientArtifacts;
  /**
   * The writes MST's dry-run proxies recorded for the trial (ADR 0014). MST
   * sets it; a client's own is dropped.
   */
  writeRecord?: WriteRecord;
}

/**
 * A local directory of a trial's evidence (`ClientRunResult.artifacts`), and
 * the only paths in it to copy: an allowlist, so a credential or setting the
 * client didn't anticipate is never copied.
 */
export interface ClientArtifacts {
  /** An absolute path. */
  dir: string;
  /**
   * Paths relative to `dir`, with `/` between segments. In a segment, `*`
   * matches any characters of one name (`*.jsonl`, `*`), but not a leading
   * `.`. A path that names a directory includes everything under it except
   * hidden names (`outputs/.claude`), which a path must name. `**` alone
   * includes everything. Symbolic links and other non-regular files are never copied.
   */
  include: readonly string[];
  /**
   * `dir` was made for this trial alone (a failure diagnosis): copying the
   * artifacts removes it, whether the copy succeeds or not.
   */
  temporary?: boolean;
  /**
   * An absolute path: a temporary directory of a failure diagnosis (what the
   * app showed, its logs) for a trial that keeps a folder of its own, such as
   * a timed-out task's session. Copied whole into the folder's
   * `mst-diagnosis/`, and removed either way.
   */
  diagnosis?: string;
  /**
   * An absolute path: a temporary directory of the trial's screen recording
   * (ADR 0023), which MST makes. Copied whole into `mst-recording/`, under
   * its own limits, and removed either way. Clients don't set it.
   */
  recording?: string;
}

/**
 * A trial's transcript, what a client did in one trial: the `ClientRunResult` it returned, without
 * telemetry and diagnostics, plus the evidence it declared. Case results keep
 * it for client cases (one per trial). In an eval, every MCP event names its
 * `server` label. Stored results drop `finalText` and event `output`, which
 * can hold data from the server under test.
 */
export type Transcript = Pick<
  ClientRunResult,
  | 'events'
  | 'modelCalls'
  | 'hostTelemetry'
  | 'startedAt'
  | 'completedAt'
  | 'usage'
  | 'error'
> & {
  finalText?: string;
  /** Declared evidence; absent for the legacy simulated client. */
  evidence?: TranscriptEvidence;
};

export interface ClientBatchRequest {
  caseId: string;
  /** Which trial of the case this is, from 0. */
  trial: number;
  input: ClientRunInput;
  config: ClientConfig;
}

/** Fixed settings for one open client session. Trials cannot override them. */
export interface ClientSessionOptions {
  /** Client options, including the evaluated model. */
  config: ClientConfig;
  /** The session's servers and execution-local environment, without a prompt. */
  input: Omit<ClientRunInput, 'prompt'>;
}

/** Only the identity and prompt of one trial on an already configured session. */
export interface ClientSessionTrial {
  caseId: string;
  /** Which trial of the case this is, from 0. */
  trial: number;
  input: Pick<ClientRunInput, 'prompt'>;
}

/** How the trial left the client, not whether the trial passed. */
export type ClientContinuation =
  | 'continue'
  /** MST must reset the session before sending another trial. */
  | 'reset'
  /** No later trial may be submitted to this session. */
  | 'stop';

export interface ClientSessionResult {
  result: ClientRunResult;
  continuation: ClientContinuation;
  /**
   * The trial proved its own evidence before it ended: its task finished and
   * the settings it ran with were checked. A later batch cleanup failure is
   * then recorded on it but does not discard it.
   */
  verified?: boolean;
  /**
   * The client finished the trial's turn and attributed it: the desktop did
   * what the run expected. An error is then the trial's own measurement (a
   * required MCP call the model never made, say), and does not count toward
   * the batch's consecutive-failure stop.
   */
  completed?: boolean;
}

/** Servers that MST can check only after the client opens its app. */
export interface ClientSessionReadiness {
  servers: MCPConfig[];
  /** Each server as the app will launch it, including resolved stdio paths. */
  resolve?: (server: MCPConfig) => MCPConfig;
  /**
   * Grants installed at app setup. A listed grant must still be an exact,
   * unambiguous read, or no trial runs. A missing grant is only a warning.
   */
  requiredReadTools?: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * The tools the client has since seen each server list as reads, by
   * label, read after each trial. A server's catalog can change during a
   * batch: the check after each trial accepts a call to one of these on a
   * `read-only` server, as well as the tools listed before the first trial.
   */
  listedReadTools?: () => ReadonlyMap<string, ReadonlySet<string>>;
  /** Where MST reads the existing readiness retry setting first. */
  env?: Readonly<Record<string, string | undefined>>;
}

/**
 * One configured client, kept open across trials. MST owns readiness,
 * diagnosis policy, reporting and limits; these operations do not schedule
 * or resubmit trials. After a trial that asks for a reset, MST calls `reset`
 * once, before the next trial. A session that should retry a failed reset
 * retries inside `reset`, as MST's Linux Cowork session does. Calls are
 * sequential. Always close, even when a trial throws. An open that throws cleans up its own partial setup.
 */
export interface ClientSession {
  /** MST checks these after open, before the first trial. */
  readonly readiness?: ClientSessionReadiness;
  /**
   * Client-defined setup/cleanup timings and statuses. Read after close and
   * copy to each result's `telemetry.batchLifecycle`, not into the transcript.
   */
  readonly lifecycle?: Record<string, unknown>;
  run(trial: ClientSessionTrial): Promise<ClientSessionResult>;
  reset(): Promise<void>;
  /** Read-only failure evidence, captured before reset changes the app. */
  diagnose?(): Promise<ClientArtifacts | undefined>;
  /**
   * The X display the session's trials run on, such as `:99`, on this
   * machine: a run that records the screen (`run.record`, ADR 0023)
   * records it while each trial runs. Without one, a recorded run keeps an
   * unavailable recording for each trial.
   */
  readonly display?: string;
  /**
   * After a recorded trial's answer and files are captured, shows on the
   * screen what the trial made (Cowork opens each file its answer
   * presents), so the recording has it (ADR 0023). Only views, within
   * `deadlineAt`; it can't change what is graded. MST calls it only for a
   * trial that ended without an error, while the screen is recorded.
   */
  walkthrough?(deadlineAt: number): Promise<ClientWalkthrough>;
  /** Releases the app; failed cleanup retains its lease for inspection. */
  close(): Promise<void>;
}

/** What a session's walkthrough showed (`ClientSession.walkthrough`). */
interface ClientWalkthrough {
  /** Files it opened. */
  files: number;
  /** Page steps through them. */
  pages: number;
}

/** An operating system a client's trials can run on. */
export type ClientOS = 'macos' | 'linux';

/**
 * What a client needs on the machine that runs its trials, as `mst clients`
 * shows it. Each entry is a short line a person can act on.
 */
export interface ClientRequirements {
  /** The operating systems it runs on. Without it, any. */
  readonly os?: readonly ClientOS[];
  /** What must be installed: a CLI on `PATH`, an app, an npm package. */
  readonly install?: readonly string[];
  /** The credentials it reads, such as an environment variable. */
  readonly credentials?: readonly string[];
  /** Commands that prepare a machine for it, run once. */
  readonly setup?: readonly string[];
}

/** What `mst clients setup` gives a client's `setup`. */
export interface ClientSetupContext extends SettingsContext {
  /** Writes a line for the person running the command (stdout). */
  readonly print: (line: string) => void;
}

/** What `mst clients recover` gives a client's `recover`. */
export interface ClientRecoverContext extends ClientSetupContext {
  /**
   * `--recover-stale-lock`: the person asked to remove a desktop lease whose
   * local owner is provably stopped. A live or unknown owner still refuses.
   */
  readonly recoverStaleLock: boolean;
}

/** Public client extension point. */
export interface ClientDefinition {
  readonly schema: ZodType;
  /** What the client is, in one line: the product an eval tests. */
  readonly description?: string;
  /** What a machine needs to run it (`mst clients show`). */
  readonly requirements?: ClientRequirements;
  /** Missing evidence declarations are treated as unverified. */
  readonly evidence?: TranscriptEvidence;
  /**
   * The client shows the model a variant's tool metadata (`tools`, read from
   * `context.variant` or `context.evalConfig`) itself. Without it, an eval
   * config that sets `tools` for this client fails validation, unless the
   * client gets them through MST's proxy (see `toolSurfaceProxy`).
   */
  readonly toolMetadata?: boolean;
  /**
   * For clients with `run` or `open` that don't set `toolMetadata`: the
   * client connects to the servers in `input.servers`, so the eval can serve
   * it a variant's tool metadata through a local MCP proxy (the default). Set
   * false for a client that connects elsewhere; an eval config that gives it
   * `tools` then fails validation.
   */
  readonly toolSurfaceProxy?: boolean;
  /**
   * The client connects to one server set for its whole batch, the first
   * request's `input.servers`, rather than to each request's. The proxy then
   * serves the batch on one endpoint, and checks once, for the batch, that
   * the client listed the variant's tools.
   */
  readonly serversPerBatch?: boolean;
  /** The most cases the client can run at once; `concurrency` above it is an error. */
  readonly maxConcurrency?: number;
  /**
   * The client is a process that needs no desktop session (a CLI or an
   * SDK). A runner whose machines provide a desktop, such as MST's
   * Linux image, then starts a shard whose clients are all headless
   * without one: no desktop, no desktop app, and none of its inference.
   * Without it, a client gets the desktop.
   */
  readonly headless?: boolean;
  /**
   * The client's sessions can give the display their trials run on
   * (`ClientSession.display`), on some OS: a run that records the screen
   * warns about a variant whose client can't.
   */
  readonly recordsScreen?: boolean;
  /**
   * Prepares this machine for the client, once (`mst clients setup <client>`):
   * for example, creates an app profile. Runs no eval. Says what it did, and
   * any step left to the person, through `context.print`.
   */
  setup?(context: ClientSetupContext): Promise<void>;
  /**
   * Puts back what a run that was stopped left changed on this machine or
   * account (`mst clients recover <client>`). Runs no eval. Refuses, by
   * throwing, when it can't prove the restore is safe.
   */
  recover?(context: ClientRecoverContext): Promise<void>;
  /**
   * Opens one session with fixed options/model/servers/environment. MST
   * prefers open for collection when both entry points exist. A definition
   * may provide run, open, or both. Run-only clients need no change.
   */
  open?(
    options: ClientSessionOptions,
    context: ClientRunContext
  ): Promise<ClientSession>;
  run?(
    input: ClientRunInput,
    config: ClientConfig,
    context: ClientRunContext
  ): Promise<ClientRunResult>;
}

/** Values emitted by a metric for one evaluation case. */
export type MetricValue =
  | boolean
  | number
  | string
  | Record<string, number>
  | null;

export type MetricKind = 'binary' | 'continuous' | 'categorical' | 'object';

export interface ResolvedMetric {
  readonly metric: MetricDefinition;
  readonly outName: string;
  readonly params: Record<string, unknown>;
}

/** Public metric extension point. */
export interface MetricDefinition {
  readonly schema: ZodType;
  readonly kind: MetricKind;
  readonly unit?: string;
  compute(
    caseResult: EvalCaseResult,
    params?: Record<string, unknown>,
    context?: SettingsContext
  ): MetricValue;
  aggregate?(
    values: MetricValue[],
    metric: ResolvedMetric,
    context?: SettingsContext
  ): { key: string; value: unknown } | undefined;
}

export type { JudgeScore } from '../judge/judgeContract.js';

/**
 * Public judge extension point. Built-in judges (`rubric`) and plugin judges
 * share it: the framework parses `options` with `schema`, builds the judge's
 * input from the case and the run, calls `evaluate` once per rep, and applies
 * the threshold to the mean score unless the judge returns its own `pass`.
 */
export interface JudgeDefinition {
  /** What the judge grades, for `mst judges`. */
  readonly description?: string;
  /** Parses the judge's options. */
  readonly schema: ZodType;
  /**
   * Changes whenever the judge could grade differently with the same
   * options: a new prompt, a new default model, new parsing. It is part of
   * the judge's identity, which `run.json` and every score record. Without
   * one, the identity uses the plugin's `meta.version`, so any new plugin
   * version counts as a new judge.
   */
  readonly version?: string;
  /**
   * Paths in the judge input this judge needs, such as `case.expected.answer`
   * or `case.expected.criteria`. When one is missing or empty, the judge is
   * not called and the result is recorded as skipped.
   */
  readonly requires?: readonly string[];
  /**
   * For a judge whose score lists `criteria`: the options, before `schema`
   * parses them, that decide one criterion's verdict, such as only that
   * criterion of a list. Each criterion's identity hashes them in place of
   * the judge's whole options, so the same criterion in another case shares
   * an identity and a calibration. Without it, a criterion's identity is the
   * judge's.
   */
  readonly criterionOptions?: (
    options: Record<string, unknown>,
    criterion: string
  ) => Record<string, unknown>;
  /**
   * For a judge with a `model` option that falls back on one of MST's
   * built-in models: the entry of `models` it takes its model from, given
   * options that name none (`{ kind: 'judge', key: 'openai' }` is
   * `models.judge.openai`). When `mst.config.json` or the eval config sets
   * that entry, MST writes the model into the options as `model`, so the
   * judge's identity and scores record it. When nothing sets it, MST warns
   * and records the built-in model in `run.json`, unless `defaultModel`
   * names the judge's own. Return undefined to keep the judge's own default
   * whatever `models` sets. The judges `defineQuestionJudge` and
   * `agenticJudge` build have one.
   */
  readonly modelSlot?: (
    options: Record<string, unknown>
  ) => JudgeModelSlot | undefined;
  /**
   * For a judge with `modelSlot` whose fallback is a model of its own rather
   * than MST's built-in one: that model, given options that name none. A
   * configured model still replaces it; when nothing is configured, MST
   * doesn't warn or list a built-in model in `run.json`. The judge's
   * `version` must cover it, so a new default model is a new judge.
   */
  readonly defaultModel?: (
    options: Record<string, unknown>
  ) => string | undefined;
  /**
   * Grades one run of a case. `input.case` is the case as written in the
   * dataset; `input.trial` is the observed run. `options` is parsed by `schema`.
   */
  evaluate: (
    input: JudgeInput,
    options: Record<string, unknown>,
    context?: SettingsContext
  ) => Promise<JudgeScore>;
  /**
   * Checks, before a run collects or grades anything, that the judge can run
   * with these options: its SDK is installed and its credential is set.
   * Throws what's missing. Must not call a model. `options` is parsed by
   * `schema`.
   */
  preflight?: (
    options: Record<string, unknown>,
    context?: SettingsContext
  ) => Promise<void>;
}

/**
 * A result store extension: where an eval config's runs are kept besides the
 * local run directory. `create` gets the options `schema` parsed and returns
 * the store, which only moves bytes; MST owns the layout in it.
 */
export interface ResultStoreDefinition {
  readonly schema: ZodType;
  readonly description?: string;
  create(config: ExtensionConfig, context?: SettingsContext): RunStore;
}

/**
 * `--runner-option keep`: which machines a runner leaves running after
 * their shard, for inspection. Default `never`.
 */
export type RunnerKeep = 'never' | 'failed' | 'always';

/**
 * `--runner-option split`: how a run's trials are split into shards (ADR
 * 0019). `case` (the default) runs all at once, each shard holding whole
 * cases with every variant of them. `variant` runs one round per variant
 * and settings: that round's trials, split by case over the shards, all
 * finish before the next round starts, so state a client shares between
 * machines (a first-party account's connectors) changes once per round.
 */
export type RunnerSplit = 'case' | 'variant';

/** What a runner's `open` is given, beside its own options. */
export interface RunnerContext extends SettingsContext {
  readonly runId: string;
  /** How many shards the run has (`--runner-option shards`). */
  readonly shards: number;
  readonly keep: RunnerKeep;
  /**
   * How the trials are split (`--runner-option split`). With `variant`,
   * `runShard` is called once per shard and round, and the shards of a
   * round all end before the next round's start. Absent: `case`.
   */
  readonly split?: RunnerSplit;
  /** The eval's client (`client` in its config), for runners that run one kind. */
  readonly client?: string;
}

/** One shard of a run, as the coordinator hands it to a runner. */
/**
 * What a shard runs: collecting trials (ADR 0004), or grading a stored run's
 * (`mst grade --runner`, ADR 0005).
 */
export type ShardWork = 'collect' | 'grade';

export interface ShardSpec {
  readonly runId: string;
  readonly index: number;
  readonly count: number;
  /**
   * What the shard runs. Its worker command follows: `mst collect` or
   * `mst grade-shard`. A runner built with `machineRunner` runs
   * either.
   */
  readonly work: ShardWork;
  /** A local directory holding the shard's bundle (`writeShardBundle`). */
  readonly bundleDir: string;
  /** A local directory the shard's result files are copied into. */
  readonly resultsDir: string;
  /**
   * 2 for the run of the trials a shard's first run never sent (ADR 0018),
   * on a new machine; absent on a first run. A runner that names machines
   * after `index` names this one differently.
   */
  readonly attempt?: number;
  /**
   * With `--runner-option split=variant` (ADR 0019): the shard's round,
   * 1-based, and the run's number of rounds. Every shard of a round runs one
   * variant with one set of settings. A runner that names machines after
   * `index` names each round's differently.
   */
  readonly round?: { readonly index: number; readonly count: number };
}

/** What a shard reports while it runs. */
export type ShardProgress =
  | {
      type: 'hello';
      mst: string;
      image?: string;
      /** The worker's OS (`process.platform`). */
      platform?: string;
      client: string;
    }
  | {
      type: 'trial';
      key: TrialKey;
      status: 'collected' | 'infra';
      path: string;
    }
  | {
      type: 'graded';
      key: GradeKey;
      status: 'graded' | 'failed';
      path: string;
    }
  | { type: 'heartbeat'; at: string };

/** The coordinator's side of a running shard. */
export interface ShardEvents {
  progress(event: ShardProgress): void;
  /** Fresh access tokens (and the run's secrets environment) for the worker. */
  requestTokens(request: {
    servers: string[];
    reason: 'start' | 'expiring';
  }): Promise<ShardTokens>;
  /**
   * Resolves when the trial may start under the run's limits; its `trial`
   * progress event gives the room back. Without it, every trial may start.
   */
  acquire?(key: TrialKey): Promise<void>;
}

/** How a shard ended. A shard that isn't `ok` leaves its trials missing. */
export interface ShardOutcome {
  ok: boolean;
  /** Why it isn't ok. */
  reason?: string;
  /**
   * For a shard that finished with trials or grades that failed for want of
   * infrastructure: what its machine knows about why (`Machine.diagnose`).
   */
  note?: string;
  collected: number;
  infra: number;
  /** A grade shard's trials and cases whose grading came back. */
  graded?: number;
  /** Those of them a grader couldn't give a verdict for. */
  failed?: number;
  cancelled: boolean;
}

/**
 * How the coordinator reaches a machine (ADR 0004): run a command with its
 * input and output attached, and copy directories in and out.
 */
export interface WorkerChannel {
  /** Runs `argv` on the machine. `signal` aborts it (kills the command). */
  exec(
    argv: string[],
    io: { stdin: AsyncIterable<string>; signal: AbortSignal }
  ): {
    stdout: AsyncIterable<string | Buffer>;
    stderr: AsyncIterable<string | Buffer>;
    exit: Promise<number>;
  };
  /** Copies the contents of a local directory into a directory on the machine. */
  put(localDir: string, remoteDir: string): Promise<void>;
  /** Copies the contents of a directory on the machine into a local one. */
  get(remoteDir: string, localDir: string): Promise<void>;
  /** Forwards a port on the machine, for a live view of its desktop. */
  forward?(remotePort: number): Promise<{ localPort: number; close(): void }>;
}

/** A machine a runner created for one shard. */
export interface Machine {
  readonly id: string;
  readonly image?: { ref: string; digest?: string };
  /** Where the shard's bundle and results go on the machine. Default `/mst`. */
  readonly workDir?: string;
  readonly channel: WorkerChannel;
  /**
   * Called before `dispose` when the shard fails, or finishes with trials or
   * grades that failed for want of infrastructure: what the machine knows
   * about why, such as a process it killed for memory. It goes before a
   * failed shard's reason, or in a finished one's `note`. Undefined: nothing
   * to add.
   */
  diagnose?(): Promise<string | undefined>;
  /** Deletes the machine, unless `keep` (`--runner-option keep`). */
  dispose(options: { keep: boolean }): Promise<void>;
}

/**
 * The machine a detached run's coordinator runs on (`--detach`, ADR 0007).
 * It must have the MST and plugins the run's workers have, and a cloud
 * identity of its own that can create the workers, open their channels and
 * reach the result and credential stores. MST never copies the user's login
 * to it.
 */
export interface CoordinatorMachine {
  readonly id: string;
  readonly channel: WorkerChannel;
  /** Where the coordinator bundle goes on the machine. Default `/mst`. */
  readonly workDir?: string;
  /** How to run MST on the machine. Default `['mst']`. */
  readonly mst?: readonly string[];
  /**
   * What the coordinator runs on the machine once the run has ended, on
   * failure too: typically deleting the machine itself.
   */
  readonly finish?: readonly string[];
  /** Deletes the machine, when starting the coordinator failed. */
  dispose(options: { keep: boolean }): Promise<void>;
}

/** What a runner's `coordinator` is given, beside its own options. */
export interface CoordinatorContext extends SettingsContext {
  /** The detached run's id: `mst runs watch <id>`. */
  readonly id: string;
  readonly log: (line: string) => void;
  /** The eval's client (`client` in its config), so the machine can run its image. */
  readonly client?: string;
}

/**
 * A runner, opened for one run. Most runners build it with
 * `machineRunner`, from a function that creates a machine.
 */
export interface Runner {
  /**
   * The work its shards can run. Default `['collect']`. `machineRunner`
   * runs both kinds, over the machine's channel.
   */
  readonly work?: readonly ShardWork[];
  /** Runs one shard. Its failures are its outcome, not a throw. */
  runShard(
    shard: ShardSpec,
    events: ShardEvents,
    signal: AbortSignal
  ): Promise<ShardOutcome>;
  /** Deletes what the runner created, as `keep` allows. Called once. */
  close(): Promise<void>;
}

/**
 * Where a run's trials are collected, chosen with `--runner` (ADR 0004,
 * ADR 0013). A runner creates machines and opens a channel to each; MST runs
 * the shards over it. The built-in `local` collects in the `mst run` process.
 */
export interface RunnerDefinition {
  /**
   * Checks the runner's own `--runner-option`s: all but `shards` and
   * `keep`, which MST owns. Values arrive as strings. Options are recorded in
   * run.json, so they must not hold secrets.
   */
  readonly schema: ZodType;
  readonly description?: string;
  /**
   * The OS of every machine that collects trials: `macos` or `linux`.
   * Omit it when unknown or mixed. MST checks client requirements at config
   * load when this is declared; it never opens a machine to discover it.
   */
  readonly os?: ClientOS;
  /** The most shards it can run. Default: no limit. */
  readonly maxShards?: number;
  open(
    options: Record<string, unknown>,
    context: RunnerContext
  ): Promise<Runner>;
  /**
   * Creates the machine a detached run's coordinator runs on, for
   * `mst run --detach` and `mst grade --detach` (ADR 0007). It takes the
   * same `--runner-option`s as `open`. Without it, the runner refuses
   * `--detach`.
   */
  coordinator?(
    options: Record<string, unknown>,
    context: CoordinatorContext
  ): Promise<CoordinatorMachine>;
  /**
   * Whether, with these options, the coordinator machine holds first-party
   * Cowork's account source itself, so `--detach` may run first-party
   * Cowork: the runner then gives the coordinator the account and its
   * lease and journal, and no attached machine is needed. Without it, MST
   * refuses to detach a first-party run.
   */
  coordinatorHoldsAccount?(options: Record<string, unknown>): boolean;
  /**
   * Prepares what runs need, once (`mst runner setup <runner>`): for
   * example, builds an image. Takes the same `--runner-option`s.
   */
  setup?(
    options: Record<string, unknown>,
    context: SettingsContext & {
      log: (line: string) => void;
      /** The eval's client (`mst runner setup --config`), when one was given. */
      client?: string;
      /**
       * The plugin packages an eval loads (`mst runner setup --config`), as this
       * machine has them installed (`dir`): a runner that builds
       * images installs them there, since workers must run the same versions.
       */
      plugins?: ReadonlyArray<{
        specifier: string;
        name: string;
        version: string;
        dir: string;
      }>;
    }
  ): Promise<void>;
}

/** Options shared by an eval config runner implementation. */
export interface EvaluationRunOptions {
  configPath: string;
  rootDir?: string;
  /** Plugin specifiers, added to the eval config's `plugins`. */
  pluginPaths?: string[];
  /** Plugin objects, added to the eval config's `plugins`. */
  plugins?: readonly Plugin[];
  outputDir?: string;
  secretsFile?: string;
  dryRun?: boolean;
  variant?: string;
}

/** Per-variant result metadata. */
export interface EvaluationVariantResult {
  name: string;
  servers: MCPConfig[];
  result?: EvalRunnerResult;
  /** Outcomes, calls, tokens, cost and time, plus the listed metrics. */
  metrics?: Record<string, unknown>;
  /** The weakest evidence among the variant's cases. */
  evidence?: TranscriptEvidence;
  /** Listed metrics with no value for this variant (unavailable, not zero). */
  unavailableMetrics?: string[];
  /** Where `cost_usd` comes from: clients, the eval config's `pricing`, or both. */
  costSource?: 'client' | 'pricing' | 'mixed';
  /** The prices the variant's estimates used, by model, so they can be audited later. */
  pricing?: Record<string, ModelPricing>;
  /** Models whose usage had no reported cost and no price: `cost_usd` leaves them out. */
  unpricedModels?: string[];
  comparison?: Record<string, unknown>;
  /**
   * This variant compared with the baseline by the eval config's
   * `pairwiseJudges`: a preference per case and judge, and each judge's
   * win, loss and tie counts. Absent on the baseline, and when the baseline
   * didn't run.
   */
  pairwise?: PairwiseComparisonResult;
}

/** Stable summary shape written by a completed evaluation eval. */
export interface RunTelemetry {
  cases: number;
  toolCalls: number;
  failedCases: number;
  totalClientUsage?: Partial<UsageMetrics>;
  /** Judge model usage, from judges that report it, pairwise judges included. Separate from client usage. */
  totalJudgeUsage?: Partial<UsageMetrics>;
  /** The pairwise judges' share of `totalJudgeUsage`. */
  pairwiseJudgeUsage?: Partial<UsageMetrics>;
}

/** How one variant changed since the previous run of the same eval config. */
export interface PreviousRunVariant {
  passRateDelta: number;
  trialPassRateDelta?: number;
  /**
   * The change in the variant's headline pass rate (capability cases, or
   * regression cases when every case is tagged regression), paired over the
   * cases both runs scored and tested as variant comparisons are. Absent in
   * older runs.
   */
  change?: PairedChange;
  /** Case IDs that passed before and fail now. */
  regressed: string[];
  /** Case IDs that failed before and pass now. */
  improved: string[];
  /** Case IDs new in this run. */
  added: string[];
  /** Case IDs the previous run had and this one doesn't. */
  removed: string[];
}

/** This run compared with the previous run of the same eval config. */
export interface PreviousRunComparison {
  /** The previous run's `runId`. */
  runId: string;
  timestamp: string;
  /** Whether the eval config was unchanged (`contentHash`; datasets aren't hashed). */
  sameConfig: boolean;
  passRate: number;
  passRateDelta: number;
  /** Variants present in both runs, by name. */
  variants: Record<string, PreviousRunVariant>;
}

/** How a run was narrowed at run time (`mst run --variant/--case/--filter-tag/--max-cases/--trials`). */
export interface RunSelection {
  variants?: string[];
  cases?: string[];
  filterTags?: string[];
  maxCases?: number;
  trials?: number;
  /** The Playwright shard (`1/3`) a reporter's run covers. */
  shard?: string;
}

export interface RunSummary {
  /** This run's ID: its result store artifact ID and output directory name. */
  runId?: string;
  /**
   * Whether the run was narrowed at run time. A partial run is compared only
   * with partial runs narrowed the same way, and never becomes a result
   * store's latest run. Absent in older summaries: a full run.
   */
  partial?: boolean;
  /**
   * `false` for a run that only collected (`mst run --no-grade`): its trials
   * have no scores, so it is never a previous run to compare with. Absent: graded.
   */
  graded?: false;
  /**
   * A regrade's: when the run that collected its transcripts finished (that run's
   * `timestamp`). Runs are ordered by when they collected, so a regrade of an
   * older run stays older than a newer run.
   */
  collectedAt?: string;
  /** What narrowed a partial run. */
  selection?: RunSelection;
  /** A hash of `selection`: partial runs with the same hash are comparable. */
  selectionHash?: string;
  /** This run compared with the previous run of the same eval config, if there is one. */
  previousRun?: PreviousRunComparison;
  /** The run format: see `RUN_FORMAT`. */
  format: typeof RUN_FORMAT;
  configId: string;
  contentHash: string;
  timestamp: string;
  durationMs: number;
  configName: string;
  variants: EvaluationVariantResult[];
  metrics: Record<string, unknown>;
  telemetry?: RunTelemetry;
  variantDeltas: Record<string, Record<string, unknown>>;
  results: EvalCaseResult[];
  /** A tool optimization the run reported (the Playwright reporter's runs). */
  toolOptimization?: MCPToolOptimizationData;
}

export type EvaluationSummary = RunSummary;

/** Result contract for an eval implementation. */
export interface EvaluationRunResult {
  evalConfig: EvalConfig;
  outputDir: string;
  datasets: Array<{
    source: DatasetConfig;
    dataset?: EvalDataset;
    result?: EvalRunnerResult;
  }>;
  summary: EvaluationSummary;
}

/** Options for running multiple eval configs. */
export interface EvaluationBatchOptions {
  /** Explicit paths take precedence over configDir when nonempty. */
  configPaths?: string[];
  configDir?: string;
  rootDir?: string;
  outputRoot?: string;
  workers?: number;
  skipExisting?: boolean;
  secretsFile?: string;
  /** Plugin specifiers, added to each eval config's `plugins`. */
  pluginPaths?: string[];
  /** Plugin objects, added to each eval config's `plugins`. */
  plugins?: readonly Plugin[];
  dryRun?: boolean;
}

export interface EvaluationBatchItem {
  configPath: string;
  outputDir?: string;
  result?: EvaluationRunResult;
  error?: string;
  skipped?: boolean;
}

/** Result contract for a batch implementation. */
export interface EvaluationBatchResult {
  items: EvaluationBatchItem[];
  passed: number;
  failed: number;
  skipped: number;
}

/** Public result-summary extension point. */
export interface EvalSummaryGenerator {
  generate(summary: EvaluationSummary): Promise<string>;
}
