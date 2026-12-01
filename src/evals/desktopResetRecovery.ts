/** A desktop's in-place recovery was attempted and failed. */
export class DesktopResetRecoveryFailure extends Error {}

/** A trial explicitly skipped before acquisition because recovery failed. */
export function canRetryAfterDesktopReset(result: {
  finalText: string;
  events: readonly unknown[];
  diagnostics?: unknown;
  telemetry?: unknown;
}): boolean {
  const diagnostics = result.diagnostics as
    | { failureKind?: unknown }
    | undefined;
  const telemetry = result.telemetry as
    | { desktopResetRecoveryFailed?: unknown }
    | undefined;
  return (
    result.finalText === '' &&
    result.events.length === 0 &&
    diagnostics?.failureKind === 'not-submitted' &&
    telemetry?.desktopResetRecoveryFailed === true
  );
}
