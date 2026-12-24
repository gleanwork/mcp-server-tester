/**
 * The report for one run: what `mst open` shows. Built from a run directory
 * (run.json, summary.json, results.json), so a report can be rebuilt from
 * the run alone, and written into the run's `report/` directory with the
 * reporter UI.
 */
import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  EvalCaseResult,
  MCPComparisonData,
  MCPRunReportData,
  RunReportDifference,
  RunReportEvidence,
  RunReportJudgeCalibration,
  RunReportPreference,
  RunReportRecording,
  RunReportRunner,
  RunReportScore,
  RunReportTrial,
  RunReportVariant,
  RunReportWrites,
  TrialResult,
} from '../types/reporter.js';
import type {
  GraderScore,
  WriteEvidence,
  WriteMode,
  WriteRecord,
} from '../types/index.js';
import { totalTokens } from '../utils/usageUtils.js';
import type {
  EvaluationSummary,
  EvaluationVariantResult,
} from './evalFrameworkTypes.js';
import { RUN_FORMAT } from './resultFormat.js';
import { isInfrastructure } from './trialEnding.js';
import {
  RECORDING_DIR,
  RECORDING_FILE,
  RECORDING_INFO,
} from './allArtifacts.js';
import {
  labelQuestion,
  readRunDirectory,
  trialArtifactsPath,
  type CalibrationRecord,
  type RunRecord,
  type StoredRun,
} from './runFormat.js';
import { judgedItems, type JudgedItem } from './judgedItems.js';
import { krippendorffAlpha } from './agreement.js';
import { sameModelFamily } from '../judge/modelFamily.js';
import {
  correctedPassRate,
  evalDirectoryOf,
  readCalibrations,
} from './judgeCheck.js';
import {
  compareVariants,
  headlineGroup,
  headlineTallies,
} from './variantComparison.js';
import {
  passRateInterval,
  suggestedTrialsPerCase,
  trialsToShow,
} from './passRateInterval.js';
import type { EvalRunnerResult, ToolMetadataOverride } from './evalRunner.js';

/** The tag that marks a regression case in an eval's datasets. */
const REGRESSION_TAG = 'regression';

/** Longest text kept for one event field, final answer or score detail. */
const MAX_TEXT = 4000;

function clip(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text === undefined) return undefined;
  return text.length > MAX_TEXT
    ? `${text.slice(0, MAX_TEXT)}… (${text.length - MAX_TEXT} more characters)`
    : text;
}

type Trial = TrialResult | EvalCaseResult;

function trialsOf(result: EvalCaseResult): Trial[] {
  return result.trialResults?.length ? result.trialResults : [result];
}

/**
 * A trial's scores, one per grader and one per judge. In a redacted run a
 * judge's reasoning and details are left out: they can quote the answer.
 */
function scoresOf(trial: Trial, redacted: boolean): RunReportScore[] {
  const scores = (trial as { scores?: Partial<Record<string, GraderScore>> })
    .scores;
  return Object.entries(scores ?? {}).flatMap(([grader, score]) => {
    if (!score) return [];
    const isJudge = grader === 'judge';
    const words = !(redacted && isJudge);
    const one = (name: string, s: GraderScore) => ({
      grader: name,
      ...(isJudge ? { judge: true } : {}),
      pass: s.pass,
      ...(s.unknown === true ? { unknown: true as const } : {}),
      ...(s.writeEvidence ? { writeEvidence: s.writeEvidence } : {}),
      ...(typeof s.score === 'number' ? { score: s.score } : {}),
      ...(words && s.details ? { details: clip(s.details) } : {}),
      ...(words && s.reasoning ? { reasoning: clip(s.reasoning) } : {}),
      ...(s.jury?.length
        ? {
            jury: s.jury.map((vote) => ({
              ...(vote.model !== undefined ? { model: vote.model } : {}),
              verdict: vote.verdict,
              ...(words && vote.reasoning
                ? { reasoning: clip(vote.reasoning) }
                : {}),
            })),
          }
        : {}),
    });
    if (grader === 'judge' && score.judgeResults?.length)
      return score.judgeResults.map((result, index) =>
        one(result.judgeName ?? `judge ${index + 1}`, result)
      );
    return [
      one(
        grader === 'judge' && score.judgeName ? score.judgeName : grader,
        score
      ),
    ];
  });
}

interface TranscriptEventLike {
  kind?: string;
  name?: string;
  server?: string;
  arguments?: unknown;
  input?: unknown;
  output?: unknown;
  isError?: boolean;
  text?: string;
  simulatedWrite?: boolean;
}

interface TranscriptLike {
  events?: TranscriptEventLike[];
  finalText?: string;
  evidence?: string;
  usage?: { inputTokens?: number; outputTokens?: number };
}

function transcriptOf(trial: Trial): TranscriptLike | undefined {
  return (trial as { transcript?: TranscriptLike }).transcript;
}

function trialDetail(trial: Trial, redacted: boolean): RunReportTrial {
  const usage = transcriptOf(trial)?.usage;
  return {
    pass: trial.pass,
    ...(trial.error ? { error: clip(trial.error) } : {}),
    ...(isInfrastructure(trial) ? { infrastructureError: true } : {}),
    ...(trial.durationMs !== undefined ? { durationMs: trial.durationMs } : {}),
    ...trialTranscript(trial),
    ...(trial.writeRecord ? { writes: reportWrites(trial.writeRecord) } : {}),
    scores: scoresOf(trial, redacted),
    ...(usage &&
    (usage.inputTokens !== undefined || usage.outputTokens !== undefined)
      ? {
          tokens: totalTokens(usage),
        }
      : {}),
  };
}

const RECORDING_STATUSES = new Set(['recorded', 'truncated', 'unavailable']);

/**
 * The trial's screen recording (ADR 0023), from its `recording.json` in the
 * run's copy of its artifacts (`artifacts`, from the run's directory). Its
 * video's path is from the report's page, `<run>/report/index.html`.
 */
function trialRecording(
  directory: string,
  artifacts: string
): RunReportRecording | undefined {
  const dir = path.join(artifacts, RECORDING_DIR);
  let info: Record<string, unknown>;
  try {
    info = JSON.parse(
      readFileSync(path.join(directory, dir, RECORDING_INFO), 'utf8')
    ) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (typeof info.status !== 'string' || !RECORDING_STATUSES.has(info.status))
    return undefined;
  const status = info.status as RunReportRecording['status'];
  const segments = Array.isArray(info.segments)
    ? info.segments.filter(
        (segment): segment is { name: string; startMs: number } =>
          typeof (segment as { name?: unknown })?.name === 'string' &&
          typeof (segment as { startMs?: unknown })?.startMs === 'number'
      )
    : [];
  return {
    status,
    ...(typeof info.reason === 'string' ? { reason: clip(info.reason) } : {}),
    ...(status !== 'unavailable' && info.file === RECORDING_FILE
      ? {
          src: ['..', ...dir.split(path.sep), RECORDING_FILE]
            .map((part) => (part === '..' ? part : encodeURIComponent(part)))
            .join('/'),
        }
      : {}),
    ...(typeof info.durationMs === 'number'
      ? { durationMs: info.durationMs }
      : {}),
    ...(segments.length
      ? {
          segments: segments.map(({ name, startMs }) => ({ name, startMs })),
        }
      : {}),
  };
}

/**
 * What a trial did, as the report shows it: its final answer and each event
 * of its transcript, long fields shortened. No scores, so `mst label` can show
 * it without the judge's verdict.
 */
export function trialTranscript(
  trial: Trial
): Pick<RunReportTrial, 'finalText' | 'hasTranscript' | 'events'> {
  const transcript = transcriptOf(trial);
  return {
    ...(transcript?.finalText ? { finalText: clip(transcript.finalText) } : {}),
    // A client that can't observe calls (evidence 'none') has no transcript to read.
    hasTranscript:
      transcript?.events !== undefined && transcript.evidence !== 'none',
    events: (transcript?.events ?? []).map((event) => ({
      kind: event.kind ?? 'event',
      ...(event.name ? { name: event.name } : {}),
      ...(event.server ? { server: event.server } : {}),
      ...(event.arguments !== undefined || event.input !== undefined
        ? { input: clip(event.arguments ?? event.input) }
        : {}),
      ...(event.output !== undefined ? { output: clip(event.output) } : {}),
      ...(event.text ? { text: clip(event.text) } : {}),
      ...(event.isError ? { isError: true } : {}),
      ...(event.simulatedWrite ? { simulatedWrite: true as const } : {}),
    })),
  };
}

/** A trial's write record as the report shows it: arguments shortened, no replies. */
function reportWrites(record: WriteRecord): RunReportWrites {
  return {
    writes: record.writes.map((write) => ({
      server: write.server,
      tool: write.tool,
      mode: write.mode,
      ...(write.target ? { target: write.target } : {}),
      ...(write.arguments !== undefined
        ? { input: clip(write.arguments) }
        : {}),
    })),
    unreported: record.unreported,
    unrecorded: record.unrecorded.map(({ server, tool }) => ({ server, tool })),
    unclassified: record.unclassified.map(({ server, tool, reason }) => ({
      server,
      tool,
      reason,
    })),
    attribution: record.attribution,
  };
}

/** A variant's write modes and write-case metrics, when it has either. */
function variantWrites(
  variant: EvaluationVariantResult,
  modes: Record<string, WriteMode> | undefined
): RunReportVariant['writes'] {
  const evidence = variant.metrics?.write_evidence;
  const writes = {
    ...(modes && Object.keys(modes).length > 0 ? { modes } : {}),
    ...(numberMetric(variant, 'write_case_passed_rate') !== undefined
      ? { casePassRate: numberMetric(variant, 'write_case_passed_rate') }
      : {}),
    ...(typeof evidence === 'string'
      ? { evidence: evidence as WriteEvidence }
      : {}),
    ...(numberMetric(variant, 'unreported_writes') !== undefined
      ? { unreported: numberMetric(variant, 'unreported_writes') }
      : {}),
    ...(numberMetric(variant, 'unrecorded_writes') !== undefined
      ? { unrecorded: numberMetric(variant, 'unrecorded_writes') }
      : {}),
    ...(numberMetric(variant, 'unclassified_calls') !== undefined
      ? { unclassified: numberMetric(variant, 'unclassified_calls') }
      : {}),
  };
  return Object.keys(writes).length > 0 ? writes : undefined;
}

/**
 * The code graders that read the answer. The others read the transcript
 * (`toolsTriggered`, `toolCallCount`) or the write record (`writes`), and
 * `error` is grading that didn't come back. Every judge reads it.
 */
const ANSWER_GRADERS = new Set(['containsText', 'matchesPattern']);

/** Every grader that scored a trial in the run, assertions first, then judges. */
function gradersOf(
  trials: MCPRunReportData['trials']
): MCPRunReportData['graders'] {
  const seen = new Map<string, boolean>();
  for (const byCase of Object.values(trials))
    for (const list of Object.values(byCase))
      for (const trial of list)
        for (const score of trial.scores)
          seen.set(score.grader, score.judge === true);
  return [...seen]
    .map(([name, judge]) => ({
      name,
      judge,
      readsAnswer: judge || ANSWER_GRADERS.has(name),
    }))
    .sort((a, b) => Number(a.judge) - Number(b.judge));
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[mid]
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function mean(values: number[]): number | undefined {
  return values.length
    ? values.reduce((sum, value) => sum + value, 0) / values.length
    : undefined;
}

function numberMetric(
  variant: EvaluationVariantResult,
  key: string
): number | undefined {
  const value = variant.metrics?.[key];
  return typeof value === 'number' ? value : undefined;
}

/** Which tools (or servers, when the run has several) a variant's trials called, by share of calls. */
function toolsUsed(
  details: RunReportTrial[],
  byServer: boolean
): RunReportVariant['toolsUsed'] {
  const counts = new Map<string, number>();
  let total = 0;
  for (const trial of details)
    for (const event of trial.events) {
      if (event.kind !== 'tool_call') continue;
      const key = byServer
        ? (event.server ?? event.name ?? 'unknown')
        : (event.name ?? 'unknown');
      counts.set(key, (counts.get(key) ?? 0) + 1);
      total++;
    }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => ({ name, share: count / total }));
}

function text(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** Each setup field where a variant differs from the baseline. */
function differences(
  baseline: RunRecord['variants'][number] | undefined,
  variant: RunRecord['variants'][number]
): RunReportDifference[] {
  if (!baseline) return [];
  const rows: RunReportDifference[] = [];
  const compare = (field: string, a: unknown, b: unknown) => {
    const before = text(a);
    const after = text(b);
    if (before !== after)
      rows.push({
        field,
        ...(before !== undefined ? { baseline: before } : {}),
        ...(after !== undefined ? { variant: after } : {}),
      });
  };
  compare('client', baseline.client, variant.client);
  compare('model', baseline.model, variant.model);
  const labels = (v: typeof variant) =>
    (v.servers ?? [])
      .map((server) => (server as { label?: string }).label ?? '(unlabelled)')
      .join(', ') || undefined;
  compare('servers', labels(baseline), labels(variant));
  const options = new Set([
    ...Object.keys(baseline.clientOptions ?? {}),
    ...Object.keys(variant.clientOptions ?? {}),
  ]);
  for (const key of [...options].sort())
    compare(
      `clientOptions.${key}`,
      baseline.clientOptions?.[key],
      variant.clientOptions?.[key]
    );
  // Tool metadata the baseline changes and the variant doesn't.
  const variantTools = variant.tools ?? {};
  for (const tool of Object.keys(baseline.tools ?? {}).sort())
    if (!(tool in variantTools))
      compare(
        `tools.${tool}`,
        (baseline.tools as Record<string, unknown>)[tool],
        "the server's own"
      );
  compare('inputTemplate', baseline.inputTemplate, variant.inputTemplate);
  compare('judges', baseline.judges?.join(', '), variant.judges?.join(', '));
  // Tool metadata changes are shown as diffs from the comparison's tool changes.
  return rows;
}

/** The tools a variant changes, as the overrides compareVariants diffs. */
function toolOverrides(
  variant: RunRecord['variants'][number] | undefined
): Record<string, ToolMetadataOverride> {
  const tools = variant?.tools as
    | Record<string, ToolMetadataOverride>
    | undefined;
  return tools ?? {};
}

function emptyResult(): EvalRunnerResult {
  return { total: 0, passed: 0, failed: 0, caseResults: [], durationMs: 0 };
}

/**
 * The report data for a run: computed here, so the UI only renders it.
 * Variants are compared with the eval's baseline case by case; when a
 * narrowed run left the baseline out, the first variant that ran is the
 * reference.
 */
/**
 * The client apps a run's trials recorded (`clientTelemetry.clientApp`), each
 * once: a run whose app changed partway shows both.
 */
function clientApps(variants: EvaluationSummary['variants']): string[] {
  const apps = new Set<string>();
  for (const variant of variants)
    for (const result of variant.result?.caseResults ?? [])
      for (const telemetry of [
        result.clientTelemetry,
        ...(result.trialResults ?? []).map((trial) => trial.clientTelemetry),
      ]) {
        const app = telemetry?.clientApp as
          | { name?: unknown; version?: unknown; source?: unknown }
          | undefined;
        if (typeof app?.name === 'string' && typeof app.version === 'string')
          apps.add(
            `${app.name} ${app.version}${app.source === 'pinned' ? ' (pinned)' : ''}`
          );
      }
  return [...apps].sort();
}

export function buildRunReport(
  stored: StoredRun,
  calibrations: readonly CalibrationRecord[] = []
): MCPRunReportData {
  const { run, summary } = stored;
  const judged = judgedItems(stored).filter(
    (item) => item.trial !== undefined && item.verdict !== undefined
  );
  const ran = summary.variants;
  const baselineName = run.baseline ?? ran[0]?.name ?? 'default';
  const baseline = ran.find((v) => v.name === baselineName) ?? ran[0];
  const candidates = ran.filter((v) => v !== baseline);
  const recordOf = (name: string) =>
    run.variants.find((variant) => variant.name === name);
  const baselineRecord = baseline ? recordOf(baseline.name) : undefined;

  const comparison: MCPComparisonData = compareVariants({
    baseline: baseline?.result ?? emptyResult(),
    candidates: candidates.map((variant) => {
      const record = recordOf(variant.name);
      const tools = toolOverrides(record);
      const baseTools = toolOverrides(baselineRecord);
      const changed = Object.fromEntries(
        Object.entries(tools).filter(
          ([name, value]) =>
            JSON.stringify(value) !== JSON.stringify(baseTools[name])
        )
      );
      return {
        id: variant.name,
        result: variant.result ?? emptyResult(),
        ...(record?.description ? { description: record.description } : {}),
        ...(Object.keys(changed).length ? { tools: changed } : {}),
      };
    }),
    regressionCheck: 'significant',
    grouping: { source: 'declared', tag: REGRESSION_TAG },
    originalTools: toolOverrides(baselineRecord),
    purpose: 'eval',
    ...(baseline ? { baselineName: baseline.name } : {}),
  });
  // The comparison names the baseline by an internal ID; the report uses its name.
  const comparisonBaselineId = comparison.baselineId;

  const servers = new Set(
    ran.flatMap((variant) =>
      (variant.result?.caseResults ?? []).flatMap((result) =>
        trialsOf(result).flatMap(
          (trial) =>
            (
              trial as { transcript?: { events?: TranscriptEventLike[] } }
            ).transcript?.events
              ?.filter((event) => event.kind === 'tool_call' && event.server)
              .map((event) => event.server) ?? []
        )
      )
    )
  );

  const trials: MCPRunReportData['trials'] = {};
  const preferences: MCPRunReportData['preferences'] = {};
  const variants: RunReportVariant[] = ran.map((variant) => {
    const isBaseline = variant === baseline;
    const id = isBaseline ? comparisonBaselineId : variant.name;
    const record = recordOf(variant.name);
    const byCase: Record<string, RunReportTrial[]> = {};
    for (const result of variant.result?.caseResults ?? [])
      byCase[result.id] = trialsOf(result).map((trial, index) => {
        const detail = trialDetail(trial, run.redactStoredResponses);
        const recording = trialRecording(
          stored.directory,
          trialArtifactsPath(result.variant ?? variant.name, result.id, index)
        );
        return recording ? { ...detail, recording } : detail;
      });
    trials[id] = byCase;
    // Infrastructure failures say nothing about the variant.
    const details = Object.values(byCase)
      .flat()
      .filter((trial) => !trial.infrastructureError);
    // One mean per judge: judges score on their own scales.
    const byJudge = new Map<string, number[]>();
    for (const trial of details)
      for (const score of trial.scores)
        if (score.judge && typeof score.score === 'number')
          byJudge.set(score.grader, [
            ...(byJudge.get(score.grader) ?? []),
            score.score,
          ]);
    const durations = details
      .map((trial) => trial.durationMs)
      .filter((value): value is number => value !== undefined);
    const entry = comparison.variants.find((v) => v.id === id);
    const pairwise = variant.pairwise;
    if (pairwise) {
      const prefs: Record<string, RunReportPreference[]> = {};
      for (const row of pairwise.cases)
        prefs[row.id] = row.preferences.map((p) => {
          const preference = p as unknown as {
            judge: string;
            preference?: string;
            reasoning?: string;
            error?: string;
            skipReason?: string;
          };
          return {
            judge: preference.judge,
            preference: preference.preference ?? 'none',
            // A pairwise judge's reasoning can quote both answers.
            ...(preference.reasoning && !run.redactStoredResponses
              ? { reasoning: clip(preference.reasoning) }
              : preference.skipReason === 'mixed-write-evidence'
                ? {
                    reasoning:
                      'Mixed write modes: a write was attempted or the write evidence is incomplete; comparison skipped.',
                  }
                : {}),
            ...(preference.error ? { error: clip(preference.error) } : {}),
          };
        });
      preferences[id] = prefs;
    }
    // Of its complete cases (ADR 0010).
    const complete = variant.result
      ? variant.result.total - (variant.result.incomplete ?? 0)
      : 0;
    const passRate =
      variant.result && complete > 0
        ? variant.result.passed / complete
        : undefined;
    return {
      id,
      name: variant.name,
      baseline: isBaseline,
      ...(record?.description ? { description: record.description } : {}),
      ...(record?.client ? { client: record.client } : {}),
      ...(record?.model ? { model: record.model } : {}),
      verdict: isBaseline ? 'baseline' : verdictOf(entry),
      ...(passRate !== undefined ? { casePassRate: passRate } : {}),
      ...(numberMetric(variant, 'trial_pass_rate') !== undefined
        ? { trialPassRate: numberMetric(variant, 'trial_pass_rate') }
        : {}),
      judgeScores: [...byJudge].map(([judge, scores]) => ({
        judge,
        mean: mean(scores)!,
      })),
      judgeCalibration: judgeCalibrationOf(
        judged.filter((item) => item.variant === variant.name),
        calibrations,
        record?.model
      ),
      ...(numberMetric(variant, 'cost_usd_mean') !== undefined
        ? { costPerCase: numberMetric(variant, 'cost_usd_mean') }
        : {}),
      ...(median(durations) !== undefined
        ? { medianDurationMs: median(durations) }
        : {}),
      toolsUsed: toolsUsed(details, servers.size > 1),
      ...(variantWrites(variant, record?.writeModes)
        ? { writes: variantWrites(variant, record?.writeModes) }
        : {}),
      pairwise: (pairwise?.summary ?? []).map((judge) => ({
        judge: judge.judge,
        compared: judge.compared,
        wins: judge.candidateWins,
        losses: judge.baselineWins,
        ties: judge.ties,
        errors: judge.errors,
        ...(judge.candidateWinRate !== undefined
          ? { winRate: judge.candidateWinRate }
          : {}),
      })),
      ...(summary.previousRun?.variants[variant.name]
        ? { previous: summary.previousRun.variants[variant.name] }
        : {}),
    };
  });

  const counts = comparison.cases.flatMap((row) =>
    Object.values(row.trials).map((list) => list.length)
  );
  const evidence =
    run.phases.grade === 'skipped'
      ? undefined
      : evidenceOf(stored, comparison, counts.length ? Math.min(...counts) : 0);
  return {
    format: RUN_FORMAT,
    kind: 'report',
    run: {
      runId: run.runId,
      evalName: run.evalName,
      createdAt: run.createdAt,
      finishedAt: run.finishedAt,
      mstVersion: run.mst.version,
      partial: run.partial,
      phases: { collect: run.phases.collect, grade: run.phases.grade },
      redacted: run.redactStoredResponses,
      ...(run.selection ? { selection: run.selection } : {}),
      baseline: baselineName,
      baselineRan: baseline?.name === baselineName,
      datasets: run.datasets.map(({ name, caseCount, contentHash }) => ({
        name,
        caseCount,
        contentHash,
      })),
      ...(run.runner.name
        ? {
            runner: reportRunner({
              ...run.runner,
              name: run.runner.name,
            }),
          }
        : {}),
      ...(run.grading
        ? { gradingRunner: reportRunner(run.grading.runner) }
        : {}),
      ...(clientApps(ran).length ? { clientApps: clientApps(ran) } : {}),
      // Cases any variant ran; the grid shows the ones the baseline ran.
      cases: new Set(
        ran.flatMap((v) => (v.result?.caseResults ?? []).map((r) => r.id))
      ).size,
      trialsPerCase: {
        min: counts.length ? Math.min(...counts) : 0,
        max: counts.length ? Math.max(...counts) : 0,
      },
    },
    comparison,
    variants,
    differences: Object.fromEntries(
      candidates.map((variant) => [
        variant.name,
        differences(
          baselineRecord,
          recordOf(variant.name) ?? { name: variant.name }
        ),
      ])
    ),
    trials,
    preferences,
    graders: gradersOf(trials),
    ...(evidence ? { evidence } : {}),
    ...(summary.toolOptimization
      ? { toolOptimization: summary.toolOptimization }
      : {}),
    ...(summary.previousRun
      ? {
          previousRun: {
            runId: summary.previousRun.runId,
            timestamp: summary.previousRun.timestamp,
            sameConfig: summary.previousRun.sameConfig,
            passRate: summary.previousRun.passRate,
            passRateDelta: summary.previousRun.passRateDelta,
          },
        }
      : {}),
  };
}

/**
 * Each pointwise judge's verdicts on one variant, against the calibrations
 * the eval keeps (ADR 0009). Infrastructure failures have no verdicts.
 */
function judgeCalibrationOf(
  items: readonly JudgedItem[],
  calibrations: readonly CalibrationRecord[],
  clientModel: string | undefined
): RunReportJudgeCalibration[] {
  const byJudge = new Map<string, JudgedItem[]>();
  for (const item of items) {
    const question = labelQuestion(item);
    byJudge.set(question, [...(byJudge.get(question) ?? []), item]);
  }
  return [...byJudge].map(([judge, verdicts]) => {
    const passed = verdicts.filter((item) => item.verdict === 'pass').length;
    const failed = verdicts.filter((item) => item.verdict === 'fail').length;
    const judgedCount = passed + failed;
    const identities = new Set(verdicts.map((item) => item.judgeIdentity));
    const identity = identities.size === 1 ? [...identities][0] : undefined;
    const records = calibrations
      .filter(
        (record) => record.judge === judge && record.judgeKind === 'pointwise'
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const current =
      identity === undefined
        ? undefined
        : records.find((record) => record.judgeIdentity === identity);
    const shown = current ?? (identity === undefined ? undefined : records[0]);
    const status: RunReportJudgeCalibration['status'] =
      identities.size > 1
        ? 'mixed'
        : current
          ? current.judgeKind === 'pointwise' && current.usable
            ? 'calibrated'
            : 'not-usable'
          : identity !== undefined && records.length
            ? 'stale'
            : 'uncalibrated';
    const corrected =
      status === 'calibrated' && current?.judgeKind === 'pointwise'
        ? correctedPassRate(passed, judgedCount, current)
        : undefined;
    return {
      judge,
      status,
      judged: judgedCount,
      passed,
      unknown: verdicts.length - judgedCount,
      ...(judgedCount ? { passRate: passed / judgedCount } : {}),
      ...(corrected ? { corrected } : {}),
      ...(verdicts.some((item) => item.judgeUnversioned)
        ? { unversioned: true as const }
        : {}),
      ...judgeModelsRow(verdicts, clientModel),
      ...juryRow(verdicts),
      ...(shown?.judgeKind === 'pointwise'
        ? {
            calibration: {
              judgeIdentity: shown.judgeIdentity,
              createdAt: shown.createdAt,
              labels: shown.labels,
              tpr: shown.tpr.value,
              tnr: shown.tnr.value,
              usable: shown.usable,
              reasons: shown.reasons,
            },
          }
        : {}),
    };
  });
}

/** The models a verdict ran on: a jury's members', or the judge's. */
function itemModels(item: JudgedItem): string[] {
  if (item.judgeModels) return item.judgeModels;
  return item.judgeModel !== undefined ? [item.judgeModel] : [];
}

/**
 * The models a judge's verdicts ran on, and those from the family of the
 * client each verdict graded: the trial's own model, which a case can set,
 * or else the variant's.
 */
function judgeModelsRow(
  verdicts: readonly JudgedItem[],
  variantModel: string | undefined
): Pick<RunReportJudgeCalibration, 'models' | 'sameFamilyAsClient'> {
  const models = [...new Set(verdicts.flatMap(itemModels))];
  const same = [
    ...new Set(
      verdicts.flatMap((item) =>
        itemModels(item).filter((model) =>
          sameModelFamily(model, item.clientModel ?? variantModel)
        )
      )
    ),
  ];
  return {
    ...(models.length ? { models } : {}),
    ...(same.length ? { sameFamilyAsClient: same } : {}),
  };
}

/** A jury's members' verdicts and their agreement (ADR 0009). */
function juryRow(
  verdicts: readonly JudgedItem[]
): Pick<RunReportJudgeCalibration, 'jury'> {
  const juried = verdicts.filter((item) => item.jury?.length);
  if (juried.length === 0) return {};
  // Members by identity, which two never share; shown by model, with the
  // identity's start when two members run the same model.
  const models = new Map<string, string | undefined>();
  for (const item of juried)
    for (const vote of item.jury!)
      if (!models.has(vote.member) || vote.model !== undefined)
        models.set(vote.member, vote.model);
  const members = [...models.keys()];
  const shown = (member: string): string => {
    const model = models.get(member);
    if (model === undefined) return member.slice(0, 12);
    const shared = [...models.values()].filter((m) => m === model).length;
    return shared > 1 ? `${model} (${member.slice(0, 8)})` : model;
  };
  const decided = (verdict: string) =>
    verdict === 'pass' || verdict === 'fail' ? verdict : undefined;
  const units = juried.map((item) =>
    members.map((member) =>
      decided(item.jury!.find((vote) => vote.member === member)?.verdict ?? '')
    )
  );
  const alpha = krippendorffAlpha(units);
  return {
    jury: {
      members: members.map((member) => {
        const votes = juried.flatMap((item) =>
          item.jury!.filter((vote) => vote.member === member)
        );
        return {
          member: shown(member),
          passed: votes.filter((v) => v.verdict === 'pass').length,
          failed: votes.filter((v) => v.verdict === 'fail').length,
        };
      }),
      ...(alpha !== undefined ? { alpha } : {}),
    },
  };
}

/**
 * Whether the run's headline pass rates are pinned down, and, when they
 * aren't, the trials per case to run next with its time and cost at this
 * run's pace.
 */
function evidenceOf(
  stored: StoredRun,
  comparison: MCPComparisonData,
  trialsPerCase: number
): RunReportEvidence | undefined {
  const { run, summary } = stored;
  if (comparison.variants.length === 0) return undefined;
  const intervals = comparison.variants.map(
    (variant) => headlineGroup(variant).interval
  );
  if (intervals.every((interval) => interval === undefined)) return undefined;
  const tooWide = intervals.some((interval) => interval?.tooWide === true);
  const trialsRan = comparison.variants.reduce((sum, v) => sum + v.trials, 0);
  const allPassed =
    trialsRan > 0 && comparison.variants.every((v) => v.failedTrials === 0);
  const ran = summary.variants.filter((variant) => variant.result);
  const next = tooWide ? nextTrialsPerCase(ran, trialsPerCase) : undefined;
  const casesOf = (variant: EvaluationVariantResult) =>
    variant.result?.caseResults.length ?? 0;
  const suggestedTrials =
    next === undefined
      ? undefined
      : ran.reduce((sum, variant) => sum + casesOf(variant) * next, 0);
  const elapsedMs =
    new Date(run.finishedAt).getTime() - new Date(run.createdAt).getTime();
  // A run's pace is its own collect: a regrade's clock times grading only.
  const estimatedMinutes =
    suggestedTrials !== undefined &&
    run.phases.collect === 'complete' &&
    run.gradedFrom === undefined &&
    elapsedMs > 0 &&
    trialsRan > 0
      ? (elapsedMs / 60_000) * (suggestedTrials / trialsRan)
      : undefined;
  const costs = ran.map((variant) => numberMetric(variant, 'cost_usd_mean'));
  const estimatedCostUsd =
    next !== undefined && costs.every((cost) => cost !== undefined)
      ? ran.reduce(
          (sum, variant, index) =>
            sum + costs[index]! * casesOf(variant) * next,
          0
        )
      : undefined;
  return {
    tooWide,
    allPassed,
    trialsPerCase,
    ...(next !== undefined ? { suggestedTrialsPerCase: next } : {}),
    ...(suggestedTrials !== undefined ? { suggestedTrials } : {}),
    ...(estimatedMinutes !== undefined ? { estimatedMinutes } : {}),
    ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
    trialsToShow: [0.9, 0.95].map((rate) => ({
      rate,
      trials: trialsToShow(rate),
    })),
  };
}

/**
 * The trials per case expected to pin down every variant's headline rate:
 * the most any variant needs. Undefined when some variant's rate is held
 * back by how much its cases differ, which more trials won't fix.
 */
function nextTrialsPerCase(
  variants: EvaluationVariantResult[],
  trialsPerCase: number
): number | undefined {
  let most: number | undefined;
  for (const variant of variants) {
    const tallies = headlineTallies(variant.result!);
    if (!passRateInterval(tallies)?.tooWide) continue;
    const next = suggestedTrialsPerCase(tallies, trialsPerCase);
    if (next === undefined) return undefined;
    most = Math.max(most ?? 0, next);
  }
  return most;
}

/** Clearly better, clearly worse, or unclear, from the paired tests. */
function verdictOf(
  entry: MCPComparisonData['variants'][number] | undefined
): RunReportVariant['verdict'] {
  if (!entry) return 'unclear';
  if (
    entry.regression.change?.assessment === 'worse' ||
    entry.brokenCaseIds.length > 0 ||
    entry.capability.change?.assessment === 'worse'
  )
    return 'worse';
  if (entry.capability.change?.assessment === 'better') return 'better';
  // Every case tagged regression: the regression group decides.
  if (
    entry.capability.cases === 0 &&
    entry.regression.change?.assessment === 'better'
  )
    return 'better';
  return 'unclear';
}

/** The built reporter UI: in the package's dist, or in src when running from source. */
export function reporterUiDirectory(): string {
  const here =
    typeof __filename === 'string'
      ? __filename
      : fileURLToPath(import.meta.url);
  // Running from source (tests, tsx) uses the UI built into src.
  const fromSource = here.split(path.sep).includes('src');
  let directory = path.dirname(here);
  for (;;) {
    const manifest = path.join(directory, 'package.json');
    if (existsSync(manifest)) {
      const { name } = JSON.parse(readFileSync(manifest, 'utf8')) as {
        name?: string;
      };
      if (name === '@gleanwork/mcp-server-tester') {
        const built = path.join(directory, 'dist', 'reporters', 'ui-dist');
        const source = path.join(directory, 'src', 'reporters', 'ui-dist');
        for (const candidate of fromSource ? [source, built] : [built, source])
          if (existsSync(path.join(candidate, 'app.js'))) return candidate;
        throw new Error(
          'The reporter UI is not built. Run `npm run build` in @gleanwork/mcp-server-tester.'
        );
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory)
      throw new Error('Cannot find the @gleanwork/mcp-server-tester package.');
    directory = parent;
  }
}

/** Where a run's report is: `<run>/report/index.html`. */
export function runReportPath(runDirectory: string): string {
  return path.join(runDirectory, 'report', 'index.html');
}

/**
 * Write a run's report into `<run>/report/`: the reporter UI and the
 * report data. Returns the report's index.html.
 */
export async function writeRunReport(
  runDirectory: string,
  data?: MCPRunReportData
): Promise<string> {
  const built =
    data ??
    buildRunReport(
      await readRunDirectory(runDirectory),
      await readCalibrations(evalDirectoryOf(runDirectory))
    );
  // A link to the eval's history page, when the eval has one beside its runs.
  const report: MCPRunReportData = existsSync(
    path.join(evalDirectoryOf(runDirectory), 'history', 'index.html')
  )
    ? {
        ...built,
        run: { ...built.run, historyPath: '../../../history/index.html' },
      }
    : built;
  const target = path.join(runDirectory, 'report');
  await fs.mkdir(target, { recursive: true });
  await fs.cp(reporterUiDirectory(), target, { recursive: true, force: true });
  await fs.writeFile(
    path.join(target, 'data.js'),
    `window.MST_RUN_REPORT = ${JSON.stringify(report)};\n`,
    'utf8'
  );
  return runReportPath(runDirectory);
}

/** A runner and its shards' machines, as the report shows them. */
function reportRunner(runner: {
  name: string;
  shards?: number;
  machines?: Array<{
    shard: number;
    image?: string;
    mst?: string;
    platform?: string;
  }>;
}): RunReportRunner {
  return {
    name: runner.name,
    shards: runner.shards ?? 1,
    ...(runner.machines?.length
      ? {
          machines: runner.machines.map(({ shard, image, mst, platform }) => ({
            shard,
            ...(image ? { image } : {}),
            ...(mst ? { mst } : {}),
            ...(platform ? { platform } : {}),
          })),
        }
      : {}),
  };
}
