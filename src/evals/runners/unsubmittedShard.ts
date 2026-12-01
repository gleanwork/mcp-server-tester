import fs from 'node:fs/promises';
import path from 'node:path';
import type { ClientRunResult } from '../evalFrameworkTypes.js';
import { endingOf } from '../trialEnding.js';
import { readClientResult } from './protocol.js';

/**
 * Whether a collect shard's worker sent no trial: it reported at least one
 * result, and every result is a trial its client never received, ended as a
 * retryable failure of the client's app (a desktop that couldn't open). A
 * fresh machine can then run the shard again without sending a prompt twice.
 */
export async function noTrialSubmitted(resultsDir: string): Promise<boolean> {
  const entries = await fs
    .readdir(resultsDir, { recursive: true })
    .catch(() => [] as string[]);
  const files = entries
    .map(String)
    .filter((name) => /^\d+[/\\]\d+\.json$/.test(name));
  if (!files.length) return false;
  for (const file of files) {
    let result: ClientRunResult;
    try {
      result = (await readClientResult(path.join(resultsDir, file)))
        .result as ClientRunResult;
    } catch {
      return false;
    }
    const ending = endingOf(result);
    const execution = result.telemetry?.caseExecution as
      | { status?: unknown }
      | undefined;
    if (
      execution?.status !== 'not-submitted' ||
      ending.kind !== 'infrastructure' ||
      ending.broke !== 'client-app' ||
      !ending.retryable
    )
      return false;
  }
  return true;
}
