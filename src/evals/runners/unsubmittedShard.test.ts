import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { batchFailure } from '../prepareClientBatch.js';
import type { ClientRunResult } from '../evalFrameworkTypes.js';
import { infrastructureEnding } from '../trialEnding.js';
import { noTrialSubmitted } from './unsubmittedShard.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

async function resultsDir(
  results: Record<string, ClientRunResult | string>
): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-unsubmitted-'));
  dirs.push(dir);
  for (const [file, result] of Object.entries(results)) {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await fs.writeFile(
      path.join(dir, file),
      typeof result === 'string'
        ? result
        : JSON.stringify({
            format: 'mst.shard/v1',
            kind: 'client-result',
            key: { variant: 'default', caseId: file, trial: 0 },
            result,
          })
    );
  }
  return dir;
}

const unavailable = batchFailure('cowork', "the desktop didn't come back");

describe('noTrialSubmitted', () => {
  it('is true when every result is a trial its unavailable client never got', async () => {
    const dir = await resultsDir({
      '0/0.json': unavailable,
      '0/1.json': unavailable,
      '1/0.json': unavailable,
      // An artifact the worker brought back, not a result.
      '0/0.artifacts/session.json': '{}',
    });
    expect(await noTrialSubmitted(dir)).toBe(true);
  });

  it('is false with no results: the worker may not have finished', async () => {
    expect(await noTrialSubmitted(await resultsDir({}))).toBe(false);
    expect(
      await noTrialSubmitted(path.join(os.tmpdir(), 'mst-no-such-dir'))
    ).toBe(false);
  });

  it('is false when any trial was sent', async () => {
    const dir = await resultsDir({
      '0/0.json': unavailable,
      '0/1.json': { finalText: 'answered', events: [] },
    });
    expect(await noTrialSubmitted(dir)).toBe(false);
  });

  it('is false for trials a server stopped: a new container gives the same servers', async () => {
    const dir = await resultsDir({
      '0/0.json': {
        ...unavailable,
        diagnostics: undefined,
        ending: infrastructureEnding('setup', 'server not ready'),
      },
    });
    expect(await noTrialSubmitted(dir)).toBe(false);
  });

  it('is false for a result it cannot read', async () => {
    const dir = await resultsDir({
      '0/0.json': unavailable,
      '0/1.json': 'not json',
    });
    expect(await noTrialSubmitted(dir)).toBe(false);
  });
});
