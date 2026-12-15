import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { batchFailure } from '../prepareClientBatch.js';
import type { ClientRunResult } from '../evalFrameworkTypes.js';
import { infrastructureEnding } from '../trialEnding.js';
import {
  holdsUnsentTrial,
  isUnsentTrial,
  mayRunAgain,
} from './unsentTrials.js';
import { writeShardBundle } from './protocol.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

async function resultsDir(
  results: Record<string, ClientRunResult | string>
): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-unsent-'));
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

const answered: ClientRunResult = { finalText: 'answered', events: [] };
const notReady: ClientRunResult = {
  ...unavailable,
  diagnostics: undefined,
  ending: infrastructureEnding('setup', 'server not ready'),
};

describe('isUnsentTrial', () => {
  it('is true for a trial its unavailable or blocked client never got', () => {
    expect(isUnsentTrial(unavailable)).toBe(true);
  });

  it('is false for a trial that ran, even one that failed', () => {
    expect(isUnsentTrial(answered)).toBe(false);
    expect(
      isUnsentTrial({
        ...unavailable,
        diagnostics: { failureKind: 'process' },
        telemetry: {
          caseExecution: { status: 'failed', continuation: 'blocked' },
        },
      })
    ).toBe(false);
  });

  it('is false for trials a server stopped: a new machine gives the same servers', () => {
    expect(isUnsentTrial(notReady)).toBe(false);
  });

  it('is false for an unsent trial a retry cannot help', () => {
    expect(
      isUnsentTrial({
        ...unavailable,
        ending: infrastructureEnding('client-app', 'no', false),
      })
    ).toBe(false);
  });
});

describe('mayRunAgain', () => {
  async function shard(
    results: Record<string, ClientRunResult | string>,
    requests = 2
  ) {
    const resultsDirectory = await resultsDir(results);
    const bundleDir = path.join(resultsDirectory, 'bundle');
    await writeShardBundle(bundleDir, {
      runId: 'run',
      shard: { index: 0, count: 1 },
      mst: '0.0.0',
      plugins: [],
      evalConfig: { name: 'e' } as never,
      tokenServers: [],
      batches: [
        {
          variant: { name: 'v' },
          requests: Array.from({ length: requests }, (_, i) => ({
            caseId: `c${i}`,
            trial: 0,
            config: { type: 'api' },
            input: { prompt: 'p', servers: [] },
          })),
        },
      ],
    });
    return { bundleDir, resultsDir: resultsDirectory };
  }

  it('is true for an unsent trial, or a request with no result', async () => {
    expect(
      await mayRunAgain(
        await shard({ '0/0.json': answered, '0/1.json': unavailable })
      )
    ).toBe(true);
    // The worker died before the second trial.
    expect(await mayRunAgain(await shard({ '0/0.json': answered }))).toBe(true);
  });

  it('is false when every request has a result that was sent', async () => {
    expect(
      await mayRunAgain(
        await shard({ '0/0.json': answered, '0/1.json': notReady })
      )
    ).toBe(false);
  });
});

describe('holdsUnsentTrial', () => {
  it('is true when any result is an unsent trial', async () => {
    const dir = await resultsDir({
      '0/0.json': answered,
      '0/1.json': unavailable,
      // An artifact the worker brought back, not a result.
      '0/0.artifacts/session.json': '{}',
    });
    expect(await holdsUnsentTrial(dir)).toBe(true);
  });

  it('is false with no unsent trial, no results, or results it cannot read', async () => {
    expect(
      await holdsUnsentTrial(
        await resultsDir({ '0/0.json': answered, '0/1.json': notReady })
      )
    ).toBe(false);
    expect(await holdsUnsentTrial(await resultsDir({}))).toBe(false);
    expect(
      await holdsUnsentTrial(path.join(os.tmpdir(), 'mst-no-such-dir'))
    ).toBe(false);
    expect(
      await holdsUnsentTrial(await resultsDir({ '0/0.json': 'not json' }))
    ).toBe(false);
  });
});
