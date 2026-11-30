import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as Zlib from 'node:zlib';

vi.mock('node:zlib', async (importOriginal) => {
  const actual = await importOriginal<typeof Zlib>();
  return {
    ...actual,
    zstdDecompressSync: () => ({
      buffer: Buffer.from('x'),
      engine: { bytesWritten: 0 },
    }),
  };
});

const { copyRolloutTrace } = await import('./rolloutTraceCopy.js');

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

describe('copyRolloutTrace with an unreadable zstd frame size', () => {
  let root: string;
  const bundle = 'trace-t1-thread-9';
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('does not keep a shard whose compressed size cannot be read', async () => {
    root = await mkdtemp(join(tmpdir(), 'mst-rollout-trace-framesize-'));
    await mkdir(join(root, bundle, 'payloads'), { recursive: true });
    await writeFile(join(root, bundle, 'manifest.json'), '{}');
    await writeFile(join(root, bundle, 'payloads', '000000.zst'), ZSTD_MAGIC);
    const copying = copyRolloutTrace(root, [bundle]);
    await expect(copying).rejects.toMatchObject({
      kind: 'unsafe',
      message: `${bundle}/payloads/000000.zst is a compressed shard MST could not read`,
    });
  });
});
