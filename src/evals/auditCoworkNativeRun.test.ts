import { createHash } from 'node:crypto';
import {
  appendFile,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  auditCoworkNativeRun,
  type CoworkNativeAuditIssue,
} from './auditCoworkNativeRun.js';
import { parseClaudeTranscript } from './cowork/transcript.js';
import { clientRunToExecution, toolCallEvents } from './clientTranscript.js';

const sessionId = 'local_11111111-1111-4111-8111-111111111111';
const cliSessionId = '22222222-2222-4222-8222-222222222222';
const model = 'claude-opus-4-6';
const secret = 'PRIVATE_CONTENT_MUST_NOT_APPEAR';
const attachmentSuffix = `.claude/projects/project/${cliSessionId}/tool-results/search-1.txt`;
const pointer = `/recorded/private/${sessionId}/${attachmentSuffix}`;
type RecordValue = Record<string, unknown>;

async function fixture(
  options: {
    pointer?: string;
    attachment?: boolean;
    modifyResult?: (result: RecordValue) => void;
    /** The first tool result's content, instead of an output pointer. */
    toolOutput?: string;
  } = {}
) {
  const root = await mkdtemp(join(tmpdir(), 'mst-native-audit-test-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const nativeRoot = join(root, 'native');
  const sessionDir = join(nativeRoot, sessionId);
  await mkdir(sessionDir, { recursive: true });
  const metadata = {
    sessionId,
    cliSessionId,
    initialMessage: `prompt ${secret}`,
  };
  const metadataPath = join(sessionDir, `${sessionId}.json`);
  await writeFile(metadataPath, JSON.stringify(metadata));
  const result: RecordValue = {
    type: 'result',
    result: `answer ${secret}`,
    request_id: 'request-1',
    is_error: false,
    model,
    duration_ms: 500,
    duration_api_ms: 400,
    total_cost_usd: 0.25,
    usage: {
      input_tokens: 10,
      output_tokens: 20,
      cache_read_input_tokens: 30,
      cache_creation_input_tokens: 40,
    },
  };
  options.modifyResult?.(result);
  const events: RecordValue[] = [
    {
      type: 'assistant',
      message: {
        id: 'message-1',
        model,
        content: [
          {
            type: 'tool_use',
            id: 'tool-1',
            name: 'mcp__acme__search',
            input: { query: secret },
          },
          {
            type: 'tool_use',
            id: 'tool-2',
            name: 'Read',
            input: { path: 'safe' },
          },
        ],
      },
    },
    {
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tool-1',
            content:
              options.toolOutput ??
              `Output has been saved to ${options.pointer ?? pointer}.`,
            is_error: false,
          },
          {
            type: 'tool_result',
            tool_use_id: 'tool-2',
            content: secret,
            is_error: false,
          },
        ],
      },
    },
    result,
  ];
  const auditPath = join(sessionDir, 'audit.jsonl');
  const transcriptPath = join(sessionDir, `${cliSessionId}.jsonl`);
  const jsonl = events.map((event) => JSON.stringify(event)).join('\n') + '\n';
  await writeFile(auditPath, jsonl);
  await writeFile(transcriptPath, jsonl);
  const attachmentPath = join(sessionDir, attachmentSuffix);
  if (options.attachment !== false) {
    await mkdir(dirname(attachmentPath), { recursive: true });
    await writeFile(attachmentPath, secret);
  }
  const transcript = await parseClaudeTranscript({
    id: sessionId,
    sessionDir,
    metadataPath,
    metadata,
    statMtimeMs: 0,
  });
  const telemetry: RecordValue = {
    source: 'claude-native',
    costScope: 'native-inference-only',
    ...transcript.telemetry,
    nativeSessionId: sessionId,
    correlation: 'exact-initial-prompt',
    computerUse: { durationMs: 999 },
  };
  const replay = clientRunToExecution(
    {
      finalText: transcript.finalAnswer ?? '',
      usage: transcript.usage,
      events: toolCallEvents(transcript.toolCalls),
      telemetry,
      llmDurationMs: transcript.llmDurationMs,
    },
    'structured'
  );
  const saved = {
    id: 'case-1',
    pass: true as boolean | null,
    request: { input: metadata.initialMessage },
    response: JSON.parse(JSON.stringify(replay.response)) as RecordValue,
    clientUsage: JSON.parse(JSON.stringify(transcript.usage)) as RecordValue,
    clientTelemetry: JSON.parse(JSON.stringify(telemetry)) as RecordValue,
    transcriptEvidence: 'structured',
    scores: { judge: { pass: true } },
  };
  const raw: {
    format?: string;
    schemaVersion?: number;
    results: unknown[];
    variants: Array<{ servers: unknown[]; result: { caseResults: unknown[] } }>;
  } = {
    format: 'mst.run/v1',
    results: [saved],
    variants: [{ servers: [], result: { caseResults: [saved] } }],
  };
  // A run directory: results.json and the summary.json beside it.
  const rawResultsPath = join(root, 'results.json');
  async function save() {
    await writeFile(
      rawResultsPath,
      JSON.stringify({
        format: raw.format,
        schemaVersion: raw.schemaVersion,
        kind: 'results',
        runId: 'run',
        cases: raw.results,
      })
    );
    await writeFile(
      join(root, 'summary.json'),
      JSON.stringify({
        format: raw.format,
        kind: 'summary',
        runId: 'run',
        variants: raw.variants,
      })
    );
  }
  async function audit(expectedCases = 1) {
    await save();
    return auditCoworkNativeRun({
      rawResultsPath,
      nativeRoot,
      expectedCases,
      expectedModel: model,
    });
  }
  return {
    root,
    nativeRoot,
    sessionDir,
    rawResultsPath,
    metadataPath,
    auditPath,
    transcriptPath,
    attachmentPath,
    saved,
    raw,
    save,
    audit,
  };
}
function records(value: unknown): RecordValue[] {
  return value as RecordValue[];
}

describe('auditCoworkNativeRun', () => {
  it('rejects results written by an earlier MST', async () => {
    const f = await fixture();
    f.raw.format = undefined;
    f.raw.schemaVersion = 2;
    const report = await f.audit();
    expect(report.evidencePassed).toBe(false);
    expect(report.issues).toContain('INVALID_RESULTS');
  });

  describe('a large result collection read back from its file', () => {
    const full = `[\n  {\n    "type": "text",\n    "text": "${'x'.repeat(3000)}"\n  }\n]`;
    const placeholder = `<persisted-output>\nOutput too large (97KB). Full output saved to: /gone/tool-results/tool-1.json\n\nPreview (first 2KB):\n${full.slice(0, 2000)}\n...\n</persisted-output>`;
    // The run stored what collection read back; the replay sees the placeholder.
    function storeFull(saved: RecordValue, output: string) {
      const response = saved.response as {
        toolCalls: Array<{ id?: string; output?: string }>;
        events: Array<{ id?: string; output?: string }>;
      };
      for (const call of response.toolCalls)
        if (call.id === 'tool-1') call.output = output;
      // Events carry no id: the one with the placeholder is that call's.
      for (const event of response.events)
        if (event.output === placeholder) event.output = output;
    }
    it('matches the replayed placeholder when it starts with its preview', async () => {
      const f = await fixture({ toolOutput: placeholder, attachment: false });
      storeFull(f.saved, full);
      const report = await f.audit();
      expect(report.cases[0]?.issues).toEqual([]);
      expect(report.status).toBe('verified');
    });
    it('is still a mismatch when it does not', async () => {
      const f = await fixture({ toolOutput: placeholder, attachment: false });
      storeFull(f.saved, 'something else entirely');
      const report = await f.audit();
      expect(report.cases[0]?.issues).toContain('TOOL_CALLS_MISMATCH');
    });
  });

  it('replays the native parser and normalizers, hashes attachments, and returns no content or paths', async () => {
    const f = await fixture();
    const report = await f.audit();
    expect(report).toMatchObject({
      schemaVersion: 1,
      expectedCases: 1,
      observedCases: 1,
      qualityPassed: true,
      evidencePassed: true,
      status: 'verified',
      issues: [],
    });
    expect(report.cases[0]).toMatchObject({
      id: 'case-1',
      pass: true,
      sessionId,
      model,
      evidencePassed: true,
      toolCounts: { total: 2, mcp: 1, builtin: 1, errors: 0 },
      validity: {
        auditParsed: true,
        transcriptParsed: true,
        complete: true,
        nonError: true,
        hasUsage: true,
        hasCost: true,
        noWarnings: true,
      },
      attachments: [
        {
          toolCallIndex: 0,
          valid: true,
          sizeBytes: Buffer.byteLength(secret),
          sha256: createHash('sha256').update(secret).digest('hex'),
          issues: [],
        },
      ],
    });
    expect(report.totals).toEqual({
      costScope: 'native-inference-only',
      inputTokens: 10,
      outputTokens: 20,
      cacheReadInputTokens: 30,
      cacheCreationInputTokens: 40,
      totalCostUsd: 0.25,
      durationMs: 500,
      durationApiMs: 400,
    });
    const text = JSON.stringify(report);
    for (const privateText of [secret, pointer, f.root, 'request-1', 'search'])
      expect(text).not.toContain(privateText);
  });

  it('keeps failed judge quality separate from verified evidence', async () => {
    const f = await fixture();
    f.saved.pass = false;
    f.saved.scores.judge.pass = false;
    expect(await f.audit()).toMatchObject({
      qualityPassed: false,
      evidencePassed: true,
      status: 'verified',
      cases: [{ pass: false, issues: [] }],
    });
  });

  it('verifies a case bound as the only new session by the prompt difference it recorded', async () => {
    const f = await fixture();
    const stored = f.saved.request.input;
    // Claude stored the prompt without the quotes the case had.
    f.saved.request.input = `"${stored}"`;
    const binding = {
      correlation: 'only-new-session',
      promptDifference: {
        storedChars: stored.length,
        promptChars: stored.length + 2,
        firstDifferenceAt: 0,
      },
    };
    Object.assign(f.saved.clientTelemetry, binding);
    Object.assign(f.saved.response.telemetry as RecordValue, binding);
    expect(await f.audit()).toMatchObject({
      evidencePassed: true,
      cases: [{ issues: [] }],
    });
    (
      f.saved.clientTelemetry.promptDifference as RecordValue
    ).firstDifferenceAt = 1;
    expect((await f.audit()).cases[0]?.issues).toContain('PROMPT_MISMATCH');
  });

  it('verifies a case bound exactly whose prompt Claude stored without its surrounding whitespace', async () => {
    const f = await fixture();
    const stored = f.saved.request.input;
    f.saved.request.input = ` ${stored}\n`;
    expect(await f.audit()).toMatchObject({
      evidencePassed: true,
      cases: [{ issues: [] }],
    });
    // Inner text is the prompt's own: a changed one is still a mismatch.
    f.saved.request.input = ` ${stored} again`;
    expect((await f.audit()).cases[0]?.issues).toContain('PROMPT_MISMATCH');
  });

  it('keeps unknown quality null and pseudonymizes arbitrary case IDs', async () => {
    const f = await fixture();
    f.saved.pass = null;
    f.saved.id = secret;
    const report = await f.audit();
    expect(report.qualityPassed).toBeNull();
    expect(report.evidencePassed).toBe(true);
    expect(report.cases[0]?.id).toMatch(/^case-[0-9a-f]{16}$/);
    expect(JSON.stringify(report)).not.toContain(secret);
  });

  const tampering: [
    string,
    (saved: Awaited<ReturnType<typeof fixture>>['saved']) => void,
    CoworkNativeAuditIssue,
  ][] = [
    [
      'prompt',
      (saved) => {
        saved.request.input += 'tampered';
      },
      'PROMPT_MISMATCH',
    ],
    [
      'final',
      (saved) => {
        saved.response.response = 'tampered';
      },
      'FINAL_RESPONSE_MISMATCH',
    ],
    [
      'usage',
      (saved) => {
        saved.clientUsage.inputTokens = 999;
      },
      'USAGE_MISMATCH',
    ],
    [
      'response usage',
      (saved) => {
        (saved.response.usage as RecordValue).outputTokens = 999;
      },
      'USAGE_MISMATCH',
    ],
    [
      'cost',
      (saved) => {
        saved.clientTelemetry.totalCostUsd = 999;
      },
      'TELEMETRY_MISMATCH',
    ],
    [
      'cache',
      (saved) => {
        saved.clientTelemetry.cacheReadInputTokens = 999;
      },
      'TELEMETRY_MISMATCH',
    ],
    [
      'native duration',
      (saved) => {
        saved.clientTelemetry.durationMs = 999;
      },
      'TELEMETRY_MISMATCH',
    ],
    [
      'API duration',
      (saved) => {
        saved.response.llmDurationMs = 999;
      },
      'TIMING_MISMATCH',
    ],
    [
      'tools',
      (saved) => {
        records(saved.response.toolCalls)[0]!.arguments = { tampered: true };
      },
      'TOOL_CALLS_MISMATCH',
    ],
    [
      'events',
      (saved) => {
        records(saved.response.events)[0]!.output = 'tampered';
      },
      'EVENTS_MISMATCH',
    ],
    [
      'order',
      (saved) => {
        records(saved.response.events).reverse();
      },
      'EVENTS_MISMATCH',
    ],
    [
      'provenance',
      (saved) => {
        records(saved.response.events)[0]!.source = 'builtin';
      },
      'EVENTS_MISMATCH',
    ],
    [
      'response telemetry',
      (saved) => {
        (saved.response.telemetry as RecordValue).toolCallCount = 999;
      },
      'TELEMETRY_MISMATCH',
    ],
    [
      'evidence flags',
      (saved) => {
        saved.response.success = false;
      },
      'EVIDENCE_FLAGS_MISMATCH',
    ],
    [
      'unrecognized telemetry',
      (saved) => {
        saved.clientTelemetry.unrecognized = secret;
      },
      'TELEMETRY_MISMATCH',
    ],
  ];
  it.each(tampering)('rejects tampered %s', async (_name, mutate, code) => {
    const f = await fixture();
    mutate(f.saved);
    const report = await f.audit();
    expect(report.evidencePassed).toBe(false);
    expect(report.qualityPassed).toBe(true);
    expect(report.cases[0]?.issues).toContain(code);
    expect(report.totals).toBeNull();
    expect(JSON.stringify(report)).not.toContain(secret);
  });

  it('excludes live computer-use telemetry from replay equality', async () => {
    const f = await fixture();
    f.saved.clientTelemetry.computerUse = { arbitraryDriverDuration: 12345 };
    expect((await f.audit()).evidencePassed).toBe(true);
  });

  async function awaitingFixture() {
    const f = await fixture();
    const pending = [
      {
        type: 'user',
        message: { role: 'user', content: 'prompt' },
      },
      {
        type: 'assistant',
        message: {
          id: 'message-ask',
          model,
          content: [
            {
              type: 'tool_use',
              id: 'tool-ask',
              name: 'AskUserQuestion',
              input: { questions: [] },
            },
          ],
        },
      },
    ];
    const jsonl =
      pending.map((event) => JSON.stringify(event)).join('\n') + '\n';
    await writeFile(f.auditPath, jsonl);
    await writeFile(f.transcriptPath, jsonl);
    f.saved.pass = false;
    f.saved.clientTelemetry.awaitingUser = 'AskUserQuestion';
    return f;
  }

  it('verifies a task that stopped on an unanswered AskUserQuestion as a failed case', async () => {
    const f = await awaitingFixture();
    const report = await f.audit();
    expect(report.cases[0]).toMatchObject({
      awaitingUser: true,
      evidencePassed: true,
      pass: false,
      issues: [],
    });
    expect(report.qualityPassed).toBe(false);
    expect(report.evidencePassed).toBe(true);
  });

  it('rejects an awaiting-user claim the native transcript does not show', async () => {
    const f = await fixture();
    f.saved.pass = false;
    f.saved.clientTelemetry.awaitingUser = 'AskUserQuestion';
    const report = await f.audit();
    expect(report.cases[0]?.issues).toContain('AWAITING_USER_UNVERIFIED');
    expect(report.evidencePassed).toBe(false);
    const passing = await awaitingFixture();
    passing.saved.pass = true;
    expect((await passing.audit()).cases[0]?.issues).toContain(
      'AWAITING_USER_UNVERIFIED'
    );
  });

  it('excludes desktop batch-runner telemetry from replay equality', async () => {
    // runDesktopBatch adds batchCase/batchLifecycle after the native transcript is read.
    const f = await fixture();
    for (const stored of [
      f.saved.clientTelemetry,
      f.saved.response.telemetry as RecordValue,
    ]) {
      stored.batchCase = { index: 0, caseId: 'case-1', count: 1 };
      stored.batchLifecycle = { scope: 'batch', setupStatus: 'completed' };
    }
    expect((await f.audit()).evidencePassed).toBe(true);
    // A native-derived field still has to match.
    f.saved.clientTelemetry.totalCostUsd = 999;
    expect((await f.audit()).cases[0]?.issues).toContain('TELEMETRY_MISMATCH');
  });

  it('rejects missing cases and empty runs', async () => {
    const f = await fixture();
    expect(await f.audit(2)).toMatchObject({
      observedCases: 1,
      evidencePassed: false,
      issues: ['CASE_COUNT_MISMATCH'],
    });
    f.raw.results.length = 0;
    f.raw.variants[0]!.result.caseResults.length = 0;
    expect(await f.audit()).toMatchObject({
      observedCases: 0,
      qualityPassed: null,
      evidencePassed: false,
      issues: ['CASE_COUNT_MISMATCH'],
    });
  });

  it('rejects duplicate case IDs and native sessions on every affected case', async () => {
    const f = await fixture();
    f.raw.results.push(f.saved);
    f.raw.variants[0]!.result.caseResults.push(f.saved);
    const report = await f.audit(2);
    for (const entry of report.cases)
      expect(entry.issues).toEqual([
        'DUPLICATE_CASE_ID',
        'DUPLICATE_SESSION_ID',
      ]);
    expect(report.evidencePassed).toBe(false);
  });

  it('rejects inconsistent duplicate result envelopes', async () => {
    const f = await fixture();
    f.raw.variants[0]!.result.caseResults = [];
    expect((await f.audit()).issues).toContain('ARM_RESULTS_MISMATCH');
  });

  it('rejects parser warnings rather than silently accepting recovered JSONL', async () => {
    const f = await fixture();
    await appendFile(f.auditPath, '{"type":');
    const report = await f.audit();
    expect(report.cases[0]?.validity.noWarnings).toBe(false);
    expect(report.cases[0]?.issues).toContain('PARSE_WARNINGS');
  });

  it('rejects native client errors and incomplete transcripts', async () => {
    const f = await fixture({
      modifyResult: (result) => {
        result.is_error = true;
      },
    });
    expect((await f.audit()).cases[0]?.issues).toContain('NATIVE_ERROR');
    await writeFile(f.auditPath, '{"type":"assistant"}\n');
    await writeFile(f.transcriptPath, '{"type":"assistant"}\n');
    expect((await f.audit()).cases[0]?.issues).toContain('NATIVE_INCOMPLETE');
  });

  it('does not present parser-defaulted unknown usage, cost, cache, or duration as zero', async () => {
    const f = await fixture({
      modifyResult: (result) => {
        delete result.usage;
        delete result.total_cost_usd;
        delete result.duration_api_ms;
      },
    });
    const report = await f.audit();
    expect(report.cases[0]?.usage).toEqual({
      inputTokens: null,
      outputTokens: null,
      cacheReadInputTokens: null,
      cacheCreationInputTokens: null,
      totalCostUsd: null,
    });
    expect(report.cases[0]?.timing?.durationApiMs).toBeNull();
    expect(report.cases[0]?.issues).toEqual(
      expect.arrayContaining([
        'USAGE_UNAVAILABLE',
        'COST_UNAVAILABLE',
        'TIMING_UNAVAILABLE',
      ])
    );
  });

  it('preserves absent cache telemetry as null even for a verified run', async () => {
    const f = await fixture({
      modifyResult: (result) => {
        result.usage = { input_tokens: 10, output_tokens: 20 };
      },
    });
    const report = await f.audit();
    expect(report.evidencePassed).toBe(true);
    expect(report.totals?.cacheReadInputTokens).toBeNull();
    expect(report.totals?.cacheCreationInputTokens).toBeNull();
  });

  it('requires the observed native model rather than a saved claim', async () => {
    const f = await fixture();
    await f.save();
    const report = await auditCoworkNativeRun({
      rawResultsPath: f.rawResultsPath,
      nativeRoot: f.nativeRoot,
      expectedCases: 1,
      expectedModel: 'claude-sonnet-4-6',
    });
    expect(report.cases[0]?.issues).toContain('MODEL_MISMATCH');
  });

  it('reports absent real output files without changing quality', async () => {
    const f = await fixture({ attachment: false });
    expect(await f.audit()).toMatchObject({
      qualityPassed: true,
      evidencePassed: false,
      totals: null,
      cases: [
        {
          issues: ['ATTACHMENT_MISSING'],
          attachments: [{ valid: false, sha256: null, sizeBytes: null }],
        },
      ],
    });
  });

  it.each([
    `/recorded/${sessionId}/../${sessionId}/${attachmentSuffix}`,
    '/etc/passwd',
    `/recorded/local_33333333-3333-4333-8333-333333333333/${attachmentSuffix}`,
    `/recorded/${sessionId}/.env`,
    `/recorded/${sessionId}/%2e%2e/secret.txt`,
    `relative/${sessionId}/${attachmentSuffix}`,
    `/recorded/${sessionId}/${sessionId}/${attachmentSuffix}`,
  ])(
    'rejects unsafe recorded attachment pointer %# without echoing it',
    async (badPointer) => {
      const f = await fixture({ pointer: badPointer });
      const report = await f.audit();
      expect(report.cases[0]?.issues).toContain('ATTACHMENT_UNSAFE');
      expect(JSON.stringify(report)).not.toContain(badPointer);
    }
  );

  it.each([
    'root',
    'raw',
    'session',
    'audit',
    'transcript',
    'attachment',
  ] as const)('rejects %s symlinks', async (target) => {
    const f = await fixture();
    await f.save();
    const source =
      target === 'root'
        ? f.nativeRoot
        : target === 'raw'
          ? f.rawResultsPath
          : target === 'session'
            ? f.sessionDir
            : target === 'audit'
              ? f.auditPath
              : target === 'transcript'
                ? f.transcriptPath
                : f.attachmentPath;
    const backup = join(f.root, `backup-${target}`);
    if (target === 'root' || target === 'session') {
      await mkdir(backup);
      await rm(source, { recursive: true });
    } else {
      await writeFile(backup, secret);
      await rm(source);
    }
    await symlink(backup, source);
    const report = await auditCoworkNativeRun({
      rawResultsPath: f.rawResultsPath,
      nativeRoot: f.nativeRoot,
      expectedCases: 1,
    });
    expect(report.evidencePassed).toBe(false);
    expect([
      ...report.issues,
      ...report.cases.flatMap((entry) => entry.issues),
    ]).toContain('UNSAFE_PATH');
    expect(JSON.stringify(report)).not.toContain(secret);
  });

  it('accepts quoted standard output pointers', async () => {
    const f = await fixture({ pointer: `"${pointer}"` });
    expect((await f.audit()).evidencePassed).toBe(true);
  });

  it('does not ignore malformed output notices or empty attachments', async () => {
    const malformed = await fixture({ pointer: '"' });
    expect((await malformed.audit()).cases[0]?.issues).toContain(
      'ATTACHMENT_UNSAFE'
    );
    const empty = await fixture();
    await writeFile(empty.attachmentPath, '');
    expect((await empty.audit()).cases[0]?.issues).toContain(
      'ATTACHMENT_EMPTY'
    );
  });

  it('rejects session traversal before opening a native file', async () => {
    const f = await fixture();
    f.saved.clientTelemetry.nativeSessionId = '../../private';
    const report = await f.audit();
    expect(report.cases[0]?.sessionId).toBeNull();
    expect(report.cases[0]?.issues).toEqual(['INVALID_SESSION_ID']);
  });

  it('rejects oversized files and malformed envelopes with fixed codes', async () => {
    const f = await fixture();
    await writeFile(f.auditPath, Buffer.alloc(16 * 1024 * 1024 + 1));
    expect((await f.audit()).cases[0]?.issues).toEqual(['INPUT_LIMIT']);
    await writeFile(f.rawResultsPath, secret);
    const report = await auditCoworkNativeRun({
      rawResultsPath: f.rawResultsPath,
      nativeRoot: f.nativeRoot,
      expectedCases: 1,
    });
    expect(report.issues).toEqual(['INPUT_UNREADABLE']);
    expect(JSON.stringify(report)).not.toContain(secret);
  });

  it('returns safe invalid-option reports without echoing invalid models', async () => {
    const report = await auditCoworkNativeRun({
      rawResultsPath: secret,
      nativeRoot: secret,
      expectedCases: 0,
      expectedModel: secret,
    });
    expect(report.issues).toEqual(['INVALID_OPTIONS']);
    expect(JSON.stringify(report)).not.toContain(secret);
  });
});
