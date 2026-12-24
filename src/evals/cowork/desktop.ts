import type { EvalConfig } from '../evalConfig.js';
import type { ClaudeTranscript } from './transcript.js';
import type { MarketplacePlugin, ClientStdioPaths } from '../clientPlugins.js';
import type {
  CoworkDriverOptions,
  CoworkSubmissionReceipt,
  CoworkHitlReceipt,
} from './interaction.js';
import type { ClientApp } from '../installedApp.js';
import type {
  LinuxReadPolicies,
  LinuxReadPolicyChanges,
} from './linuxReadPolicy.js';

/** The shared batch lifecycle does not choose OS paths or control an application.
 * Implementations must retain the existing bounded, no-resubmission contract. */
export interface CoworkDesktop {
  dataDirectory(options: { dataDir?: string }): string;
  prepare(options: {
    evalConfig: EvalConfig;
    env: Record<string, string | undefined>;
    model?: string;
    /** Validated client plugins; Cowork installs them via allowedPluginMarketplaces. */
    plugins?: readonly MarketplacePlugin[];
    /** Caller-owned runtime paths for a prepared Linux desktop. */
    stdioPaths?: ClientStdioPaths;
    /** The tool-metadata proxy can rename tools and hide launch overrides. */
    toolMetadataProxy?: boolean;
    /** macOS: run exactly this Claude Desktop version instead of the installed one. */
    appVersion?: string;
    /**
     * Linux owned-desktop mode: Claude Desktop's managed `otlp*` settings,
     * pointing its OpenTelemetry at MST's receiver (`telemetry.host`).
     */
    otlpSettings?: Record<string, unknown>;
  }): Promise<{
    /** macOS returns the installed, caller-owned or pinned application path. */
    appPath?: string;
    /** macOS returns the application it runs. */
    /** `pinned`: the eval config's `clientOptions.appVersion`; else the installed app. */
    app?: ClientApp;
    /** macOS returns transaction-owned paths after installing its private profile. */
    stdioPaths?: ClientStdioPaths;
    /**
     * Quits and relaunches the app with the session's settings: the reset
     * that needs no planner. macOS only.
     */
    restart?(): Promise<void>;
    /**
     * Makes claude.ai read the account's current settings, after source
     * control wrote a batch's connector settings. First-party Linux only;
     * never a reset.
     */
    refreshAccount?(): Promise<void>;
    /** Exact prompt-free reads in the managed Linux worker's verified settings. */
    readPolicies?: LinuxReadPolicies;
    /**
     * Before each trial: list the servers again, allow reads they list now,
     * switch a grant that is now a write to ask, and keep a missing tool's
     * rule. Restarts Desktop and verifies its settings only when a rule
     * changed. Throws `LinuxReadPolicyError`.
     */
    refreshReadPolicies?: () => Promise<LinuxReadPolicyChanges>;
    /** A final, verified recovery for a failed reset on a desktop we own. */
    recoverReset?(error: unknown, deadlineAt: number): Promise<boolean>;
    /**
     * Why the session recorder last failed to record the app's sessions, or
     * undefined when its latest attempt succeeded. A desktop that records
     * sessions itself (first-party Cowork mirrors them from claude.ai) returns
     * it, so a trial that finds no session can name the cause. Optional.
     */
    recordingError?(): string | undefined;
    dispose(): Promise<void>;
  }>;
  recover(): Promise<unknown>;
  /** Cleanup after prepare failed before returning a session; failure retains the lease. */
  dispose?(): Promise<void>;
  /**
   * Persist the exact session claimed by the native-session ledger. A
   * platform with it binds only a session whose initial message is exactly
   * the prompt, so collection waits for one (`exactPromptOnly`).
   */
  bindSession?(transcript: ClaudeTranscript): Promise<void>;
  /** Verify host-specific evidence before accepting a completed native transcript. */
  validateTranscript?(transcript: ClaudeTranscript): Promise<void>;
  /** Account connector names that count as eval MCP calls, not client built-ins. */
  mcpServerNames?(): readonly string[];
  /** Native account connector name to the eval's stable server label. */
  mcpServerLabels?(): Readonly<Record<string, string>>;
  /**
   * After a failed case, leave the app with no task running and no prompt
   * open, so the next case is independent. Never types or submits.
   * `restartApp` is the session's restart, the fallback when a gentler reset
   * fails. Optional: without it, a failed case stops the batch.
   */
  reset?(
    options: CoworkDriverOptions & { restartApp?: () => Promise<void> }
  ): Promise<void>;
  /**
   * Stops the task the app shows, the failed case's own: skips a question it
   * waits on, then presses Stop. Never types, submits or answers. Account
   * mode uses it when that task has no terminal result, so its connector
   * settings can be restored and the next case submitted. Optional.
   */
  stopTask?(options: CoworkDriverOptions): Promise<void>;
  /**
   * After a failed case, before any reset: write what the app shows and its
   * own logs into `dir`, a directory the case's result keeps as artifacts.
   * Read-only and bounded; never acts on the app. Optional.
   */
  diagnose?(options: {
    dir: string;
    dataDir: string;
    env: Record<string, string | undefined>;
  }): Promise<void>;
  /**
   * After a recorded trial's answer and files are captured (ADR 0023): open
   * each file the answer presents and page through it, so the recording
   * shows it. Only views, within `deadlineAt`; never types, sends or answers.
   * Resolves to what it showed. Optional.
   */
  walkthrough?(
    options: CoworkDriverOptions
  ): Promise<{ files: number; pages: number }>;
  submit(
    query: string,
    options: CoworkDriverOptions
  ): Promise<CoworkSubmissionReceipt>;
  handleHitl(
    options: CoworkDriverOptions & { task?: string }
  ): Promise<CoworkHitlReceipt>;
}
