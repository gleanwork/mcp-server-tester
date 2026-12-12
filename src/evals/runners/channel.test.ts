import { describe, expect, it, vi } from 'vitest';
import packageJson from '../../../package.json' with { type: 'json' };
import type {
  ShardEvents,
  ShardProgress,
  ShardSpec,
  WorkerChannel,
} from '../evalFrameworkTypes.js';
import { runShardOverChannel } from './channel.js';

/**
 * A channel whose worker prints what the test sends and exits when the test
 * says, and whose copies end when the test ends them.
 */
function controlledChannel() {
  const pending: string[] = [];
  let wake: (() => void) | undefined;
  let exited = false;
  let exit!: (code: number) => void;
  const exitCode = new Promise<number>((resolve) => (exit = resolve));
  const copies: Array<{ resolve(): void; reject(error: Error): void }> = [];
  const state = { stdinClosed: false };
  const channel: WorkerChannel = {
    exec(_argv, { stdin, signal }) {
      void (async () => {
        for await (const _line of stdin) {
          // The coordinator's messages aren't read here.
        }
        state.stdinClosed = true;
      })();
      signal.addEventListener('abort', () => end(137), { once: true });
      return {
        stdout: (async function* () {
          for (;;) {
            while (pending.length) yield pending.shift()!;
            if (exited) return;
            await new Promise<void>((resolve) => (wake = resolve));
          }
        })(),
        stderr: (async function* () {})(),
        exit: exitCode,
      };
    },
    async put() {},
    get: () =>
      new Promise<void>((resolve, reject) => copies.push({ resolve, reject })),
  };
  function end(code = 0) {
    exited = true;
    wake?.();
    exit(code);
  }
  return {
    channel,
    copies,
    state,
    end,
    send(message: object) {
      pending.push(`${JSON.stringify(message)}\n`);
      wake?.();
    },
  };
}

const spec: ShardSpec = {
  runId: 'run-1',
  index: 0,
  count: 1,
  work: 'collect',
  bundleDir: '/nowhere',
  resultsDir: '/nowhere',
};
const hello = {
  type: 'hello',
  protocol: 'mst.shard/v1',
  mst: packageJson.version,
  client: { name: 'cowork' },
};
const trial = (caseId: string) => ({
  type: 'trial',
  key: { variant: 'v', caseId, trial: 0 },
  status: 'collected',
  path: `${caseId}.json`,
});
const heartbeat = () => ({ type: 'heartbeat', at: new Date().toISOString() });
const done = {
  type: 'done',
  collected: 1,
  infra: 0,
  cancelled: false,
  cleanup: 'ok',
};

function run(
  box: ReturnType<typeof controlledChannel>,
  options: { silenceMs?: number; progress?: ShardEvents['progress'] } = {}
) {
  const progress: string[] = [];
  const outcome = runShardOverChannel(
    box.channel,
    spec,
    {
      progress(event: ShardProgress) {
        progress.push(
          event.type === 'trial' ? `trial ${event.key.caseId}` : event.type
        );
        options.progress?.(event);
      },
      async requestTokens() {
        return { byServer: {} };
      },
    },
    new AbortController().signal,
    { cancelGraceMs: 10_000, heartbeatMs: 10_000, silenceMs: options.silenceMs }
  );
  return { outcome, progress };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('copying a shard back as its results come', () => {
  it('copies once more, not once each, for the results that come during a copy', async () => {
    const box = controlledChannel();
    const { outcome, progress } = run(box);
    box.send(hello);
    box.send(trial('a'));
    await vi.waitFor(() => expect(box.copies).toHaveLength(1));
    for (const caseId of ['b', 'c', 'd', 'e']) box.send(trial(caseId));
    await settle();
    expect(box.copies).toHaveLength(1);
    box.copies[0]!.resolve();
    await vi.waitFor(() => expect(box.copies).toHaveLength(2));
    box.copies[1]!.resolve();
    await settle();
    expect(box.copies).toHaveLength(2);
    expect(progress).toEqual([
      'hello',
      'trial a',
      'trial b',
      'trial c',
      'trial d',
      'trial e',
    ]);
    box.send(done);
    box.end();
    // The final copy.
    await vi.waitFor(() => expect(box.copies).toHaveLength(3));
    box.copies[2]!.resolve();
    expect(await outcome).toMatchObject({ ok: true, collected: 1 });
  });

  it("keeps hearing the worker while a copy takes longer than the silence check's limit", async () => {
    const box = controlledChannel();
    const { outcome } = run(box, { silenceMs: 200 });
    box.send(hello);
    box.send(trial('a'));
    await vi.waitFor(() => expect(box.copies).toHaveLength(1), {
      interval: 5,
    });
    // The copy takes 500 ms; the worker speaks every 50.
    for (let beat = 0; beat < 10; beat++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      box.send(heartbeat());
    }
    box.copies[0]!.resolve();
    box.send(done);
    box.end();
    await vi.waitFor(() => expect(box.copies).toHaveLength(2));
    box.copies[1]!.resolve();
    const result = await outcome;
    expect(result.reason).toBeUndefined();
    expect(result.ok).toBe(true);
  });

  it('reports a result only after a copy that started after it, without holding up the messages after it', async () => {
    const box = controlledChannel();
    const { outcome, progress } = run(box);
    box.send(hello);
    box.send(trial('a'));
    await vi.waitFor(() => expect(box.copies).toHaveLength(1));
    box.send(trial('b'));
    box.send(heartbeat());
    // The heartbeat is heard while a's copy runs; neither result is reported.
    await vi.waitFor(() => expect(progress).toEqual(['hello', 'heartbeat']));
    box.copies[0]!.resolve();
    // a's copy began before b came: b waits for the next copy.
    await vi.waitFor(() =>
      expect(progress).toEqual(['hello', 'heartbeat', 'trial a'])
    );
    await vi.waitFor(() => expect(box.copies).toHaveLength(2));
    await settle();
    expect(progress).toEqual(['hello', 'heartbeat', 'trial a']);
    box.copies[1]!.resolve();
    await vi.waitFor(() =>
      expect(progress).toEqual(['hello', 'heartbeat', 'trial a', 'trial b'])
    );
    box.send(done);
    box.end();
    await vi.waitFor(() => expect(box.copies).toHaveLength(3));
    box.copies[2]!.resolve();
    expect((await outcome).ok).toBe(true);
  });

  it('makes the final copy after the copy in flight ends, and still makes it', async () => {
    const box = controlledChannel();
    let finished = false;
    const { outcome, progress } = run(box);
    void outcome.then(() => (finished = true));
    box.send(hello);
    box.send(trial('a'));
    await vi.waitFor(() => expect(box.copies).toHaveLength(1));
    box.send(done);
    // `done` is read during the copy: the worker's input closes.
    await vi.waitFor(() => expect(box.state.stdinClosed).toBe(true));
    box.end();
    await settle();
    expect(box.copies).toHaveLength(1);
    expect(finished).toBe(false);
    box.copies[0]!.resolve();
    await vi.waitFor(() => expect(box.copies).toHaveLength(2));
    expect(progress).toEqual(['hello', 'trial a']);
    expect(finished).toBe(false);
    box.copies[1]!.resolve();
    expect(await outcome).toMatchObject({ ok: true });
  });

  it('retries a copy that fails with the next one, and still reports its results', async () => {
    const box = controlledChannel();
    const { outcome, progress } = run(box);
    box.send(hello);
    box.send(trial('a'));
    await vi.waitFor(() => expect(box.copies).toHaveLength(1));
    box.send(trial('b'));
    box.send(trial('c'));
    await settle();
    box.copies[0]!.reject(new Error('the channel dropped'));
    // One retry covers both results that came during the failed copy.
    await vi.waitFor(() => expect(box.copies).toHaveLength(2));
    box.copies[1]!.resolve();
    await vi.waitFor(() =>
      expect(progress).toEqual(['hello', 'trial a', 'trial b', 'trial c'])
    );
    box.send(done);
    box.end();
    await vi.waitFor(() => expect(box.copies).toHaveLength(3));
    box.copies[2]!.resolve();
    expect((await outcome).ok).toBe(true);
  });

  it('fails the shard when reporting a result throws', async () => {
    const box = controlledChannel();
    const { outcome } = run(box, {
      progress(event) {
        if (event.type === 'trial') throw new Error('the report broke');
      },
    });
    box.send(hello);
    box.send(trial('a'));
    await vi.waitFor(() => expect(box.copies).toHaveLength(1));
    box.copies[0]!.resolve();
    // The failure ends the worker; the final copy still runs.
    await vi.waitFor(() => expect(box.copies).toHaveLength(2));
    box.copies[1]!.resolve();
    expect(await outcome).toMatchObject({
      ok: false,
      reason: 'the report broke',
    });
  });
});
