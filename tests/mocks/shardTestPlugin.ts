/**
 * Clients for shard tests, loaded by `mst collect` in a child process. Each
 * reads the `acme` token before and after its delay, so a test can see a
 * token renewed mid-trial, and logs to stdout, which must not reach the
 * protocol.
 */
import { appendFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type {
  ClientConfig,
  ClientRunInput,
  ClientRunResult,
} from '../../src/entries/evals.js';
import type { Plugin } from '../../src/plugins/plugin.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The network failed: as a plugin client types it (ADR 0010). */
function network(reason: string): NonNullable<ClientRunResult['ending']> {
  return { kind: 'infrastructure', broke: 'network', retryable: true, reason };
}

async function token(input: ClientRunInput): Promise<string> {
  const dir = input.env?.MST_TOKENS_DIR;
  if (!dir) return 'none';
  return readFile(path.join(dir, 'acme'), 'utf8').catch(() => 'none');
}

/** With SHARD_TEST_LOG set, each trial's start and end (ms), for overlap checks. */
async function mark(event: 'start' | 'end', prompt: string): Promise<void> {
  const log = process.env.SHARD_TEST_LOG;
  if (log) await appendFile(log, `${event} ${prompt} ${Date.now()}\n`);
}

async function probe(
  input: ClientRunInput,
  config: ClientConfig
): Promise<ClientRunResult> {
  console.log('a stray log line from the client');
  await mark('start', input.prompt);
  const first = await token(input);
  const options = config as {
    delayMs?: number;
    clientOptions?: { delayMs?: number };
  };
  await sleep(Number(options.delayMs ?? options.clientOptions?.delayMs ?? 0));
  const second = await token(input);
  await mark('end', input.prompt);
  if (input.prompt === 'flaky') {
    // Quotes the token, a secrets file credential, a setting beside it, and
    // the credential its first server was resolved with.
    const server = input.servers[0];
    const used =
      server && server.transport !== 'stdio' ? server.auth?.accessToken : '';
    const message = `ECONNRESET while using ${second} for ${input.env?.ACME_INSTANCE} with ${input.env?.ACME_API_KEY} via ${used}`;
    return {
      finalText: '',
      events: [],
      error: message,
      // A client types what broke (ADR 0010); MST never reads the words.
      ending: network(message),
    };
  }
  // Throws a Node network error: the worker reads its code, as a local
  // run does, before only the message crosses the channel.
  if (input.prompt === 'thrown')
    throw Object.assign(new Error(`read ECONNRESET while using ${second}`), {
      code: 'ECONNRESET',
    });
  // Fails on the network the first time only: a retry helps. The marker
  // file, at SHARD_TEST_FLAKY_ONCE, says it already failed.
  const once = process.env.SHARD_TEST_FLAKY_ONCE;
  if (input.prompt === 'flaky-once' && once) {
    const failed = await readFile(once, 'utf8').then(
      () => true,
      () => false
    );
    if (!failed) {
      await appendFile(once, 'failed\n');
      return {
        finalText: '',
        events: [],
        error: 'read ECONNRESET',
        ending: network('read ECONNRESET'),
      };
    }
  }
  // Calls a tool its one server never listed, with no server named: MST
  // attributes the call to that server, which is read-only.
  if (input.prompt === 'unlisted-write')
    return {
      finalText: 'Saved.',
      events: [
        { kind: 'tool_call', source: 'mcp', name: 'save', arguments: {} },
      ],
    };
  // The desktop kept only the prompt's beginning: a retry gets the same.
  if (input.prompt === 'truncated')
    return {
      finalText: '',
      events: [],
      error: 'The client kept only part of the prompt.',
      diagnostics: { failureKind: 'input' },
    };
  // Reversed: the answer says which tokens the client read without holding
  // one, which MST would redact.
  const reversed = (value: string | undefined) =>
    [...(value ?? 'unset')].reverse().join('');
  return {
    finalText: `${input.prompt}: ${reversed(first)} then ${reversed(second)}; key ${reversed(input.env?.API_KEY)}`,
    events: [],
    // What a native-transcript client records beyond its events, which a
    // resume must keep for the trials it doesn't run again.
    startedAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-01T00:00:02.000Z',
    modelCalls: [
      {
        model: 'claude-test',
        requestId: `req-${input.prompt}`,
        startedAt: '2026-01-01T00:00:00.000Z',
        completedAt: '2026-01-01T00:00:01.000Z',
        outputTokens: 5,
      },
    ],
    hostTelemetry: {
      events: [
        {
          name: 'api_request',
          time: '2026-01-01T00:00:01.000Z',
          attributes: { request_id: `req-${input.prompt}`, ttft_ms: 400 },
        },
      ],
    },
  };
}

const schema = z.object({ type: z.string() }).passthrough();

export default {
  meta: { name: 'shard-test-plugin', namespace: 'shard-test' },
  clients: {
    lifecycle: {
      schema,
      evidence: 'structured',
      async open(options) {
        let closed = false;
        return {
          get lifecycle() {
            return options.config.withoutLifecycle ? undefined : { closed };
          },
          async run(trial) {
            return {
              result: {
                finalText: trial.input.prompt,
                events: [],
                // As a client that types its endings (ADR 0010) answers.
                ...(options.config.explicitEnding
                  ? { ending: { kind: 'trial' as const } }
                  : {}),
                ...(typeof options.config.artifactDirectory === 'string'
                  ? {
                      artifacts: {
                        dir: options.config.artifactDirectory,
                        include: ['**'],
                        temporary: true,
                      },
                    }
                  : {}),
              },
              continuation: 'continue',
            };
          },
          async reset() {},
          async close() {
            closed = true;
            if (options.config.failClose) throw new Error('cleanup failed');
          },
        };
      },
    },
    probe: { schema, evidence: 'structured', run: probe },
    batch: {
      schema,
      evidence: 'structured',
      async open(options, context) {
        return {
          async run(trial) {
            // The Cowork settings the client was given: its variant's over
            // the config's.
            if (trial.input.prompt === 'cowork-setup')
              return {
                result: {
                  finalText: JSON.stringify(
                    context.evalConfig.coworkSetup ?? null
                  ),
                  events: [],
                },
                continuation: 'continue',
              };
            // What the trial was told to record (ADR 0023).
            if (trial.input.prompt.startsWith('record-'))
              return {
                result: {
                  finalText: `record ${context.evalConfig.record ?? 'none'} then`,
                  events: [],
                },
                continuation: 'continue',
              };
            return {
              result: await probe(
                { ...options.input, ...trial.input },
                options.config
              ),
              continuation: 'continue',
            };
          },
          async reset() {},
          async close() {},
        };
      },
    },
  },
} satisfies Plugin;
