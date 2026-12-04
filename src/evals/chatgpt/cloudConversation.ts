import { createHash } from 'node:crypto';
import {
  evaluateChatgptWeb,
  type ChatgptWebIdentity,
  type ChatgptWebIdentitySource,
} from '../chatgptSetup/webIdentity.js';
import type { LLMToolCall } from '../mstClient/types.js';
import { CloudRateLimitError, evaluateNativeCloud, type NativeCloudSource } from './nativeCloud.js';

const CLOUD_ERROR =
  'ChatGPT Cloud conversation could not be read from the pinned account.';
const MAX_CONVERSATIONS = 50;
const BUILTIN_WORK_APPS = new Set([
  'automations', 'chatgpt_space', 'openai_library', 'personal_context',
  'plugin_management', 'sites', 'work_pets',
]);

function directConnectorPath(path: string, connectorId: string): boolean {
  const segments = path.split('/');
  if (segments.length !== 4 || segments[0] !== '' ||
      segments[1] !== connectorId ||
      !/^[A-Za-z0-9_-]+$/.test(segments[3] ?? '')) return false;
  if (/^asdk_app_[A-Za-z0-9_-]+$/.test(connectorId))
    return /^link_[A-Za-z0-9_-]+$/.test(segments[2] ?? '');
  if (!/^connector_[A-Za-z0-9_-]+$/.test(connectorId)) return false;
  return /^link_[A-Za-z0-9_-]+$/.test(segments[2] ?? '') ||
    (connectorId === 'connector_openai_plugin_management' &&
      segments[2] === `implicit_link::${connectorId}`);
}

function directAppName(appName: string, connectorId: string): string | undefined {
  if (connectorId === 'connector_openai_plugin_management' &&
      appName === 'Plugin Management') return 'plugin_management';
  return /^[A-Za-z0-9_-]+$/.test(appName) ? appName : undefined;
}

export type CloudConversationSource = ChatgptWebIdentitySource | NativeCloudSource;

export interface CloudConversationSummary {
  id: string;
  createdAt: string;
  origin: string;
}

export interface CloudConversation {
  id: string;
  turnId?: string;
  createdAt: string;
  completedAt?: string;
  prompt: string;
  response?: string;
  model?: string;
  reasoningEffort?: string;
  complete: boolean;
  toolCalls: LLMToolCall[];
  limitations: string[];
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9-]{20,80}$/i.test(value);
}

/** Browser fetch keeps the web session token inside the signed-in tab. */
function expression(expected: ChatgptWebIdentity, id?: string): string {
  return `
(async () => {
  if (location.origin !== 'https://chatgpt.com') throw new Error('origin');
  const sessionResponse = await fetch('/api/auth/session', {
    credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    signal: AbortSignal.timeout(8000)
  });
  if (!sessionResponse.ok) throw new Error('session');
  const sessionText = await sessionResponse.text();
  if (sessionText.length > 1048576) throw new Error('session-size');
  const session = JSON.parse(sessionText);
  if (session?.account?.id !== ${JSON.stringify(expected.accountId)} ||
      session?.account?.organizationId !== ${JSON.stringify(expected.organizationId)} ||
      session?.user?.email?.toLowerCase() !== ${JSON.stringify(expected.email.toLowerCase())} ||
      typeof session?.accessToken !== 'string') throw new Error('identity');
  const headers = {
    authorization: 'Bearer ' + session.accessToken,
    'chatgpt-account-id': session.account.id
  };
  const url = ${id ? JSON.stringify(`/backend-api/conversations/${id}`) : JSON.stringify(`/backend-api/conversations?offset=0&limit=${MAX_CONVERSATIONS}`)};
  const response = await fetch(url, {
    credentials: 'same-origin', headers, cache: 'no-store', redirect: 'error',
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw new Error('conversation');
  const body = await response.text();
  if (body.length > 4194304) throw new Error('conversation-size');
  const data = JSON.parse(body);
  ${id ? `
  if (!Array.isArray(data.messages) || data.messages.length > 200)
    throw new Error('message-count');
  if (data.messages.some(m =>
    Array.isArray(m.metadata?.dil_v2_reasoning?.appData?.items) &&
    m.metadata.dil_v2_reasoning.appData.items.length > 200
  )) throw new Error('tool-count');
  return {
    id: data.conversation_id,
    createdAt: typeof data.create_time === 'number'
      ? new Date(data.create_time * 1000).toISOString() : data.create_time,
    origin: data.conversation_origin,
    messages: data.messages.map(m => ({
      id: m.id,
      role: m.author?.role,
      recipient: m.recipient,
      channel: m.channel,
      createdAt: typeof m.create_time === 'number'
        ? new Date(m.create_time * 1000).toISOString() : m.create_time,
      status: m.status,
      endTurn: m.end_turn,
      parts: Array.isArray(m.content?.parts) ? m.content.parts
        .filter(p => typeof p === 'string').map(p => {
          if (p.length > 100000) throw new Error('part-size');
          return p;
        }) : [],
      model: m.metadata?.model_slug,
      effort: m.metadata?.thinking_effort,
      turnId: m.metadata?.turn_id,
      connectorPath: m.recipient === 'api_tool.call_tool'
        ? (() => {
            if (typeof m.metadata?.connector_tool_payload !== 'string')
              throw new Error('connector-payload');
            const payload = JSON.parse(m.metadata.connector_tool_payload);
            return payload?.path;
          })()
        : undefined,
      invokedResource: m.author?.role === 'tool' && m.metadata?.invoked_resource
        ? {
            resourceUri: m.metadata.invoked_resource.resource_uri,
            connectorId: m.metadata.invoked_resource.connector_id,
            appName: m.metadata.invoked_resource.app_name
          } : undefined,
      toolCount: m.metadata?.dil_v2_reasoning?.appData?.tool_count,
      tools: Array.isArray(m.metadata?.dil_v2_reasoning?.appData?.items)
        ? m.metadata.dil_v2_reasoning.appData.items.map(item => ({
          id: item.id, type: item.type, connectorId: item.connectorId,
          toolName: item.toolName, label: item.label
        })) : []
    }))
  };` : `
  return {
    items: Array.isArray(data.items) ? data.items.slice(0, ${MAX_CONVERSATIONS}).map(item => ({
      id: item.id, createdAt: item.create_time, origin: item.conversation_origin
    })) : null
  };`}
})()`;
}

export async function listCloudConversations(
  source: CloudConversationSource,
  expected: ChatgptWebIdentity
): Promise<CloudConversationSummary[]> {
  let value: unknown;
  try {
    value = source.kind === 'native'
      ? await evaluateNativeCloud(source, expected)
      : await evaluateChatgptWeb(source, expression(expected));
  } catch (error) {
    if (error instanceof CloudRateLimitError) throw error;
    throw new Error(CLOUD_ERROR);
  }
  if (!record(value) || !Array.isArray(value.items))
    throw new Error(CLOUD_ERROR);
  const items: CloudConversationSummary[] = [];
  for (const item of value.items) {
    if (
      !record(item) || !validId(item.id) ||
      typeof item.createdAt !== 'string' ||
      item.origin !== null && typeof item.origin !== 'string'
    ) throw new Error(CLOUD_ERROR);
    items.push({ id: item.id, createdAt: item.createdAt, origin: item.origin ?? '' });
  }
  return items;
}

export async function readCloudConversation(
  source: CloudConversationSource,
  expected: ChatgptWebIdentity,
  id: string
): Promise<CloudConversation> {
  if (!validId(id)) throw new Error(CLOUD_ERROR);
  let value: unknown;
  try {
    value = source.kind === 'native'
      ? await evaluateNativeCloud(source, expected, id)
      : await evaluateChatgptWeb(source, expression(expected, id));
  } catch (error) {
    if (error instanceof CloudRateLimitError) throw error;
    throw new Error(CLOUD_ERROR);
  }
  if (
    !record(value) || value.id !== id || value.origin !== 'tpp' ||
    typeof value.createdAt !== 'string' || !Array.isArray(value.messages) ||
    value.messages.length > 200
  ) throw new Error(CLOUD_ERROR);
  const messages = value.messages;
  const users = messages.filter(m => record(m) && m.role === 'user');
  if (users.length !== 1 || !record(users[0]) || !Array.isArray(users[0].parts) ||
      users[0].parts.length !== 1 || typeof users[0].parts[0] !== 'string')
    throw new Error(CLOUD_ERROR);
  const final = messages.slice().reverse().find((m: unknown) =>
    record(m) && m.role === 'assistant' && m.channel === 'final' &&
    m.endTurn === true && m.status === 'finished_successfully'
  );
  const toolCalls: LLMToolCall[] = [];
  let declaredCount = 0;
  let observedCount = 0;
  let model: string | undefined;
  let effort: string | undefined;
  for (const message of messages) {
    if (!record(message)) throw new Error(CLOUD_ERROR);
    if (message.role === 'assistant') {
      if (typeof message.model === 'string') model = message.model;
      if (typeof message.effort === 'string') effort = message.effort;
    }
    if (!Array.isArray(message.tools)) throw new Error(CLOUD_ERROR);
    const count = message.toolCount;
    if (count !== undefined && (!Number.isInteger(count) || Number(count) < 0))
      throw new Error(CLOUD_ERROR);
    declaredCount += Number(count ?? 0);
    for (const tool of message.tools) {
      if (!record(tool) || typeof tool.type !== 'string') throw new Error(CLOUD_ERROR);
      observedCount += 1;
      if (tool.type === 'connector_call') {
        if (typeof tool.toolName !== 'string' ||
            !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(tool.toolName) ||
            typeof tool.connectorId !== 'string') throw new Error(CLOUD_ERROR);
        const [server, name] = tool.toolName.split('.');
        if (!server || !name) throw new Error(CLOUD_ERROR);
        toolCalls.push({
          source: 'mcp',
          server: BUILTIN_WORK_APPS.has(server) ? 'codex_apps' : server,
          name: BUILTIN_WORK_APPS.has(server) ? tool.toolName : name,
          rawName: tool.toolName,
          arguments: {},
          ...(typeof tool.id === 'string' ? { id: tool.id } : {}),
        });
      } else {
        if (tool.connectorId !== undefined && tool.connectorId !== null)
          throw new Error(CLOUD_ERROR);
        if (typeof tool.toolName !== 'string' && typeof tool.label !== 'string')
          throw new Error(CLOUD_ERROR);
        toolCalls.push({
          source: 'builtin', name: String(tool.toolName ?? tool.label),
          arguments: {},
          ...(typeof tool.id === 'string' ? { id: tool.id } : {}),
        });
      }
    }
  }
  if (declaredCount !== observedCount) throw new Error(CLOUD_ERROR);
  const directCalls: LLMToolCall[] = [];
  const directResults = messages
    .filter(m => record(m) && m.role === 'tool' && m.invokedResource !== undefined)
    .map(m => (m as Record<string, unknown>).invokedResource);
  const usedResults = new Set<number>();
  for (const message of messages) {
    if (!record(message) || message.recipient !== 'api_tool.call_tool') continue;
    const path = message.connectorPath;
    if (typeof path !== 'string') throw new Error(CLOUD_ERROR);
    const resultIndex = directResults.findIndex((result, index) =>
      !usedResults.has(index) && record(result) && result.resourceUri === path
    );
    if (resultIndex < 0) throw new Error(CLOUD_ERROR);
    usedResults.add(resultIndex);
    const result = directResults[resultIndex];
    if (!record(result) || typeof result.appName !== 'string' ||
        typeof result.connectorId !== 'string' ||
        !directConnectorPath(path, result.connectorId))
      throw new Error(CLOUD_ERROR);
    const appName = directAppName(result.appName, result.connectorId);
    if (!appName) throw new Error(CLOUD_ERROR);
    const name = path.slice(path.lastIndexOf('/') + 1);
    const builtIn = BUILTIN_WORK_APPS.has(appName);
    directCalls.push({
      source: 'mcp',
      server: builtIn ? 'codex_apps' : appName,
      name: builtIn ? `${appName}.${name}` : name,
      rawName: `${appName}.${name}`, arguments: {},
      ...(typeof message.id === 'string' ? { id: message.id } : {}),
    });
  }
  if (directResults.length !== usedResults.size) throw new Error(CLOUD_ERROR);
  if (directCalls.length && toolCalls.some(c => c.source === 'mcp')) {
    const summaryNames = toolCalls.filter(c => c.source === 'mcp')
      .map(c => c.rawName).sort();
    const directNames = directCalls.map(c => c.rawName).sort();
    if (JSON.stringify(summaryNames) !== JSON.stringify(directNames))
      throw new Error(CLOUD_ERROR);
  }
  const observedCalls = directCalls.length
    ? [...directCalls, ...toolCalls.filter(c => c.source === 'builtin')]
    : toolCalls;
  const response = record(final) && Array.isArray(final.parts) &&
    final.parts.length === 1 && typeof final.parts[0] === 'string'
      ? final.parts[0] : undefined;
  return {
    id,
    ...(record(final) && typeof final.turnId === 'string' &&
      final.turnId.length > 0 ? { turnId: final.turnId } : {}),
    createdAt: value.createdAt,
    ...(record(final) && typeof final.createdAt === 'string'
      ? { completedAt: final.createdAt } : {}),
    prompt: users[0].parts[0],
    ...(response ? { response } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { reasoningEffort: effort } : {}),
    complete: Boolean(response),
    toolCalls: observedCalls,
    limitations: [
      'Cloud conversation connector evidence contains names, but not arguments, results, timing or token usage.',
    ],
  };
}

export function cloudPromptHash(prompt: string): string {
  return createHash('sha256').update(prompt, 'utf8').digest('hex');
}
