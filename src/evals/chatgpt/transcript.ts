import { open, readdir, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { UsageMetrics } from '../../types/index.js';
import type { ModelCall } from '../evalFrameworkTypes.js';
import type { LLMToolCall } from '../mstClient/types.js';
import type { ExternalClientTelemetry } from '../clientTelemetryTypes.js';
import { NativeTranscriptError } from '../nativeTranscriptError.js';
import type { ChatgptSurface } from './driver.js';
import {
  lineEdgeText,
  plainPromptParagraphs,
  renderedTextKey,
  type ChatgptPromptWhitespace,
} from './promptText.js';

const MAX_FILES = 10_000;
const MAX_BYTES = 32 * 1024 * 1024;
type ObjectValue = Record<string, unknown>;

/** A native rewrite has started, but its replacement record is not complete yet. */
export class PendingChatgptRecordError extends Error {
  constructor() {
    super('Waiting for an incomplete native ChatGPT record rewrite.');
  }
}

function unfinishedOrdinal(line: string | undefined): number | undefined {
  // Only the native envelope prefix, never a tool's nested text or arguments.
  const match = line?.match(
    /^\{"timestamp":"[^"\n]+","ordinal":(\d+),"type":"[^"\n]+","payload":/
  );
  return match ? Number(match[1]) : undefined;
}

/** Fixed observed native identities. The caller selects the surface, never the transcript. */
export function expectedChatgptOriginator(
  surface: ChatgptSurface = 'chatgpt-work'
): 'codex_work_desktop' | 'Codex Desktop' {
  switch (surface) {
    case 'chatgpt-work':
      return 'codex_work_desktop';
    case 'codex':
      return 'Codex Desktop';
    default:
      throw new Error('ChatGPT surface must be chatgpt-work or codex.');
  }
}

export interface ChatgptTranscriptPolicy {
  /** Defaults to Work for existing macOS and marker-based callers. */
  surface?: ChatgptSurface;
  /** Configured MCP labels; native `mcp__<label>` namespaces map back to them. */
  mcpServers?: readonly string[];
  /**
   * Linux only: the app backslash-escapes Markdown punctuation and may wrap
   * HTTP(S) URLs in self-labelled links (`native_markdown_escaped`).
   */
  nativeMarkdownEscapes?: boolean;
  /**
   * `lineEdges` also accepts a native prompt that differs from the sent prompt
   * only in line-edge spaces and tabs or blank lines. Default `exact`.
   */
  promptWhitespace?: ChatgptPromptWhitespace;
}

/** The app's namespace form of an MCP label: every non-alphanumeric character becomes `_`. */
export function chatgptMcpNamespace(label: string): string {
  return `mcp__${label.replace(/[^A-Za-z0-9]/g, '_')}`;
}

/**
 * Split a native `mcp__<label>__<tool>` name. Configured labels win (longest
 * first) so labels with `-` or `__` map back to their configured form; other
 * names split at the first `__` and remain external MCP servers.
 */
function splitMcpName(
  qualified: string,
  configured: readonly string[]
): { server: string; tool: string } | undefined {
  for (const label of [...configured].sort((a, b) => b.length - a.length)) {
    const prefix = `${chatgptMcpNamespace(label)}__`;
    if (qualified.startsWith(prefix) && qualified.length > prefix.length)
      return { server: label, tool: qualified.slice(prefix.length) };
  }
  const match = /^mcp__(.+?)__(.+)$/.exec(qualified);
  return match ? { server: match[1]!, tool: match[2]! } : undefined;
}

/** App-owned namespaces must not be impersonated by configured MCP servers. */
export function isChatgptBuiltinServer(server: string): boolean {
  return server === 'cua_repl' || server === 'codex';
}

function isChatgptBuiltinTool(server: string, tool: string): boolean {
  return (
    (server === 'cua_repl' && tool === 'js') ||
    (server === 'codex' &&
      (tool === 'list_mcp_resources' || tool === 'list_mcp_resource_templates'))
  );
}
interface Event {
  timestamp?: string;
  type: string;
  payload: ObjectValue;
  turnId?: string;
}
/**
 * Some native builds label a targeted resource helper with its requested server,
 * not `codex`. Recognize only a standalone literal lookup, optionally assigning
 * and printing its result. References in arbitrary code are not execution proof.
 */
function standaloneResourceLookup(
  input: string
): { tool: string; server: string } | undefined {
  const match =
    /^\s*(?:(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*)?await\s+tools\s*\.\s*(list_mcp_resources|list_mcp_resource_templates)\s*\(\s*\{\s*(?:server|"server"|'server')\s*:\s*(?:"([^"\\\r\n]*)"|'([^'\\\r\n]*)')\s*\}\s*\)\s*;?\s*([\s\S]*)$/.exec(
      input
    );
  if (!match) return undefined;
  const tail = match[5]!.trim().replace(/;$/, '').trim();
  if (tail) {
    const output =
      /^text\s*\(\s*(?:JSON\s*\.\s*stringify\s*\(\s*([A-Za-z_$][\w$]*)\s*\)|([A-Za-z_$][\w$]*))\s*\)$/.exec(
        tail
      );
    if (!output || !match[1] || (output[1] ?? output[2]) !== match[1])
      return undefined;
  }
  return { tool: match[2]!, server: match[3] ?? match[4]! };
}

/** The first record of each ID; a transcript can replay a record. */
function firstOfEach(
  events: Event[],
  key: (event: Event) => string | undefined
): Event[] {
  const seen = new Set<string>();
  return events.filter((event) => {
    const id = key(event);
    if (id === undefined) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/** Bind the literal helper to its sole native child, inside a completed call. */
function targetedResourceHelpers(
  turn: Event[],
  outputs: Map<string, Event>
): Set<string> {
  // Count each call and each native item once, as the main loop does.
  const calls = firstOfEach(
    turn.filter(
      (event) =>
        event.type === 'response_item' &&
        (event.payload.type === 'function_call' ||
          event.payload.type === 'custom_tool_call')
    ),
    (event) => string(event.payload.call_id)
  );
  const wrappers = calls.flatMap((event) => {
    const p = event.payload;
    if (
      event.type !== 'response_item' ||
      (p.type !== 'function_call' && p.type !== 'custom_tool_call')
    )
      return [];
    const output = outputs.get(string(p.call_id) ?? '');
    const start = time(event.timestamp);
    const end = output ? time(output.timestamp) : Infinity;
    return start > 0 && end >= start ? [{ event, start, end }] : [];
  });
  const native = firstOfEach(
    turn.filter(
      (event) =>
        event.type === 'event_msg' &&
        event.payload.type === 'item_completed' &&
        object(event.payload.item)?.type === 'McpToolCall'
    ),
    (event) => string(object(event.payload.item)?.id)
  );
  const helpers = new Set<string>();
  for (const wrapper of wrappers) {
    const p = wrapper.event.payload;
    if (
      p.type !== 'custom_tool_call' ||
      p.name !== 'exec' ||
      !Number.isFinite(wrapper.end)
    )
      continue;
    const lookup = standaloneResourceLookup(string(p.input) ?? '');
    if (!lookup) continue;
    const children = native.filter((event) => {
      const start = number(event.payload.started_at_ms);
      const end = number(event.payload.completed_at_ms);
      return (
        start !== undefined &&
        end !== undefined &&
        end >= start &&
        start >= wrapper.start &&
        end <= wrapper.end
      );
    });
    if (children.length !== 1) continue;
    const child = children[0]!;
    const item = object(child.payload.item)!;
    const args = object(item.arguments);
    const id = string(item.id);
    if (
      !id ||
      item.tool !== lookup.tool ||
      item.server !== lookup.server ||
      args?.server !== lookup.server ||
      Object.keys(args).length !== 1
    )
      continue;
    // Concurrent enclosing calls cannot establish which wrapper owns the item.
    if (
      wrappers.filter(
        (other) =>
          other.start <= number(child.payload.started_at_ms)! &&
          other.end >= number(child.payload.completed_at_ms)!
      ).length !== 1
    )
      continue;
    helpers.add(id);
  }
  return helpers;
}

export interface ChatgptTranscript {
  promptMatch?: ChatgptPromptMatch;
  nativePromptSha256?: string;
  sessionId: string;
  turnId: string;
  model?: string;
  reasoningEffort?: string;
  startedAt?: string;
  completedAt?: string;
  /** Terminal, not necessarily successful: an aborted turn also has error set. */
  complete: boolean;
  error?: string;
  response?: string;
  toolCalls: LLMToolCall[];
  /** The turn's model responses, one per native usage record. */
  modelCalls?: ModelCall[];
  conversationHistory: Array<{
    role: 'user' | 'assistant' | 'tool';
    content?: string;
    toolCallId?: string;
  }>;
  usage?: UsageMetrics;
  telemetry: ExternalClientTelemetry;
  mcpDurationMs?: number;
  llmDurationMs?: number;
  limitations: string[];
}
export type ChatgptSessionSnapshot = Map<
  string,
  { size: number; mtimeMs: number }
>;

/** Metadata-only baseline: never inspect old conversations to discover this run. */
export async function snapshotChatgptSessions(
  root: string
): Promise<ChatgptSessionSnapshot> {
  const files: ChatgptSessionSnapshot = new Map();
  let visited = 0;
  async function walk(directory: string, depth: number): Promise<void> {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (++visited > MAX_FILES)
        throw new Error(
          'ChatGPT session discovery exceeded its bounded file limit.'
        );
      const path = join(directory, entry.name);
      if (entry.isDirectory() && depth < 3 && /^\d{2,4}$/.test(entry.name))
        await walk(path, depth + 1);
      else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) {
        const info = await stat(path);
        files.set(path, { size: info.size, mtimeMs: info.mtimeMs });
      }
    }
  }
  await walk(root, 0);
  return files;
}

export type ChatgptTranscriptSelector =
  | string
  | { strategy: 'exact_prompt'; prompt: string };
export interface ChatgptTranscriptBinding {
  path: string;
  sessionId: string;
  turnId: string;
}

/** Exact-prompt discovery never reads a session that existed at the baseline. */
export async function findChatgptTranscript(
  root: string,
  baseline: ChatgptSessionSnapshot,
  selector: ChatgptTranscriptSelector,
  startedAfterMs: number,
  options: ChatgptTranscriptPolicy & {
    requireFreshSession?: boolean;
    observedBeforeMs?: number;
    bound?: ChatgptTranscriptBinding;
  } = {}
): Promise<{ path: string; transcript: ChatgptTranscript } | undefined> {
  const current = await snapshotChatgptSessions(root);
  const matches: Array<{ path: string; transcript: ChatgptTranscript }> = [];
  for (const [path, info] of current) {
    const old = baseline.get(path);
    if (old && typeof selector !== 'string') continue;
    if (old?.size === info.size && old.mtimeMs === info.mtimeMs) continue;
    if (info.size > MAX_BYTES)
      throw new Error('ChatGPT transcript exceeds the 32 MiB safety limit.');
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    let content: string;
    try {
      const size = (await file.stat()).size;
      if (size > MAX_BYTES)
        throw new Error('ChatGPT transcript exceeds the 32 MiB safety limit.');
      const buffer = Buffer.alloc(size);
      const { bytesRead } = await file.read(buffer, 0, size, 0);
      content = buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await file.close();
    }
    const transcript = parseChatgptTranscript(
      content,
      selector,
      startedAfterMs,
      options.observedBeforeMs,
      options
    );
    if (transcript && old && options.requireFreshSession)
      throw new Error(
        'ChatGPT submitted into an existing native session instead of a fresh chat.'
      );
    if (transcript) matches.push({ path, transcript });
  }
  if (matches.length > 1)
    throw new NativeTranscriptError(
      'ambiguous_matching_sessions',
      'Ambiguous matching ChatGPT sessions for this query.'
    );
  const match = matches[0];
  if (
    options.bound &&
    (!match ||
      match.path !== options.bound.path ||
      match.transcript.sessionId !== options.bound.sessionId ||
      match.transcript.turnId !== options.bound.turnId)
  )
    throw new NativeTranscriptError(
      'client_run_failed',
      'Bound ChatGPT session/turn changed or no longer matches the query.'
    );
  return match;
}

export function parseChatgptTranscript(
  content: string,
  selector: ChatgptTranscriptSelector,
  startedAfterMs = 0,
  observedBeforeMs = Infinity,
  options: ChatgptTranscriptPolicy = {}
): ChatgptTranscript | undefined {
  const expectedOriginator = expectedChatgptOriginator(options.surface);
  if (typeof selector !== 'string' && !selector.prompt.trim())
    throw new Error('Exact-prompt correlation requires a non-empty prompt.');
  const events: Event[] = [];
  let activeTurn: string | undefined;
  let sessionId: string | undefined;
  let originator: string | undefined;
  const matches = new Set<string>();
  const userTurns: string[] = [];
  const userTexts = new Map<string, Set<string>>();
  const lines = content.split('\n');
  // The writer may be in the middle of its last JSONL record.
  const unfinished = !content.endsWith('\n') ? lines.pop() : undefined;
  // The native writer can leave a truncated record and then rewrite it whole
  // under the same ordinal. Skip a malformed line only when that happens.
  let lastOrdinal: number | undefined;
  let pendingMalformed: string | undefined;
  let supersededRecords = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    let raw: ObjectValue;
    try {
      raw = object(JSON.parse(line)) ?? {};
    } catch {
      if (pendingMalformed || lastOrdinal === undefined)
        throw new Error(
          'Malformed complete JSONL record in ChatGPT transcript.'
        );
      pendingMalformed = line;
      continue;
    }
    const ordinal = number(raw.ordinal);
    if (pendingMalformed) {
      if (ordinal === undefined || ordinal !== lastOrdinal! + 1)
        throw new Error(
          'Malformed complete JSONL record in ChatGPT transcript.'
        );
      pendingMalformed = undefined;
      supersededRecords += 1;
    }
    if (ordinal !== undefined) lastOrdinal = ordinal;
    const payload = object(raw.payload) ?? {};
    if (raw.type === 'session_meta') {
      sessionId = string(payload.id);
      originator = string(payload.originator);
    }
    if (
      raw.type === 'turn_context' ||
      (raw.type === 'event_msg' && payload.type === 'task_started')
    ) {
      activeTurn = string(payload.turn_id);
    }
    const turnId =
      string(payload.turn_id) ??
      string(
        object(payload.internal_chat_message_metadata_passthrough)?.turn_id
      ) ??
      activeTurn;
    const event: Event = {
      timestamp: string(raw.timestamp),
      type: string(raw.type) ?? '',
      payload,
      turnId,
    };
    events.push(event);
    const item = object(payload.item);
    const isUserItem =
      raw.type === 'event_msg' &&
      payload.type === 'item_completed' &&
      item?.type === 'UserMessage';
    const isUserMessage =
      raw.type === 'response_item' &&
      payload.type === 'message' &&
      payload.role === 'user';
    const text = isUserItem
      ? contentText(item?.content)
      : isUserMessage
        ? contentText(payload.content)
        : '';
    if (isUserItem && turnId) {
      if (!userTexts.has(turnId)) {
        userTurns.push(turnId);
        userTexts.set(turnId, new Set());
      }
      userTexts.get(turnId)!.add(text);
    }
    const promptMatches =
      typeof selector === 'string'
        ? (isUserItem || isUserMessage) &&
          unescapeMarkdown(text).includes(`[eval-run-marker:${selector}]`)
        : isUserItem &&
          promptMatchKind(text, selector.prompt, options) !== undefined;
    if (
      turnId &&
      time(event.timestamp) >= startedAfterMs &&
      time(event.timestamp) <= observedBeforeMs &&
      promptMatches
    )
      matches.add(turnId);
  }
  if (pendingMalformed) {
    const ordinal = unfinishedOrdinal(pendingMalformed);
    if (
      ordinal !== undefined &&
      ordinal === lastOrdinal! + 1 &&
      unfinishedOrdinal(unfinished) === ordinal
    )
      throw new PendingChatgptRecordError();
    throw new Error('Malformed complete JSONL record in ChatGPT transcript.');
  }
  if (!sessionId || originator !== expectedOriginator || matches.size === 0)
    return undefined;
  if (matches.size > 1)
    throw new NativeTranscriptError(
      'ambiguous_matching_sessions',
      'Ambiguous matching ChatGPT turns for this query.'
    );
  const turnId = [...matches][0]!;
  if (
    typeof selector !== 'string' &&
    (userTurns[0] !== turnId || userTexts.get(turnId)?.size !== 1)
  )
    throw new NativeTranscriptError(
      'client_run_failed',
      'Exact-prompt match is not the unique initial user message of a fresh ChatGPT session.'
    );
  const nativePrompt = userTexts.get(turnId)?.values().next().value;
  const promptEvidence =
    typeof selector !== 'string' && nativePrompt !== undefined
      ? {
          promptMatch: promptMatchKind(nativePrompt, selector.prompt, options)!,
          nativePromptSha256: createHash('sha256')
            .update(nativePrompt, 'utf8')
            .digest('hex'),
        }
      : {};
  const turn = events.filter((event) => event.turnId === turnId);
  const context = turn.find((event) => event.type === 'turn_context')?.payload;
  const start = turn.find((event) => event.payload.type === 'task_started');
  const end = [...turn]
    .reverse()
    .find((event) => event.payload.type === 'task_complete');
  const aborted = [...turn]
    .reverse()
    .find((event) => event.payload.type === 'turn_aborted');
  const calls = new Map<string, LLMToolCall>();
  const nativeItemTypes = new Map<string, string>();
  const intervals: Array<{
    source: 'mcp' | 'builtin';
    span: [number, number];
  }> = [];
  const history: ChatgptTranscript['conversationHistory'] = [];
  const seenItems = new Set<string>();
  const nativeMessageIds = new Set(
    turn
      .filter((event) => event.payload.type === 'item_completed')
      .map((event) => string(object(event.payload.item)?.id))
      .filter(Boolean)
  );
  const outputs = new Map<string, Event>();
  for (const event of turn)
    if (
      event.type === 'response_item' &&
      (event.payload.type === 'function_call_output' ||
        event.payload.type === 'custom_tool_call_output') &&
      string(event.payload.call_id)
    )
      outputs.set(string(event.payload.call_id)!, event);
  const targetedHelpers = targetedResourceHelpers(turn, outputs);
  const pendingIds = new Set<string>();
  const nestedIds = new Set<string>();
  let response: string | undefined;
  const usageRecords = new Map<string, ObjectValue>();
  // One per model response: from the last thing before it (the turn's
  // start, a tool's output) to its usage record.
  const modelCalls: ModelCall[] = [];
  let boundary = start?.timestamp;
  let turnUsage: ObjectValue | undefined;
  for (const event of turn) {
    const p = event.payload;
    if (
      event.type === 'response_item' &&
      (p.type === 'function_call_output' ||
        p.type === 'custom_tool_call_output')
    )
      boundary = event.timestamp;
    if (event.type === 'event_msg' && p.type === 'item_completed') {
      const kind = string(object(p.item)?.type);
      if (
        kind &&
        ['McpToolCall', 'CommandExecution', 'Extension'].includes(kind)
      ) {
        const completed = number(p.completed_at_ms);
        boundary =
          completed !== undefined
            ? new Date(completed).toISOString()
            : event.timestamp;
      }
    }
    if (event.type === 'token_usage_record' && string(p.turn_id) === turnId) {
      const id = string(p.response_id);
      const usage = object(p.usage);
      if (id && usage) {
        if (!usageRecords.has(id))
          modelCalls.push(
            modelCall(id, usage, string(context?.model), boundary, event)
          );
        usageRecords.set(id, usage);
      }
      boundary = event.timestamp;
      const cumulative = object(p.turn_token_usage);
      if (
        cumulative &&
        (!turnUsage ||
          ((number(cumulative.input_tokens) ?? -1) >=
            (number(turnUsage.input_tokens) ?? 0) &&
            (number(cumulative.output_tokens) ?? -1) >=
              (number(turnUsage.output_tokens) ?? 0)))
      )
        turnUsage = cumulative;
    }
    if (event.type === 'event_msg' && p.type === 'item_completed') {
      const item = object(p.item);
      const id = string(item?.id);
      if (!item || !id || seenItems.has(id)) continue;
      seenItems.add(id);
      const isMcp = item.type === 'McpToolCall';
      const isCommand = item.type === 'CommandExecution';
      const isWeb = item.type === 'Extension' && item.kind === 'web.search';
      if (isMcp || isCommand || isWeb) {
        const name = isMcp
          ? string(item.tool)
          : isCommand
            ? 'CommandExecution'
            : 'web.search';
        const server = isMcp ? string(item.server) : undefined;
        const argumentsValue = isMcp
          ? object(item.arguments)
          : isCommand
            ? { command: item.command, cwd: item.cwd, source: item.source }
            : { query: item.query, action: item.action };
        if (!name || (isMcp && !server) || !argumentsValue)
          throw new Error('Malformed native MCP call in ChatGPT transcript.');
        if (
          isCommand &&
          !(
            typeof item.command === 'string' ||
            (Array.isArray(item.command) &&
              item.command.every((part) => typeof part === 'string'))
          )
        )
          throw new Error(
            'Malformed native client command in ChatGPT transcript.'
          );
        if (isWeb && !object(item.action))
          throw new Error(
            'Malformed native client web action in ChatGPT transcript.'
          );
        nativeItemTypes.set(
          id,
          isMcp ? 'McpToolCall' : isCommand ? 'CommandExecution' : 'Extension'
        );
        const duration = object(item.duration);
        const started = number(p.started_at_ms);
        const completed = number(p.completed_at_ms);
        const durationMs =
          duration &&
          number(duration.secs) !== undefined &&
          number(duration.nanos) !== undefined
            ? number(duration.secs)! * 1000 + number(duration.nanos)! / 1e6
            : started !== undefined && completed !== undefined
              ? Math.max(0, completed - started)
              : undefined;
        const result = isMcp
          ? (item.result ?? item.error)
          : isCommand
            ? {
                stdout: item.stdout,
                stderr: item.stderr,
                aggregated_output: item.aggregated_output,
                exit_code: item.exit_code,
                error: item.error,
              }
            : { results: item.results, status: item.status, error: item.error };
        // Native types, app-owned pairs, or a correlated standalone resource lookup
        // establish provenance. Generic names and tool-result text do not.
        const source =
          !isMcp ||
          isChatgptBuiltinTool(server!, name) ||
          targetedHelpers.has(id)
            ? 'builtin'
            : 'mcp';
        calls.set(id, {
          source,
          id,
          name,
          server,
          ...(source === 'builtin'
            ? {
                rawName: isMcp
                  ? `${server}.${name}`
                  : isWeb
                    ? 'Extension.web.search'
                    : 'CommandExecution',
              }
            : {}),
          arguments: argumentsValue,
          output: result === undefined ? undefined : JSON.stringify(result),
          durationMs,
          startedAt:
            started === undefined ? undefined : new Date(started).toISOString(),
          completedAt:
            completed === undefined
              ? undefined
              : new Date(completed).toISOString(),
          isError:
            (isCommand &&
              typeof item.exit_code === 'number' &&
              item.exit_code !== 0) ||
            item.status === 'failed' ||
            item.error != null ||
            object(item.result)?.isError === true,
        });
        if (
          started !== undefined &&
          completed !== undefined &&
          completed >= started
        )
          intervals.push({ source, span: [started, completed] });
        history.push({ role: 'tool', toolCallId: id });
      } else if (item.type === 'UserMessage' || item.type === 'AgentMessage') {
        const text =
          item.type === 'UserMessage'
            ? unescapeMarkdown(contentText(item.content))
            : contentText(item.content);
        const role = item.type === 'UserMessage' ? 'user' : 'assistant';
        if (text) history.push({ role, content: text });
        if (item.type === 'AgentMessage' && item.phase === 'final_answer')
          response = text;
      }
    } else if (
      event.type === 'response_item' &&
      (p.type === 'function_call' || p.type === 'custom_tool_call')
    ) {
      const id = string(p.call_id) ?? string(p.id);
      // item_completed records (other builds) own an id they share with a call.
      if (
        !id ||
        calls.has(id) ||
        nativeMessageIds.has(id) ||
        nativeMessageIds.has(string(p.id))
      )
        continue;
      const parsed = nativeResponseCall(
        p,
        id,
        outputs.get(id),
        event.timestamp,
        options.mcpServers ?? []
      );
      for (const [index, call] of parsed.calls.entries()) {
        calls.set(call.id!, call);
        nativeItemTypes.set(call.id!, string(p.type)!);
        if (index > 0) nestedIds.add(call.id!);
      }
      if (parsed.pending) pendingIds.add(id);
      if (parsed.span)
        intervals.push({ source: parsed.calls[0]!.source!, span: parsed.span });
      history.push({ role: 'tool', toolCallId: id });
    } else if (
      event.type === 'response_item' &&
      p.type === 'message' &&
      p.role === 'assistant' &&
      !nativeMessageIds.has(string(p.id))
    ) {
      const text = contentText(p.content);
      if (text) history.push({ role: 'assistant', content: text });
      if (p.phase === 'final_answer') response = text;
    }
  }
  response = string(end?.payload.last_agent_message) ?? response;
  // Builds that record nested MCP calls as timed McpToolCall items make the
  // references synthesized from exec input redundant; keep the native items.
  if (nestedIds.size && [...nativeItemTypes.values()].includes('McpToolCall')) {
    for (const id of nestedIds) {
      calls.delete(id);
      nativeItemTypes.delete(id);
    }
    nestedIds.clear();
  }
  // Untimed code-mode nested calls sort with their exec call.
  const sortKey = (call: LLMToolCall) =>
    time(
      call.startedAt ??
        (nestedIds.has(call.id!)
          ? calls.get(call.id!.replace(/#\d+$/, ''))?.startedAt
          : undefined)
    );
  const toolCalls = [...calls.values()].sort((a, b) => sortKey(a) - sortKey(b));
  const complete = !!end || !!aborted;
  const durationMs = number(end?.payload.duration_ms);
  // Partial turns: aborted duration, else elapsed native time so far.
  const lastMs = Math.max(...turn.map((event) => time(event.timestamp)));
  const partialDurationMs = end
    ? undefined
    : (number(aborted?.payload.duration_ms) ??
      (start?.timestamp ? Math.max(0, lastMs - time(start.timestamp)) : 0));
  const usage = usageFromRecords(
    turnUsage,
    usageRecords,
    durationMs ?? partialDurationMs
  );
  const mcpCalls = toolCalls.filter((call) => call.source === 'mcp');
  const clientCalls = toolCalls.filter((call) => call.source === 'builtin');
  // Code-mode nested calls have no own timing; their time is inside the exec call.
  const mcpDurationMs = sumToolDuration(mcpCalls);
  const mcpIntervals = intervals.filter(
    (interval) => interval.source === 'mcp'
  );
  const mcpWallDurationMs =
    mcpIntervals.length === mcpCalls.length
      ? intervalUnion(mcpIntervals.map((interval) => interval.span))
      : undefined;
  const toolWallDurationMs =
    intervals.length === toolCalls.length - nestedIds.size
      ? intervalUnion(intervals.map((interval) => interval.span))
      : undefined;
  const limitations = [
    'The client does not report USD cost; cost is omitted, not zero.',
    'LLM duration is turn elapsed time minus the union of all native tool intervals; it includes client overhead.',
    'Conversation history contains user/assistant messages and native tool results, not hidden reasoning.',
    'Confirmed ChatGPT Work cua_repl.js, CommandExecution, and Extension.web.search actions are built-in tools; unknown native MCP namespaces remain external MCP calls.',
  ];
  if (supersededRecords)
    limitations.push(
      `${supersededRecords} truncated native record(s) were rewritten by the client under the same ordinal; the rewritten record was used.`
    );
  if (nestedIds.size)
    limitations.push(
      'Some MCP calls were made through the code-mode exec runner; per-call arguments and latency are not separately reported, and nested calls are counted once per observed reference.'
    );
  if (!end)
    limitations.push(
      'Turn did not complete; tool calls and usage are partial.'
    );
  if (pendingIds.size)
    limitations.push(
      'Some native tool calls have no recorded output and are pending.'
    );
  if (!usage)
    limitations.push(
      'No complete native token-usage record was available for this turn.'
    );
  return {
    ...promptEvidence,
    sessionId,
    turnId,
    model: string(context?.model),
    reasoningEffort: string(context?.effort),
    startedAt: start?.timestamp,
    completedAt: end?.timestamp ?? aborted?.timestamp,
    complete,
    error: aborted ? 'ChatGPT turn was aborted.' : undefined,
    response,
    toolCalls,
    ...(modelCalls.length ? { modelCalls } : {}),
    conversationHistory: history,
    usage,
    mcpDurationMs,
    llmDurationMs:
      durationMs !== undefined && toolWallDurationMs !== undefined
        ? Math.max(0, durationMs - toolWallDurationMs)
        : undefined,
    telemetry: {
      models: string(context?.model) ? [string(context?.model)!] : undefined,
      reasoningEffort: string(context?.effort),
      ...(end ? {} : { partial: true }),
      resultCount: end ? 1 : 0,
      apiCallCount: usageRecords.size || undefined,
      inputTokens: usage?.inputTokens,
      outputTokens: usage?.outputTokens,
      cacheReadInputTokens: usage?.cacheReadInputTokens,
      cacheCreationInputTokens: usage?.cacheCreationInputTokens,
      reasoningOutputTokens: usage?.reasoningOutputTokens,
      durationMs,
      timeToFirstTokenMs: number(end?.payload.time_to_first_token_ms),
      mcpWallDurationMs,
      toolCallCount: toolCalls.length,
      toolErrorCount: toolCalls.filter((call) => call.isError).length,
      mcpToolCallCount: mcpCalls.length,
      mcpToolErrorCount: mcpCalls.filter((call) => call.isError).length,
      builtinToolCallCount: clientCalls.length,
      builtinToolErrorCount: clientCalls.filter((call) => call.isError).length,
      builtinToolDurationMs: sumToolDuration(clientCalls),
      toolWallDurationMs,
      toolProvenance: toolCalls.map((call) => ({
        id: call.id,
        source: call.source!,
        nativeServer: call.server,
        nativeTool: call.name,
        nativeItemType: nativeItemTypes.get(call.id!),
        ...(pendingIds.has(call.id!) ? { pending: true } : {}),
        ...(nestedIds.has(call.id!) ? { viaCodeMode: true } : {}),
      })),
    },
    limitations,
  };
}

/**
 * Convert a native `function_call` / `custom_tool_call` and its paired output.
 * Attribution uses only the native namespace, name, and executed_tool_calls;
 * tool-result text never changes provenance. The first call is the native call;
 * later calls are MCP calls referenced inside a code-mode `exec` runner.
 */
function nativeResponseCall(
  p: ObjectValue,
  id: string,
  outputEvent: Event | undefined,
  timestamp: string | undefined,
  configured: readonly string[]
): { calls: LLMToolCall[]; span?: [number, number]; pending: boolean } {
  const name = string(p.name);
  if (!name)
    throw new Error('Malformed native tool call in ChatGPT transcript.');
  const out = outputEvent?.payload;
  const outMeta = object(out?.internal_chat_message_metadata_passthrough);
  const executed = (
    Array.isArray(outMeta?.executed_tool_calls)
      ? outMeta.executed_tool_calls
      : []
  )
    .map((entry) => object(entry))
    .filter((entry): entry is ObjectValue => !!string(entry?.name));
  const startSec = number(
    object(p.internal_chat_message_metadata_passthrough)?.create_time
  );
  const endSec = number(outMeta?.create_time);
  const started =
    startSec !== undefined
      ? startSec * 1000
      : timestamp
        ? time(timestamp)
        : undefined;
  const completed =
    out === undefined
      ? undefined
      : endSec !== undefined
        ? endSec * 1000
        : outputEvent?.timestamp
          ? time(outputEvent.timestamp)
          : undefined;
  const span: [number, number] | undefined =
    started !== undefined && completed !== undefined && completed >= started
      ? [started, completed]
      : undefined;
  const output =
    out === undefined
      ? undefined
      : typeof out.output === 'string'
        ? out.output
        : JSON.stringify(out.output);
  const timing = {
    durationMs: span ? span[1] - span[0] : undefined,
    startedAt:
      started === undefined ? undefined : new Date(started).toISOString(),
    completedAt: span ? new Date(span[1]).toISOString() : undefined,
  };
  const isError = p.status === 'failed' || out?.status === 'failed';
  if (p.type === 'function_call') {
    const namespace = string(p.namespace);
    const split = namespace?.startsWith('mcp__')
      ? splitMcpName(`${namespace}__${name}`, configured)
      : undefined;
    const confirmed = executed.map((entry) =>
      splitMcpName(string(entry.name)!, configured)
    );
    if (
      split &&
      confirmed.some(
        (entry) =>
          entry && (entry.server !== split.server || entry.tool !== split.tool)
      )
    )
      throw new Error('Malformed native MCP call in ChatGPT transcript.');
    const parsedArgs = parseArguments(p.arguments);
    const argumentsValue =
      parsedArgs ?? object(executed[0]?.arguments) ?? ({} as ObjectValue);
    const source =
      !split || isChatgptBuiltinTool(split.server, split.tool)
        ? 'builtin'
        : 'mcp';
    return {
      calls: [
        {
          source,
          id,
          name: split?.tool ?? name,
          server: split?.server,
          ...(source === 'builtin'
            ? {
                rawName: split
                  ? `${split.server}.${split.tool}`
                  : namespace
                    ? `${namespace}.${name}`
                    : name,
              }
            : {}),
          arguments: argumentsValue,
          output,
          ...timing,
          isError,
        },
      ],
      span,
      pending: out === undefined,
    };
  }
  // custom_tool_call: never retain raw input (exec input is model-authored code).
  const input = string(p.input) ?? '';
  const referenced = [...input.matchAll(/\btools\.([A-Za-z0-9_]+)/g)].map(
    (match) => match[1]!
  );
  const executedNames = executed.map((entry) => string(entry.name)!);
  const nestedNames = [...new Set([...referenced, ...executedNames])];
  const nested: LLMToolCall[] = [];
  if (name === 'exec') {
    const mcpNames = nestedNames.filter((nestedName) =>
      splitMcpName(nestedName, configured)
    );
    for (const qualified of mcpNames) {
      const split = splitMcpName(qualified, configured)!;
      const runs = executed.filter((entry) => entry.name === qualified);
      for (const run of runs.length ? runs : [undefined]) {
        const builtin = isChatgptBuiltinTool(split.server, split.tool);
        nested.push({
          source: builtin ? 'builtin' : 'mcp',
          id: `${id}#${nested.length + 1}`,
          name: split.tool,
          server: split.server,
          rawName: builtin
            ? `${split.server}.${split.tool}`
            : `exec:${qualified}`,
          arguments: object(run?.arguments) ?? {},
          isError,
        });
      }
    }
  }
  return {
    calls: [
      {
        source: 'builtin',
        id,
        name,
        rawName: name,
        arguments: {
          ...(name === 'exec'
            ? {
                nestedTools: nestedNames.filter(
                  (nestedName) => !splitMcpName(nestedName, configured)
                ),
              }
            : {}),
          inputLength: input.length,
          inputSha256: createHash('sha256').update(input, 'utf8').digest('hex'),
        },
        output,
        ...timing,
        isError,
      },
      ...nested,
    ],
    span,
    pending: out === undefined,
  };
}

function parseArguments(value: unknown): ObjectValue | undefined {
  if (typeof value !== 'string') return object(value);
  try {
    return object(JSON.parse(value));
  } catch {
    return undefined;
  }
}

/**
 * A model response's call, from its usage record. Inputs are counted as MST
 * counts them: uncached, with cache reads and writes apart (OpenAI's input
 * total includes both).
 */
function modelCall(
  id: string,
  usage: ObjectValue,
  model: string | undefined,
  startedAt: string | undefined,
  record: Event
): ModelCall {
  const input = number(usage.input_tokens);
  const cacheRead = number(usage.cached_input_tokens);
  const cacheWrite = number(usage.cache_write_input_tokens);
  const output = number(usage.output_tokens);
  const reasoning = number(usage.reasoning_output_tokens);
  const start = startedAt ? time(startedAt) : NaN;
  const end = record.timestamp ? time(record.timestamp) : NaN;
  return {
    id,
    ...(model ? { model } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(record.timestamp ? { completedAt: record.timestamp } : {}),
    ...(Number.isFinite(start) && Number.isFinite(end)
      ? { durationMs: Math.max(0, end - start) }
      : {}),
    ...(input !== undefined
      ? {
          inputTokens: Math.max(
            0,
            input - (cacheRead ?? 0) - (cacheWrite ?? 0)
          ),
        }
      : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(cacheRead !== undefined ? { cacheReadInputTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined
      ? { cacheCreationInputTokens: cacheWrite }
      : {}),
    ...(reasoning !== undefined ? { reasoningOutputTokens: reasoning } : {}),
  };
}

function usageFromRecords(
  cumulative: ObjectValue | undefined,
  records: Map<string, ObjectValue>,
  durationMs: number | undefined
): UsageMetrics | undefined {
  let tokens = cumulative;
  if (!tokens && records.size) {
    tokens = {};
    for (const key of [
      'input_tokens',
      'output_tokens',
      'cached_input_tokens',
      'cache_write_input_tokens',
      'reasoning_output_tokens',
    ]) {
      const values = [...records.values()].map((record) => number(record[key]));
      if (values.every((value) => value !== undefined))
        tokens[key] = values.reduce((sum, value) => sum + value, 0);
    }
  }
  if (
    !tokens ||
    number(tokens.input_tokens) === undefined ||
    number(tokens.output_tokens) === undefined ||
    durationMs === undefined
  )
    return undefined;
  return {
    inputTokens: number(tokens.input_tokens)!,
    outputTokens: number(tokens.output_tokens)!,
    durationMs,
    cacheReadInputTokens: number(tokens.cached_input_tokens),
    cacheCreationInputTokens: number(tokens.cache_write_input_tokens),
    reasoningOutputTokens: number(tokens.reasoning_output_tokens),
  };
}
function sumToolDuration(calls: LLMToolCall[]): number | undefined {
  return calls.every((call) => call.durationMs !== undefined)
    ? calls.reduce((sum, call) => sum + call.durationMs!, 0)
    : undefined;
}

function intervalUnion(intervals: Array<[number, number]>): number {
  let total = 0;
  let end = 0;
  for (const [start, stop] of [...intervals].sort((a, b) => a[0] - b[0])) {
    total += Math.max(0, stop - Math.max(start, end));
    end = Math.max(end, stop);
  }
  return total;
}
function contentText(value: unknown): string {
  if (typeof value === 'string') return value;
  return Array.isArray(value)
    ? value.map((part) => string(object(part)?.text) ?? '').join('\n')
    : '';
}
/**
 * How the client's stored user message equals the submitted prompt. The app may
 * add one terminal LF. On Linux it may also backslash-escape Markdown
 * punctuation (observed: `ALL_TOOLS` stored as `ALL\\_TOOLS`) and wrap HTTP(S)
 * URLs in self-labelled Markdown links, escaping `&` as `\&` in the destination
 * only. With `promptWhitespace: lineEdges`, lines may also differ only in
 * line-edge spaces and tabs or blank lines (`native_whitespace_normalized`).
 * Any other difference is not a match.
 */
export type ChatgptPromptMatch =
  | 'exact'
  | 'native_terminal_lf'
  | 'native_markdown_escaped'
  | 'native_whitespace_normalized'
  | 'native_markdown_rendered';
function promptMatchKind(
  stored: string,
  prompt: string,
  options: ChatgptTranscriptPolicy
): ChatgptPromptMatch | undefined {
  const kind = serializedPromptMatchKind(stored, prompt, options);
  if (
    kind ||
    !options.nativeMarkdownEscapes ||
    options.promptWhitespace !== 'renderedText'
  )
    return kind;
  // Opt-in (`promptWhitespace: renderedText`): the app stored its own Markdown
  // serialization of the rendered prompt. Compare rendered content only, after
  // dropping verified self-labelled link destinations and numeric character
  // references, which carry no visible text of their own. Code-fence info
  // strings are dropped on both sides: the app labels code it fences (an
  // indented block, say) with a language of its own choosing.
  const key = renderedTextKey(withoutFenceInfo(prompt));
  return key !== '' &&
    renderedTextKey(withoutFenceInfo(renderedNativeText(stored))) === key
    ? 'native_markdown_rendered'
    : undefined;
}
/**
 * Text whose code-fence lines drop a one-token language label (`yaml`), keeping
 * only their fence; a comparison key input. Any other text on a fence line
 * (`~~~ Part 3 ~~~`) is content and stays. Lines indented 4+ are code, not fences.
 */
function withoutFenceInfo(text: string): string {
  return text.replace(
    /^([ \t]{0,3}(?:`{3,}|~{3,}))[ \t]*[\w+#.-]*[ \t]*$/gmu,
    '$1'
  );
}
/** A stored native message without self-labelled link destinations or numeric entities. */
function renderedNativeText(stored: string): string {
  return stored
    .replace(
      /\[([^[\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s()<>]+)\)/g,
      (link: string, label: string, destination: string) => {
        const text = unescapeMarkdown(label);
        const target = unescapeLinkDestination(destination);
        return target === text || target === `mailto:${text}` ? label : link;
      }
    )
    .replace(/&#(?:[xX][0-9a-fA-F]+|[0-9]+);/g, ' ');
}
function serializedPromptMatchKind(
  stored: string,
  prompt: string,
  options: ChatgptTranscriptPolicy
): ChatgptPromptMatch | undefined {
  if (stored === prompt) return 'exact';
  const body = stored.endsWith('\n') ? stored.slice(0, -1) : stored;
  if (body === prompt) return 'native_terminal_lf';
  if (!options.nativeMarkdownEscapes) return undefined;
  // Every remaining stored backslash must start a Markdown escape; after
  // removing only verified native serialization, the text must equal the prompt.
  if (!hasStrayBackslash(body) && unescapeMarkdown(body) === prompt)
    return 'native_markdown_escaped';
  // New serialization allowances apply only to plain text. Link syntax and
  // entities inside code or raw HTML are literal content, not equivalents:
  // one-line inline code spans are kept verbatim, and fences, multi-line or
  // unmatched backticks, block containers, and unescaped HTML are refused.
  // Linux preserves a line-final space, and a line's first leading space or
  // tab, as these exact entities. Decode only those observed positions and
  // spellings; never trim spaces or decode arbitrary HTML. A one-line code
  // span never starts or ends a line inside itself, so this cannot reach one.
  if (/^(?:[ \t]+|>|[-+*](?: |$)|\d+[.)](?: |$)|~{3,})/m.test(body))
    return undefined;
  const spaced = body
    .replace(/&#x20;(?=\n|$)/g, ' ')
    .replace(/(^|\n)&#x(20|9);/g, (_entity, start: string, code: string) =>
      code === '20' ? `${start} ` : `${start}\t`
    );
  const split = inlineCodeSplit(spaced);
  // With code present, whitespace allowances stay off: only verified links
  // and escapes outside the code may differ.
  const hasCode = split !== undefined && split.codes.length > 0;
  if (
    !split ||
    (hasCode && spaced !== body) ||
    split.texts.some((text) => /<[!/?A-Za-z]/.test(maskEscapes(text)))
  )
    return undefined;
  if (!hasStrayBackslash(spaced) && unescapeMarkdown(spaced) === prompt)
    return 'native_markdown_escaped';
  const texts = split.texts.map(nativePlainText);
  if (texts.some((text) => text === undefined)) return undefined;
  const nativeText = texts
    .map((text, index) => text! + (split.codes[index] ?? ''))
    .join('');
  if (nativeText === prompt) return 'native_markdown_escaped';
  if (hasCode) return undefined;
  // The Linux editor serializes observed plain paragraph boundaries as one LF,
  // even when the unchanged deep-link prompt separated them with two LFs.
  const paragraphs = plainPromptParagraphs(prompt);
  if (paragraphs && nativeText === paragraphs.join('\n'))
    return 'native_markdown_escaped';
  // Opt-in (`promptWhitespace: lineEdges`): the editor parsed the prompt as
  // Markdown and dropped line-edge spaces and blank lines, nothing else.
  if (
    options.promptWhitespace !== 'lineEdges' &&
    options.promptWhitespace !== 'renderedText'
  )
    return undefined;
  // The prompt is never blank (checked above), so neither is its key.
  return lineEdgeText(nativeText) === lineEdgeText(prompt)
    ? 'native_whitespace_normalized'
    : undefined;
}
/** Escaped ASCII punctuation the Linux app is observed to write. */
const MARKDOWN_ESCAPE = /\\[\\`*_{}[\]()#+.!:<>-]/g;
/**
 * Text with each escape replaced by one NUL, for syntax guards. Deleting it
 * instead would glue its neighbours into syntax (`<\_id>` into a tag,
 * `[x]\*(y)` into a link); NUL is no Markdown or HTML syntax character.
 */
function maskEscapes(text: string): string {
  return text.replace(MARKDOWN_ESCAPE, '\0');
}
/**
 * Plain text (outside code) with verified native autolinks unwrapped and
 * escapes removed; undefined when anything else remains.
 */
function nativePlainText(text: string): string | undefined {
  // Match link syntax before unescaping: escaped brackets are literal text,
  // not native autolinks. Do not unwrap images or titles; a nested link
  // leaves link syntax behind and is refused below. Email addresses are
  // autolinked as `[a@b.c](mailto:a@b.c)`.
  // Linux also stores `&` as `\&` in the destination only. Decode it there,
  // after the destination has been tokenized, never in labels or plain text.
  const unlinked = text
    .replace(
      /(?<![\\!])\[(https?:\/\/(?:\\[\\`*_{}[\]()#+.!:>-]|[^\s\\[\]()<>])+)\]\((https?:\/\/(?:\\[\\`*_{}[\]()#+.!:>&-]|[^\s\\[\]()<>])+)\)/g,
      (link: string, label: string, destination: string) => {
        const url = unescapeMarkdown(label);
        return url === unescapeLinkDestination(destination) && URL.canParse(url)
          ? label
          : link;
      }
    )
    .replace(
      /(?<![\\!])\[((?:\\[\\`*_{}[\]()#+.!:>-]|[^\s\\[\]()<>@])+@(?:\\[\\`*_{}[\]()#+.!:>-]|[^\s\\[\]()<>@])+)\]\(mailto:((?:\\[\\`*_{}[\]()#+.!:>&-]|[^\s\\[\]()<>])+)\)/g,
      (link: string, label: string, destination: string) => {
        const email = unescapeMarkdown(label);
        return email === unescapeLinkDestination(destination) &&
          /^[^\s@:/?#]+@[^\s@:/?#]+\.[^\s@:/?#]+$/.test(email)
          ? label
          : link;
      }
    );
  // Literal bracketed text (`[9:45 AM]`) is stored unescaped and may sit
  // beside an unwrapped link. Any remaining link syntax (inline, reference,
  // image, or definition) means a link was not, or not fully, unwrapped.
  // CommonMark allows no whitespace after `]`, so `[note] (x)` is text.
  if (
    hasStrayBackslash(unlinked) ||
    (unlinked !== text &&
      /\][([]|!\[|^ {0,3}\[[^\]]*\]:/m.test(maskEscapes(unlinked)))
  )
    return undefined;
  return unescapeMarkdown(unlinked);
}
/**
 * Split text around one-line inline code spans: a backtick run closed by the
 * next run of the same length on the same line. `codes[i]` follows
 * `texts[i]`. Undefined when a fence, a multi-line span, an unmatched
 * backtick, or an escaped backslash before a backtick leaves the code
 * boundaries unclear.
 */
function inlineCodeSplit(
  text: string
): { texts: string[]; codes: string[] } | undefined {
  if (/^ {0,3}`{3,}/m.test(text) || text.includes('\\\\`')) return undefined;
  const texts: string[] = [];
  const codes: string[] = [];
  let last = 0;
  for (const match of text.matchAll(
    /(?<![\\`])(`+)(?!`)([^\n]*?[^`\n])\1(?!`)/g
  )) {
    texts.push(text.slice(last, match.index));
    codes.push(match[0]);
    last = match.index + match[0].length;
  }
  texts.push(text.slice(last));
  return texts.some((part) => part.replace(/\\`/g, '').includes('`'))
    ? undefined
    : { texts, codes };
}
function unescapeMarkdown(text: string): string {
  return text.replace(/\\([\\`*_{}[\]()#+.!:<>-])/g, '$1');
}
function hasStrayBackslash(text: string): boolean {
  return text.replace(MARKDOWN_ESCAPE, '').includes('\\');
}
function unescapeLinkDestination(text: string): string {
  return text.replace(/\\([\\`*_{}[\]()#+.!:<>&-])/g, '$1');
}
function object(value: unknown): ObjectValue | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as ObjectValue)
    : undefined;
}
function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}
function time(value: string | undefined): number {
  return value ? Date.parse(value) : 0;
}
