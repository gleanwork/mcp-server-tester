/** Native desktop interaction options, receipts and typed failures. */

export interface CoworkDriverOptions {
  deadlineAt: number;
  maxActions?: number;
  model?: string;
  /** Requested task model, separate from the Computer Use planner model. */
  targetModel?: string;
  env?: NodeJS.ProcessEnv;
  /** Exact macOS bundle selected by the session; never resolve by app name. */
  appPath?: string;
  /** Linux semantic approvals must not broaden the caller's write policy. */
  approveWriteTools?: boolean;
  /** Bound native session completion, never GUI text or another task. */
  isComplete?: () => Promise<boolean>;
  /**
   * Bound native session is waiting on a question only a person can answer
   * (an unanswered AskUserQuestion). Headless runs fail fast instead of waiting.
   */
  awaitingUser?: () => Promise<boolean>;
  /**
   * The bound native session's unanswered AskUserQuestion, read from its
   * transcript, when the driver may answer it (`coworkSetup.clarifyingQuestions`
   * is `first-option`). The driver picks each question's first option.
   */
  pendingQuestion?: () => Promise<CoworkPendingQuestion | undefined>;
  /**
   * Answer `pendingQuestion` only: never act on approval or folder prompts.
   * For account policies that fail on any approval, where a clarifying
   * question must still not stall the task.
   */
  questionsOnly?: boolean;
  /**
   * With `questionsOnly`: decline every approval card the task opens. Only
   * Decline is pressed, never an Allow; a policy that allows no approval
   * keeps the held call from running, and the task goes on without it.
   */
  declineApprovals?: boolean;
}

/** An unanswered AskUserQuestion, as the model asked it. */
export interface CoworkPendingQuestion {
  /** The tool call's ID, when the transcript has one. */
  id?: string;
  /** Each question's option labels, in order (Cowork shows one per page). */
  questions: Array<{ labels: string[]; multiSelect: boolean }>;
}

export const COMPUTER_USE_TOKEN_FIELDS = [
  'input_tokens',
  'output_tokens',
  'cache_creation_input_tokens',
  'cache_read_input_tokens',
] as const;
type ComputerUseTokenField = (typeof COMPUTER_USE_TOKEN_FIELDS)[number];

/** Usage totals cover only observed fields on completed planner responses. */
export interface ComputerUseTelemetry {
  accounting: 'complete' | 'partial';
  response_models: string[];
  planner_response_count: number;
  usage: Partial<Record<ComputerUseTokenField, number>>;
  usage_observation_counts: Record<ComputerUseTokenField, number>;
  duration_ms: number;
  action_count: number;
  attempted_action_count: number;
  executed_action_count: number;
  refused_action_count: number;
  cost: { status: 'unavailable' };
}

export interface SemanticDesktopTelemetry {
  /** Recorded by earlier versions only; new receipts omit this identity. */
  driver?: 'linux-desktop';
  /**
   * The desktop automation that wrote this receipt, when it is not the
   * client's default on this OS (ADR 0017). A receipt on the default omits it.
   */
  automation?: string;
  accounting: 'complete' | 'partial';
  duration_ms: number;
  action_count: number;
  /**
   * HITL passes whose screen scan couldn't finish (the app's tree too large,
   * or the call out of time). Each saw no prompt; HITL scanned again.
   */
  incomplete_scans?: number;
  /**
   * Requests for a folder of the user's computer (Cowork's
   * request_cowork_directory) HITL denied: a headless run has none to give.
   */
  folder_requests_denied?: number;
  /**
   * Clarifying-question pages HITL answered with their first option
   * (`coworkSetup.clarifyingQuestions: "first-option"`).
   */
  questions_answered?: number;
  /**
   * Approval cards HITL declined under a policy that allows no approval, so
   * the held tool call never ran (claude-code-remote's add_repo, say).
   */
  approvals_declined?: number;
  planner: { status: 'not-applicable' };
  cost: { status: 'not-applicable' };
}

export type CoworkDriverTelemetry =
  | ComputerUseTelemetry
  | SemanticDesktopTelemetry;

export interface CoworkSubmissionReceipt {
  status: 'submitted';
  action_count: number;
  telemetry?: CoworkDriverTelemetry;
}

export interface CoworkHitlReceipt {
  status: 'hitl_checked';
  action_count: number;
  telemetry?: CoworkDriverTelemetry;
}

export class CoworkDriverError extends Error {
  readonly kind: 'failed' | 'hitl-budget-exhausted' | 'awaiting-user' =
    'failed';
  constructor(
    message: string,
    public readonly telemetry?: CoworkDriverTelemetry
  ) {
    super(message);
  }
}

/** An owned Linux worker observed an approval card and did not approve it. */
export class CoworkApprovalRequiredError extends CoworkDriverError {}

export class CoworkHitlBudgetError extends CoworkDriverError {
  override readonly kind = 'hitl-budget-exhausted';
}

/**
 * The HITL check stopped with an error. `touchedUi` says whether it may have
 * acted on the app: it took an action, or a driver call ended without a
 * receipt, so whether it acted is unknown. A check that touched nothing can't
 * have changed what the task did.
 */
export class CoworkHitlError extends CoworkDriverError {
  constructor(
    message: string,
    telemetry: CoworkDriverTelemetry | undefined,
    readonly touchedUi: boolean
  ) {
    super(message, telemetry);
  }
}

/**
 * The task ran without the setup MST prepared for it: its session exposed
 * connector tools the batch blocks, or lacked ones it allows. The model never
 * saw the case's configuration, so the attempt is an infrastructure failure,
 * not a trial.
 */
export class CoworkSetupMismatchError extends Error {}

/** The native task asked the user a question; nothing headless can answer it. */
export class CoworkUserQuestionError extends CoworkDriverError {
  override readonly kind = 'awaiting-user';
}
