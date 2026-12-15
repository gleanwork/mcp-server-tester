import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resumeRun, runEval } from './runEval.js';
import { resetPluginsForTests } from '../plugins/extensions.js';
import type * as RunFormat from './runFormat.js';

/** How many cases each save of the run listed, in order. */
const saves = vi.hoisted(() => [] as number[]);

vi.mock('./runFormat.js', async (importOriginal) => {
  const actual = await importOriginal<typeof RunFormat>();
  return {
    ...actual,
    writeRun: async (...args: Parameters<typeof actual.writeRun>) => {
      saves.push(args[3].results.length);
      return actual.writeRun(...args);
    },
  };
});

const mock = (name: string) =>
  fileURLToPath(new URL(`../../tests/mocks/${name}`, import.meta.url));
const dirs: string[] = [];

afterEach(async () => {
  resetPluginsForTests();
  vi.restoreAllMocks();
  await Promise.all(
    dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

describe('a resume saving its run', () => {
  it('never saves the run without the trials collected before it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mst-resume-save-'));
    dirs.push(dir);
    await fs.writeFile(
      path.join(dir, 'cases.json'),
      JSON.stringify({
        name: 'cases',
        cases: ['alpha', 'bravo', 'charlie', 'delta'].map((id) => ({
          id,
          input: id,
          assertions: { containsText: 'then' },
        })),
      })
    );
    const configPath = path.join(dir, 'eval.json');
    await fs.writeFile(
      configPath,
      JSON.stringify({
        name: 'shards',
        plugins: [mock('forkRunnerPlugin.ts'), mock('shardTestPlugin.ts')],
        client: 'shard-test/client/probe',
        datasets: ['./cases.json'],
        servers: {},
        variants: [{ name: 'baseline' }, { name: 'candidate' }],
        redactStoredResponses: false,
      })
    );
    const outputDir = path.join(dir, 'out');
    // A lost shard leaves the run partial, with every case listed.
    const partial = await runEval({
      configPath,
      rootDir: dir,
      outputDir,
      runner: 'fork/runner/children',
      runnerOptions: { shards: '2', fail: '1' },
    });
    saves.length = 0;

    await resumeRun({
      configPath,
      rootDir: dir,
      outputDir,
      run: path.basename(partial.outputDir),
      runnerOptions: { shards: '2' },
    });

    // Only the resume's final save, with all 8 trials: none while it
    // collected, which a resume stopped then would have left.
    expect(saves).toEqual([8]);
  }, 90_000);
});
