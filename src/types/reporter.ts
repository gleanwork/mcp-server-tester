/**
 * Reporter-specific type definitions
 *
 * These types are used by the MCP reporter and UI.
 *
 * @packageDocumentation
 */

import type { ClientArtifacts } from '../evals/evalFrameworkTypes.js';
import type {
  AuthType,
  ResultSource,
  GraderType,
  GraderScore,
  GraderScoreMap,
  UsageMetrics,
  ClientDiagnostics,
  MCPProtocolInfo,
  SkillLoad,
  TrialEnding,
  WriteEvidence,
  WriteMode,
  WriteRecord,
} from './index.js';
import type { EvalResultStoreLike } from '../evals/resultStore.js';
import type {
  TranscriptEvidence,
  Transcript,
} from '../evals/evalFrameworkTypes.js';
import type { ClientMetadata } from '../evals/clientTelemetryTypes.js';

/**
 * Configuration options for MCP Eval Reporter
 */
export interface MCPEvalReporterConfig {
  /**
   * Where runs are written: `<outputDir>/<name>/runs/<run-id>/`.
   * @default '.mcp-test-results'
   */
  outputDir?: string;

  /**
   * The eval's name: the directory its runs are written to, and what
   * `mst open` and the report call it. Runs with the same name are compared
   * with the previous one.
   * @default 'playwright'
   */
  name?: string;

  /**
   * Open the report in a browser after the run (never in CI).
   * @default false
   */
  autoOpen?: boolean;

  /**
   * Suppress console output (the run is still written).
   * @default false
   */
  quiet?: boolean;

  /** A result store that also gets each run's summary. */
  resultStore?: EvalResultStoreLike;

  /** Extra metadata for runs saved to the result store. */
  runMetadata?: Record<string, unknown>;

  /**
   * Strip responses (answers, tool outputs) from the run's files, its
   * report and the result store.
   * @default true
   */
  redactStoredResponses?: boolean;
}

/**
 * Optimization tracking metadata for an eval run
 */
export interface EvalRunMetadata {
  /** Git commit hash at time of run */
  gitHash?: string;
  /** ISO timestamp of the run */
  timestamp: string;
  /** Package version from package.json */
  packageVersion: string;
  /** Runtime tool override variant identifier, when one was used */
  toolVariantId?: string;
  /** The model client cases ran on, when the run named it. */
  model?: string;
  /** Judge model identifier (if judge was used) */
  judgeModel?: string;
  /**
   * Protocol the run's MCP connection requested and negotiated. Results from
   * different eras are not directly comparable.
   */
  protocol?: MCPProtocolInfo;
}

/**
 * Individual conformance check result
 */
export interface MCPConformanceCheck {
  /**
   * Check name (e.g., 'server_info_present', 'list_tools_succeeds')
   */
  name: string;

  /**
   * Whether the check passed
   */
  pass: boolean;

  /**
   * Human-readable message describing the result
   */
  message: string;

  /**
   * Requirement level. A failing 'should' check is a warning: it is reported
   * but does not fail the conformance result. Absent means 'must'.
   */
  severity?: ConformanceSeverity;

  /**
   * True when the check did not run (not applicable to this server, era, or
   * transport). Skipped checks never fail the result; `message` says why.
   */
  skipped?: boolean;

  /**
   * Protocol revision the check validates against (e.g. '2026-07-28').
   */
  specVersion?: string;

  /**
   * Where the requirement comes from, e.g. a spec section or an official
   * conformance eval requirement ID.
   */
  specRef?: string;
}

/**
 * Conformance requirement level: 'must' (fails the result) or 'should'
 * (reported as a warning).
 */
export type ConformanceSeverity = 'must' | 'should';

/**
 * Conformance check result as stored in reporter data
 */
export interface MCPConformanceResultData {
  /**
   * Test title where conformance check was run
   */
  testTitle: string;

  /**
   * Whether all checks passed
   */
  pass: boolean;

  /**
   * Individual check results
   */
  checks: MCPConformanceCheck[];

  /**
   * Server info if available
   */
  serverInfo?: {
    name?: string;
    version?: string;
  };

  /**
   * Number of tools discovered
   */
  toolCount: number;

  /**
   * Protocol the checked connection requested and negotiated
   */
  protocol?: MCPProtocolInfo;

  /**
   * Label for results that span connections (e.g. 'cross-era: legacy ↔
   * 2026-07-28'). The report groups by this instead of `protocol` when set.
   */
  scope?: string;

  /**
   * Auth type used for this check
   */
  authType?: AuthType;

  /**
   * Project name
   */
  project?: string;
}

/**
 * Server capabilities data from mcp-list-tools attachment
 */
export interface MCPServerCapabilitiesData {
  /**
   * Test title where listTools was called
   */
  testTitle: string;

  /**
   * List of tools available on the server
   */
  tools: Array<{
    name: string;
    description?: string;
  }>;

  /**
   * Total number of tools
   */
  toolCount: number;

  /**
   * Auth type used for this test
   */
  authType?: AuthType;

  /**
   * Project name
   */
  project?: string;
}

/**
 * Result of a single trial within a multi-trial eval case
 */
export interface TrialResult {
  /** Whether this trial passed */
  pass: boolean;
  /** Each grader's score for this trial, by grader type. */
  scores?: GraderScoreMap;
  /** Execution time for this trial */
  durationMs: number;
  /** Error message if the trial failed with an exception */
  error?: string;
  /** A grader failed to run on this trial, so it has no verdict (`<grader>: <error>`). */
  gradingError?: string;
  /** How the trial's attempt ended (ADR 0010): a trial, or an infrastructure failure. */
  ending?: TrialEnding;
  /** Whether `ending` is an infrastructure failure: something around the client broke. */
  isInfrastructureError?: boolean;
  /**
   * The tool calls the client made in this trial, in order (client cases only),
   * matched against `toolsTriggered`. Distinguishes "LLM didn't call the tool"
   * from "LLM called the wrong tool" from "tool was called but assertion failed".
   */
  toolCallTranscript?: {
    calls: Array<{
      name: string;
      arguments: Record<string, unknown>;
      status: 'expected' | 'unexpected';
    }>;
    missed: Array<{ name: string }>;
  };
  /** Sanitized client evidence for this specific trial. */
  clientDiagnostics?: ClientDiagnostics;
  /** Evidence level retained even when raw responses are redacted. */
  transcriptEvidence?: TranscriptEvidence;
  /** What the client did in this trial: its transcript. */
  transcript?: Transcript;
  /** The writes the dry-run proxies recorded in this trial (ADR 0014). */
  writeRecord?: WriteRecord;
  /** Token usage from the client's model calls in this trial */
  clientUsage?: UsageMetrics;
  /** Token usage of this trial's judges, from judges that report it. */
  judgeUsage?: Partial<UsageMetrics>;
  /** Skills the `api` client loaded in this trial (skills enabled). */
  skillLoads?: SkillLoad[];
  /** The client's native numeric measurements, retained after response redaction. */
  clientTelemetry?: Record<string, unknown>;
  /** How a desktop client was driven and observed in this trial. */
  clientMetadata?: ClientMetadata;
  /** This trial's client artifacts, while the run is in memory: never stored. */
  artifacts?: TrialArtifacts;
}

/**
 * Where a trial's client artifacts are on this machine, and what in them is
 * evidence (see `ClientRunResult.artifacts`). Kept in memory for judges; the
 * run directory stores a copy, never the path.
 */
export type TrialArtifacts = ClientArtifacts;

/**
 * Request data captured from the eval case input.
 * Preserves what was sent so results are self-contained for debugging.
 */
export interface EvalCaseRequest {
  /** Human-readable description of the case */
  description?: string;
  /** Runtime tool override variant identifier, when one was used */
  toolVariantId?: string;

  /** Number of trials configured for this case */
  trials?: number;

  /** Pass threshold configured for this case */
  passThreshold?: number;

  /** Judge repetitions configured for this case */
  judgeReps?: number;

  /** Tags from the source eval case */
  tags?: string[];

  /** Configured assertions, sanitized for reporter output */
  assertions?: Record<string, unknown>;

  /** The judges the case ran (its own and the eval config's), sanitized for reporter output */
  judges?: Array<string | Record<string, unknown>>;

  /** Tool arguments, for a tool call the reporter tracked in a Playwright test */
  args?: Record<string, unknown>;

  // Client case fields
  /** The input sent to the client as its prompt */
  input?: string;
  /** Golden/reference answer associated with the case, when supplied. */
  reference?: string;
  /** The client the case ran on, when the run or the case named it. */
  client?: string;
  /** The model the client used, when the run or the case named it. */
  model?: string;
}

/**
 * Result of a single eval case
 */
export interface EvalCaseResult {
  /**
   * Case ID
   */
  id: string;

  /**
   * Dataset name this case belongs to
   */
  datasetName: string;

  /**
   * The MCP tool a Playwright test called, for a tool call the reporter
   * tracked. Eval case results don't have one: see `request.client`.
   */
  toolName?: string;

  /**
   * Source of this result
   */
  source: ResultSource;

  /**
   * Overall pass/fail status
   */
  pass: boolean;

  /**
   * What the case asked for: its input, client, model and assertions.
   * Populated so results are self-contained for debugging without the original dataset.
   */
  request?: EvalCaseRequest;

  /**
   * Tool response
   */
  response?: unknown;

  /**
   * Error if tool call failed
   */
  error?: string;

  /**
   * A grader failed to run on this (single-trial) case, so it has no
   * verdict: `<grader>: <error>`. An infrastructure failure.
   */
  gradingError?: string;

  /**
   * Grader scores, by grader type
   */
  scores: Partial<Record<GraderType, GraderScore>>;

  /**
   * Authentication type used for this test
   */
  authType?: AuthType;

  /**
   * Playwright project name this test belongs to
   */
  project?: string;

  /**
   * Execution time in milliseconds
   */
  durationMs: number;

  /**
   * Assertion pass rate (0–1): passes divided by non-infrastructure trials.
   * Only present when the case was run with `trials > 1`.
   *
   * Infrastructure errors (network timeouts, rate limits, etc.) are excluded from
   * the denominator so that environment reliability does not inflate this metric.
   */
  passRate?: number;

  /**
   * 95% Wilson score confidence interval for `passRate`.
   * Only present when the case was run with `trials > 1`.
   *
   * Interpet as: the true pass rate is likely between `lower` and `upper`.
   * Wider intervals mean fewer trials were run; run more trials to narrow them.
   *
   * @example { lower: 0.35, upper: 0.93 } // 7/10 passes → 70% ± wide CI
   * @example { lower: 0.57, upper: 0.80 } // 35/50 passes → 70% ± narrow CI
   */
  passRateCI?: {
    /** Lower bound of the 95% confidence interval (0–1) */
    lower: number;
    /** Upper bound of the 95% confidence interval (0–1) */
    upper: number;
  };

  /**
   * Infrastructure error rate (0–1): infra errors divided by total trials.
   * Only present when the case was run with `trials > 1`.
   */
  infrastructureErrorRate?: number;

  /**
   * Per-trial pass/fail breakdown.
   * Only present when the case was run with `trials > 1`.
   */
  trialResults?: Array<TrialResult>;

  /**
   * Tags from the source eval case, for filtering and slicing reports.
   */
  tags?: string[];

  /**
   * Precision of tool calls made (0–1).
   * 1.0 means every tool called was expected; <1.0 means unexpected tools were called.
   * Populated whenever a `toolsTriggered` assertion is evaluated.
   */
  toolPrecision?: number;

  /**
   * Recall of required tool calls (0–1).
   * 1.0 means all required tools were called; <1.0 means some were missed.
   * Only populated when toolsTriggered assertion was evaluated.
   */
  toolRecall?: number;

  /**
   * Pass/fail status of this case in the baseline run.
   * Only present when a baseline was provided to runEvalDataset.
   */
  baselinePass?: boolean;

  /**
   * Number of trials that failed due to infrastructure errors (network, rate limits, etc.)
   * Only present when the case was run with `trials > 1`.
   */
  infrastructureErrorCount?: number;

  /**
   * The tool calls the client made, in order, matched against `toolsTriggered`.
   * Only populated when the eval case uses toolsTriggered assertions.
   */
  toolCallTranscript?: {
    /** The ordered sequence of tool calls made by the LLM */
    calls: Array<{
      name: string;
      arguments: Record<string, unknown>;
      /** 'expected' = was in the expected set, 'unexpected' = was not expected */
      status: 'expected' | 'unexpected';
    }>;
    /** Tools that were required but never called */
    missed: Array<{
      name: string;
    }>;
  };

  /** Sanitized client evidence; each trial retains its own diagnostics. */
  clientDiagnostics?: ClientDiagnostics;
  /**
   * How the attempt ended (ADR 0010), for a case that ran once. With several
   * trials, each one's ending is in `trialResults`.
   */
  ending?: TrialEnding;
  /** Evidence level retained in persisted comparisons after response redaction. */
  transcriptEvidence?: TranscriptEvidence;
  /**
   * What the client did (client cases with one trial): its transcript. With
   * several trials, each one's transcript is in `trialResults`.
   */
  transcript?: Transcript;
  /**
   * The writes the dry-run proxies recorded (client cases with one trial;
   * ADR 0014). With several trials, each one's is in `trialResults`.
   */
  writeRecord?: WriteRecord;
  /** The eval variant that produced this result. */
  variant?: string;

  /**
   * Aggregate token usage from the client's model calls for this case.
   * Summed across all trials. Only populated for client cases.
   */
  clientUsage?: UsageMetrics;
  /**
   * Token usage of the case's judges, from judges that report it.
   * Summed across all trials.
   */
  judgeUsage?: Partial<UsageMetrics>;
  /** Native single-trial measurements; multi-trial values live in trialResults. */
  clientTelemetry?: Record<string, unknown>;

  /**
   * External client transcript and evidence metadata.
   * Populated for clients that drive a desktop app, such as ChatGPT.
   */
  clientMetadata?: ClientMetadata;

  /** The (last) trial's client artifacts, while the run is in memory: never stored. */
  artifacts?: TrialArtifacts;
}

/**
 * Compact summary of a `runToolOptimization` run, for the reporter UI.
 */
export interface MCPToolOptimizationData {
  /** Metric optimized: passRate | toolF1 | toolPrecision | toolRecall. */
  metric: string;
  /** Baseline metric value (0-1), before any variant. */
  baselineValue: number;
  /** Best metric value achieved (the winner, or the best candidate tried) (0-1). */
  bestValue: number;
  /** The best candidate from each round, in order. */
  rounds: Array<{
    round: number;
    variantId: string;
    metricValue: number;
    metricDelta: number;
    disqualified: boolean;
  }>;
  /** Winning variant id, if a non-regressing candidate beat the baseline. */
  winnerVariantId?: string;
  /** apply | reject | inconclusive */
  recommendation?: string;
  /** Why the optimization stopped. */
  reason: string;
  /**
   * Case-by-case comparison of every variant against the baseline, computed
   * by `compareVariants`. Absent in reports written before 2.0.
   */
  comparison?: MCPComparisonData;
}

/**
 * Which cases a variant is judged on.
 *
 * - `capability`: a capability case, which a variant should improve.
 * - `regression`: a regression case, which a variant must not break.
 *
 * Groups never come from the baseline run the variants are compared with:
 * picking cases by that run's own results and then measuring change against
 * it builds in regression to the mean. See `VariantGrouping`.
 */
export type VariantCaseGroup = 'capability' | 'regression';

/**
 * Where the case groups came from.
 *
 * - `declared`: cases with the regression tag are regression cases; every
 *   other case is a capability case.
 * - `grouping-run`: no case had the regression tag, so the optimization ran
 *   the baseline once more, only to group cases: those that passed it are
 *   regression cases.
 */
export type VariantGrouping = 'declared' | 'grouping-run';

/** The library's call on a change: clearly better, clearly worse, or neither. */
export type ChangeAssessment = 'better' | 'worse' | 'unclear';

/**
 * What went wrong in a failed trial, read from its tool calls.
 *
 * - `no-tool-call`: the client called no tools.
 * - `wrong-tool`: the client called an unexpected tool or missed a required one.
 * - `check-failed`: the expected tools were called, but an assertion failed.
 * - `error`: the trial threw, or failed for an infrastructure reason.
 */
export type TrialFailureKind =
  | 'no-tool-call'
  | 'wrong-tool'
  | 'check-failed'
  | 'error';

/**
 * Mean per-case difference between a variant and the baseline, as a share
 * (0.25 = 25 points).
 *
 * `lower` and `upper` are a 95% t-interval over cases, for display. With
 * fewer than two cases the interval spans every possible value (-1 to 1).
 * The assessment comes from an exact paired sign-flip test instead, which stays
 * valid with few cases; with one trial per case it is McNemar's exact test.
 */
export interface PairedChange {
  mean: number;
  lower: number;
  upper: number;
  /** Cases the difference was taken over. */
  cases: number;
  /** One-sided p-value that the variant is better than the baseline. */
  pBetter: number;
  /** One-sided p-value that the variant is worse than the baseline. */
  pWorse: number;
  /**
   * `better` when `pBetter` is below `alpha / variantsTried`, `worse` when
   * `pWorse` is below `alpha`, otherwise `unclear`.
   */
  assessment: ChangeAssessment;
}

/**
 * A pass rate's 95% interval: Clopper–Pearson, counting cases rather than
 * trials as the sampling unit (see `src/evals/passRateInterval.ts`).
 */
export interface PassRateInterval {
  lower: number;
  upper: number;
  /**
   * How many independent trials the interval counts: between the number of
   * cases and the number of trials (Kish's effective sample size).
   */
  effectiveTrials: number;
  /** Wider than ±10 points: too few trials or cases to pin the rate down. */
  tooWide: boolean;
}

/** A variant's results over one case group. */
export interface VariantGroupStats {
  /** Cases in the group. */
  cases: number;
  /** Mean per-case pass rate (pass@1). Absent when the group is empty. */
  passRate?: number;
  /** The 95% interval of `passRate`. Absent when the group is empty. */
  interval?: PassRateInterval;
  /** Pass rate over cases without the held-out tag, when the group has both kinds. */
  seenPassRate?: number;
  /** Pass rate over held-out cases, when the group has any. */
  heldOutPassRate?: number;
  /** Share of the group's cases where every trial passed (pass^k). */
  allTrialsPassedRate?: number;
  /** Change from the baseline. Absent for the baseline and for empty groups. */
  change?: PairedChange;
  /**
   * Change on the group's held-out cases alone, when it has both kinds.
   * Variants are ranked without held-out cases, so this is a check the
   * selection can't have tuned to.
   */
  heldOutChange?: PairedChange;
}

/** One trial at one case by one variant. */
export interface VariantTrial {
  pass: boolean;
  /** Why the trial failed, when it did. */
  failure?: TrialFailureKind;
  /** Tools the client called, in order, when a transcript was recorded. */
  calls?: string[];
  /** Required tools the client never called. */
  missed?: string[];
  /** Input plus output tokens, when the client reported usage. */
  tokens?: number;
}

/** One case's results across every variant. */
export interface VariantComparisonCase {
  id: string;
  /** The case's input (or description) given to the client. */
  input?: string;
  group: VariantCaseGroup;
  heldOut: boolean;
  /** Tools the case expects, from its `toolsTriggered` assertion. */
  expectedTools?: string[];
  /** Trials keyed by variant id (the baseline uses `baselineId`). */
  trials: Record<string, VariantTrial[]>;
  /**
   * Each variant's 95% interval for this case's pass rate (Clopper–Pearson
   * over its trials, infrastructure failures left out), keyed as `trials`.
   */
  intervals?: Record<string, { lower: number; upper: number }>;
}

/** One tool field a variant changed. */
export interface VariantToolChange {
  tool: string;
  field: 'description' | 'inputSchema';
  /** The server's original value, when it could be read. */
  before?: string;
  after: string;
}

/** A wrong or missing tool call that recurred across a variant's failed trials. */
export interface VariantToolMistake {
  /** The first tool called instead, or null when no tool was called. */
  called: string | null;
  /** The tools that were expected. */
  expected: string[];
  /** Whether the expected tool was called but the trial still failed. */
  calledExpected: boolean;
  trials: number;
  caseIds: string[];
}

/**
 * Where a variant landed.
 *
 * - `baseline`: the reference every variant is compared with.
 * - `recommended`: the optimization's winner.
 * - `breaks`: disqualified for breaking cases that work today.
 * - `better`: better than the baseline, but not the winner.
 * - `worse`: worse than the baseline on cases that should now work.
 * - `no-change`: no clear difference from the baseline.
 */
export type VariantStatus =
  | 'baseline'
  | 'recommended'
  | 'breaks'
  | 'better'
  | 'worse'
  | 'no-change';

/** One variant's results, including the baseline. */
export interface VariantComparisonEntry {
  id: string;
  /** The variant's own explanation of what it tests. */
  description?: string;
  status: VariantStatus;
  /**
   * The two checks a winner must pass: clearly better than the baseline,
   * after adjusting for every variant tried, and not breaking
   * `regression` cases under the optimization's rule.
   */
  checks?: { fixes: boolean; keepsRegressions: boolean };
  capability: VariantGroupStats;
  regression: VariantGroupStats;
  /** Cases that pass more trials than with the baseline. */
  improvedCaseIds: string[];
  /** Cases that pass fewer trials than with the baseline. */
  regressedCaseIds: string[];
  /**
   * `regression` cases that clearly broke on their own: a one-sided
   * Fisher's exact test on each case's trials, Holm-corrected so the
   * chance of wrongly calling any case broken stays below `caseAlpha`.
   */
  brokenCaseIds: string[];
  /** Cases that passed some trials but not all. */
  unsteadyCaseIds: string[];
  trials: number;
  failedTrials: number;
  failures: Record<TrialFailureKind, number>;
  mistakes: VariantToolMistake[];
  meanTokensPerTrial?: number;
  meanToolCallsPerTrial?: number;
  toolChanges: VariantToolChange[];
}

/**
 * How a variant is disqualified for breaking cases that work today.
 *
 * - `significant` (default): the variant is disqualified when its
 *   `regression` cases clearly got worse, as a group (paired sign-flip
 *   test, one-sided p below `alpha`) or any one case on its own (see
 *   `brokenCaseIds`). One flaky trial is not breakage.
 * - `any-case`: any case that passed with the baseline and fails with the
 *   variant disqualifies it, however small the drop. With flaky cases this
 *   rejects variants for noise.
 */
export type RegressionCheck = 'any-case' | 'significant';

/** Every variant compared with the baseline, case by case. */
export interface MCPComparisonData {
  baselineId: string;
  /** The baseline's display name. Absent: "current" (a tool optimization's current metadata). */
  baselineName?: string;
  /**
   * What the comparison is for: an eval run's variants, or a tool
   * optimization's candidates. Absent: a tool optimization.
   */
  purpose?: 'eval' | 'tool-optimization';
  regressionCheck: RegressionCheck;
  /** Where the case groups came from. */
  grouping: VariantGrouping;
  /** The tag that marks a regression (`regression`) case. */
  regressionTag: string;
  /** The tag that marks a case as held out. */
  heldOutTag: string;
  /**
   * One-sided significance level for calling a change clearly better or
   * worse. 0.025 matches the 95% intervals shown.
   */
  alpha: number;
  /**
   * Variants tried across every round. A variant counts as clearly better
   * only when `pBetter` is below `alpha / variantsTried` (Bonferroni), so
   * trying many variants doesn't make a lucky one look real. 0 when none ran.
   */
  variantsTried: number;
  /** Familywise level for calling any single `regression` case broken. */
  caseAlpha: number;
  /**
   * Trials per case needed before one regression case breaking outright
   * can be detected on its own, given how many regression cases there are.
   * When `regressionTrialsPerCase` is lower, only breakage across cases
   * can be detected.
   */
  trialsToDetectBrokenCase: number;
  /** Fewest trials any regression case ran, in any variant. */
  regressionTrialsPerCase?: number;
  /** Most trials any case ran. */
  trialsPerCase: number;
  /** Fewest trials any case ran. */
  minTrialsPerCase: number;
  /** The winner, when there is one. */
  recommendedId?: string;
  /** Baseline first, then candidates in the order they ran. */
  variants: VariantComparisonEntry[];
  cases: VariantComparisonCase[];
}

/** One grader's score for one trial, as the run report shows it. */
export interface RunReportScore {
  grader: string;
  pass: boolean;
  score?: number;
  details?: string;
  reasoning?: string;
  /** Whether a judge gave the score. */
  judge?: boolean;
  /** The judge couldn't tell from the transcript: no verdict, though not a pass. */
  unknown?: true;
  /** In a write case, what the score rests on (ADR 0014). */
  writeEvidence?: WriteEvidence;
  /** A jury's members' verdicts (ADR 0009). */
  jury?: Array<{
    model?: string;
    verdict: 'pass' | 'fail' | 'unknown' | 'skipped';
    reasoning?: string;
  }>;
}

/** One event of a trial's transcript, with long fields shortened. */
export interface RunReportEvent {
  kind: string;
  name?: string;
  server?: string;
  input?: string;
  output?: string;
  text?: string;
  isError?: boolean;
  /** A simulated write: the reply was made up, and nothing was written. */
  simulatedWrite?: true;
}

/** A trial's write record as the report shows it (ADR 0014), long fields shortened. */
export interface RunReportWrites {
  writes: Array<{
    server: string;
    tool: string;
    mode: 'planned' | 'simulated' | 'server-planned';
    target?: string;
    input?: string;
  }>;
  unreported: number;
  unrecorded: Array<{ server: string; tool: string }>;
  unclassified: Array<{
    server: string;
    tool: string;
    reason: 'dispatch' | 'unmarked';
  }>;
  attribution: 'exclusive' | 'matched';
}

/** One trial of one case by one variant: its transcript and scores. */
export interface RunReportTrial {
  pass: boolean;
  error?: string;
  infrastructureError?: boolean;
  durationMs?: number;
  finalText?: string;
  /** Whether the client recorded a transcript; `events` is empty when it called nothing. */
  hasTranscript?: boolean;
  events: RunReportEvent[];
  /** What its servers' dry-run proxies recorded, when any did. */
  writes?: RunReportWrites;
  scores: RunReportScore[];
  tokens?: number;
  /** The trial's screen recording (ADR 0023), when the run kept one. */
  recording?: RunReportRecording;
}

/** A trial's screen recording, as the run's `recording.json` describes it. */
export interface RunReportRecording {
  /** `unavailable`: MST couldn't record; `reason` says why. */
  status: 'recorded' | 'truncated' | 'unavailable';
  reason?: string;
  /** The video, from the report's page; absent when unavailable. */
  src?: string;
  durationMs?: number;
  /** Where each part of the trial starts, in ms. */
  segments?: Array<{ name: string; startMs: number }>;
}

/** A pairwise judge's preference for one case. */
export interface RunReportPreference {
  judge: string;
  /** `candidate`, `baseline` or `tie`; `none` when the judge gave none. */
  preference: string;
  reasoning?: string;
  error?: string;
}

/** One setup field where a variant differs from the baseline. */
export interface RunReportDifference {
  field: string;
  baseline?: string;
  variant?: string;
}

/**
 * One pointwise judge's verdicts on a variant, against the calibration of
 * the judge identity that gave them.
 *
 * - `calibrated`: a usable calibration of this identity; `corrected` is set
 *   unless the judge does no better than chance.
 * - `not-usable`: a calibration of this identity that failed the gate.
 * - `stale`: calibrations of this judge, none of this identity.
 * - `uncalibrated`: no calibration of this judge, or no identity recorded.
 * - `mixed`: the variant's verdicts came from more than one identity.
 */
export interface RunReportJudgeCalibration {
  /** The judge's name in results, as its labels and calibrations name it. */
  judge: string;
  status: 'calibrated' | 'not-usable' | 'stale' | 'uncalibrated' | 'mixed';
  /** Trials the judge passed or failed. */
  judged: number;
  passed: number;
  /** Trials the judge couldn't decide, left out of its pass rate. */
  unknown: number;
  /** `passed / judged`; absent when it judged none. */
  passRate?: number;
  /** The share that would pass by people's labels, with its 95% interval. */
  corrected?: { value: number; low: number; high: number };
  /** MST can't see the judge's version change, so staleness can't be told. */
  unversioned?: true;
  /** The models the judge ran on, a jury's members included. */
  models?: string[];
  /** Judge models from the same family as the variant's client model. */
  sameFamilyAsClient?: string[];
  /**
   * For a jury: each member's pass and fail counts, and how much the
   * members agree, as Krippendorff's α over the trials (absent when it
   * can't be computed: fewer than two verdicts on any trial, or every
   * verdict the same).
   */
  jury?: {
    members: Array<{ member: string; passed: number; failed: number }>;
    alpha?: number;
  };
  /** The calibration of this identity, or, when stale, the newest one of the judge. */
  calibration?: {
    judgeIdentity: string;
    createdAt: string;
    labels: number;
    tpr: number | null;
    tnr: number | null;
    usable: boolean;
    reasons: string[];
  };
}

/** One variant's row in the run report. */
export interface RunReportVariant {
  /** The variant's ID in `comparison`. */
  id: string;
  name: string;
  baseline: boolean;
  description?: string;
  client?: string;
  model?: string;
  /** Compared with the baseline: clearly better, clearly worse, or unclear. */
  verdict: 'baseline' | 'better' | 'worse' | 'unclear';
  /** Share of cases that passed. */
  casePassRate?: number;
  /** Share of trials that passed. */
  trialPassRate?: number;
  /** Each judge's mean score over the trials it scored (judges use their own scales). */
  judgeScores: Array<{ judge: string; mean: number }>;
  /**
   * Each pointwise judge's pass rate, how well it is calibrated, and, with a
   * usable calibration of its identity, the pass rate corrected for its
   * errors (ADR 0009). Absent in older reports.
   */
  judgeCalibration?: RunReportJudgeCalibration[];
  costPerCase?: number;
  medianDurationMs?: number;
  /** Share of tool calls per tool, or per server when the run has several. */
  toolsUsed: Array<{ name: string; share: number }>;
  /**
   * Its servers' write modes and its write cases (ADR 0014): their pass rate,
   * the weakest evidence it rests on, and the writes the write records and
   * transcripts disagree about.
   */
  writes?: {
    modes?: Record<string, WriteMode>;
    casePassRate?: number;
    evidence?: WriteEvidence;
    unreported?: number;
    unrecorded?: number;
    unclassified?: number;
  };
  /** Each pairwise judge's verdict against the baseline. */
  pairwise: Array<{
    judge: string;
    compared: number;
    wins: number;
    losses: number;
    ties: number;
    errors: number;
    winRate?: number;
  }>;
  /** Changes since the previous run of the eval. */
  previous?: {
    passRateDelta: number;
    /**
     * The headline pass rate's change, paired over cases and tested as the
     * variant comparisons are. Absent in older runs.
     */
    change?: PairedChange;
    regressed: string[];
    improved: string[];
  };
}

/**
 * Whether a run has trials enough to pin down its pass rates, and what to
 * run when it hasn't.
 */
export interface RunReportEvidence {
  /** Some variant's headline pass rate has a 95% interval wider than ±10 points. */
  tooWide: boolean;
  /** Every trial in the run passed. */
  allPassed: boolean;
  /** Fewest trials any case ran. */
  trialsPerCase: number;
  /**
   * Trials per case to set as `run.trials` next: 10 while developing, 20
   * for release decisions. Absent when the run is precise enough, or already
   * ran 20: then more cases narrow the intervals more than more trials.
   */
  suggestedTrialsPerCase?: number;
  /** Trials the suggested run takes, over every variant and case. */
  suggestedTrials?: number;
  /** How long the suggested run takes at this run's pace. */
  estimatedMinutes?: number;
  /** What the suggested run costs at this run's cost per trial. */
  estimatedCostUsd?: number;
  /**
   * Passing trials in a row a case needs before the lower end of its 95%
   * interval reaches `rate`: 36 for 90%, 72 for 95%.
   */
  trialsToShow: Array<{ rate: number; trials: number }>;
}

/** A runner a run's trials were collected or graded on, in the report. */
export interface RunReportRunner {
  name: string;
  shards: number;
  /** Each shard's machine; `platform` is the OS its worker ran on. */
  machines?: Array<{
    shard: number;
    image?: string;
    mst?: string;
    platform?: string;
  }>;
}

/** Everything the run report shows: computed by `buildRunReport`, rendered as is. */
export interface MCPRunReportData {
  format: string;
  kind: 'report';
  run: {
    runId: string;
    evalName: string;
    createdAt: string;
    finishedAt: string;
    mstVersion: string;
    partial: boolean;
    /**
     * How far the run got (`run.json` phases). `collect: partial` is a run
     * saved while variants remained (still running, or killed); `failed`
     * stopped on an error.
     */
    phases: {
      collect: 'complete' | 'partial' | 'skipped' | 'failed';
      grade: 'complete' | 'partial' | 'skipped' | 'failed';
    };
    /** Whether the run stored responses redacted (`redactStoredResponses`): no answers or tool outputs. */
    redacted: boolean;
    selection?: Record<string, unknown>;
    baseline: string;
    /** False when a narrowed run left the baseline out. */
    baselineRan: boolean;
    datasets: Array<{ name: string; caseCount: number; contentHash?: string }>;
    cases: number;
    trialsPerCase: { min: number; max: number };
    /** Where the trials were collected (`--runner`), and each shard's machine. */
    runner?: RunReportRunner;
    /**
     * Where a regrade graded the trials (`mst grade --runner`, ADR 0005), and
     * each grade shard's machine. Absent when graded where MST ran.
     */
    gradingRunner?: RunReportRunner;
    /** The client apps the trials ran, as each recorded it: `Claude 2.31226.1`. */
    clientApps?: string[];
    /**
     * The eval's history page, relative to the report
     * (`../../../history/index.html`), when the eval has one.
     */
    historyPath?: string;
  };
  comparison: MCPComparisonData;
  variants: RunReportVariant[];
  /** By variant name. */
  differences: Record<string, RunReportDifference[]>;
  /** By variant ID, then case ID. */
  trials: Record<string, Record<string, RunReportTrial[]>>;
  /** By variant ID, then case ID. */
  preferences: Record<string, Record<string, RunReportPreference[]>>;
  /**
   * What graded the run's trials: each assertion and judge that scored one.
   * `readsAnswer` is false for graders that read only the transcript (which tools
   * were called), so a run graded only by those never checked an answer.
   */
  graders: Array<{ name: string; judge: boolean; readsAnswer: boolean }>;
  /** Whether the run has trials enough for its pass rates. Absent for an ungraded run. */
  evidence?: RunReportEvidence;
  previousRun?: {
    runId: string;
    timestamp: string;
    sameConfig: boolean;
    passRate: number;
    passRateDelta: number;
  };
  /** A tool optimization the run reported, shown before the variants. */
  toolOptimization?: MCPToolOptimizationData;
}
