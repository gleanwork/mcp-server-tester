import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ffmpegArguments,
  startScreenRecording,
  type RecordingInfo,
} from './screenRecording.js';
import { RECORDING_FILE, RECORDING_INFO } from './allArtifacts.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

interface FakeFfmpeg {
  command: string[];
  /** Once the fake has started: where it records, and on which display. */
  started(): Promise<{ dir: string; display: string }>;
}

/**
 * A stand-in for `ffmpeg`, run by Node: its last argument is the video file,
 * and the one after `-fs` the most bytes it may write. It says where it
 * records, and on which display, in a file of its own directory.
 */
async function fakeFfmpeg(body: string): Promise<FakeFfmpeg> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-fake-ffmpeg-'));
  dirs.push(dir);
  const script = path.join(dir, 'ffmpeg.mjs');
  const marker = path.join(dir, 'started.json');
  await fs.writeFile(
    script,
    [
      "import fs from 'node:fs';",
      'const args = process.argv.slice(2);',
      'const file = args.at(-1);',
      "const maxBytes = Number(args[args.indexOf('-fs') + 1]);",
      `fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ file, display: process.env.DISPLAY }));`,
      body,
    ].join('\n')
  );
  return {
    command: [process.execPath, script],
    async started() {
      for (let i = 0; i < 400; i++) {
        const text = await fs.readFile(marker, 'utf8').catch(() => '');
        if (text) {
          const { file, display } = JSON.parse(text) as {
            file: string;
            display: string;
          };
          return { dir: path.dirname(file), display };
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('the fake ffmpeg never started');
    },
  };
}

/** Records until SIGINT, then finishes the file and exits as ffmpeg does. */
const RECORDS = `
fs.writeFileSync(file, 'frames');
process.on('SIGINT', () => { fs.appendFileSync(file, '-end'); process.exit(255); });
setInterval(() => {}, 1000);
`;

async function info(dir: string | undefined): Promise<RecordingInfo> {
  expect(dir).toBeDefined();
  dirs.push(dir!);
  return JSON.parse(
    await fs.readFile(path.join(dir!, RECORDING_INFO), 'utf8')
  ) as RecordingInfo;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

describe('ffmpegArguments', () => {
  it('records the display, up to the byte limit, into a fragmented MP4', () => {
    const args = ffmpegArguments(':99', '/tmp/screen.mp4', 1024);
    expect(args[args.indexOf('-f') + 1]).toBe('x11grab');
    expect(args[args.indexOf('-i') + 1]).toBe(':99');
    expect(args[args.indexOf('-fs') + 1]).toBe('1024');
    expect(args[args.indexOf('-movflags') + 1]).toContain('frag_keyframe');
    expect(args.at(-1)).toBe('/tmp/screen.mp4');
  });
});

describe('startScreenRecording', () => {
  it('keeps the video and its segments when stopped', async () => {
    const fake = await fakeFfmpeg(RECORDS);
    const recording = await startScreenRecording({
      display: ':42',
      ffmpeg: fake.command,
    });
    const { dir, display } = await fake.started();
    expect(display).toBe(':42');
    recording.mark('retry');
    recording.mark('walkthrough');
    recording.walkedThrough({ files: 1, pages: 4 });
    const stopped = await recording.stop();
    expect(stopped).toBe(dir);
    // Stopping again changes nothing.
    expect(await recording.stop()).toBe(dir);
    const record = await info(stopped);
    expect(record).toMatchObject({
      status: 'recorded',
      file: RECORDING_FILE,
      framesPerSecond: 5,
      bytes: 'frames-end'.length,
    });
    expect(record.reason).toBeUndefined();
    expect(typeof record.durationMs).toBe('number');
    expect(record.segments?.map((segment) => segment.name)).toEqual([
      'turn',
      'retry',
      'walkthrough',
    ]);
    expect(record.walkthrough).toEqual({ files: 1, pages: 4 });
    expect(await fs.readFile(path.join(dir, RECORDING_FILE), 'utf8')).toBe(
      'frames-end'
    );
  });

  it('says a recording that reached its limit is cut short', async () => {
    const fake = await fakeFfmpeg(
      "fs.writeFileSync(file, 'x'.repeat(maxBytes)); process.exit(0);"
    );
    const recording = await startScreenRecording({
      display: ':99',
      maxBytes: 8,
      ffmpeg: fake.command,
    });
    await fake.started();
    // The fake exits on its own.
    await settle();
    expect(await info(await recording.stop())).toMatchObject({
      status: 'truncated',
      reason: 'the recording reached its limit of 8 bytes',
      bytes: 8,
    });
  });

  it("keeps what ffmpeg wrote before it failed, with ffmpeg's error", async () => {
    const fake = await fakeFfmpeg(
      "fs.writeFileSync(file, 'some'); process.stderr.write('lost the display'); process.exit(1);"
    );
    const recording = await startScreenRecording({
      display: ':99',
      ffmpeg: fake.command,
    });
    await fake.started();
    await settle();
    expect(await info(await recording.stop())).toMatchObject({
      status: 'truncated',
      reason: 'ffmpeg stopped (exit 1): lost the display',
    });
  });

  it("is unavailable when ffmpeg can't record the display", async () => {
    const fake = await fakeFfmpeg(
      "process.stderr.write('Cannot open display :99'); process.exit(1);"
    );
    const recording = await startScreenRecording({
      display: ':99',
      ffmpeg: fake.command,
    });
    await fake.started();
    await settle();
    expect(await info(await recording.stop())).toEqual({
      status: 'unavailable',
      reason: 'ffmpeg stopped (exit 1): Cannot open display :99',
    });
  });

  it('is unavailable when ffmpeg wrote nothing by the time it stopped', async () => {
    const fake = await fakeFfmpeg(
      "process.on('SIGINT', () => process.exit(255)); setInterval(() => {}, 1000);"
    );
    const recording = await startScreenRecording({
      display: ':99',
      ffmpeg: fake.command,
    });
    await fake.started();
    expect(await info(await recording.stop())).toEqual({
      status: 'unavailable',
      reason: 'ffmpeg wrote no video',
    });
  });

  it("is unavailable when ffmpeg isn't installed", async () => {
    const recording = await startScreenRecording({
      display: ':99',
      ffmpeg: [path.join(os.tmpdir(), 'mst-no-such-ffmpeg', 'ffmpeg')],
    });
    const record = await info(await recording.stop());
    expect(record.status).toBe('unavailable');
    expect(record.reason).toMatch(/^ffmpeg didn't start: .*ENOENT/);
  });

  it("is unavailable when ffmpeg can't even be started", async () => {
    // An empty command: spawn throws before any process starts.
    const recording = await startScreenRecording({
      display: ':99',
      ffmpeg: [''],
    });
    const record = await info(await recording.stop());
    expect(record.status).toBe('unavailable');
    expect(record.reason).toMatch(/^ffmpeg didn't start: /);
  });

  it('is unavailable when the session gives no display', async () => {
    const recording = await startScreenRecording({ display: undefined });
    recording.mark('retry');
    // Nothing recorded, so nothing shown.
    recording.walkedThrough({ files: 1, pages: 1 });
    expect(await info(await recording.stop())).toEqual({
      status: 'unavailable',
      reason: "the client's session runs on no screen MST can record",
    });
  });

  it("kills an ffmpeg that doesn't stop when asked", async () => {
    const fake = await fakeFfmpeg(
      "fs.writeFileSync(file, 'frames'); process.on('SIGINT', () => {}); setInterval(() => {}, 1000);"
    );
    const recording = await startScreenRecording({
      display: ':99',
      stopGraceMs: 100,
      ffmpeg: fake.command,
    });
    await fake.started();
    expect(await info(await recording.stop())).toMatchObject({
      status: 'recorded',
      bytes: 'frames'.length,
    });
  });

  it('runs MST_FFMPEG when set', async () => {
    const before = process.env.MST_FFMPEG;
    process.env.MST_FFMPEG = path.join(os.tmpdir(), 'mst-no-such-ffmpeg-env');
    try {
      const recording = await startScreenRecording({ display: ':99' });
      expect((await info(await recording.stop())).reason).toContain(
        'mst-no-such-ffmpeg-env'
      );
    } finally {
      if (before === undefined) delete process.env.MST_FFMPEG;
      else process.env.MST_FFMPEG = before;
    }
  });

  it("records nothing when it can't make its directory", async () => {
    const before = process.env.TMPDIR;
    process.env.TMPDIR = path.join(os.tmpdir(), 'mst-no-such-tmp', 'deeper');
    try {
      const recording = await startScreenRecording({ display: ':99' });
      recording.mark('retry');
      expect(await recording.stop()).toBeUndefined();
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
  });
});
