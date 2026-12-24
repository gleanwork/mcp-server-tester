import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  openDesktopSession,
  requireIdenticalClientSettings,
  runDesktopBatch,
  type DesktopCaseOutcome,
  type DesktopClientAdapter,
} from './desktopBatch.js';
import type {
  ClientBatchRequest,
  ClientRunResult,
  ClientSessionTrial,
} from './evalFrameworkTypes.js';
import { readyStdioServer } from '../../tests/mocks/readyServers.js';
import { ClientUnavailableError } from './clientUnavailable.js';

const SECRET = 'sk-desktop-secret';
let leaseDirectory = '';

beforeEach(async () => {
  leaseDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-lease-'));
});
afterEach(async () => {
  await fs.rm(leaseDirectory, { recursive: true, force: true });
});

function requests(count: number): ClientBatchRequest[] {
  return Array.from({ length: count }, (_, index) => ({
    caseId: `case-${index + 1}`,
    trial: 0,
    input: { prompt: `prompt ${index + 1}`, servers: [] },
    config: { type: 'fake' },
  })) as ClientBatchRequest[];
}

const ok = (text: string): DesktopCaseOutcome => ({
  result: { finalText: text, events: [] },
  continuation: 'continue',
});

/** A fake desktop client that records its lifecycle. */
function fakeClient(
  overrides: Partial<DesktopClientAdapter<{ id: string }>> = {}
): DesktopClientAdapter<{ id: string }> & { events: string[] } {
  const events: string[] = [];
  return {
    events,
    name: 'Fake',
    lease: { directory: leaseDirectory, file: 'fake-desktop.lock' },
    secrets: [SECRET],
    resetVerb: 'reset',
    resetRetryDelaysMs: [0, 0],
    async prepare() {
      events.push('prepare');
      return { id: 'session' };
    },
    async runCase(_session, request, index) {
      events.push(`case ${index + 1}`);
      return ok(request.caseId);
    },
    async reset(_session, index) {
      events.push(`reset before ${index + 1}`);
    },
    async dispose(session) {
      events.push(`dispose ${session?.id ?? 'none'}`);
    },
    ...overrides,
  };
}

const leasePath = () => path.join(leaseDirectory, 'fake-desktop.lock');
const exists = (file: string) =>
  fs.stat(file).then(
    () => true,
    () => false
  );

describe('runDesktopBatch', () => {
  it('prepares, runs every case, disposes and releases the lease', async () => {
    const client = fakeClient();
    const results = await runDesktopBatch(client, requests(2));
    expect(results.map((result) => result.finalText)).toEqual([
      'case-1',
      'case-2',
    ]);
    expect(client.events).toEqual([
      'prepare',
      'case 1',
      'case 2',
      'dispose session',
    ]);
    expect(results[1]?.telemetry?.batchCase).toEqual({
      index: 1,
      caseId: 'case-2',
      count: 2,
    });
    expect(await exists(leasePath())).toBe(false);
  });

  it('does nothing for an empty batch', async () => {
    const client = fakeClient();
    expect(await runDesktopBatch(client, [])).toEqual([]);
    expect(client.events).toEqual([]);
  });

  it('refuses a second batch while the desktop is leased', async () => {
    let release: () => void = () => {};
    const first = runDesktopBatch(
      fakeClient({
        async prepare() {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return { id: 'first' };
        },
      }),
      requests(1)
    );
    await vi.waitFor(async () => expect(await exists(leasePath())).toBe(true));
    const lease = JSON.parse(await fs.readFile(leasePath(), 'utf8')) as {
      pid: number;
    };
    expect(lease.pid).toBe(process.pid);
    const refused = runDesktopBatch(fakeClient(), requests(1));
    await expect(refused).rejects.toThrow(
      'Fake desktop is locked by another run or an interrupted run'
    );
    // The eval records the batch as unavailable and goes on.
    await expect(refused).rejects.toBeInstanceOf(ClientUnavailableError);
    release();
    await first;
  });

  it('resets after a case that left the app unknown', async () => {
    const client = fakeClient({
      async runCase(_session, request, index) {
        client.events.push(`case ${index + 1}`);
        return index === 0
          ? {
              result: { finalText: '', events: [], error: 'boom' },
              continuation: 'reset',
            }
          : ok(request.caseId);
      },
    });
    const results = await runDesktopBatch(client, requests(2));
    expect(client.events).toEqual([
      'prepare',
      'case 1',
      'reset before 2',
      'case 2',
      'dispose session',
    ]);
    expect(results[1]?.finalText).toBe('case-2');
  });

  describe('failure diagnosis', () => {
    const failing = (
      client: ReturnType<typeof fakeClient>,
      outcome: Partial<DesktopCaseOutcome['result']> = {},
      continuation: DesktopCaseOutcome['continuation'] = 'reset'
    ) =>
      async function runCase(
        _session: { id: string },
        request: ClientSessionTrial,
        index: number
      ): Promise<DesktopCaseOutcome> {
        client.events.push(`case ${index + 1}`);
        return index === 0
          ? {
              result: { finalText: '', events: [], error: 'boom', ...outcome },
              continuation,
            }
          : ok(request.caseId);
      };

    it("keeps it as the failed case's temporary artifacts, taken before the reset", async () => {
      const client = fakeClient({
        async diagnose(session, dir) {
          client.events.push(`diagnose ${session.id}`);
          await fs.writeFile(path.join(dir, 'accessibility.txt'), 'Stop\n');
        },
      });
      client.runCase = failing(client);
      const reported: ClientRunResult[] = [];
      const results = await runDesktopBatch(
        client,
        requests(2),
        async (_index, result) => {
          reported.push(result);
        }
      );
      expect(client.events).toEqual([
        'prepare',
        'case 1',
        'diagnose session',
        'reset before 2',
        'case 2',
        'dispose session',
      ]);
      const artifacts = results[0]!.artifacts!;
      expect(artifacts).toMatchObject({ include: ['**'], temporary: true });
      expect(
        await fs.readFile(path.join(artifacts.dir, 'accessibility.txt'), 'utf8')
      ).toBe('Stop\n');
      // Reported as it finished, with its diagnosis.
      expect(reported[0]!.artifacts).toEqual(artifacts);
      expect(results[1]).not.toHaveProperty('artifacts');
      await fs.rm(artifacts.dir, { recursive: true });
    });

    it('takes none for a case that passed or one that left the app known', async () => {
      const diagnose = vi.fn(async () => undefined);
      const known = fakeClient({ diagnose });
      known.runCase = failing(known, {}, 'continue');
      await runDesktopBatch(known, requests(2));
      expect(diagnose).not.toHaveBeenCalled();
    });

    it('keeps it beside the artifacts of a case that has its own, as a timed-out task does', async () => {
      const client = fakeClient({
        async diagnose(_session, dir) {
          await fs.writeFile(path.join(dir, 'screen.png'), 'png');
        },
      });
      client.runCase = failing(client, {
        artifacts: { dir: '/session', include: ['audit.jsonl'] },
      });
      const results = await runDesktopBatch(client, requests(2));
      const artifacts = results[0]!.artifacts!;
      // The session folder stays what it was; the diagnosis rides with it.
      expect(artifacts).toMatchObject({
        dir: '/session',
        include: ['audit.jsonl'],
        diagnosis: expect.any(String),
      });
      expect(artifacts).not.toHaveProperty('temporary');
      expect(
        await fs.readFile(path.join(artifacts.diagnosis!, 'screen.png'), 'utf8')
      ).toBe('png');
      await fs.rm(artifacts.diagnosis!, { recursive: true });
    });

    it('keeps only the error, and no directory, when the diagnosis fails', async () => {
      let dir = '';
      const client = fakeClient({
        async diagnose(_session, into) {
          dir = into;
          await fs.writeFile(path.join(into, 'partial.txt'), 'x');
          throw new Error('no display');
        },
      });
      client.runCase = failing(client);
      const results = await runDesktopBatch(client, requests(2));
      expect(results[0]).toMatchObject({ error: 'boom' });
      expect(results[0]).not.toHaveProperty('artifacts');
      expect(await exists(dir)).toBe(false);
      // The batch goes on.
      expect(results[1]?.finalText).toBe('case-2');
    });

    it('stops waiting for a diagnosis that hangs', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const client = fakeClient({
          diagnose: () => new Promise<void>(() => {}),
        });
        client.runCase = failing(client);
        let settled = false;
        const run = runDesktopBatch(client, requests(2)).finally(() => {
          settled = true;
        });
        // The batch does real I/O (its lease, the directory) before it waits.
        while (!settled) {
          await new Promise((resolve) => setImmediate(resolve));
          await vi.advanceTimersByTimeAsync(5_000);
        }
        const results = await run;
        expect(results[0]).not.toHaveProperty('artifacts');
        expect(results[1]?.finalText).toBe('case-2');
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps one for a case that threw, before cleanup', async () => {
      const client = fakeClient({
        async runCase(_session, request, index) {
          client.events.push(`case ${index + 1}`);
          if (index === 1) throw new Error('collector crashed');
          return ok(request.caseId);
        },
        async diagnose(_session, dir) {
          client.events.push('diagnose');
          await fs.writeFile(path.join(dir, 'screen.png'), 'png');
        },
      });
      const results = await runDesktopBatch(client, requests(3));
      expect(client.events).toEqual([
        'prepare',
        'case 1',
        'case 2',
        'diagnose',
        'dispose session',
      ]);
      expect(results[0]).not.toHaveProperty('artifacts');
      expect(results[1]).toMatchObject({
        diagnostics: { failureKind: 'process' },
        artifacts: { temporary: true },
      });
      // Not submitted: nothing to diagnose.
      expect(results[2]).not.toHaveProperty('artifacts');
      await fs.rm(results[1]!.artifacts!.dir, { recursive: true });
    });
  });

  it('retries a failed reset without invoking recovery when a retry succeeds', async () => {
    let resets = 0;
    const recoverReset = vi.fn();
    const client = fakeClient({
      recoverReset,
      async runCase(_session, request, index) {
        client.events.push(`case ${index + 1}`);
        return index === 0
          ? {
              result: { finalText: '', events: [], error: 'boom' },
              continuation: 'reset',
            }
          : ok(request.caseId);
      },
      async reset(_session, index) {
        resets += 1;
        client.events.push(`reset before ${index + 1}`);
        if (resets < 3) throw new Error('accessibility_scan_timeout');
      },
    });
    const results = await runDesktopBatch(client, requests(3));
    expect(client.events).toEqual([
      'prepare',
      'case 1',
      'reset before 2',
      'reset before 2',
      'reset before 2',
      'case 2',
      'case 3',
      'dispose session',
    ]);
    expect(results.slice(1).map((r) => r.error)).toEqual([
      undefined,
      undefined,
    ]);
    expect(recoverReset).not.toHaveBeenCalled();
  });

  it.each(['verified', 'declined', 'failed'] as const)(
    'uses one final reset recovery after retries: %s',
    async (recovery) => {
      const timedOut = new Error('accessibility_scan_timeout');
      const client = fakeClient({
        async runCase(_session, request, index) {
          client.events.push(`case ${index + 1}`);
          return index === 0
            ? {
                result: {
                  finalText: '',
                  events: [],
                  error: 'uncertain submit',
                },
                continuation: 'reset',
              }
            : ok(request.caseId);
        },
        async reset() {
          client.events.push('reset');
          throw timedOut;
        },
        async recoverReset(_session, index, error) {
          expect(index).toBe(1);
          expect(error).toBe(timedOut);
          client.events.push('recover');
          if (recovery === 'failed')
            throw new Error('could not verify restart');
          return recovery === 'verified';
        },
      });
      const results = await runDesktopBatch(client, requests(3));
      expect(client.events).toEqual([
        'prepare',
        'case 1',
        'reset',
        'reset',
        'reset',
        'recover',
        ...(recovery === 'verified' ? ['case 2', 'case 3'] : []),
        'dispose session',
      ]);
      expect(results[0]!.error).toBe('uncertain submit');
      for (const result of results.slice(1)) {
        if (recovery === 'verified') expect(result.error).toBeUndefined();
        else
          expect(result.error).toContain(
            recovery === 'declined'
              ? 'accessibility_scan_timeout'
              : 'could not verify restart'
          );
      }
    }
  );

  it('submits nothing more when the app cannot be reset', async () => {
    let resets = 0;
    const client = fakeClient({
      async runCase(_session, _request, index) {
        client.events.push(`case ${index + 1}`);
        return {
          result: { finalText: '', events: [], error: 'boom' },
          continuation: 'reset',
        };
      },
      async reset() {
        resets += 1;
        throw new Error(`reset refused with ${SECRET}`);
      },
    });
    const reported: Array<[number, ClientRunResult]> = [];
    const results = await runDesktopBatch(
      client,
      requests(3),
      async (index, result) => {
        reported.push([index, result]);
      }
    );
    expect(client.events).toEqual(['prepare', 'case 1', 'dispose session']);
    // The first reset and both retries.
    expect(resets).toBe(3);
    // Each blocked trial is reported when it's blocked, redacted.
    expect(reported.map(([index]) => index)).toEqual([0, 1, 2]);
    for (const [, result] of reported.slice(1)) {
      expect(result.telemetry?.caseExecution).toEqual({
        status: 'not-submitted',
        continuation: 'blocked',
      });
      expect(result.error).not.toContain(SECRET);
    }
    for (const result of results.slice(1)) {
      expect(result.error).toMatch(
        /^Not submitted because the Fake app could not be reset after an earlier failed case: /
      );
      expect(result.error).not.toContain(SECRET);
      expect(result.telemetry?.caseExecution).toEqual({
        status: 'not-submitted',
        continuation: 'blocked',
      });
    }
  });

  it('names an app whose name ends in app once', async () => {
    const client = fakeClient({
      name: 'Codex app',
      async runCase() {
        return {
          result: { finalText: '', events: [], error: 'boom' },
          continuation: 'reset',
        };
      },
      async reset() {
        throw new Error('reset refused');
      },
    });
    const results = await runDesktopBatch(client, requests(2));
    expect(results[1]!.error).toMatch(
      /^Not submitted because the Codex app could not be reset after an earlier failed case: /
    );
  });

  it('does not count a completed case whose measurement failed toward the stop', async () => {
    const client = fakeClient({
      async runCase(_session, _request, index) {
        client.events.push(`case ${index + 1}`);
        // Cases 1-5 complete but miss a required MCP call; 6-8 break the app.
        return index < 5
          ? {
              result: {
                finalText: 'answer',
                events: [],
                error: 'completed without calling a required MCP tool',
              },
              continuation: 'continue',
              completed: true,
            }
          : {
              result: { finalText: '', events: [], error: 'no session' },
              continuation: 'reset',
            };
      },
    });
    const results = await runDesktopBatch(client, requests(10));
    expect(client.events.filter((event) => event.startsWith('case'))).toEqual([
      'case 1',
      'case 2',
      'case 3',
      'case 4',
      'case 5',
      'case 6',
      'case 7',
      'case 8',
    ]);
    expect(results.slice(0, 5).map((result) => result.error)).toEqual(
      Array(5).fill('completed without calling a required MCP tool')
    );
    for (const result of results.slice(8))
      expect(result.error).toMatch(
        /^Not submitted because the last 3 Fake cases failed in a row \(latest: no session\)/
      );
  });

  it('counts a failed case toward the stop unless its session says it completed', async () => {
    for (const completed of [undefined, false]) {
      const client = fakeClient({
        async runCase(_session, _request, index) {
          client.events.push(`case ${index + 1}`);
          return {
            result: { finalText: '', events: [], error: 'failed' },
            continuation: 'continue',
            ...(completed === undefined ? {} : { completed }),
          };
        },
      });
      const results = await runDesktopBatch(client, requests(4));
      expect(client.events.filter((event) => event.startsWith('case'))).toEqual(
        ['case 1', 'case 2', 'case 3']
      );
      expect(results[3]!.error).toMatch(/^Not submitted because the last 3/);
    }
  });

  it('stops submitting after three failed cases in a row', async () => {
    const client = fakeClient({
      async runCase(_session, request, index) {
        client.events.push(`case ${index + 1}`);
        // Case 2 passes, so the run of failures starts again at case 3.
        return index === 1
          ? ok(request.caseId)
          : {
              result: {
                finalText: '',
                events: [],
                error: `no session for ${SECRET}`,
              },
              continuation: 'reset',
            };
      },
    });
    const results = await runDesktopBatch(client, requests(7));
    expect(client.events).toEqual([
      'prepare',
      'case 1',
      'reset before 2',
      'case 2',
      'case 3',
      'reset before 4',
      'case 4',
      'reset before 5',
      'case 5',
      'dispose session',
    ]);
    for (const result of results.slice(5)) {
      expect(result.error).toMatch(
        /^Not submitted because the last 3 Fake cases failed in a row \(latest: no session for \[REDACTED\]\)/
      );
      expect(result.telemetry?.caseExecution).toEqual({
        status: 'not-submitted',
        continuation: 'blocked',
      });
    }
  });

  it('reports a stop result and the cases it blocked, but never acquires or submits them', async () => {
    const client = fakeClient({
      async runCase(_session, request) {
        client.events.push('case');
        return { ...ok(request.caseId), continuation: 'stop' };
      },
    });
    const report = vi.fn(async () => {});
    const acquire = vi.fn(async () => {});
    const results = await runDesktopBatch(client, requests(3), report, acquire);
    expect(results[0]!.finalText).toBe('case-1');
    for (const result of results.slice(1)) {
      expect(result.diagnostics?.failureKind).toBe('not-submitted');
      expect(result.error).toContain('session stopped');
    }
    expect(client.events).toEqual(['prepare', 'case', 'dispose session']);
    expect(report).toHaveBeenCalledTimes(3);
    expect(acquire).toHaveBeenCalledOnce();
  });

  it('keeps the cases that ran when a later case throws', async () => {
    const client = fakeClient({
      async runCase(_session, request, index) {
        client.events.push(`case ${index + 1}`);
        if (index === 1) throw new Error(`collector crashed with ${SECRET}`);
        return ok(request.caseId);
      },
    });
    const results = await runDesktopBatch(client, requests(3));
    expect(client.events).toEqual([
      'prepare',
      'case 1',
      'case 2',
      'dispose session',
    ]);
    expect(results[0]?.finalText).toBe('case-1');
    // The case that threw may have been submitted; its outcome is unknown.
    expect(results[1]?.error).toBe(
      'The Fake case failed: collector crashed with [REDACTED]'
    );
    expect(results[1]?.diagnostics).toEqual({ failureKind: 'process' });
    expect(results[2]?.error).toBe(
      'Not submitted because the Fake batch stopped: collector crashed with [REDACTED]'
    );
    // The client never ran it: infrastructure, not a grade.
    expect(results[2]?.diagnostics).toEqual({ failureKind: 'not-submitted' });
    expect(await exists(leasePath())).toBe(false);
  });

  it('reports the cases after one that threw as not sent before it diagnoses', async () => {
    const client = fakeClient({
      async runCase(_session, request, index) {
        client.events.push(`case ${index + 1}`);
        if (index === 1) throw new Error('collector crashed');
        return ok(request.caseId);
      },
      async diagnose() {
        client.events.push('diagnose');
      },
    });
    const results = await runDesktopBatch(
      client,
      requests(4),
      async (index, result) => {
        client.events.push(`report ${index}`);
        // An early report that fails still leaves the trial in the results.
        if (index === 3) throw new Error('disk full');
        expect(result.diagnostics).toEqual(
          index === 0 ? undefined : { failureKind: 'not-submitted' }
        );
      }
    );
    expect(client.events).toEqual([
      'prepare',
      'case 1',
      'report 0',
      'case 2',
      'report 2',
      'report 3',
      'diagnose',
      'dispose session',
    ]);
    expect(results.map((result) => result.diagnostics?.failureKind)).toEqual([
      undefined,
      'process',
      'not-submitted',
      'not-submitted',
    ]);
  });

  it('reports each case that ran as it finishes, redacted', async () => {
    const reported: Array<[number, ClientRunResult]> = [];
    const client = fakeClient({
      async runCase(_session, request, index) {
        client.events.push(`case ${index + 1}`);
        return index === 0
          ? {
              result: {
                finalText: '',
                events: [],
                error: `failed with ${SECRET}`,
              },
              continuation: 'continue',
            }
          : ok(request.caseId);
      },
    });
    const results = await runDesktopBatch(
      client,
      requests(2),
      async (index, result) => {
        client.events.push(`report ${index + 1}`);
        reported.push([index, result]);
      }
    );
    // Each case is reported before the next one runs.
    expect(client.events).toEqual([
      'prepare',
      'case 1',
      'report 1',
      'case 2',
      'report 2',
      'dispose session',
    ]);
    expect(reported[0]?.[1].error).toBe('failed with [REDACTED]');
    expect(reported[1]?.[1]).toEqual({ finalText: 'case-2', events: [] });
    // The returned results stay the batch's to finish.
    expect(results[1]?.telemetry?.batchCase).toBeDefined();
  });

  it('waits for room before each case it runs, after any reset', async () => {
    const client = fakeClient({
      async runCase(_session, request, index) {
        client.events.push(`case ${index + 1}`);
        return ok(request.caseId);
      },
    });
    await runDesktopBatch(client, requests(2), undefined, async (index) => {
      client.events.push(`acquire ${index + 1}`);
    });
    expect(client.events.filter((event) => !event.startsWith('reset'))).toEqual(
      [
        'prepare',
        'acquire 1',
        'case 1',
        'acquire 2',
        'case 2',
        'dispose session',
      ]
    );
  });

  it('reports the cases that ran, and the ones it blocked as not sent', async () => {
    const reported: number[] = [];
    await runDesktopBatch(
      fakeClient({
        reset: undefined,
        async runCase() {
          return {
            result: { finalText: '', events: [] },
            continuation: 'reset',
          };
        },
      }),
      requests(3),
      async (index) => {
        reported.push(index);
      }
    );
    // No reset: the first case's `reset` blocks the other two.
    expect(reported).toEqual([0, 1, 2]);
  });

  it('stops submitting when a platform has no reset', async () => {
    const results = await runDesktopBatch(
      fakeClient({
        reset: undefined,
        async runCase() {
          return {
            result: { finalText: '', events: [] },
            continuation: 'reset',
          };
        },
      }),
      requests(2)
    );
    expect(results[1]?.error).toContain(
      'this Fake platform cannot reset between cases'
    );
  });

  it('refuses to attribute one native session to two cases', async () => {
    const claims: boolean[] = [];
    await runDesktopBatch(
      fakeClient({
        async runCase(_session, request, _index, ledger) {
          claims.push(ledger.claim('native-1'));
          return ok(request.caseId);
        },
      }),
      requests(2)
    );
    expect(claims).toEqual([true, false]);
  });

  it('redacts every case error', async () => {
    const results = await runDesktopBatch(
      fakeClient({
        async runCase() {
          return {
            result: {
              finalText: '',
              events: [],
              error: `failed with ${SECRET}`,
            },
            continuation: 'continue',
          };
        },
      }),
      requests(1)
    );
    expect(results[0]?.error).not.toContain(SECRET);
  });

  it('returns every result redacted, not only its error', async () => {
    const results = await runDesktopBatch(
      fakeClient({
        async runCase() {
          return {
            result: {
              finalText: `the key is ${SECRET}`,
              events: [
                {
                  kind: 'tool_call',
                  source: 'mcp',
                  name: 'search',
                  output: SECRET,
                },
              ],
              telemetry: { content: { answer: SECRET } },
            },
            continuation: 'continue',
          };
        },
        batchTelemetry: () => ({ session: SECRET }),
      }),
      requests(1)
    );
    expect(JSON.stringify(results)).not.toContain(SECRET);
    expect(results[0]?.finalText).toBe('the key is [REDACTED]');
    expect(results[0]?.telemetry?.batchCase).toMatchObject({ index: 0 });
  });

  it('disposes and releases the lease when prepare fails, and throws redacted', async () => {
    const client = fakeClient({
      async prepare() {
        client.events.push('prepare');
        throw new Error(`app would not start (${SECRET})`);
      },
    });
    const failure = await runDesktopBatch(client, requests(2)).catch(
      (error: unknown) => error
    );
    expect(String(failure)).toContain('app would not start');
    expect(String(failure)).not.toContain(SECRET);
    expect(client.events).toEqual(['prepare', 'dispose none']);
    expect(await exists(leasePath())).toBe(false);
  });

  it('surfaces a secret-free error as is, keeping its class and fields', async () => {
    class SetupError extends Error {
      readonly code = 'app_missing';
    }
    const setup = new SetupError('no app');
    const failure = await runDesktopBatch(
      fakeClient({
        async prepare() {
          throw setup;
        },
      }),
      requests(1)
    ).catch((error: unknown) => error);
    expect(failure).toBe(setup);
    expect((failure as SetupError).code).toBe('app_missing');
  });

  describe("MST's readiness check after prepare", () => {
    async function server(tools: number) {
      const log = path.join(leaseDirectory, `probes-${tools}.log`);
      const config = {
        ...readyStdioServer({
          READINESS_LOG: log,
          READINESS_TOOLS: String(tools),
        }),
        label: 'docs',
      };
      const probes = async () =>
        (await fs.readFile(log, 'utf8').catch(() => ''))
          .split('\n')
          .filter((line) => line === 'initialize').length;
      return { config, probes };
    }

    it('checks the servers once, after prepare and before the first case', async () => {
      const docs = await server(1);
      const client = fakeClient({
        readiness(session) {
          client.events.push(`check after ${session.id}`);
          return {
            servers: [docs.config],
            env: { MST_MCP_READINESS_RETRY_S: '' },
          };
        },
        async runCase(_session, request, index) {
          client.events.push(`case ${index + 1} after ${await docs.probes()}`);
          return ok(request.caseId);
        },
      });
      const results = await runDesktopBatch(client, requests(2));
      expect(results.map((r) => r.finalText)).toEqual(['case-1', 'case-2']);
      expect(client.events).toEqual([
        'prepare',
        'check after session',
        'case 1 after 1',
        'case 2 after 1',
        'dispose session',
      ]);
    });

    it('sends no case when a server is not ready, and still disposes', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const docs = await server(0);
      const client = fakeClient({
        readiness: () => ({
          servers: [docs.config],
          env: { MST_MCP_READINESS_RETRY_S: '' },
        }),
      });
      const results = await runDesktopBatch(client, requests(2));
      const reason =
        'MCP server not ready, so no trial was sent: docs listed no tools. Checked 1 time.';
      expect(results).toHaveLength(2);
      for (const result of results)
        expect(result).toMatchObject({
          error: reason,
          ending: {
            kind: 'infrastructure',
            broke: 'setup',
            retryable: true,
            reason,
          },
          telemetry: { batchCase: { count: 2 } },
        });
      expect(client.events).toEqual(['prepare', 'dispose session']);
      expect(await docs.probes()).toBe(1);
      expect(await exists(leasePath())).toBe(false);
    });
  });

  it('keeps results and the lease when cleanup fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const results: ClientRunResult[] = await runDesktopBatch(
      fakeClient({
        async dispose() {
          throw new Error('restore failed');
        },
      }),
      requests(1)
    );
    expect(results[0]?.error).toBe(
      'Fake batch cleanup failed; desktop lock retained for inspection: restore failed'
    );
    expect(results[0]?.telemetry?.batchFailure).toMatchObject({
      kind: 'cleanup_failed',
    });
    // The desktop failed, not the client.
    expect(results[0]?.diagnostics).toEqual({ failureKind: 'cleanup' });
    expect(console.warn).toHaveBeenCalledWith(
      '[mst] Fake batch cleanup failed; desktop lock retained for inspection: restore failed'
    );
    expect(await exists(leasePath())).toBe(true);
  });

  it('makes a trial the client typed an infrastructure failure when cleanup fails, and keeps one the client already had', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deadline = {
      kind: 'infrastructure' as const,
      broke: 'deadline' as const,
      retryable: true,
      reason: 'The desktop never answered.',
    };
    const results: ClientRunResult[] = await runDesktopBatch(
      fakeClient({
        async runCase(_session, request) {
          return request.caseId === 'case-1'
            ? {
                result: {
                  finalText: 'a correct answer',
                  events: [],
                  ending: { kind: 'trial' },
                },
                continuation: 'continue',
              }
            : {
                result: {
                  finalText: '',
                  events: [],
                  error: 'timed out',
                  ending: deadline,
                },
                continuation: 'continue',
              };
        },
        async dispose() {
          throw new Error('restore failed');
        },
      }),
      requests(2)
    );
    // The answer is kept, but the desktop's state is unknown: no case
    // counts it, and a resume collects it again.
    expect(results[0]).toMatchObject({
      finalText: 'a correct answer',
      diagnostics: { failureKind: 'cleanup' },
      ending: {
        kind: 'infrastructure',
        broke: 'client-app',
        retryable: true,
        reason: expect.stringContaining('restore failed'),
      },
    });
    expect(results[1]?.ending).toEqual(deadline);
  });

  it('keeps a trial that proved its own evidence when a later case breaks cleanup', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const results: ClientRunResult[] = await runDesktopBatch(
      fakeClient({
        async runCase(_session, request) {
          return {
            result: {
              finalText: `answer to ${request.caseId}`,
              events: [],
              ending: { kind: 'trial' },
            },
            continuation: 'continue',
            // Only the first proved its task finished and its settings held.
            ...(request.caseId === 'case-1' ? { verified: true } : {}),
          };
        },
        async dispose() {
          throw new Error('restore failed');
        },
      }),
      requests(2)
    );
    expect(results[0]).toMatchObject({
      finalText: 'answer to case-1',
      ending: { kind: 'trial' },
      telemetry: { batchFailure: { kind: 'cleanup_failed' } },
    });
    expect(results[0]?.error).toBeUndefined();
    // An unverified trial still does not count: the desktop's state is unknown.
    expect(results[1]).toMatchObject({
      ending: { kind: 'infrastructure', broke: 'client-app' },
    });
  });

  it('reports both an execution failure and a cleanup failure', async () => {
    const failure = await runDesktopBatch(
      fakeClient({
        async runCase() {
          throw new Error('driver crashed');
        },
        async dispose() {
          throw new Error('restore failed');
        },
      }),
      requests(1)
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors.map(String)).toEqual([
      'Error: driver crashed',
      expect.stringContaining('restore failed'),
    ]);
  });

  it('adds client lifecycle telemetry to every result', async () => {
    const results = await runDesktopBatch(
      fakeClient({ batchTelemetry: () => ({ setupMs: 12 }) }),
      requests(2)
    );
    expect(results.map((result) => result.telemetry?.batchLifecycle)).toEqual([
      { setupMs: 12 },
      { setupMs: 12 },
    ]);
  });
});

describe('openDesktopSession', () => {
  const trial = (caseId = 'one'): ClientSessionTrial => ({
    caseId,
    trial: 0,
    input: { prompt: `Answer ${caseId}` },
  });

  it('leases before setup, runs, diagnoses, resets and closes once', async () => {
    const client = fakeClient({
      async prepare() {
        expect(await exists(leasePath())).toBe(true);
        client.events.push('prepare');
        return { id: 'session' };
      },
      async diagnose(_state, dir) {
        client.events.push('diagnose');
        await fs.writeFile(path.join(dir, 'screen.txt'), 'failure evidence');
      },
      batchTelemetry: () => ({ cleanup: client.events.at(-1), secret: SECRET }),
    });
    const session = await openDesktopSession(client);
    expect(await session.run(trial())).toEqual({
      result: { finalText: 'one', events: [] },
      continuation: 'continue',
    });
    const diagnosis = await session.diagnose!();
    expect(diagnosis).toMatchObject({ include: ['**'], temporary: true });
    expect(
      await fs.readFile(path.join(diagnosis!.dir, 'screen.txt'), 'utf8')
    ).toBe('failure evidence');
    await fs.rm(diagnosis!.dir, { recursive: true });
    await session.reset();
    await session.run(trial('two'));
    await session.close();
    await session.close();
    expect(client.events).toEqual([
      'prepare',
      'case 1',
      'diagnose',
      'reset before 2',
      'case 2',
      'dispose session',
    ]);
    expect(session.lifecycle).toEqual({
      cleanup: 'dispose session',
      secret: '[REDACTED]',
    });
    expect(await exists(leasePath())).toBe(false);
    await expect(session.run(trial())).rejects.toThrow('session is closed');
    await expect(session.reset()).rejects.toThrow('session is closed');
    await expect(session.diagnose!()).rejects.toThrow('session is closed');
  });

  it("gives the adapter's display, when it has one, for a recording", async () => {
    const shown = await openDesktopSession(
      fakeClient({ display: (state) => `:${state.id.length}` })
    );
    expect(shown.display).toBe(':7');
    await shown.close();
    const none = await openDesktopSession(
      fakeClient({ display: () => undefined })
    );
    expect(none).not.toHaveProperty('display');
    await none.close();
  });

  it('requires an explicit reset without resubmitting the failed trial', async () => {
    const runCase = vi.fn(
      async (): Promise<DesktopCaseOutcome> => ({
        result: {
          finalText: SECRET,
          events: [],
          error: `failed with ${SECRET}`,
        },
        continuation: 'reset',
      })
    );
    const session = await openDesktopSession(fakeClient({ runCase }));
    try {
      const outcome = await session.run(trial());
      expect(outcome.continuation).toBe('reset');
      expect(JSON.stringify(outcome)).not.toContain(SECRET);
      await expect(session.run(trial('two'))).rejects.toThrow('requires reset');
      expect(runCase).toHaveBeenCalledTimes(1);
      await session.reset();
      await session.run(trial('two'));
      expect(runCase).toHaveBeenCalledTimes(2);
    } finally {
      await session.close();
    }
  });

  it('cannot submit or reset after a stop continuation', async () => {
    const runCase = vi.fn(
      async (): Promise<DesktopCaseOutcome> => ({
        result: { finalText: 'partial', events: [], error: 'app stopped' },
        continuation: 'stop',
      })
    );
    const session = await openDesktopSession(fakeClient({ runCase }));
    try {
      expect((await session.run(trial())).continuation).toBe('stop');
      await expect(session.run(trial('two'))).rejects.toThrow('has stopped');
      await expect(session.reset()).rejects.toThrow('has stopped');
      expect(runCase).toHaveBeenCalledTimes(1);
    } finally {
      await session.close();
    }
  });

  it('cannot submit or reset after a thrown run', async () => {
    const runCase = vi.fn(async (): Promise<DesktopCaseOutcome> => {
      throw new Error(`automation failed with ${SECRET}`);
    });
    const session = await openDesktopSession(fakeClient({ runCase }));
    try {
      await expect(session.run(trial())).rejects.toThrow(
        'automation failed with [REDACTED]'
      );
      await expect(session.run(trial('two'))).rejects.toThrow('has stopped');
      await expect(session.reset()).rejects.toThrow('has stopped');
      expect(runCase).toHaveBeenCalledTimes(1);
    } finally {
      await session.close();
    }
  });

  it.each(['', ' \t\n'])(
    'rejects a blank prompt %j before submission',
    async (prompt) => {
      const client = fakeClient();
      const session = await openDesktopSession(client);
      try {
        await expect(
          session.run({ ...trial(), input: { prompt } })
        ).rejects.toThrow('requires a non-empty input');
        expect(client.events).toEqual(['prepare']);
        await session.run(trial());
        expect(client.events).toEqual(['prepare', 'case 1']);
      } finally {
        await session.close();
      }
    }
  );

  it('rejects settings on a trial instead of silently ignoring them', async () => {
    const client = fakeClient();
    const session = await openDesktopSession(client);
    try {
      await expect(
        session.run({
          ...trial(),
          config: { type: 'other' },
        } as ClientSessionTrial)
      ).rejects.toThrow('settings are fixed at open');
      await expect(
        session.run({
          ...trial(),
          input: { prompt: 'query', servers: [] },
        } as ClientSessionTrial)
      ).rejects.toThrow('settings are fixed at open');
      expect(client.events).toEqual(['prepare']);
    } finally {
      await session.close();
    }
  });

  it('cleans up failed prepare and preserves both failures with a retained lease', async () => {
    const client = fakeClient({
      async prepare() {
        throw new Error(`prepare ${SECRET}`);
      },
      async dispose(state) {
        expect(state).toBeUndefined();
        throw new Error(`dispose ${SECRET}`);
      },
    });
    const error: unknown = await openDesktopSession(client).catch(
      (error: unknown) => error
    );
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors.map(String)).toEqual([
      'Error: prepare [REDACTED]',
      'Error: Fake batch cleanup failed; desktop lock retained for inspection: dispose [REDACTED]',
    ]);
    expect(await exists(leasePath())).toBe(true);
  });

  it('retains the lease after failed close and does not dispose twice', async () => {
    const dispose = vi.fn(async () => {
      throw new Error(`cleanup ${SECRET}`);
    });
    const session = await openDesktopSession(fakeClient({ dispose }));
    await session.run(trial());
    await expect(session.close()).rejects.toThrow('cleanup [REDACTED]');
    await expect(session.close()).rejects.toThrow('cleanup [REDACTED]');
    expect(dispose).toHaveBeenCalledOnce();
    expect(await exists(leasePath())).toBe(true);
  });
});

describe('requireIdenticalClientSettings', () => {
  it('accepts identical settings and names the client otherwise', () => {
    expect(() =>
      requireIdenticalClientSettings('Fake', [{ a: 1 }, { a: 1 }])
    ).not.toThrow();
    expect(() =>
      requireIdenticalClientSettings('Fake', [{ a: 1 }, { a: 2 }])
    ).toThrow('Fake batch requires identical client settings for all cases.');
  });

  it('ignores key order, as the batches are grouped', () => {
    expect(() =>
      requireIdenticalClientSettings('Fake', [
        { model: 'm', env: { A: '1', B: '2' } },
        { env: { B: '2', A: '1' }, model: 'm' },
      ])
    ).not.toThrow();
  });
});
