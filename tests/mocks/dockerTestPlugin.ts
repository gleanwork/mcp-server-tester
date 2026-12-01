/**
 * A client for tests of the `docker` runner, loaded by `mst collect`
 * in a fake container. It answers each case, and leaves an artifact in a
 * folder in the container's home, as Cowork leaves its session folder.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { ClientRunResult } from '../../src/evals/evalFrameworkTypes.js';
import type { Plugin } from '../../src/plugins/plugin.js';

// Loaded as a package by plain Node too, so no runtime import from src: MST
// knows a ClientUnavailableError by its name.
class ClientUnavailableError extends Error {
  override readonly name = 'ClientUnavailableError';
}

export default {
  meta: { name: 'docker-test-plugin', namespace: 'dt' },
  clients: {
    notes: {
      schema: z.object({ type: z.string() }).passthrough(),
      evidence: 'structured',
      async run(input): Promise<ClientRunResult> {
        // In the container (HOME), which is removed before grading.
        const dir = await fs.mkdtemp(path.join(os.homedir(), 'dt-session-'));
        await fs.writeFile(path.join(dir, 'audit.jsonl'), `${input.prompt}\n`);
        return {
          finalText: `answered: ${input.prompt}`,
          events: [],
          artifacts: { dir, include: ['**'] },
        };
      },
    },
    /**
     * A desktop client whose session can't open, as a Cowork desktop that
     * didn't come back: DT_UNAVAILABLE=first in a shard's first container,
     * DT_UNAVAILABLE=always in every container. DT_UNAVAILABLE=stop opens,
     * then stops the session after the first case in a shard's first
     * container, as a desktop whose reset failed.
     */
    unavailable: {
      schema: z.object({ type: z.string() }).passthrough(),
      evidence: 'structured',
      async open() {
        const mode = process.env.DT_UNAVAILABLE;
        const first = !os.homedir().includes('-retry');
        if (mode === 'always' || (mode === 'first' && first))
          throw new ClientUnavailableError("the desktop didn't come back");
        return {
          async run(trial) {
            return {
              result: {
                finalText: `answered: ${trial.input.prompt}`,
                events: [],
              },
              continuation:
                mode === 'stop' && first
                  ? ('stop' as const)
                  : ('continue' as const),
            };
          },
          async reset() {},
          async close() {},
        };
      },
    },
    /** A client that needs no desktop, as `codex-cli`: its shards get none. */
    headless: {
      schema: z.object({ type: z.string() }).passthrough(),
      evidence: 'structured',
      headless: true,
      async run(input): Promise<ClientRunResult> {
        return { finalText: `answered: ${input.prompt}`, events: [] };
      },
    },
  },
  // A shared config that makes an eval a ChatGPT eval, for `extends`.
  configs: { chatgpt: { client: 'chatgpt' } },
} satisfies Plugin;
