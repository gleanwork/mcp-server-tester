/**
 * A trial's screen recording (ADR 0023): `ffmpeg` records the X display a
 * client's session runs on into a temporary directory, as `screen.mp4`, and
 * `recording.json` says what it holds. Names no product: a session says
 * which display it uses (`ClientSession.display`).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RECORDING_FILE,
  RECORDING_INFO,
  RECORDING_LIMITS,
} from './allArtifacts.js';

/** Frames a second: enough to follow a desktop app, small for a still screen. */
const FRAMES_PER_SECOND = 5;
/** How long `ffmpeg` has to finish the file after it's asked to stop. */
const STOP_GRACE_MS = 10_000;
/** How much of `ffmpeg`'s error output a failure keeps. */
const MAX_REASON_CHARS = 400;

/** `recording.json`. A reader must not take `unavailable` for a blank screen. */
export interface RecordingInfo {
  status: 'recorded' | 'truncated' | 'unavailable';
  /** Why the recording is truncated or unavailable. */
  reason?: string;
  /** The video, in this directory; absent when unavailable. */
  file?: typeof RECORDING_FILE;
  framesPerSecond?: number;
  /** ISO 8601. */
  startedAt?: string;
  durationMs?: number;
  bytes?: number;
  /** Where each part of the trial starts, in ms from the recording's start. */
  segments?: Array<{ name: SegmentName; startMs: number }>;
  /**
   * What the walkthrough after the turn showed (`ClientSession.walkthrough`),
   * or why it showed nothing. Absent when the trial had none.
   */
  walkthrough?: { files: number; pages: number } | { reason: string };
}

/** A part of a recorded trial: its turn, a retry, the walkthrough after it. */
type SegmentName = 'turn' | 'retry' | 'walkthrough';

export interface ScreenRecording {
  /** Marks where a part of the trial starts, such as a retry. */
  mark(name: Exclude<SegmentName, 'turn'>): void;
  /** Records what the walkthrough showed, for `recording.json`. */
  walkedThrough(result: NonNullable<RecordingInfo['walkthrough']>): void;
  /**
   * Stops recording and writes `recording.json`. Resolves to the recording's
   * directory, made for this trial alone, or to nothing when MST couldn't
   * make one. Never rejects.
   */
  stop(): Promise<string | undefined>;
}

export interface ScreenRecordingOptions {
  /** The X display, such as `:99`; a session that gives none records nothing. */
  display: string | undefined;
  /** The `ffmpeg` command, with any arguments before MST's. */
  ffmpeg?: readonly string[];
  /** The most bytes the video may hold; at it, the recording stops. */
  maxBytes?: number;
  /** How long `ffmpeg` has to finish the file once asked to stop. */
  stopGraceMs?: number;
}

/** The `ffmpeg` command: `MST_FFMPEG`, else `ffmpeg` on `PATH`. */
function ffmpegCommand(env: NodeJS.ProcessEnv): readonly string[] {
  return [env.MST_FFMPEG || 'ffmpeg'];
}

/** `ffmpeg`'s arguments to record `display` into `file`, up to `maxBytes`. */
export function ffmpegArguments(
  display: string,
  file: string,
  maxBytes: number
): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-f',
    'x11grab',
    '-framerate',
    String(FRAMES_PER_SECOND),
    '-draw_mouse',
    '1',
    '-i',
    display,
    // H.264 needs even dimensions.
    '-vf',
    'scale=trunc(iw/2)*2:trunc(ih/2)*2',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '30',
    '-pix_fmt',
    'yuv420p',
    // A keyframe every 10 s: a cut-off file plays up to its last fragment.
    '-g',
    String(FRAMES_PER_SECOND * 10),
    '-movflags',
    '+frag_keyframe+empty_moov+default_base_moof',
    '-fs',
    String(maxBytes),
    '-y',
    file,
  ];
}

/** Starts recording `display`. Never rejects: a failure is an unavailable recording. */
export async function startScreenRecording(
  options: ScreenRecordingOptions
): Promise<ScreenRecording> {
  const dir = await mkdtemp(join(tmpdir(), 'mst-recording-')).catch(
    () => undefined
  );
  if (!dir)
    return { mark() {}, walkedThrough() {}, stop: async () => undefined };
  const write = async (info: RecordingInfo): Promise<string> => {
    await writeFile(
      join(dir, RECORDING_INFO),
      `${JSON.stringify(info, null, 2)}\n`,
      { mode: 0o600 }
    ).catch(() => {
      // The directory without its record still says nothing was kept.
    });
    return dir;
  };
  if (!options.display)
    return unavailable(
      write,
      "the client's session runs on no screen MST can record"
    );
  const maxBytes = options.maxBytes ?? RECORDING_LIMITS.fileBytes;
  const file = join(dir, RECORDING_FILE);
  const [command, ...prefix] = options.ffmpeg ?? ffmpegCommand(process.env);
  const started = Date.now();
  const segments: NonNullable<RecordingInfo['segments']> = [
    { name: 'turn', startMs: 0 },
  ];
  let stderr = '';
  let child: ChildProcess;
  try {
    child = spawn(
      command!,
      [...prefix, ...ffmpegArguments(options.display, file, maxBytes)],
      {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, DISPLAY: options.display },
      }
    );
  } catch (error) {
    return unavailable(write, `ffmpeg didn't start: ${message(error)}`);
  }
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString()}`.slice(-MAX_REASON_CHARS);
  });
  // `ffmpeg` exits on its own when it can't record or reaches `maxBytes`.
  const exited = new Promise<{ code: number | null; error?: Error }>(
    (resolve) => {
      child.once('error', (error) => resolve({ code: null, error }));
      child.once('exit', (code) => resolve({ code }));
    }
  );
  let early: { code: number | null; error?: Error } | undefined;
  void exited.then((exit) => {
    early ??= exit;
  });
  let stopping: Promise<string | undefined> | undefined;
  let walkthrough: RecordingInfo['walkthrough'];
  return {
    mark(name) {
      segments.push({ name, startMs: Date.now() - started });
    },
    walkedThrough(result) {
      walkthrough = result;
    },
    stop() {
      stopping ??= (async () => {
        const endedEarly = early;
        let exit = endedEarly;
        if (!exit) {
          // A child that never started has no pid, and signalling it would
          // signal MST's own process group: its `error` is on its way.
          const signal = (name: NodeJS.Signals) => {
            if (child.pid !== undefined) child.kill(name);
          };
          // `ffmpeg` finishes the file on SIGINT, and exits 255.
          signal('SIGINT');
          const timer = setTimeout(
            () => signal('SIGKILL'),
            options.stopGraceMs ?? STOP_GRACE_MS
          );
          exit = await exited;
          clearTimeout(timer);
        }
        const durationMs = Date.now() - started;
        const bytes = await stat(file).then(
          (stats) => stats.size,
          () => 0
        );
        // 0 at its limit, 255 or a signal when stopped: anything else failed.
        const failure = exit.error
          ? `ffmpeg didn't start: ${message(exit.error)}`
          : exit.code !== null && exit.code !== 0 && exit.code !== 255
            ? `ffmpeg stopped (exit ${exit.code})${stderr.trim() ? `: ${stderr.trim()}` : ''}`
            : undefined;
        if (bytes === 0)
          return write({
            status: 'unavailable',
            reason: failure ?? 'ffmpeg wrote no video',
          });
        const truncated =
          failure ??
          (endedEarly
            ? `the recording reached its limit of ${maxBytes} bytes`
            : undefined);
        return write({
          status: truncated ? 'truncated' : 'recorded',
          ...(truncated ? { reason: truncated } : {}),
          file: RECORDING_FILE,
          framesPerSecond: FRAMES_PER_SECOND,
          startedAt: new Date(started).toISOString(),
          durationMs,
          bytes,
          segments,
          ...(walkthrough ? { walkthrough } : {}),
        });
      })();
      return stopping;
    },
  };
}

/** A recording that never started: `stop` resolves to its record alone. */
function unavailable(
  write: (info: RecordingInfo) => Promise<string>,
  reason: string
): ScreenRecording {
  const done = write({ status: 'unavailable', reason });
  return {
    mark() {},
    walkedThrough() {},
    stop: () => done,
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
