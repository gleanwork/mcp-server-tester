import fs from 'node:fs/promises';
import path from 'node:path';
import type { ClientRunResult } from '../evalFrameworkTypes.js';
import { endingOf } from '../trialEnding.js';
import { readClientResult } from './protocol.js';

/**
 * Whether a result is a trial its client never received (ADR 0018): not
 * submitted, and ended as a retryable failure of the client's app. The
 * coordinator also requires that it never granted the trial's `acquire`.
 */
export function isUnsentTrial(result: ClientRunResult): boolean {
  const execution = result.telemetry?.caseExecution as
    | { status?: unknown }
    | undefined;
  if (execution?.status !== 'not-submitted') return false;
  const ending = endingOf(result);
  return (
    ending.kind === 'infrastructure' &&
    ending.broke === 'client-app' &&
    ending.retryable
  );
}

/** Whether a shard's copied results hold a trial its client never received. */
export async function holdsUnsentTrial(resultsDir: string): Promise<boolean> {
  const entries = await fs
    .readdir(resultsDir, { recursive: true })
    .catch(() => [] as string[]);
  for (const name of entries.map(String)) {
    if (!/^\d+[/\\]\d+\.json$/.test(name)) continue;
    const file = await readClientResult(path.join(resultsDir, name)).catch(
      () => undefined
    );
    if (file && isUnsentTrial(file.result as unknown as ClientRunResult))
      return true;
  }
  return false;
}
