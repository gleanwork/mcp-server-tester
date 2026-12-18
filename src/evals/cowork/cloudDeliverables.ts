/**
 * What a first-party (claude.ai) Cowork task delivered outside its outputs
 * folder, read from its events: the Artifacts it published to claude.ai, the
 * Claude Docs docs it created, the inline widgets it drew in the chat, and
 * the files it sent the user from elsewhere in its sandbox. Also the text its
 * Write and Edit calls left in each file, which stands in for a file
 * claude.ai refuses to serve.
 *
 * This module only reads events and renders pages; `cloudOutputs.ts` saves
 * the files and `claudeAiFrames.ts` reads Artifacts and docs from claude.ai.
 */
import { posix } from 'node:path';
import type { CloudSessionEvent } from './claudeAi.js';

/** A published Artifact's or a doc's link. Group 1 is its URL ID. */
export const CLAUDE_ARTIFACT_URL =
  /^https:\/\/claude\.ai\/artifact\/([A-Za-z0-9]{10,40})$/;
/** An Artifact's or a doc's ID in claude.ai's artifact service. */
export const CLAUDE_ARTIFACT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Where a published Artifact's served files go in `outputs/`, by URL ID. */
export const PUBLISHED_ARTIFACTS_DIR = 'claude-artifacts';
/** Where a created doc's HTML page goes in `outputs/`, by URL ID. */
export const CLAUDE_DOCS_DIR = 'claude-docs';
/** Where a shown widget's HTML page goes in `outputs/`. */
export const INLINE_WIDGETS_DIR = 'claude-widgets';

/**
 * Claude Desktop names the Claude Docs MCP server Claude_Docs. Older builds
 * name every claude.ai connector by a UUID, so there a UUID-named server is
 * taken to be Claude Docs once one of its calls creates a doc. Any other
 * server's look-alike verdict names no doc: an MCP server the task calls
 * chooses its own results.
 */
const CLAUDE_DOCS_SERVER = 'Claude_Docs';
/** claude.ai's Artifact tools' MCP server (`publish_files`, Dec 2026). */
const ARTIFACTS_SERVER = 'claude-artifacts';
/** How older builds name a claude.ai connector's MCP server: a UUID. */
const CONNECTOR_SERVER_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHOW_WIDGET_TOOL = 'mcp__visualize__show_widget';
/**
 * claude.ai's chart tool (`mcp__widgets__chart_display_v0`, Dec 2026): a
 * chart spec, not HTML, that claude.ai draws itself.
 */
const CHART_WIDGET_TOOL = /^mcp__widgets__chart_display_v\d+$/;
const SEND_USER_FILE_TOOL = 'SendUserFile';
const UNSAFE_FILE_NAME = /[^A-Za-z0-9._-]+/g;
const HTML_DOCUMENT = /^\s*(?:<!doctype\s+html|<html[\s>])/i;
/**
 * Claude Docs markup is close to HTML: these elements keep their tag, a `p`
 * with a `heading` level becomes that heading, and every other element keeps
 * only its text and children, so no doc text is dropped.
 */
const CLAUDE_DOC_HTML_TAGS = new Set([
  'p',
  'b',
  'ul',
  'li',
  'table',
  'tr',
  'th',
  'td',
]);
const HTML_HEADING_LEVELS = new Set(['1', '2', '3', '4', '5', '6']);
const CLAUDE_DOC_STYLE =
  'body{margin:16px;font-family:system-ui,sans-serif}' +
  'table{border-collapse:collapse}th,td{border:1px solid #ccc;padding:4px 8px;text-align:left}';
/**
 * Claude's page defines the design tokens widget code styles with. These are
 * the light-mode values the visualize guide documents for its text, hairline
 * and corner tokens, plus its screen-reader-only class.
 */
const WIDGET_FALLBACK_STYLE =
  ':root{--text-primary:rgb(0 0 0/90%);--text-secondary:rgb(0 0 0/60%);--text-muted:rgb(0 0 0/46.5%);' +
  '--border:rgb(0 0 0/8%);--radius:8px}' +
  'body{margin:16px;font-family:system-ui,sans-serif;color:var(--text-primary)}' +
  '.sr-only{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);' +
  'white-space:nowrap;border:0}';

/** An Artifact the task published, with its last published version. */
export interface CloudArtifactRef {
  url: string;
  artifactId: string;
  title?: string;
  publishedVersion?: string;
}

/** A Claude Docs doc the task created, with the newest revision it saw. */
export interface CloudDocRef {
  url: string;
  artifactId: string;
  title?: string;
  sessionRevision?: number;
}

/** A widget the task drew in the chat. */
export interface CloudWidget {
  title: string;
  code: string;
}

/**
 * A file the task sent the user from outside its outputs folder: its text as
 * the task's Write and Edit calls left it at its last send (undefined when
 * they can't rebuild it) and the size SendUserFile reported.
 */
export interface CloudSentFile {
  path: string;
  text?: string;
  size?: number;
}

/** What claude.ai serves for a published Artifact; file content is base64. */
export type CloudArtifactRead =
  | {
      status: 'ok';
      title?: string;
      servedVersion: string;
      coworkSessions: string[];
      files: { path: string; content?: string; reason?: string }[];
    }
  | { status: 'error'; reason: string };

/** What claude.ai serves for a Claude Docs doc: its markup and revision. */
export type CloudDocRead =
  | { status: 'ok'; rev: number; doc: string }
  | { status: 'error'; reason: string };

type Record_ = Record<string, unknown>;

function isRecord(value: unknown): value is Record_ {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

function messageItems(payload: Record_ | undefined): Record_[] {
  const message = payload?.message;
  const content = isRecord(message) ? message.content : undefined;
  return Array.isArray(content) ? content.filter(isRecord) : [];
}

/** The structured result Claude records beside a tool result message. */
function toolUseResult(payload: Record_ | undefined): Record_ | undefined {
  const result = payload?.type === 'user' ? payload.tool_use_result : undefined;
  return isRecord(result) ? result : undefined;
}

/**
 * The Artifact fields of a structured result. claude.ai's `publish_files`
 * (Dec 2026) puts only `url`, `artifact_id` and `title` there, and `owned`
 * and `version` in the JSON of its first text content.
 */
function artifactResult(result: Record_ | undefined): Record_ | undefined {
  if (result?.owned === true) return result;
  if (!result || !Array.isArray(result.content)) return undefined;
  for (const item of result.content) {
    if (
      !isRecord(item) ||
      item.type !== 'text' ||
      typeof item.text !== 'string'
    )
      continue;
    let text: unknown;
    try {
      text = JSON.parse(item.text);
    } catch {
      continue;
    }
    if (!isRecord(text) || text.owned !== true) continue;
    // The result's own fields win; the text names the version.
    const merged: Record_ = { ...text, artifact_id: text.slug, ...result };
    merged.owned = true;
    merged.version = result.version ?? text.version;
    return merged;
  }
  return undefined;
}

/**
 * Notes each tool call's name by its ID when `payload` is the assistant's;
 * true when it is.
 */
function noteToolNames(
  payload: Record_ | undefined,
  names: Map<string, unknown>
): boolean {
  if (payload?.type !== 'assistant') return false;
  for (const item of messageItems(payload))
    if (item.type === 'tool_use' && typeof item.id === 'string')
      names.set(item.id, item.name);
  return true;
}

/** Whether a user event's tool results answer a call `isTool` accepts. */
function answersTool(
  payload: Record_ | undefined,
  names: ReadonlyMap<string, unknown>,
  isTool: (name: unknown) => boolean
): boolean {
  return messageItems(payload).some(
    (item) =>
      item.type === 'tool_result' &&
      typeof item.tool_use_id === 'string' &&
      isTool(names.get(item.tool_use_id))
  );
}

/** One of claude.ai's Artifact tools, which alone name an owned Artifact. */
function isArtifactTool(name: unknown): boolean {
  const server = mcpServer(name);
  return (
    server === ARTIFACTS_SERVER ||
    (server !== undefined && CONNECTOR_SERVER_ID.test(server))
  );
}

/**
 * Artifacts the task owns, from the Artifact tool's structured results, in
 * first-seen order. Reads and quickstarts carry no owned `artifact_id`; the
 * last publish names the final version. Another tool's result names no
 * Artifact, whatever it holds.
 */
export function cloudPublishedArtifacts(
  events: readonly CloudSessionEvent[]
): CloudArtifactRef[] {
  const toolNames = new Map<string, unknown>();
  const found = new Map<string, CloudArtifactRef>();
  for (const { payload } of events) {
    if (
      noteToolNames(payload, toolNames) ||
      !answersTool(payload, toolNames, isArtifactTool)
    )
      continue;
    const result = artifactResult(toolUseResult(payload));
    if (!result) continue;
    const { url, artifact_id: artifactId, version, title } = result;
    if (
      typeof url !== 'string' ||
      !CLAUDE_ARTIFACT_URL.test(url) ||
      typeof artifactId !== 'string' ||
      !CLAUDE_ARTIFACT_ID.test(artifactId)
    )
      continue;
    const entry = found.get(artifactId) ?? { url, artifactId };
    found.set(artifactId, entry);
    if (typeof version === 'string') entry.publishedVersion = version;
    if (typeof title === 'string') entry.title = title;
  }
  return [...found.values()];
}

/** The MCP server an `mcp__<server>__<tool>` name belongs to. */
function mcpServer(name: unknown): string | undefined {
  if (typeof name !== 'string' || !name.startsWith('mcp__')) return;
  const rest = name.slice('mcp__'.length);
  const at = rest.indexOf('__');
  return at > 0 && at + 2 < rest.length ? rest.slice(0, at) : undefined;
}

/** The JSON object text opens with, ahead of any prose after it. */
function leadingJsonObject(text: string): Record_ | undefined {
  const start = text.length - text.trimStart().length;
  if (text[start] !== '{') return;
  let depth = 0;
  let quoted = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === '\\') index++;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{' || char === '[') depth++;
    else if ((char === '}' || char === ']') && --depth === 0) {
      try {
        const value: unknown = JSON.parse(text.slice(start, index + 1));
        return isRecord(value) ? value : undefined;
      } catch {
        return;
      }
    }
  }
  return;
}

/** The JSON verdict a Claude Docs result opens with. */
function claudeDocsVerdict(content: unknown): Record_ | undefined {
  const text = Array.isArray(content)
    ? (content as unknown[]).filter(isRecord).find((item) => 'text' in item)
        ?.text
    : content;
  return typeof text === 'string' ? leadingJsonObject(text) : undefined;
}

/** The new doc's ID, link and URL ID when a verdict shows its call created it. */
function createdDoc(
  result: Record_
): { artifactId: string; url: string; urlId: string } | undefined {
  const frame = isRecord(result.frame) ? result.frame : {};
  const created = isRecord(result.created) ? result.created : {};
  const { slug, url } = frame;
  const match =
    typeof url === 'string' ? CLAUDE_ARTIFACT_URL.exec(url) : undefined;
  if (
    created.verdict === 'allow' &&
    created.minted === slug &&
    typeof slug === 'string' &&
    CLAUDE_ARTIFACT_ID.test(slug) &&
    match
  )
    return { artifactId: slug, url: match[0], urlId: match[1]! };
  return;
}

/** Each allowed Claude Docs call's input and verdict, in result order. */
function claudeDocsResults(
  events: readonly CloudSessionEvent[]
): { input: Record_; result: Record_ }[] {
  const calls = new Map<string, { server: string; input: Record_ }>();
  const results: { server: string; input: Record_; result: Record_ }[] = [];
  for (const { payload } of events)
    for (const item of messageItems(payload)) {
      const server = mcpServer(item.name);
      if (
        payload?.type === 'assistant' &&
        item.type === 'tool_use' &&
        typeof item.id === 'string' &&
        server !== undefined &&
        isRecord(item.input)
      )
        calls.set(item.id, { server, input: item.input });
      else if (
        payload?.type === 'user' &&
        item.type === 'tool_result' &&
        item.is_error !== true &&
        typeof item.tool_use_id === 'string'
      ) {
        const call = calls.get(item.tool_use_id);
        const result = claudeDocsVerdict(item.content);
        if (call && result?.verdict === 'allow')
          results.push({ ...call, result });
      }
    }
  const servers = new Set([CLAUDE_DOCS_SERVER]);
  for (const { server, result } of results)
    if (CONNECTOR_SERVER_ID.test(server) && createdDoc(result))
      servers.add(server);
  return results.filter(({ server }) => servers.has(server));
}

/**
 * Claude Docs docs the task created, in creation order, each with the newest
 * revision the task wrote or read. claude.ai never lists a session among a
 * doc's editors, so the create call's own result shows a doc is the task's:
 * `created.minted` names the new doc and `frame` gives its link. Later calls
 * address the doc by its ID or URL ID.
 */
export function cloudCreatedDocs(
  events: readonly CloudSessionEvent[]
): CloudDocRef[] {
  const docs = new Map<string, CloudDocRef>();
  const aliases = new Map<string, string>();
  for (const { input, result } of claudeDocsResults(events)) {
    const container = isRecord(input.container) ? input.container : {};
    const frame = isRecord(result.frame) ? result.frame : {};
    const created = createdDoc(result);
    if (created && !docs.has(created.artifactId)) {
      const create = isRecord(container.create) ? container.create : {};
      const name = typeof create.name === 'string' ? create.name.trim() : '';
      docs.set(created.artifactId, {
        url: created.url,
        artifactId: created.artifactId,
        ...(name ? { title: name } : {}),
      });
      aliases.set(created.artifactId, created.artifactId);
      aliases.set(created.urlId, created.artifactId);
    }
    const key = typeof frame.slug === 'string' ? frame.slug : container.id;
    const doc =
      typeof key === 'string' ? docs.get(aliases.get(key) ?? '') : undefined;
    const acks = Array.isArray(result.acks) ? result.acks : [];
    const revisions = [
      result.rev,
      ...acks.map((ack) => (isRecord(ack) ? ack.rev : undefined)),
    ].filter(isInteger);
    if (doc && revisions.length)
      doc.sessionRevision = Math.max(doc.sessionRevision ?? 0, ...revisions);
  }
  return [...docs.values()];
}

/**
 * Inline widgets the task drew, in drawing order; a redraw is its own entry,
 * as in the chat. Only a call whose result is not an error was drawn.
 */
export function cloudShownWidgets(
  events: readonly CloudSessionEvent[]
): CloudWidget[] {
  const shown = new Set<string>();
  for (const { payload } of events)
    if (payload?.type === 'user')
      for (const item of messageItems(payload))
        if (
          item.type === 'tool_result' &&
          item.is_error !== true &&
          typeof item.tool_use_id === 'string'
        )
          shown.add(item.tool_use_id);
  const widgets: CloudWidget[] = [];
  for (const { payload } of events)
    if (payload?.type === 'assistant')
      for (const item of messageItems(payload)) {
        if (
          item.type !== 'tool_use' ||
          typeof item.id !== 'string' ||
          !shown.has(item.id) ||
          !isRecord(item.input)
        )
          continue;
        if (
          typeof item.name === 'string' &&
          CHART_WIDGET_TOOL.test(item.name)
        ) {
          const title =
            typeof item.input.title === 'string' ? item.input.title.trim() : '';
          widgets.push({ title, code: chartWidgetCode(title, item.input) });
          continue;
        }
        if (item.name !== SHOW_WIDGET_TOOL) continue;
        const { widget_code: code, title } = item.input;
        if (typeof code === 'string' && code.trim())
          widgets.push({
            title: typeof title === 'string' ? title.trim() : '',
            code,
          });
      }
  return widgets;
}

/**
 * Text files as the task's Write and Edit results left them, by absolute
 * path; null when an edit can't be replayed.
 */
export function cloudRebuiltFiles(
  events: readonly CloudSessionEvent[]
): Map<string, string | null> {
  const contents = new Map<string, string | null>();
  for (const { payload } of events) {
    const result = toolUseResult(payload);
    if (
      !result ||
      typeof result.filePath !== 'string' ||
      !result.filePath.startsWith('/')
    )
      continue;
    const path = posix.normalize(result.filePath);
    if (
      (result.type === 'create' || result.type === 'update') &&
      typeof result.content === 'string'
    ) {
      contents.set(path, result.content);
      continue;
    }
    const { oldString: old, newString: replacement } = result;
    const base = contents.has(path) ? contents.get(path) : result.originalFile;
    if (
      typeof old === 'string' &&
      typeof replacement === 'string' &&
      typeof base === 'string' &&
      base.includes(old)
    )
      contents.set(
        path,
        result.replaceAll === true
          ? base.replaceAll(old, () => replacement)
          : base.replace(old, () => replacement)
      );
    else contents.set(path, null);
  }
  return contents;
}

/**
 * Files the task sent the user with SendUserFile from outside its outputs
 * folder, by path, as of each one's last send. A sent output (`isOutput`) is
 * already read as an output.
 */
export function cloudSentFiles(
  events: readonly CloudSessionEvent[],
  isOutput: (path: string) => boolean
): CloudSentFile[] {
  const toolNames = new Map<string, unknown>();
  const sent = new Map<string, CloudSentFile>();
  for (const [index, { payload }] of events.entries()) {
    if (noteToolNames(payload, toolNames)) continue;
    const attachments = toolUseResult(payload)?.attachments;
    if (
      !Array.isArray(attachments) ||
      !answersTool(payload, toolNames, (name) => name === SEND_USER_FILE_TOOL)
    )
      continue;
    let texts: Map<string, string | null> | undefined;
    for (const attachment of attachments) {
      if (!isRecord(attachment) || typeof attachment.path !== 'string')
        continue;
      const path = posix.normalize(attachment.path);
      if (!path.startsWith('/') || isOutput(path)) continue;
      texts ??= cloudRebuiltFiles(events.slice(0, index + 1));
      const text = texts.get(path);
      sent.set(path, {
        path,
        ...(typeof text === 'string' ? { text } : {}),
        ...(isInteger(attachment.size) ? { size: attachment.size } : {}),
      });
    }
  }
  return [...sent.values()];
}

/** A file name stem from a title: safe characters only, at most 100. */
export function safeFileStem(title: string, fallback: string): string {
  return (
    title
      .replace(UNSAFE_FILE_NAME, '-')
      .slice(0, 100)
      .replace(/^[.-]+|[.-]+$/g, '') || fallback
  );
}

/** A relative path with no empty, `.` or `..` part and no backslash. */
export function isSafeRelativePath(value: string): boolean {
  return (
    value !== '' &&
    !value.startsWith('/') &&
    !value.includes('\\') &&
    value
      .split('/')
      .every((part) => part !== '' && part !== '.' && part !== '..')
  );
}

/**
 * Whether `name` is, sits under, or contains one of `existing`, so writing
 * it would fail or overwrite. Compared case-insensitively: the default macOS
 * filesystem writes two such names to one path.
 */
export function collidesWith(
  name: string,
  existing: Iterable<string>
): boolean {
  const folded = name.toLowerCase();
  const parts = folded.split('/');
  const parents = new Set(
    parts.slice(1).map((_, index) => parts.slice(0, index + 1).join('/'))
  );
  for (const other of existing) {
    const otherFolded = other.toLowerCase();
    if (
      otherFolded === folded ||
      parents.has(otherFolded) ||
      otherFolded.startsWith(`${folded}/`)
    )
      return true;
  }
  return false;
}

function escapeHtml(text: string, quotes = false): string {
  const escaped = text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
  return quotes
    ? escaped.replaceAll('"', '&quot;').replaceAll("'", '&#x27;')
    : escaped;
}

/**
 * A chart claude.ai drew from a spec, as HTML: its title, its data as a
 * table (a row per x-axis label, a column per series) when the spec has that
 * shape, and the spec itself, which a reader can redraw it from.
 */
function chartWidgetCode(title: string, spec: Record_): string {
  const cell = (value: unknown) =>
    escapeHtml(
      typeof value === 'string' || typeof value === 'number'
        ? String(value)
        : ''
    );
  const axis = (key: string): Record_ => {
    const value = spec[key];
    return isRecord(value) ? value : {};
  };
  const labels = axis('x_axis').data;
  const series = Array.isArray(spec.series)
    ? spec.series.filter(
        (item): item is Record_ => isRecord(item) && Array.isArray(item.values)
      )
    : [];
  let html = title ? `<h1>${escapeHtml(title)}</h1>\n` : '';
  if (Array.isArray(labels) && series.length) {
    html +=
      `<table>\n<tr><th>${cell(axis('x_axis').title)}</th>` +
      series.map((item) => `<th>${cell(item.name)}</th>`).join('') +
      '</tr>\n';
    labels.forEach((label, index) => {
      html +=
        `<tr><th>${cell(label)}</th>` +
        series
          .map((item) => `<td>${cell((item.values as unknown[])[index])}</td>`)
          .join('') +
        '</tr>\n';
    });
    html += '</table>\n';
  }
  return html + `<pre>${escapeHtml(JSON.stringify(spec, null, 2))}</pre>\n`;
}

/**
 * Widget code is a fragment Claude renders inside its own page; wrap it so
 * the file opens on its own. Its content and scripts are kept as drawn, and
 * a widget that is already a whole page is kept unchanged.
 */
export function inlineWidgetPage(title: string, code: string): string {
  if (HTML_DOCUMENT.test(code)) return code;
  return (
    '<!DOCTYPE html>\n<html>\n<head>\n<meta charset="utf-8">\n' +
    `<title>${escapeHtml(title || 'Claude widget', true)}</title>\n<style>${WIDGET_FALLBACK_STYLE}</style>\n` +
    `</head>\n<body>\n${code}\n</body>\n</html>\n`
  );
}

interface XmlElement {
  tag: string;
  attributes: Map<string, string>;
  children: (XmlElement | string)[];
}

const XML_NAME = /[A-Za-z_:][-A-Za-z0-9_:.]*/y;
const XML_ENTITIES: Readonly<Record<string, string>> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
};

/** Thrown for markup that is not well-formed XML. */
export class MalformedMarkupError extends Error {}

/**
 * Deepest element nesting a doc may have. The parser and renderer recurse
 * once per level, so a deeper doc would overflow the stack; a real doc nests
 * a few levels.
 */
export const MAX_CLAUDE_DOC_DEPTH = 256;

function decodeEntities(text: string): string {
  return text.replace(/&([^;&]*);|&/g, (whole, name?: string) => {
    if (name === undefined) throw new MalformedMarkupError('bare &');
    const code = /^#x([0-9A-Fa-f]{1,6})$/.exec(name)?.[1];
    const decimal = /^#([0-9]{1,7})$/.exec(name)?.[1];
    if (code !== undefined || decimal !== undefined) {
      const point =
        code !== undefined ? parseInt(code, 16) : parseInt(decimal!, 10);
      if (point < 1 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff))
        throw new MalformedMarkupError(`bad character reference ${whole}`);
      return String.fromCodePoint(point);
    }
    const value = XML_ENTITIES[name];
    if (value === undefined)
      throw new MalformedMarkupError(`unknown entity ${whole}`);
    return value;
  });
}

/**
 * Parses well-formed XML with one root element: elements, attributes, text,
 * character and the five predefined entity references, CDATA, comments and
 * processing instructions. A DTD is refused, so no entity is ever expanded.
 */
function parseXml(markup: string): XmlElement {
  let at = 0;
  const fail = (what: string): never => {
    throw new MalformedMarkupError(`${what} at offset ${at}`);
  };
  const name = (): string => {
    XML_NAME.lastIndex = at;
    const match = XML_NAME.exec(markup);
    if (!match) fail('expected a name');
    at += match![0].length;
    return match![0];
  };
  const skipSpace = () => {
    while (/\s/.test(markup[at] ?? '')) at++;
  };
  const skipUntil = (end: string) => {
    const close = markup.indexOf(end, at);
    if (close < 0) fail(`unterminated construct, expected ${end}`);
    const body = markup.slice(at, close);
    at = close + end.length;
    return body;
  };
  /** Skips comments and processing instructions; true when one was skipped. */
  const skipMisc = (): boolean => {
    if (markup.startsWith('<!--', at)) {
      at += 4;
      if (skipUntil('-->').includes('--')) fail('-- inside a comment');
      return true;
    }
    if (markup.startsWith('<?', at)) {
      at += 2;
      skipUntil('?>');
      return true;
    }
    return false;
  };
  const element = (depth: number): XmlElement => {
    if (depth > MAX_CLAUDE_DOC_DEPTH)
      throw new Error(
        `The doc nests elements deeper than ${MAX_CLAUDE_DOC_DEPTH} levels, at offset ${at}.`
      );
    at++; // <
    const tag = name();
    const attributes = new Map<string, string>();
    for (;;) {
      const spaced = /\s/.test(markup[at] ?? '');
      skipSpace();
      if (markup.startsWith('/>', at)) {
        at += 2;
        return { tag, attributes, children: [] };
      }
      if (markup[at] === '>') {
        at++;
        break;
      }
      if (!spaced) fail('expected a space before an attribute');
      const attribute = name();
      skipSpace();
      if (markup[at] !== '=') fail('expected =');
      at++;
      skipSpace();
      const quote = markup[at];
      if (quote !== '"' && quote !== "'") fail('expected a quoted value');
      at++;
      const raw = skipUntil(quote!);
      if (raw.includes('<')) fail('< in an attribute value');
      if (attributes.has(attribute)) fail(`duplicate attribute ${attribute}`);
      attributes.set(attribute, decodeEntities(raw));
    }
    const children: (XmlElement | string)[] = [];
    for (;;) {
      if (at >= markup.length) fail(`unclosed <${tag}>`);
      if (markup.startsWith('</', at)) {
        at += 2;
        if (name() !== tag) fail(`mismatched </…> for <${tag}>`);
        skipSpace();
        if (markup[at] !== '>') fail('expected >');
        at++;
        return { tag, attributes, children };
      }
      if (markup.startsWith('<![CDATA[', at)) {
        at += 9;
        children.push(skipUntil(']]>'));
      } else if (skipMisc()) continue;
      else if (markup[at] === '<') children.push(element(depth + 1));
      else {
        const next = markup.indexOf('<', at);
        const end = next < 0 ? markup.length : next;
        const raw = markup.slice(at, end);
        if (raw.includes(']]>')) fail(']]> in text');
        children.push(decodeEntities(raw));
        at = end;
      }
    }
  };
  if (markup.startsWith('\ufeff')) at++;
  let root: XmlElement | undefined;
  for (;;) {
    skipSpace();
    if (at >= markup.length) break;
    if (skipMisc()) continue;
    if (markup.startsWith('<!', at)) fail('a DTD or other declaration');
    if (markup[at] !== '<' || root) fail('content outside the root element');
    root = element(1);
  }
  return root ?? fail('no root element');
}

function claudeDocHtml(node: XmlElement | string): string {
  if (typeof node === 'string') return escapeHtml(node);
  if (node.tag === 'date')
    return escapeHtml(node.attributes.get('value') ?? '');
  if (node.tag === 'mention')
    return escapeHtml(
      `@${node.attributes.get('name') || node.attributes.get('user') || ''}`
    );
  const inner = node.children.map(claudeDocHtml).join('');
  const heading = node.attributes.get('heading');
  const tag =
    node.tag === 'p' &&
    heading !== undefined &&
    HTML_HEADING_LEVELS.has(heading)
      ? `h${heading}`
      : CLAUDE_DOC_HTML_TAGS.has(node.tag)
        ? node.tag
        : undefined;
  return tag ? `<${tag}>${inner}</${tag}>` : inner;
}

/**
 * A Claude Docs doc's markup as a standalone HTML page. Throws
 * `MalformedMarkupError` when the markup is not well-formed, and an `Error`
 * when it nests deeper than `MAX_CLAUDE_DOC_DEPTH`.
 */
export function claudeDocPage(title: string, markup: string): string {
  const body = claudeDocHtml(parseXml(markup));
  return (
    '<!DOCTYPE html>\n<html><head><meta charset="utf-8">' +
    `<title>${escapeHtml(title || 'Claude Doc')}</title><style>${CLAUDE_DOC_STYLE}</style></head>` +
    `<body>${body}</body></html>\n`
  );
}
