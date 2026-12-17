import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ARTIFACT_LIMITS } from './allArtifacts.js';
import type { ClientArtifacts } from './evalFrameworkTypes.js';
import type { ArtifactLimits } from './rolloutTraceCopy.js';
import { copyArtifacts } from './trialArtifacts.js';
import {
  WORKSPACE_LIMITS,
  keepTrialEvidence,
  keepTrialFiles,
  limitsBeside,
  snapshotWorkspace,
  withArtifacts,
  type KeptTrialFiles,
  type WorkspaceLimits,
} from './workspaceFiles.js';

let root: string;
let folder: string;
const kept: KeptTrialFiles[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mst-workspace-files-test-'));
  folder = join(root, 'folder');
  await mkdir(folder);
});

afterEach(async () => {
  for (const files of kept.splice(0))
    await rm(files.artifacts.dir, { recursive: true, force: true });
  await chmod(folder, 0o700).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
});

async function keep(options: Parameters<typeof keepTrialFiles>[0]) {
  const files = await keepTrialFiles(options);
  kept.push(files);
  return files;
}

describe('snapshotWorkspace', () => {
  it('hashes regular files, never links or hidden names', async () => {
    await writeFile(join(folder, 'a.txt'), 'a');
    await mkdir(join(folder, 'sub'));
    await writeFile(join(folder, 'sub', 'b.txt'), 'b');
    await mkdir(join(folder, '.git'));
    await writeFile(join(folder, '.git', 'HEAD'), 'ref');
    await writeFile(join(folder, '.env'), 'secret');
    await writeFile(join(root, 'outside.txt'), 'outside');
    await symlink(join(root, 'outside.txt'), join(folder, 'link.txt'));
    await symlink(root, join(folder, 'linked-dir'));
    const baseline = await snapshotWorkspace(folder);
    expect('files' in baseline && [...baseline.files.keys()]).toEqual([
      'a.txt',
      'sub/b.txt',
    ]);
  });

  it('says why a folder has no baseline', async () => {
    expect(await snapshotWorkspace(undefined)).toEqual({
      unavailable: 'the client reported no working folder',
    });
    expect(await snapshotWorkspace(join(root, 'gone'))).toEqual({
      unavailable: "MST couldn't read the folder (ENOENT)",
    });
  });

  it('gives up over its limits', async () => {
    const limits = { ...WORKSPACE_LIMITS, snapshotFiles: 1 };
    await writeFile(join(folder, 'a'), 'a');
    await writeFile(join(folder, 'b'), 'b');
    expect(await snapshotWorkspace(folder, limits)).toEqual({
      unavailable: 'the folder has more than 1 files',
    });
    await mkdir(join(folder, 'one', 'two'), { recursive: true });
    expect(
      await snapshotWorkspace(folder, { ...WORKSPACE_LIMITS, depth: 1 })
    ).toEqual({ unavailable: 'the folder is more than 1 directories deep' });
    expect(
      await snapshotWorkspace(folder, {
        ...WORKSPACE_LIMITS,
        snapshotDirectories: 1,
      })
    ).toEqual({ unavailable: 'the folder has more than 1 directories' });
  });

  it('walks no deeper than the artifact copy keeps under outputs/', async () => {
    // As deep as the walk goes: the kept file is one directory deeper, under
    // outputs/, and the artifact copy still takes it.
    const dirs = Array.from(
      { length: WORKSPACE_LIMITS.depth },
      (_, i) => `d${i}`
    );
    const baseline = await snapshotWorkspace(folder);
    await mkdir(join(folder, ...dirs), { recursive: true });
    await writeFile(join(folder, ...dirs, 'deep.md'), 'deep');
    const files = await keep({ baseline });
    expect(files.manifest.files.map((file) => file.path)).toEqual([
      `${dirs.join('/')}/deep.md`,
    ]);
    const target = join(root, 'copy');
    await copyArtifacts(files.artifacts, target);
    expect(
      await readFile(join(target, 'outputs', ...dirs, 'deep.md'), 'utf8')
    ).toBe('deep');
    // One more is as deep as the copy allows: the files are unknown, and the
    // trial isn't failed.
    await mkdir(join(folder, ...dirs, 'one-more'));
    await writeFile(join(folder, ...dirs, 'one-more', 'deeper.md'), 'x');
    expect(ARTIFACT_LIMITS.depth).toBe(WORKSPACE_LIMITS.depth + 1);
    expect((await keep({ baseline })).manifest).toEqual({
      enumeration: 'unavailable',
      reason: `the folder is more than ${WORKSPACE_LIMITS.depth} directories deep`,
      files: [],
    });
  });

  it("leaves out a file it can't open", async () => {
    await writeFile(join(folder, 'locked'), 'x');
    await chmod(join(folder, 'locked'), 0o000);
    const baseline = await snapshotWorkspace(folder);
    expect('files' in baseline && [...baseline.files.keys()]).toEqual([]);
  });
});

describe('keepTrialFiles', () => {
  it('keeps what the agent created or changed, as the artifact copy reads it', async () => {
    await writeFile(join(folder, 'same.txt'), 'same');
    await writeFile(join(folder, 'edited.txt'), 'before');
    await writeFile(join(folder, 'removed.txt'), 'gone soon');
    const baseline = await snapshotWorkspace(folder);
    await writeFile(join(folder, 'edited.txt'), 'after key-123456');
    await rm(join(folder, 'removed.txt'));
    await mkdir(join(folder, 'deep', 'er'), { recursive: true });
    await writeFile(join(folder, 'deep', 'er', 'new.md'), '# new');
    await writeFile(join(folder, '.hidden'), 'never');
    const files = await keep({
      baseline,
      nativeSession: '{"key":"key-123456"}\n',
      secrets: ['key-123456'],
    });
    expect(files.manifest).toEqual({
      enumeration: 'workspace_snapshot',
      files: [
        {
          path: 'deep/er/new.md',
          change: 'added',
          bytes: 5,
          sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        },
        {
          path: 'edited.txt',
          change: 'modified',
          bytes: 16,
          sha256: expect.any(String),
        },
      ],
    });
    expect(files.artifacts).toEqual({
      dir: expect.any(String),
      include: ['outputs.json', 'outputs', 'native-session.jsonl'],
      temporary: true,
    });
    // outputs/, deep/, er/, two files, the native log and outputs.json.
    expect(files.used.entries).toBe(7);
    expect(files.telemetry).toEqual({
      enumeration: 'workspace_snapshot',
      files: 2,
      bytes: 21,
      nativeSession: { bytes: 21 },
    });
    const target = join(root, 'copy');
    await copyArtifacts(files.artifacts, target);
    expect(await readFile(join(target, 'outputs', 'edited.txt'), 'utf8')).toBe(
      'after [REDACTED]'
    );
    expect(await readFile(join(target, 'native-session.jsonl'), 'utf8')).toBe(
      '{"key":"[REDACTED]"}\n'
    );
    expect(
      JSON.parse(await readFile(join(target, 'outputs.json'), 'utf8'))
    ).toEqual(files.manifest);
    expect(await readdir(join(target, 'outputs'))).toEqual([
      'deep',
      'edited.txt',
    ]);
    // copyArtifacts removed the temporary directory.
    expect(existsSync(files.artifacts.dir)).toBe(false);
  });

  it('records why files are unknown, and keeps none', async () => {
    const files = await keep({
      baseline: { unavailable: 'no folder' },
    });
    expect(files.manifest).toEqual({
      enumeration: 'unavailable',
      reason: 'no folder',
      files: [],
    });
    expect(files.artifacts.include).toEqual(['outputs.json']);
    expect(files.telemetry.nativeSession).toEqual({
      notKept: 'The client reported no native session log for the trial.',
    });
  });

  it('keeps no files when the changes are over a limit', async () => {
    const baseline = await snapshotWorkspace(folder);
    await writeFile(join(folder, 'a'), 'aaaa');
    await writeFile(join(folder, 'b'), 'bbbb');
    const cases: Array<[Partial<WorkspaceLimits>, string]> = [
      [{ files: 1 }, 'the agent created or changed more than 1 files'],
      [
        { totalBytes: 6 },
        'the files the agent created or changed are over 6 bytes',
      ],
      [{ fileBytes: 3 }, 'a is over 3 bytes'],
    ];
    for (const [limits, reason] of cases) {
      const files = await keep({
        baseline,
        limits: { ...WORKSPACE_LIMITS, ...limits },
      });
      expect(files.manifest).toEqual({
        enumeration: 'unavailable',
        reason,
        files: [],
      });
      expect(files.artifacts.include).toEqual(['outputs.json']);
    }
  });

  it('keeps no files when replacing credentials takes a file over the limit', async () => {
    const baseline = await snapshotWorkspace(folder);
    // 24 bytes, and 30 once each 8-byte key is `[REDACTED]`.
    await writeFile(join(folder, 'a'), 'key-1234'.repeat(3));
    const files = await keep({
      baseline,
      secrets: ['key-1234'],
      limits: { ...WORKSPACE_LIMITS, fileBytes: 25 },
    });
    expect(files.manifest).toEqual({
      enumeration: 'unavailable',
      reason: 'a is over 25 bytes once credentials are replaced',
      files: [],
    });
    expect(files.artifacts.include).toEqual(['outputs.json']);
  });

  it("doesn't keep a native log over the limit, and leaves the files its room", async () => {
    const baseline = await snapshotWorkspace(folder);
    await writeFile(join(folder, 'a'), 'aaaa');
    const files = await keep({
      baseline,
      nativeSession: Buffer.alloc(9),
      limits: { ...WORKSPACE_LIMITS, fileBytes: 8 },
    });
    expect(files.telemetry.nativeSession).toEqual({
      notKept: 'The native session log is over 8 bytes.',
    });
    expect(files.artifacts.include).toEqual(['outputs.json', 'outputs']);
  });

  it("fails on a native log it can't write", async () => {
    const baseline = await snapshotWorkspace(folder);
    await expect(
      keepTrialFiles({ baseline, nativeSession: 1 as unknown as string })
    ).rejects.toThrow();
  });
});

describe('withArtifacts', () => {
  it("moves another copy's entries in, and leaves room for them", async () => {
    const files = await keep({ baseline: { unavailable: 'x' } });
    await expect(withArtifacts(files.artifacts, undefined)).resolves.toBe(
      files.artifacts
    );
    const other = await mkdtemp(join(tmpdir(), 'mst-other-'));
    await mkdir(join(other, 'codex-rollout-trace', 'trace-1'), {
      recursive: true,
    });
    await writeFile(join(other, 'codex-rollout-trace', 'trace-1', 'a'), 'a');
    const merged = await withArtifacts(files.artifacts, {
      dir: other,
      include: ['codex-rollout-trace'],
      temporary: true,
    });
    expect(merged).toEqual({
      dir: files.artifacts.dir,
      include: ['outputs.json', 'codex-rollout-trace'],
      temporary: true,
    });
    expect(
      await readFile(
        join(merged.dir, 'codex-rollout-trace', 'trace-1', 'a'),
        'utf8'
      )
    ).toBe('a');
    expect(existsSync(other)).toBe(false);
    expect(limitsBeside(files)).toEqual({
      ...ARTIFACT_LIMITS,
      totalBytes: ARTIFACT_LIMITS.totalBytes - files.used.bytes,
      entries: ARTIFACT_LIMITS.entries - files.used.entries - 1,
    });
  });
});

describe('keepTrialEvidence', () => {
  async function traceCopy(): Promise<ClientArtifacts> {
    const dir = await mkdtemp(join(tmpdir(), 'mst-trace-'));
    await mkdir(join(dir, 'codex-rollout-trace'));
    await writeFile(join(dir, 'codex-rollout-trace', 'a'), 'a');
    return { dir, include: ['codex-rollout-trace'], temporary: true };
  }

  it('keeps the files and the trace in one directory, in the limits left', async () => {
    const baseline = await snapshotWorkspace(folder);
    await writeFile(join(folder, 'a.md'), 'a');
    let given: ArtifactLimits | undefined;
    const evidence = await keepTrialEvidence({
      baseline,
      keepTrace: async (limits) => {
        given = limits;
        return {
          artifacts: await traceCopy(),
          telemetry: { bundles: 1, files: 1, bytes: 1 },
        };
      },
    });
    try {
      expect(evidence.artifacts!.include).toEqual([
        'outputs.json',
        'outputs',
        'codex-rollout-trace',
      ]);
      expect(given!.totalBytes).toBeLessThan(ARTIFACT_LIMITS.totalBytes);
      expect(evidence.workspaceFiles).toMatchObject({
        enumeration: 'workspace_snapshot',
        files: 1,
      });
      expect(evidence.rolloutTrace).toEqual({ bundles: 1, files: 1, bytes: 1 });
    } finally {
      await rm(evidence.artifacts!.dir, { recursive: true, force: true });
    }
  });

  it("never fails when it can't keep the files, and keeps the trace alone", async () => {
    const baseline = await snapshotWorkspace(folder);
    const trace = await traceCopy();
    let given: ArtifactLimits | undefined;
    // A native log Buffer.from can't take makes keeping the files throw.
    const evidence = await keepTrialEvidence({
      baseline,
      nativeSession: 1 as unknown as string,
      keepTrace: async (limits) => {
        given = limits;
        return { artifacts: trace, telemetry: { bundles: 1 } };
      },
    });
    try {
      expect(given).toEqual(ARTIFACT_LIMITS);
      expect(evidence).toEqual({
        artifacts: trace,
        workspaceFiles: {
          enumeration: 'unavailable',
          files: 0,
          bytes: 0,
          reason: "MST couldn't keep the trial's files (ERR_INVALID_ARG_TYPE)",
          nativeSession: {
            notKept:
              "MST couldn't keep the trial's files (ERR_INVALID_ARG_TYPE).",
          },
        },
        rolloutTrace: { bundles: 1 },
      });
    } finally {
      await rm(trace.dir, { recursive: true, force: true });
    }
    // With no trace, nothing at all.
    expect(
      await keepTrialEvidence({
        baseline,
        nativeSession: 1 as unknown as string,
      })
    ).toEqual({ workspaceFiles: expect.objectContaining({ files: 0 }) });
  });

  it("never fails when it can't put the files and the trace together", async () => {
    const baseline = await snapshotWorkspace(folder);
    const copy = await traceCopy();
    // An entry the trace's copy doesn't have can't be moved.
    const trace = { ...copy, include: [...copy.include, 'gone'] };
    const evidence = await keepTrialEvidence({
      baseline,
      keepTrace: async () => ({
        artifacts: trace,
        telemetry: { bundles: 2, files: 1, bytes: 1 },
      }),
    });
    expect(evidence).toEqual({
      workspaceFiles: expect.objectContaining({
        enumeration: 'unavailable',
        reason: "MST couldn't keep the trial's files (ENOENT)",
      }),
      rolloutTrace: {
        bundles: 2,
        notKept: "MST couldn't keep the trial's files (ENOENT).",
      },
    });
    expect(existsSync(trace.dir)).toBe(false);
  });
});
