import type { ShardOutcome, ShardSpec } from '../evalFrameworkTypes.js';

/** The Docker context stays reserved until the coordinator finishes with it. */
export interface DesktopContinuationReservation {
  context: string | undefined;
  release(): void;
}

/** In-process handoff between the coordinator and the built-in Docker runner. */
export const acceptsDesktopContinuation = new WeakSet<ShardSpec>();
export const releasedAfterDesktopReset = new WeakMap<
  ShardOutcome,
  DesktopContinuationReservation
>();
export const desktopContinuations = new WeakMap<
  ShardSpec,
  DesktopContinuationReservation
>();
