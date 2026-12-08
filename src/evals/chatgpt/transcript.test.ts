import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  expectedChatgptOriginator,
  findChatgptTranscript,
  parseChatgptTranscript,
  PendingChatgptRecordError,
  snapshotChatgptSessions,
} from './transcript.js';
import { NativeTranscriptError } from '../nativeTranscriptError.js';
import type { ChatgptPromptWhitespace } from './promptText.js';

const marker = 'MCP_SERVER_TESTER_test';
function event(type: string, payload: Record<string, unknown>, ms = 1000) {
  return { timestamp: new Date(ms).toISOString(), type, payload };
}
function turn(id = 'turn', runMarker = marker) {
  return [
    event('event_msg', { type: 'task_started', turn_id: id }),
    event('turn_context', { turn_id: id, model: 'gpt-test', effort: 'low' }),
    event('event_msg', {
      type: 'item_completed',
      turn_id: id,
      item: {
        type: 'UserMessage',
        id: `user-${id}`,
        content: [
          {
            type: 'text',
            text: `Test [eval-run-marker:${runMarker.replaceAll('_', '\\_')}]`,
          },
        ],
      },
    }),
    event(
      'event_msg',
      {
        type: 'item_completed',
        turn_id: id,
        started_at_ms: 2000,
        completed_at_ms: 2200,
        item: {
          type: 'McpToolCall',
          id: `a-${id}`,
          server: 'alpha',
          tool: 'lookup',
          arguments: { query: 'test' },
          result: { content: [{ type: 'text', text: 'result-a' }] },
          duration: { secs: 0, nanos: 200000000 },
          status: 'completed',
        },
      },
      2200
    ),
    event(
      'event_msg',
      {
        type: 'item_completed',
        turn_id: id,
        started_at_ms: 2100,
        completed_at_ms: 2300,
        item: {
          type: 'McpToolCall',
          id: `b-${id}`,
          server: 'beta',
          tool: 'lookup',
          arguments: {},
          result: { content: [{ type: 'text', text: 'result-b' }] },
          duration: { secs: 0, nanos: 200000000 },
          status: 'completed',
        },
      },
      2300
    ),
    event('token_usage_record', {
      turn_id: id,
      response_id: 'r1',
      usage: { input_tokens: 10, output_tokens: 2 },
      turn_token_usage: { input_tokens: 10, output_tokens: 2 },
    }),
    event('token_usage_record', {
      turn_id: id,
      response_id: 'r2',
      usage: { input_tokens: 20, output_tokens: 3 },
      turn_token_usage: {
        input_tokens: 30,
        output_tokens: 5,
        cached_input_tokens: 8,
        reasoning_output_tokens: 1,
      },
      thread_token_usage: { input_tokens: 99999, output_tokens: 999 },
    }),
    event('event_msg', {
      type: 'token_count',
      info: { total_token_usage: { input_tokens: 99999, output_tokens: 999 } },
    }),
    event('event_msg', {
      type: 'item_completed',
      turn_id: id,
      item: {
        type: 'AgentMessage',
        id: `answer-${id}`,
        phase: 'final_answer',
        content: [{ type: 'Text', text: 'done' }],
      },
    }),
    event('response_item', {
      type: 'message',
      id: `answer-${id}`,
      role: 'assistant',
      phase: 'final_answer',
      content: [{ type: 'output_text', text: 'done' }],
    }),
    event(
      'event_msg',
      {
        type: 'task_complete',
        turn_id: id,
        duration_ms: 2000,
        time_to_first_token_ms: 100,
        last_agent_message: 'done',
      },
      3000
    ),
  ];
}
function serialize(
  events = turn(),
  sessionId = 'session',
  originator = 'codex_work_desktop'
) {
  return (
    [
      event('session_meta', {
        id: sessionId,
        originator,
      }),
      ...events,
    ]
      .map((record) => JSON.stringify(record))
      .join('\n') + '\n'
  );
}

function exactTurn(prompt: string, id = 'turn') {
  const records = turn(id);
  records[2] = event('event_msg', {
    type: 'item_completed',
    turn_id: id,
    item: {
      type: 'UserMessage',
      id: `user-${id}`,
      content: [{ text: prompt }],
    },
  });
  return records;
}

const exact = (prompt: string) => ({
  strategy: 'exact_prompt' as const,
  prompt,
});

// Cross-surface, CLI, and variant spellings of the native originator.
const originatorVariants = [
  'codex_work_desktop',
  'Codex Desktop',
  'codex_cli_rs',
  'codex_cli',
  'codex',
  'codex_desktop',
  'codex desktop',
  'Codex desktop',
  'CODEX DESKTOP',
  'Codex Desktop ',
  ' Codex Desktop',
  'Codex_Work_Desktop',
  'codex_work_desktop\n',
];

it.each([
  { surface: undefined, originator: 'codex_work_desktop' },
  { surface: 'chatgpt-work' as const, originator: 'codex_work_desktop' },
  { surface: 'codex' as const, originator: 'Codex Desktop' },
])(
  'accepts only the configured originator for exact and marker selectors ($surface)',
  ({ surface, originator }) => {
    expect(expectedChatgptOriginator(surface)).toBe(originator);
    for (const [records, selector] of [
      [exactTurn('Find docs'), exact('Find docs')],
      [exactTurn('Find docs\n'), exact('Find docs')],
      [turn(), marker],
    ] as const) {
      const parse = (from: string) =>
        parseChatgptTranscript(
          serialize(records, 'session', from),
          selector,
          1000,
          2000,
          {
            surface,
          }
        );
      expect(parse(originator)).toMatchObject({
        complete: true,
        response: 'done',
      });
      expect(parse(originator)?.error).toBeUndefined();
      for (const other of originatorVariants)
        if (other !== originator) expect(parse(other)).toBeUndefined();
    }
  }
);

it('keeps the observed Codex abort terminal but unsuccessful', async () => {
  // Minimized/redacted shape from preserved run 35881948713, not a completed run.
  const content = await readFile(
    new URL('./fixtures/codexDesktopAborted.jsonl', import.meta.url),
    'utf8'
  );
  expect(
    parseChatgptTranscript(content, exact('Find documents.'))
  ).toBeUndefined();
  const transcript = parseChatgptTranscript(
    content,
    exact('Find documents.'),
    Date.parse('2026-09-23T15:34:00Z'),
    Date.parse('2026-09-23T15:36:01Z'),
    { surface: 'codex' }
  );
  expect(transcript).toMatchObject({
    promptMatch: 'native_terminal_lf',
    model: 'gpt-5.6-terra',
    reasoningEffort: 'medium',
    complete: true,
    error: 'ChatGPT turn was aborted.',
    telemetry: { resultCount: 0 },
  });
  expect(transcript?.response).toBeUndefined();
  expect(transcript?.usage).toBeUndefined();
});

describe('marker-free native correlation', () => {
  it('accepts the Linux native Markdown-escaped form of the exact prompt only', () => {
    // Observed on Linux ChatGPT Work 26.915.31945.
    const prompt = 'run text(ALL_TOOLS.filter(t => /acme/i.test(t.name)))';
    const stored = 'run text(ALL\\_TOOLS.filter(t => /acme/i.test(t.name)))\n';
    const linux = (native: string, expected = prompt) =>
      parseChatgptTranscript(
        serialize(exactTurn(native)),
        exact(expected),
        0,
        Infinity,
        { nativeMarkdownEscapes: true }
      );
    expect(linux(stored)).toMatchObject({
      promptMatch: 'native_markdown_escaped',
      nativePromptSha256: createHash('sha256').update(stored).digest('hex'),
    });
    // macOS (default policy) stays strict.
    expect(
      parseChatgptTranscript(serialize(exactTurn(stored)), exact(prompt))
    ).toBeUndefined();
    for (const other of [
      'run text(ALL\\_TOOLS.filter(t => /acme/i.test(t.names)))',
      'run text(ALL\\TOOLS.filter(t => /acme/i.test(t.name)))',
      'run text(ALL\\_TOOLS.filter(t => /acme/i.test(t.name)))\n\n',
    ])
      expect(linux(other)).toBeUndefined();
    // A literal backslash in the prompt must be stored escaped, not bare.
    expect(linux('a\\\\b', 'a\\b')?.promptMatch).toBe(
      'native_markdown_escaped'
    );
  });

  it('accepts Markdown-parsed line-edge whitespace only with promptWhitespace lineEdges', () => {
    // Observed on Linux ChatGPT 26.1120.50957 for prompts with a URL.
    const url = 'https://example.test/doc?a=1';
    const link = `[${url}](${url})`;
    const linux = (
      stored: string,
      prompt: string,
      promptWhitespace?: 'exact' | 'lineEdges'
    ) =>
      parseChatgptTranscript(
        serialize(exactTurn(stored)),
        exact(prompt),
        0,
        Infinity,
        { nativeMarkdownEscapes: true, promptWhitespace }
      );
    for (const [stored, prompt] of [
      [`${link}\nSummarize this page.\n`, `${url}\n\n Summarize this page.`],
      [`${link}\nSummarize this page.\n`, `${url}\n\n\n Summarize this page.`],
      [`${link}\nSummarize it.\n`, `${url} \nSummarize it.`],
      [
        `Read this:\n${link}\nSummarize\\_it.\n`,
        `Read this:\n${url}\n\n Summarize_it.`,
      ],
      [
        `${link}\nFirst line\n${link}\nSecond\nThird\n`,
        `${url} \n\nFirst line\n${url}\n\nSecond\nThird`,
      ],
    ] as const) {
      expect(linux(stored, prompt, 'lineEdges')).toMatchObject({
        complete: true,
        promptMatch: 'native_whitespace_normalized',
        nativePromptSha256: createHash('sha256').update(stored).digest('hex'),
      });
      expect(linux(stored, prompt)).toBeUndefined();
      expect(linux(stored, prompt, 'exact')).toBeUndefined();
    }
    // Exact matches keep their own, stricter kind.
    expect(
      linux(`${link}\nSummarize it.\n`, `${url}\nSummarize it.`, 'lineEdges')
    ).toMatchObject({ promptMatch: 'native_markdown_escaped' });
    for (const [stored, prompt] of [
      [`${link}\nSummarize it.\n`, `${url}\n\n summarize it.`],
      [`${link}\nSummarize it.\n`, `${url}\n\n Summarize  it.`],
      [`${link}\nSummarize it.\n`, `${url}x\n\n Summarize it.`],
      [`${link}\nSummarize it.\n`, `Summarize it.\n\n${url}`],
      [`${link}\nSummarize it.\nMore.\n`, `${url}\n\n Summarize it.`],
      [`${link}\n- Summarize it.\n`, `${url}\n\n* Summarize it.`],
      [`${link}\n\`code\`\n`, `${url}\n\n \`code\``],
      [`${link}\n<b>x</b>\n`, `${url}\n\n <b>x</b>`],
    ] as const)
      expect(linux(stored, prompt, 'lineEdges')).toBeUndefined();
  });

  it('accepts the native Markdown of a rendered prompt by letters and digits only with promptWhitespace renderedText', () => {
    const url = 'https://example.test/doc?a=1';
    const linux = (
      stored: string,
      prompt: string,
      promptWhitespace?: ChatgptPromptWhitespace,
      nativeMarkdownEscapes = true
    ) =>
      parseChatgptTranscript(
        serialize(exactTurn(stored)),
        exact(prompt),
        0,
        Infinity,
        { nativeMarkdownEscapes, promptWhitespace }
      );
    for (const [stored, prompt] of [
      [
        'Find docs:\n\n- onboarding guide\n- setup\n',
        'Find docs:\n* onboarding guide\n* setup',
      ],
      [
        '# Plan\n\n1. first step\n2. second step\n',
        '# Plan\n1. first step\n2. second step',
      ],
      ['- parent\n  - child\\_item\n', '* parent\n    * child_item'],
      [`- [${url}](${url})\n- \`code\`\n`, `* ${url}\n* \`code\``],
      ['- [a@example.test](mailto:a@example.test)\n', '* a@example.test'],
      ['- first&#32;item\n', '* first item'],
      // Observed: the app fences an indented block and names its language.
      ['Explain:\n\n```yaml\nkey: value\n```\n', 'Explain:\n\n    key: value'],
      ['```\nkey: value\n~~~~\n', '```python\nkey: value\n~~~~ text'],
    ] as const) {
      expect(linux(stored, prompt, 'renderedText')).toMatchObject({
        complete: true,
        promptMatch: 'native_markdown_rendered',
        nativePromptSha256: createHash('sha256').update(stored).digest('hex'),
      });
      for (const mode of [undefined, 'exact', 'lineEdges'] as const)
        expect(linux(stored, prompt, mode)).toBeUndefined();
      expect(linux(stored, prompt, 'renderedText', false)).toBeUndefined();
    }
    // Stricter matches keep their own kind.
    expect(linux('Find docs.', 'Find docs.', 'renderedText')).toMatchObject({
      promptMatch: 'exact',
    });
    for (const [stored, prompt] of [
      ['- onboarding guide\n', '* onboarding guides'],
      ['- onboarding guide\n', '* guide onboarding'],
      ['1. first\n', '- first'],
      [`[label](${url})\n`, 'label'],
      [`[${url}x](${url})\n`, `${url}x`],
      ['- &amp; item\n', '- & item'],
      ['- -\n', '* *'],
      // Only a fence line's info string is ignored.
      ['```yaml\nkey: value\n```\n', '```\nkeys: value\n```'],
      ['yaml\nkey: value\n', 'key: value'],
      ['``` yaml ` x\nkey\n', '```\nkey'],
      // Only a one-token label: other fence-line text is content.
      ['~~~ Part 3 ~~~\nkey\n~~~\n', '~~~ Part 2 ~~~\nkey\n~~~'],
      ['```yaml title\nkey\n```\n', '```yaml\nkey\n```'],
    ] as const)
      expect(linux(stored, prompt, 'renderedText')).toBeUndefined();
  });

  it('accepts only the observed Linux line-initial whitespace entities', () => {
    // Observed on Linux ChatGPT 26.1120.50957 for unmarked plain prompts.
    const linux = (stored: string, prompt: string) =>
      parseChatgptTranscript(
        serialize(exactTurn(stored)),
        exact(prompt),
        0,
        Infinity,
        { nativeMarkdownEscapes: true }
      );
    for (const [stored, prompt] of [
      [
        'Explain:\n&#x20; at a.js:1\n&#x20; at b.js:2\n',
        'Explain:\n  at a.js:1\n  at b.js:2',
      ],
      ['Explain:\n&#x20;   line one\n', 'Explain:\n    line one'],
      ['Explain:\n&#x9;indented line\n', 'Explain:\n\tindented line'],
      ['First.\n\n&#x20;lead line\n', 'First.\n\n lead line'],
      ['&#x20;lead\\_name\n', ' lead_name'],
    ] as const) {
      expect(linux(stored, prompt)).toMatchObject({
        complete: true,
        promptMatch: 'native_markdown_escaped',
        nativePromptSha256: createHash('sha256').update(stored).digest('hex'),
      });
      expect(
        parseChatgptTranscript(serialize(exactTurn(stored)), exact(prompt))
      ).toBeUndefined();
    }
    for (const [stored, prompt] of [
      ['Explain:\n&#x20; at a.js:1\n', 'Explain:\n at a.js:1'],
      ['Explain:\n&#x20; at a.js:1\n', 'Explain:\n   at a.js:1'],
      ['Explain: a&#x20;b\n', 'Explain: a b'],
      ['Explain:\n&#32; at a.js:1\n', 'Explain:\n  at a.js:1'],
      ['Explain:\n&#x09;line\n', 'Explain:\n\tline'],
      ['Explain:\n&#x20;&#x20;line\n', 'Explain:\n line'],
      ['```\n&#x20; code\n```\n', '```\n  code\n```'],
      ['<pre>\n&#x20; code\n</pre>\n', '<pre>\n  code\n</pre>'],
      ['`x`\n&#x20; code\n', '`x`\n  code'],
    ] as const)
      expect(linux(stored, prompt)).toBeUndefined();
  });

  it('accepts Linux ampersand escapes only in verified self-labelled URL destinations', () => {
    const url =
      'https://example.test/doc?section_id=t.0&view=summary&mode=read';
    const link = `[${url}](${url.replaceAll('&', '\\&')})`;
    const linux = (stored: string, prompt: string) =>
      parseChatgptTranscript(
        serialize(exactTurn(stored)),
        exact(prompt),
        0,
        Infinity,
        { nativeMarkdownEscapes: true }
      );
    for (const [stored, prompt] of [
      [`${link} Summarize this document.\n`, `${url} Summarize this document.`],
      [`${link}&#x20;\nExplain it.\n`, `${url} \n\nExplain it.`],
      [`${link.replaceAll('_', '\\_')}\n`, url],
      [
        `${link} and [https://example.test/other](https://example.test/other)\n`,
        `${url} and https://example.test/other`,
      ],
    ] as const) {
      expect(linux(stored, prompt)).toMatchObject({
        complete: true,
        promptMatch: 'native_markdown_escaped',
        nativePromptSha256: createHash('sha256').update(stored).digest('hex'),
      });
      expect(
        parseChatgptTranscript(serialize(exactTurn(stored)), exact(prompt))
      ).toBeUndefined();
    }
  });

  it('does not extend ampersand unescaping beyond a verified URL destination', () => {
    const url = 'https://example.test/doc?a=1&b=2';
    const destination = url.replace('&', '\\&');
    const link = `[${url}](${destination})`;
    const linux = (stored: string, prompt: string) =>
      parseChatgptTranscript(
        serialize(exactTurn(stored)),
        exact(prompt),
        0,
        Infinity,
        { nativeMarkdownEscapes: true }
      );
    for (const [stored, prompt] of [
      ['literal \\&\n', 'literal &'],
      [`${link} and \\&\n`, `${url} and &`],
      [`${link} and \\q\n`, `${url} and \\q`],
      [`[${url}](${destination.replace('b=2', 'b=3')})\n`, url],
      [`[${destination}](${destination})\n`, url],
      [`[${url}](${url.replace('&', '\\\\&')})\n`, url],
      [`[${url}](${destination.replace('?', '\\?')})\n`, url],
      [`![${url}](${destination})\n`, url],
      [`[${url}](${destination} "title")\n`, url],
    ] as const)
      expect(linux(stored, prompt)).toBeUndefined();
    for (const [prefix, suffix] of [
      ['`', '`'],
      ['~~~\n', '\n~~~'],
      ['> ~~~\n> ', '\n> ~~~'],
      ['    ', ''],
      ['<!--\n', '\n-->'],
      ['<pre>', '</pre>'],
      ['[outer ', '](https://example.test/outer)'],
    ] as const) {
      expect(
        linux(`${prefix}${link}${suffix}\n`, `${prefix}${url}${suffix}`)
      ).toBeUndefined();
      expect(
        linux(`${prefix}${link}${suffix}\n`, `${prefix}${link}${suffix}`)
          ?.complete
      ).toBe(true);
    }
  });

  it('accepts literal bracketed text beside unwrapped self-labelled links', () => {
    const link = '[https://example.test/docs](https://example.test/docs)';
    const url = 'https://example.test/docs';
    const linux = (stored: string, prompt: string) =>
      parseChatgptTranscript(
        serialize(exactTurn(stored)),
        exact(prompt),
        0,
        Infinity,
        { nativeMarkdownEscapes: true }
      );
    // Observed on Linux ChatGPT 26.1120.50957: literal brackets stay unescaped.
    for (const [stored, prompt] of [
      [`[9:45 AM] Ana: see ${link}\n`, `[9:45 AM] Ana: see ${url}`],
      [`${link} [draft] and [v2]\n`, `${url} [draft] and [v2]`],
      [`Note [ ${link} ]\n`, `Note [ ${url} ]`],
      [`[${link}]\n`, `[${url}]`],
      [`see ([${link}])\n`, `see ([${url}])`],
      [`[tag] (note) and [a] [b] ${link}\n`, `[tag] (note) and [a] [b] ${url}`],
    ] as const)
      expect(linux(stored, prompt)).toMatchObject({
        complete: true,
        promptMatch: 'native_markdown_escaped',
      });
    // Remaining link syntax still refuses, even when the text would match.
    for (const [stored, prompt] of [
      [
        `[label](https://example.test/x) ${link}\n`,
        `[label](https://example.test/x) ${url}`,
      ],
      [`[label][ref] ${link}\n`, `[label][ref] ${url}`],
      [`![alt] ${link}\n`, `![alt] ${url}`],
      [
        `[ref]: https://example.test/x\n${link}\n`,
        `[ref]: https://example.test/x\n${url}`,
      ],
      [
        `[outer ${link}](https://example.test/outer)\n`,
        `[outer ${url}](https://example.test/outer)`,
      ],
      [
        `[${link}](https://example.test/outer)\n`,
        `[${url}](https://example.test/outer)`,
      ],
    ] as const)
      expect(linux(stored, prompt)).toBeUndefined();
  });

  it('matches outside one-line inline code spans and keeps the spans verbatim', () => {
    const url = 'https://example.test/docs';
    const link = `[${url}](${url})`;
    const linux = (
      stored: string,
      prompt: string,
      promptWhitespace?: 'exact' | 'lineEdges'
    ) =>
      parseChatgptTranscript(
        serialize(exactTurn(stored)),
        exact(prompt),
        0,
        Infinity,
        { nativeMarkdownEscapes: true, promptWhitespace }
      );
    // Observed on Linux ChatGPT 26.1120.50957: a URL beside inline code.
    for (const [stored, prompt] of [
      [
        `Run \`npm test\` then open ${link}\n`,
        `Run \`npm test\` then open ${url}`,
      ],
      [
        `Use \`a_b\` and snake\\_case: ${link}\n`,
        `Use \`a_b\` and snake_case: ${url}`,
      ],
      [`\`\`a\`b\`\` and ${link}\n`, `\`\`a\`b\`\` and ${url}`],
      [`${link} \`[x](y)\` \\* \`\\_\`\n`, `${url} \`[x](y)\` * \`\\_\``],
      [`a \\\` b ${link}\n`, `a \` b ${url}`],
    ] as const)
      expect(linux(stored, prompt)).toMatchObject({
        complete: true,
        promptMatch: 'native_markdown_escaped',
      });
    for (const [stored, prompt] of [
      // Inside code, link syntax and escapes are literal.
      [`\`${link}\` ${link}\n`, `\`${url}\` ${url}`],
      [`\`a\\_b\` ${link}\n`, `\`a_b\` ${url}`],
      // Unclear code boundaries.
      [`a \` b ${link}\n`, `a \` b ${url}`],
      [`\`a\nb\` ${link}\n`, `\`a\nb\` ${url}`],
      [`\`\`\`\n${link}\n\`\`\`\n`, `\`\`\`\n${url}\n\`\`\``],
      [`x \\\\\`y\` ${link}\n`, `x \\\`y\` ${url}`],
      // With code present, whitespace allowances stay off.
      [`\`x\` ${link}&#x20;\n`, `\`x\` ${url} `],
      [`\`x\`\n&#x20; ${link}\n`, `\`x\`\n  ${url}`],
    ] as const)
      expect(linux(stored, prompt)).toBeUndefined();
    expect(
      linux(`\`x\`\n${link}\n`, `\`x\`\n\n ${url}`, 'lineEdges')
    ).toBeUndefined();
  });

  it('decodes the observed \\< escape, and refuses unescaped HTML', () => {
    const url = 'https://example.test/docs';
    const link = `[${url}](${url})`;
    const linux = (stored: string, prompt: string) =>
      parseChatgptTranscript(
        serialize(exactTurn(stored)),
        exact(prompt),
        0,
        Infinity,
        { nativeMarkdownEscapes: true }
      );
    // Observed on Linux ChatGPT 26.1120.50957 for a prompt quoting a tag.
    for (const [stored, prompt] of [
      ['Use \\<div class="x"> here\n', 'Use <div class="x"> here'],
      [`See \\<b>x\\</b> at ${link}\n`, `See <b>x</b> at ${url}`],
      // A removed escape never glues its neighbours into syntax.
      [`Field <\\_id> at ${link}\n`, `Field <_id> at ${url}`],
      [`[x]\\*(y) ${link}\n`, `[x]*(y) ${url}`],
    ] as const)
      expect(linux(stored, prompt)).toMatchObject({
        complete: true,
        promptMatch: 'native_markdown_escaped',
      });
    for (const [stored, prompt] of [
      [`See <b>x</b> at ${link}\n`, `See <b>x</b> at ${url}`],
      // An unescaped `<` before a link is raw HTML: no allowances.
      [`See <b x=1> ${link}\n`, `See <b x=1> ${url}`],
      // ...nor hides syntax beside it.
      [`See \\*<b>x</b> at ${link}\n`, `See *<b>x</b> at ${url}`],
      [`[x]\\*[y](z) ${link}\n`, `[x]*[y](z) ${url}`],
    ] as const)
      expect(linux(stored, prompt)).toBeUndefined();
  });

  it('unwraps native email autolinks, including inside literal brackets', () => {
    const linux = (stored: string, prompt: string) =>
      parseChatgptTranscript(
        serialize(exactTurn(stored)),
        exact(prompt),
        0,
        Infinity,
        { nativeMarkdownEscapes: true }
      );
    const email = 'svc-runner@demo-proj.iam.example.test';
    const link = `[${email}](mailto:${email})`;
    // Observed on Linux ChatGPT 26.1120.50957 for an address in brackets.
    for (const [stored, prompt] of [
      [`Grant ${link} access\n`, `Grant ${email} access`],
      [`Owner: [${link}] (see docs)\n`, `Owner: [${email}] (see docs)`],
      [
        '[first\\_last@example.test](mailto:first_last@example.test)\n',
        'first_last@example.test',
      ],
    ] as const)
      expect(linux(stored, prompt)).toMatchObject({
        complete: true,
        promptMatch: 'native_markdown_escaped',
      });
    for (const [stored, prompt] of [
      // Label and destination must be the same address.
      [`[${email}](mailto:other@example.test)\n`, email],
      // Only bare addresses; not a mailto label or a query.
      [`[mailto:${email}](mailto:${email})\n`, `mailto:${email}`],
      [`[${email}](mailto:${email}?subject=x)\n`, email],
      [`[name@host](mailto:name@host)\n`, 'name@host'],
      [`![${email}](mailto:${email})\n`, email],
      [
        `[${link}](https://example.test/x)\n`,
        `[${email}](https://example.test/x)`,
      ],
      [`\`${link}\`\n`, `\`${email}\``],
    ] as const)
      expect(linux(stored, prompt)).toBeUndefined();
  });

  it('does not unwrap self-labelled links in code or nested Markdown links', () => {
    const link = '[https://example.test/docs](https://example.test/docs)';
    const url = 'https://example.test/docs';
    for (const [stored, prompt] of [
      [`Explain \`${link}\`\n`, `Explain \`${url}\``],
      [`\`\`\`\n${link}\n\`\`\`\n`, `\`\`\`\n${url}\n\`\`\``],
      [`~~~\n${link}\n~~~\n`, `~~~\n${url}\n~~~`],
      [`    ${link}\n`, `    ${url}`],
      [
        `[outer ${link}](https://example.test/outer)\n`,
        `[outer ${url}](https://example.test/outer)`,
      ],
    ]) {
      expect(
        parseChatgptTranscript(
          serialize(exactTurn(stored!)),
          exact(prompt!),
          0,
          Infinity,
          { nativeMarkdownEscapes: true }
        )
      ).toBeUndefined();
    }
  });

  it('accepts only the observed Linux plain paragraph serialization', () => {
    const linux = (stored: string, prompt: string) =>
      parseChatgptTranscript(
        serialize(exactTurn(stored)),
        exact(prompt),
        0,
        Infinity,
        { nativeMarkdownEscapes: true }
      );
    const prompt = 'https://example.test/help\n\nExplain this page.';
    const stored =
      '[https://example.test/help](https://example.test/help)\nExplain this page.\n';
    expect(linux(stored, prompt)).toMatchObject({
      complete: true,
      promptMatch: 'native_markdown_escaped',
    });
    expect(
      parseChatgptTranscript(serialize(exactTurn(stored)), exact(prompt))
    ).toBeUndefined();
    for (const [native, expected] of [
      ['First\nSecond\n', 'First\n\n\nSecond'],
      ['First\nSecond\n', '\nFirst\n\nSecond'],
      ['First\nSecond\n', 'First\n\nSecond\n'],
      ['First\nSecond\n', 'First \n\nSecond'],
      ['First\nChanged\n', 'First\n\nSecond'],
      ['- First\n- Second\n', '- First\n\n- Second'],
      ['    First\n    Second\n', '    First\n\n    Second'],
      ['First `code\ncontinued`\n', 'First `code\n\ncontinued`'],
    ])
      expect(linux(native!, expected!)).toBeUndefined();
  });

  it('does not decode space entities inside code or raw HTML', () => {
    const linux = (stored: string, prompt: string) =>
      parseChatgptTranscript(
        serialize(exactTurn(stored)),
        exact(prompt),
        0,
        Infinity,
        { nativeMarkdownEscapes: true }
      );
    for (const [stored, prompt] of [
      ['```\nvalue&#x20;\n```\n', '```\nvalue \n```'],
      ['~~~\nvalue&#x20;\n~~~\n', '~~~\nvalue \n~~~'],
      ['    value&#x20;\n', '    value '],
      ['<pre>\nvalue&#x20;\n</pre>\n', '<pre>\nvalue \n</pre>'],
    ])
      expect(linux(stored!, prompt!)).toBeUndefined();
    expect(
      linux('```\nvalue&#x20;\n```\n', '```\nvalue&#x20;\n```')?.complete
    ).toBe(true);
  });

  it('does not normalize links or entities in container code or HTML comments', () => {
    const linux = (stored: string, prompt: string) =>
      parseChatgptTranscript(
        serialize(exactTurn(stored)),
        exact(prompt),
        0,
        Infinity,
        { nativeMarkdownEscapes: true }
      );
    const url = 'https://example.test/docs';
    for (const [prefix, suffix] of [
      ['> ~~~\n> ', '\n> ~~~'],
      ['>     ', ''],
      ['- ~~~\n  ', ''],
      ['1. ~~~\n   ', ''],
      ['<!--\n', '\n-->'],
      ['<![CDATA[\n', '\n]]>'],
      ['<?instruction\n', '\n?>'],
    ]) {
      const stored = `${prefix}[${url}](${url})${suffix}\n`;
      expect(linux(stored, `${prefix}${url}${suffix}`)).toBeUndefined();
      expect(
        linux(`${prefix}value&#x20;${suffix}\n`, `${prefix}value ${suffix}`)
      ).toBeUndefined();
      expect(linux(stored, stored.slice(0, -1))?.complete).toBe(true);
    }
  });

  it('accepts only the observed Linux line-final space entity without trimming', () => {
    const prompt = 'Explain this token support. \nFind the documentation.';
    const stored =
      'Explain this token support.&#x20;\nFind the documentation.\n';
    const linux = (native: string, expected = prompt) =>
      parseChatgptTranscript(
        serialize(exactTurn(native)),
        exact(expected),
        0,
        Infinity,
        { nativeMarkdownEscapes: true }
      );
    expect(linux(stored)).toMatchObject({
      promptMatch: 'native_markdown_escaped',
      complete: true,
      response: 'done',
    });
    expect(
      parseChatgptTranscript(serialize(exactTurn(stored)), exact(prompt))
    ).toBeUndefined();
    expect(linux(stored, prompt.replace(' \n', '\n'))).toBeUndefined();
    expect(linux(stored.replace('&#x20;', '&#x09;'))).toBeUndefined();
    expect(linux(stored.replace('&#x20;', '&#32;'))).toBeUndefined();
    expect(linux('one&#x20;two\n', 'one two')).toBeUndefined();
    expect(linux(stored.replace('\nFind', '\n\nFind'))).toBeUndefined();
    const linked =
      '[https://example.test/a](https://example.test/a)&#x20;\nExplain it.\n';
    expect(
      linux(linked, 'https://example.test/a \nExplain it.')?.complete
    ).toBe(true);
  });

  it.each([
    {
      prompt:
        'https://example.test/review/42 - review this change? https://example.test/review/42',
      stored:
        '[https://example.test/review/42](https://example.test/review/42) - review this change? [https://example.test/review/42](https://example.test/review/42)\n',
    },
    {
      prompt: 'See http://example.test/docs',
      stored: 'See [http://example.test/docs](http://example.test/docs)',
    },
    {
      prompt: 'Find snake_case at https://example.test/snake_case?q=one#two',
      stored:
        'Find snake\\_case at [https://example.test/snake\\_case?q=one#two](https://example.test/snake_case?q=one#two)\n',
    },
    {
      prompt: 'https://example.test/snake_case\n',
      stored:
        '[https://example.test/snake\\_case](https://example.test/snake\\_case)\n\n',
    },
  ])(
    'accepts Linux self-labelled native HTTP(S) links: $prompt',
    ({ prompt, stored }) => {
      const transcript = parseChatgptTranscript(
        serialize(exactTurn(stored)),
        exact(prompt),
        0,
        Infinity,
        { nativeMarkdownEscapes: true }
      );
      expect(transcript).toMatchObject({
        promptMatch: 'native_markdown_escaped',
        nativePromptSha256: createHash('sha256').update(stored).digest('hex'),
        complete: true,
        response: 'done',
      });
      // The default/macOS policy does not unwrap links.
      expect(
        parseChatgptTranscript(serialize(exactTurn(stored)), exact(prompt))
      ).toBeUndefined();
    }
  );

  it.each([
    ['https://example.test/docs', '[Docs](https://example.test/docs)'],
    [
      'https://example.test/docs',
      '[https://example.test/docs](https://example.test/other)',
    ],
    [
      'https://example.test/docs',
      '[https://example.test/other](https://example.test/docs)',
    ],
    [
      'https://example.test/docs',
      '[https://example.test/other](https://example.test/other)',
    ],
    [
      'https://example.test/docs',
      '[https://example.test/docs](http://example.test/docs)',
    ],
    [
      'https://example.test/docs',
      '[https://example.test/docs](https://EXAMPLE.test/docs)',
    ],
    [
      'https://example.test/docs',
      '[https://example.test/docs](https://example.test/docs/)',
    ],
    [
      'https://example.test/docs',
      '[https://example.test/docs](https://example.test/docs "title")',
    ],
    [
      'https://example.test/docs',
      '[https://example.test/docs](https://example.test/docs',
    ],
    [
      'https://example.test/docs',
      '[https://example.test/docs] (https://example.test/docs)',
    ],
    [
      'https://example.test/docs',
      '[https://example.test/docs]( https://example.test/docs)',
    ],
    [
      'https://example.test/docs',
      '[[https://example.test/docs](https://example.test/docs)]',
    ],
    [
      'https://example.test/docs',
      '\\[https://example.test/docs\\]\\(https://example.test/docs\\)',
    ],
    [
      '!https://example.test/docs',
      '![https://example.test/docs](https://example.test/docs)',
    ],
    [
      'ftp://example.test/docs',
      '[ftp://example.test/docs](ftp://example.test/docs)',
    ],
    ['https://', '[https://](https://)'],
    ['https://?q', '[https://?q](https://?q)'],
    [
      'https://example.test/docs',
      ' [https://example.test/docs](https://example.test/docs)',
    ],
    [
      'https://example.test/docs',
      '[https://example.test/docs](https://example.test/docs) \n',
    ],
    [
      'https://example.test/docs',
      '[https://example.test/docs](https://example.test/docs)\n\n',
    ],
    [
      'See https://example.test/docs now',
      'See  [https://example.test/docs](https://example.test/docs) now',
    ],
    [
      'See https://example.test/docs now',
      'See [https://example.test/docs](https://example.test/docs)\nnow',
    ],
    [
      'https://example.test/snake_case',
      '[https://example.test/snake\\_case](https://example.test/snake-case)',
    ],
    [
      'https://example.test/docs',
      '[https://example.test/docs](https://example.test/\\docs)',
    ],
  ])(
    'rejects non-equivalent or malformed native links: %j / %j',
    (prompt, stored) => {
      expect(
        parseChatgptTranscript(
          serialize(exactTurn(stored)),
          exact(prompt),
          0,
          Infinity,
          { nativeMarkdownEscapes: true }
        )
      ).toBeUndefined();
    }
  );

  it('retains time, unique-turn, and initial-message constraints for Linux autolinks', () => {
    const prompt = 'https://example.test/docs';
    const stored = `[${prompt}](${prompt})\n`;
    const options = { nativeMarkdownEscapes: true };
    const records = serialize(exactTurn(stored));
    expect(
      parseChatgptTranscript(records, exact(prompt), 1001, Infinity, options)
    ).toBeUndefined();
    expect(
      parseChatgptTranscript(records, exact(prompt), 0, 999, options)
    ).toBeUndefined();
    expect(() =>
      parseChatgptTranscript(
        serialize([...exactTurn(stored, 'one'), ...exactTurn(stored, 'two')]),
        exact(prompt),
        0,
        Infinity,
        options
      )
    ).toThrow('Ambiguous');
    expect(() =>
      parseChatgptTranscript(
        serialize([
          ...exactTurn('Prior question', 'one'),
          ...exactTurn(stored, 'two'),
        ]),
        exact(prompt),
        0,
        Infinity,
        options
      )
    ).toThrow('initial user message');
  });

  it('records the native single-terminal-LF form without general whitespace folding', () => {
    const transcript = parseChatgptTranscript(
      serialize(exactTurn('Find docs\n')),
      exact('Find docs')
    )!;
    expect(transcript.promptMatch).toBe('native_terminal_lf');
    expect(transcript.nativePromptSha256).toBe(
      createHash('sha256').update('Find docs\n').digest('hex')
    );
    expect(
      parseChatgptTranscript(
        serialize(exactTurn('Find docs\n\n')),
        exact('Find docs')
      )
    ).toBeUndefined();
    expect(
      parseChatgptTranscript(
        serialize(exactTurn('Find docs \n')),
        exact('Find docs')
      )
    ).toBeUndefined();
    expect(
      parseChatgptTranscript(
        serialize(exactTurn('Find docs')),
        exact('Find docs\n')
      )
    ).toBeUndefined();
    expect(
      parseChatgptTranscript(
        serialize(exactTurn('Find docs\n')),
        exact('Find docs\n')
      )?.promptMatch
    ).toBe('exact');
  });
  it('matches the unchanged native user prompt with no marker', () => {
    const prompt = '  Find snake_case docs — α\nSecond line.  ';
    const transcript = parseChatgptTranscript(
      serialize(exactTurn(prompt)),
      exact(prompt),
      1000,
      2000
    );
    expect(transcript).toMatchObject({
      sessionId: 'session',
      turnId: 'turn',
      complete: true,
      response: 'done',
    });
    expect(transcript!.usage?.inputTokens).toBe(30);
  });
  it.each([
    'find docs',
    ' Find docs',
    'Find docs ',
    'Find docs\nextra',
    'prefix Find docs',
  ])('does not fuzzy-match %j', (other) => {
    expect(
      parseChatgptTranscript(serialize(exactTurn(other)), exact('Find docs'))
    ).toBeUndefined();
  });
  it('does not remove Markdown escapes or normalize Unicode to manufacture equality', () => {
    expect(
      parseChatgptTranscript(
        serialize(exactTurn('snake\\_case')),
        exact('snake_case')
      )
    ).toBeUndefined();
    expect(
      parseChatgptTranscript(serialize(exactTurn('cafe\u0301')), exact('café'))
    ).toBeUndefined();
  });
  it('requires the authoritative native UserMessage, not an assistant/tool/context echo', () => {
    const records = exactTurn('Find docs');
    records[2] = event('response_item', {
      type: 'message',
      role: 'user',
      content: [{ text: 'Find docs' }],
    });
    expect(
      parseChatgptTranscript(serialize(records), exact('Find docs'))
    ).toBeUndefined();
    records[2] = event('event_msg', {
      type: 'item_completed',
      item: { type: 'AgentMessage', content: [{ text: 'Find docs' }] },
    });
    expect(
      parseChatgptTranscript(serialize(records), exact('Find docs'))
    ).toBeUndefined();
  });
  it('rejects stale/future messages, multiple matching turns, and follow-up prompts', () => {
    const records = serialize(exactTurn('Find docs'));
    expect(
      parseChatgptTranscript(records, exact('Find docs'), 1001)
    ).toBeUndefined();
    expect(
      parseChatgptTranscript(records, exact('Find docs'), 0, 999)
    ).toBeUndefined();
    expect(() =>
      parseChatgptTranscript(
        serialize([
          ...exactTurn('Find docs', 'one'),
          ...exactTurn('Find docs', 'two'),
        ]),
        exact('Find docs')
      )
    ).toThrow('Ambiguous');
    expect(() =>
      parseChatgptTranscript(
        serialize([
          ...exactTurn('Prior question', 'one'),
          ...exactTurn('Find docs', 'two'),
        ]),
        exact('Find docs')
      )
    ).toThrow('initial user message');
    expect(() => parseChatgptTranscript(records, exact('   '))).toThrow(
      'non-empty'
    );
  });
  it.each([false, true])(
    'only reads fresh files, and attributes repeated queries to separate sessions across baselines (autolinks: %s)',
    async (nativeMarkdownEscapes) => {
      const prompt = 'https://example.test/docs';
      const stored = nativeMarkdownEscapes
        ? `[${prompt}](${prompt})\n`
        : prompt;
      const options = { nativeMarkdownEscapes };
      const root = await mkdtemp(join(tmpdir(), 'mst-chatgpt-exact-'));
      try {
        const old = join(root, 'rollout-old.jsonl');
        await writeFile(old, 'private old data, not JSONL\n');
        const before = await snapshotChatgptSessions(root);
        await writeFile(old, 'changed old data, still not JSONL\n');
        const first = join(root, 'rollout-first.jsonl');
        await writeFile(first, serialize(exactTurn(stored), 'first'));
        expect(
          (await findChatgptTranscript(root, before, exact(prompt), 0, options))
            ?.transcript.sessionId
        ).toBe('first');
        const between = await snapshotChatgptSessions(root);
        await writeFile(
          join(root, 'rollout-second.jsonl'),
          serialize(exactTurn(stored, 'two'), 'second')
        );
        expect(
          (
            await findChatgptTranscript(
              root,
              between,
              exact(prompt),
              0,
              options
            )
          )?.transcript.sessionId
        ).toBe('second');
        await expect(
          findChatgptTranscript(root, before, exact(prompt), 0, options)
        ).rejects.toMatchObject({
          failureKind: 'ambiguous_matching_sessions',
          message: expect.stringContaining('Ambiguous'),
        });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  );
  it.each([false, true])(
    'keeps a bound session/turn stable and still rejects a later duplicate session (autolinks: %s)',
    async (nativeMarkdownEscapes) => {
      const prompt = 'https://example.test/docs';
      const stored = nativeMarkdownEscapes ? `[${prompt}](${prompt})` : prompt;
      const options = { nativeMarkdownEscapes };
      const root = await mkdtemp(join(tmpdir(), 'mst-chatgpt-bound-'));
      try {
        const path = join(root, 'rollout-first.jsonl');
        const baseline = await snapshotChatgptSessions(root);
        await writeFile(path, serialize(exactTurn(stored).slice(0, -1)));
        const first = (await findChatgptTranscript(
          root,
          baseline,
          exact(prompt),
          0,
          options
        ))!;
        expect(first.transcript.complete).toBe(false);
        const bound = {
          path,
          sessionId: first.transcript.sessionId,
          turnId: first.transcript.turnId,
        };
        await writeFile(path, serialize(exactTurn(stored)));
        expect(
          (
            await findChatgptTranscript(root, baseline, exact(prompt), 0, {
              ...options,
              bound,
            })
          )?.transcript.complete
        ).toBe(true);
        const duplicate = join(root, 'rollout-duplicate.jsonl');
        await writeFile(
          duplicate,
          serialize(exactTurn(`${stored}\n`, 'other'), 'other')
        );
        await expect(
          findChatgptTranscript(root, baseline, exact(prompt), 0, {
            ...options,
            bound,
          })
        ).rejects.toMatchObject({
          failureKind: 'ambiguous_matching_sessions',
          message: expect.stringContaining('Ambiguous'),
        });
        await rm(duplicate);
        await writeFile(
          path,
          serialize(exactTurn(stored, 'switched'), 'switched')
        );
        await expect(
          findChatgptTranscript(root, baseline, exact(prompt), 0, {
            ...options,
            bound,
          })
        ).rejects.toMatchObject({
          failureKind: 'client_run_failed',
          message: expect.stringContaining('Bound ChatGPT'),
        });
        await rm(path);
        await expect(
          findChatgptTranscript(root, baseline, exact(prompt), 0, {
            ...options,
            bound,
          })
        ).rejects.toMatchObject({
          failureKind: 'client_run_failed',
          message: expect.stringContaining('Bound ChatGPT'),
        });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  );
});

describe('ChatGPT native telemetry', () => {
  it.each(['list_mcp_resources', 'list_mcp_resource_templates'])(
    'classifies the native codex %s helper as built-in while preserving MCP calls',
    (tool) => {
      const records = turn();
      const item = records[3]!.payload.item as Record<string, unknown>;
      item.server = 'codex';
      item.tool = tool;
      const transcript = parseChatgptTranscript(
        serialize(records, 'session', 'Codex Desktop'),
        marker,
        0,
        Infinity,
        { surface: 'codex' }
      )!;
      expect(transcript.toolCalls).toMatchObject([
        {
          source: 'builtin',
          server: 'codex',
          name: tool,
          rawName: `codex.${tool}`,
        },
        { source: 'mcp', server: 'beta', name: 'lookup' },
      ]);
      expect(transcript.telemetry).toMatchObject({
        mcpToolCallCount: 1,
        builtinToolCallCount: 1,
        mcpWallDurationMs: 200,
        builtinToolDurationMs: 200,
      });
      item.server = 'alpha';
      expect(
        parseChatgptTranscript(serialize(records), marker)!.toolCalls[0]
      ).toMatchObject({
        source: 'mcp',
        server: 'alpha',
        name: tool,
      });
      item.server = 'codex';
      item.tool = 'unknown_future_tool';
      expect(
        parseChatgptTranscript(serialize(records), marker)!.toolCalls[0]
      ).toMatchObject({
        source: 'mcp',
        server: 'codex',
        name: 'unknown_future_tool',
      });
    }
  );
  it('classifies confirmed built-in CUA calls as built-in tools and separates MCP timing', () => {
    const records = turn();
    const item = records[3]!.payload.item as Record<string, unknown>;
    item.server = 'cua_repl';
    item.tool = 'js';
    item.status = 'failed';
    const transcript = parseChatgptTranscript(serialize(records), marker)!;
    expect(transcript.toolCalls[0]).toMatchObject({
      source: 'builtin',
      server: 'cua_repl',
      name: 'js',
      rawName: 'cua_repl.js',
      isError: true,
    });
    expect(transcript.toolCalls[1]).toMatchObject({
      source: 'mcp',
      server: 'beta',
      name: 'lookup',
    });
    expect(transcript).toMatchObject({
      mcpDurationMs: 200,
      llmDurationMs: 1700,
    });
    expect(transcript.telemetry).toMatchObject({
      toolCallCount: 2,
      toolErrorCount: 1,
      mcpToolCallCount: 1,
      mcpToolErrorCount: 0,
      builtinToolCallCount: 1,
      builtinToolErrorCount: 1,
      mcpWallDurationMs: 200,
      builtinToolDurationMs: 200,
      toolWallDurationMs: 300,
      toolProvenance: [
        {
          id: 'a-turn',
          source: 'builtin',
          nativeServer: 'cua_repl',
          nativeTool: 'js',
        },
        {
          id: 'b-turn',
          source: 'mcp',
          nativeServer: 'beta',
          nativeTool: 'lookup',
        },
      ],
    });
    expect(
      parseChatgptTranscript(
        serialize(records).replace('codex_work_desktop', 'codex_cli'),
        marker
      )
    ).toBeUndefined();
  });
  it('captures native command execution and web search as built-in tools with their errors and timing', () => {
    const records = turn();
    records[3] = event(
      'event_msg',
      {
        type: 'item_completed',
        turn_id: 'turn',
        started_at_ms: 2000,
        completed_at_ms: 2200,
        item: {
          type: 'CommandExecution',
          id: 'command',
          command: ['cat', 'SKILL.md'],
          cwd: '/fixture',
          source: 'unified_exec_startup',
          stdout: '',
          stderr: 'access denied',
          exit_code: 1,
          status: 'failed',
        },
      },
      2200
    );
    records[4] = event(
      'event_msg',
      {
        type: 'item_completed',
        turn_id: 'turn',
        started_at_ms: 2100,
        completed_at_ms: 2300,
        item: {
          type: 'Extension',
          kind: 'web.search',
          id: 'web',
          query: 'documentation',
          action: { type: 'search' },
          results: [{ title: 'Docs', url: 'https://example.test' }],
        },
      },
      2300
    );
    const transcript = parseChatgptTranscript(serialize(records), marker)!;
    expect(transcript.toolCalls).toMatchObject([
      {
        source: 'builtin',
        name: 'CommandExecution',
        rawName: 'CommandExecution',
        isError: true,
        durationMs: 200,
        arguments: { command: ['cat', 'SKILL.md'] },
      },
      {
        source: 'builtin',
        name: 'web.search',
        rawName: 'Extension.web.search',
        isError: false,
        durationMs: 200,
        arguments: { query: 'documentation', action: { type: 'search' } },
      },
    ]);
    expect(transcript.toolCalls[0]!.server).toBeUndefined();
    expect(transcript.toolCalls[0]!.output).toContain('access denied');
    expect(transcript.toolCalls[1]!.output).toContain('https://example.test');
    expect(transcript).toMatchObject({ mcpDurationMs: 0, llmDurationMs: 1700 });
    expect(transcript.telemetry).toMatchObject({
      mcpToolCallCount: 0,
      builtinToolCallCount: 2,
      builtinToolErrorCount: 1,
      mcpWallDurationMs: 0,
      builtinToolDurationMs: 400,
      toolWallDurationMs: 300,
      toolProvenance: [
        {
          nativeItemType: 'CommandExecution',
          nativeTool: 'CommandExecution',
          source: 'builtin',
        },
        {
          nativeItemType: 'Extension',
          nativeTool: 'web.search',
          source: 'builtin',
        },
      ],
    });
    records.splice(5, 0, records[3]);
    expect(
      parseChatgptTranscript(serialize(records), marker)!.toolCalls
    ).toHaveLength(2);
  });
  it('does not fabricate records for malformed native client actions', () => {
    const records = turn();
    records[3] = event('event_msg', {
      type: 'item_completed',
      item: { type: 'CommandExecution', id: 'bad-command' },
    });
    expect(() => parseChatgptTranscript(serialize(records), marker)).toThrow(
      'Malformed native client command'
    );
    records[3] = event('event_msg', {
      type: 'item_completed',
      item: { type: 'Extension', kind: 'web.search', id: 'bad-web' },
    });
    expect(() => parseChatgptTranscript(serialize(records), marker)).toThrow(
      'Malformed native client web'
    );
  });
  it('reports zero MCP calls and elapsed MCP time for built-in-only execution', () => {
    const records = turn();
    for (const index of [3, 4]) {
      const item = records[index]!.payload.item as Record<string, unknown>;
      item.server = 'cua_repl';
      item.tool = 'js';
    }
    const transcript = parseChatgptTranscript(serialize(records), marker)!;
    expect(transcript).toMatchObject({ mcpDurationMs: 0, llmDurationMs: 1700 });
    expect(transcript.telemetry).toMatchObject({
      mcpToolCallCount: 0,
      builtinToolCallCount: 2,
      mcpWallDurationMs: 0,
      builtinToolDurationMs: 400,
      toolWallDurationMs: 300,
    });
  });
  it('does not classify from a generic tool name, untrusted result metadata, or an unknown built-in API', () => {
    const records = turn();
    const item = records[3]!.payload.item as Record<string, unknown>;
    item.tool = 'js';
    item.result = {
      _meta: { 'codex/toolSurface': { kind: 'computerUse' } },
      content: [],
    };
    expect(
      parseChatgptTranscript(serialize(records), marker)!.toolCalls[0]
    ).toMatchObject({ source: 'mcp', server: 'alpha' });
    item.server = 'cua_repl';
    item.tool = 'unknown_future_tool';
    expect(
      parseChatgptTranscript(serialize(records), marker)!.toolCalls[0]
    ).toMatchObject({ source: 'mcp', server: 'cua_repl' });
    delete item.server;
    expect(() => parseChatgptTranscript(serialize(records), marker)).toThrow(
      'Malformed native MCP'
    );
  });
  it('reads one model call per usage record, timed from what came before it', () => {
    const records = turn();
    // In order: the prompt, a response asking for a tool, the tool, the answer.
    const [started, context, prompt, toolA, , first, second, ...rest] = records;
    first!.timestamp = new Date(1500).toISOString();
    second!.timestamp = new Date(2600).toISOString();
    second!.payload.usage = {
      input_tokens: 20,
      cached_input_tokens: 8,
      output_tokens: 3,
      reasoning_output_tokens: 1,
    };
    const transcript = parseChatgptTranscript(
      serialize([
        started!,
        context!,
        prompt!,
        first!,
        toolA!,
        second!,
        ...rest,
      ]),
      marker
    )!;
    expect(transcript.modelCalls).toEqual([
      {
        id: 'r1',
        model: 'gpt-test',
        startedAt: new Date(1000).toISOString(),
        completedAt: new Date(1500).toISOString(),
        durationMs: 500,
        inputTokens: 10,
        outputTokens: 2,
      },
      {
        id: 'r2',
        model: 'gpt-test',
        // From the tool's completion, not its record's write.
        startedAt: new Date(2200).toISOString(),
        completedAt: new Date(2600).toISOString(),
        durationMs: 400,
        // Uncached, as MST counts input.
        inputTokens: 12,
        outputTokens: 3,
        cacheReadInputTokens: 8,
        reasoningOutputTokens: 1,
      },
    ]);
  });
  it('extracts exact-turn tools, messages and usage without double counting parallel time', () => {
    const transcript = parseChatgptTranscript(serialize(), marker)!;
    expect(transcript).toMatchObject({
      sessionId: 'session',
      turnId: 'turn',
      model: 'gpt-test',
      reasoningEffort: 'low',
      complete: true,
      response: 'done',
      mcpDurationMs: 400,
      llmDurationMs: 1700,
    });
    expect(transcript.usage).toMatchObject({
      inputTokens: 30,
      outputTokens: 5,
      cacheReadInputTokens: 8,
      reasoningOutputTokens: 1,
      durationMs: 2000,
    });
    expect(transcript.usage?.totalCostUsd).toBeUndefined();
    expect(transcript.telemetry).toMatchObject({
      apiCallCount: 2,
      toolCallCount: 2,
      mcpWallDurationMs: 300,
      timeToFirstTokenMs: 100,
    });
    expect(transcript.toolCalls[0]).toMatchObject({
      name: 'lookup',
      server: 'alpha',
      arguments: { query: 'test' },
      durationMs: 200,
      isError: false,
    });
    expect(transcript.toolCalls[0]?.output).toContain('result-a');
    expect(
      transcript.conversationHistory.map((message) => message.role)
    ).toEqual(['user', 'tool', 'tool', 'assistant']);
  });

  it('does not mix prior or subsequent turns into the marked turn', () => {
    const transcript = parseChatgptTranscript(
      serialize([
        ...turn('old', 'old-marker'),
        ...turn(),
        ...turn('new', 'new-marker'),
      ]),
      marker
    )!;
    expect(transcript.toolCalls).toHaveLength(2);
    expect(transcript.usage?.inputTokens).toBe(30);
    expect(transcript.turnId).toBe('turn');
  });

  it('rejects ambiguous turns and old matching prompts', () => {
    expect(() =>
      parseChatgptTranscript(
        serialize([...turn(), ...turn('duplicate')]),
        marker
      )
    ).toThrow('Ambiguous');
    expect(parseChatgptTranscript(serialize(), marker, 5000)).toBeUndefined();
    expect(parseChatgptTranscript(serialize(), 'other')).toBeUndefined();
  });

  it('does not correlate from tool output or assistant text', () => {
    const events = turn();
    events[2] = event('event_msg', {
      type: 'item_completed',
      turn_id: 'turn',
      item: {
        type: 'AgentMessage',
        id: 'fake',
        content: [{ type: 'Text', text: `[eval-run-marker:${marker}]` }],
      },
    });
    expect(parseChatgptTranscript(serialize(events), marker)).toBeUndefined();
  });

  it('ignores partial last records but rejects malformed completed records', () => {
    expect(
      parseChatgptTranscript(serialize() + '{"partial":', marker)?.complete
    ).toBe(true);
    expect(() =>
      parseChatgptTranscript(serialize() + '{bad}\n', marker)
    ).toThrow('Malformed');
  });

  describe('native rewrite of a truncated record under the same ordinal', () => {
    // Observed on Linux ChatGPT Work 26.915.31945: a truncated record, then the
    // same record complete with the ordinal the truncated one would have had.
    const numbered = () =>
      serialize()
        .trimEnd()
        .split('\n')
        .map((line, ordinal) =>
          JSON.stringify({ ...JSON.parse(line), ordinal })
        );
    const truncate = (line: string) =>
      line.slice(0, Math.floor(line.length / 2));

    it('uses the rewritten record and records a limitation', () => {
      const lines = numbered();
      lines.splice(4, 0, truncate(lines[4]!));
      const transcript = parseChatgptTranscript(
        lines.join('\n') + '\n',
        marker
      );
      expect(transcript?.complete).toBe(true);
      expect(transcript?.limitations).toContain(
        '1 truncated native record(s) were rewritten by the client under the same ordinal; the rewritten record was used.'
      );
    });

    it('waits for an unfinished replacement without accepting missing evidence', () => {
      const records = numbered().map((line) => {
        const { timestamp, ordinal, type, payload } = JSON.parse(line);
        return JSON.stringify({ timestamp, ordinal, type, payload });
      });
      const prefix = records.slice(0, 4);
      const truncated = records[4]!.slice(0, -30);
      const replacement = records[4]!.slice(0, -5);
      const growing = [...prefix, truncated, replacement].join('\n');
      expect(() => parseChatgptTranscript(growing, marker)).toThrow(
        PendingChatgptRecordError
      );
      const finished =
        [...prefix, truncated, ...records.slice(4)].join('\n') + '\n';
      const transcript = parseChatgptTranscript(finished, marker)!;
      expect(transcript.complete).toBe(true);
      expect(transcript.toolCalls).toHaveLength(2);
      expect(transcript.limitations).toContain(
        '1 truncated native record(s) were rewritten by the client under the same ordinal; the rewritten record was used.'
      );
      // A complete malformed replacement or a different ordinal remains a failure.
      expect(() => parseChatgptTranscript(growing + '\n', marker)).toThrow(
        'Malformed complete'
      );
      expect(() =>
        parseChatgptTranscript(
          [
            ...prefix,
            truncated,
            replacement.replace('"ordinal":4', '"ordinal":5'),
          ].join('\n'),
          marker
        )
      ).toThrow('Malformed complete');
    });

    it.each([
      [
        'the next record skips an ordinal',
        (l: string[]) => l.splice(4, 1, truncate(l[4]!)),
      ],
      [
        'two malformed records in a row',
        (l: string[]) => l.splice(4, 0, '{bad', '{bad'),
      ],
      ['the first record', (l: string[]) => l.splice(0, 0, '{bad')],
      ['the last complete record', (l: string[]) => l.push('{bad')],
    ])('fails closed when the malformed line is followed by %s', (_, edit) => {
      const lines = numbered();
      edit(lines);
      expect(() =>
        parseChatgptTranscript(lines.join('\n') + '\n', marker)
      ).toThrow('Malformed complete JSONL record');
    });
  });

  it('does not call a final answer complete until task_complete', () => {
    expect(
      parseChatgptTranscript(serialize(turn().slice(0, -1)), marker)?.complete
    ).toBe(false);
  });

  it('preserves tool errors and reports their count', () => {
    const records = turn();
    records[3] = event('event_msg', {
      type: 'item_completed',
      turn_id: 'turn',
      item: {
        type: 'McpToolCall',
        id: 'a-turn',
        server: 'alpha',
        tool: 'lookup',
        arguments: {},
        status: 'failed',
        error: { message: 'fixture failed' },
      },
    });
    const transcript = parseChatgptTranscript(serialize(records), marker)!;
    expect(
      transcript.toolCalls.find((call) => call.server === 'alpha')
    ).toMatchObject({ isError: true, output: '{"message":"fixture failed"}' });
    expect(transcript.telemetry.toolErrorCount).toBe(1);
    expect(transcript.mcpDurationMs).toBeUndefined();
  });

  it('preserves the final answer as native Markdown', () => {
    const records = turn();
    records[records.length - 1] = event('event_msg', {
      type: 'task_complete',
      turn_id: 'turn',
      duration_ms: 2000,
      last_agent_message: String.raw`a\_b`,
    });
    expect(parseChatgptTranscript(serialize(records), marker)?.response).toBe(
      String.raw`a\_b`
    );
  });

  it('ignores replayed older cumulative token totals', () => {
    const records = turn();
    records.splice(-1, 0, records[5]!);
    expect(
      parseChatgptTranscript(serialize(records), marker)?.usage?.inputTokens
    ).toBe(30);
  });

  it('reports aborted turns', () => {
    const events = turn().slice(0, -1);
    events.push(event('event_msg', { type: 'turn_aborted', turn_id: 'turn' }));
    const transcript = parseChatgptTranscript(serialize(events), marker)!;
    expect(transcript.complete).toBe(true);
    expect(transcript.error).toContain('aborted');
  });

  it('does not invent usage or cost when native token records are missing', () => {
    const transcript = parseChatgptTranscript(
      serialize(
        turn().filter((record) => record.type !== 'token_usage_record')
      ),
      marker
    )!;
    expect(transcript.usage).toBeUndefined();
    expect(transcript.telemetry.totalCostUsd).toBeUndefined();
  });

  it('deduplicates repeated native items and response IDs', () => {
    const events = turn();
    events.splice(5, 0, events[3]!);
    events.splice(-1, 0, events[7]!);
    const transcript = parseChatgptTranscript(serialize(events), marker)!;
    expect(transcript.toolCalls).toHaveLength(2);
    expect(transcript.telemetry.apiCallCount).toBe(2);
  });

  it('never exposes reasoning or client instruction records as conversation text', () => {
    const events = turn();
    events.splice(
      3,
      0,
      event('response_item', {
        type: 'reasoning',
        encrypted_content: 'secret',
      }),
      event('response_item', {
        type: 'message',
        role: 'developer',
        content: [{ text: 'client instruction' }],
      })
    );
    expect(
      JSON.stringify(parseChatgptTranscript(serialize(events), marker))
    ).not.toMatch(/secret|host instruction/);
  });
});

it('rejects a matching marker submitted into a pre-existing chat when freshness is required', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mst-chatgpt-fresh-'));
  try {
    const file = join(root, 'rollout-existing.jsonl');
    await writeFile(file, serialize(turn('old', 'old-marker')));
    const baseline = await snapshotChatgptSessions(root);
    await writeFile(file, serialize([...turn('old', 'old-marker'), ...turn()]));
    expect(
      (await findChatgptTranscript(root, baseline, marker, 0))?.transcript
        .turnId
    ).toBe('turn');
    const existing = await findChatgptTranscript(root, baseline, marker, 0, {
      requireFreshSession: true,
    }).catch((error: unknown) => error);
    expect(existing).toBeInstanceOf(Error);
    expect((existing as Error).message).toContain('instead of a fresh chat');
    // Unclassified, so reported as a parse failure (see openaiChatgpt tests).
    expect(existing).not.toBeInstanceOf(NativeTranscriptError);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('discovers only changed/new rollout files and rejects duplicate sessions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mst-chatgpt-transcript-'));
  try {
    const day = join(root, '2026', '09', '18');
    await mkdir(day, { recursive: true });
    await writeFile(join(day, 'rollout-old.jsonl'), 'not a transcript\n');
    const before = await snapshotChatgptSessions(root);
    await writeFile(join(day, 'rollout-new.jsonl'), serialize());
    expect(
      (await findChatgptTranscript(root, before, marker, 0))?.transcript
        .response
    ).toBe('done');
    await writeFile(join(day, 'rollout-second.jsonl'), serialize());
    await expect(
      findChatgptTranscript(root, before, marker, 0)
    ).rejects.toThrow('Ambiguous');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * Redacted synthetic records with the observed native shapes of package
 * 26.915.31945: response_item function_call / custom_tool_call pairs,
 * token_usage_record, and task_complete.
 */
describe('ChatGPT native response_item tool calls', () => {
  type NativeEvent = ReturnType<typeof event>;
  type Fields = Record<string, unknown>;
  const T = 'native-turn';
  const base = 1_790_000_000; // epoch seconds, as in create_time
  const at = (seconds: number) => (base + seconds) * 1000;
  const meta = (seconds: number, extra: Fields = {}) => ({
    internal_chat_message_metadata_passthrough: {
      turn_id: T,
      create_time: base + seconds,
      ...extra,
    },
  });
  const executed = (...calls: Fields[]) => ({
    executed_tool_calls: calls,
    tool_calls_complete: true,
  });
  const item = (payload: Fields, from = 0, to = from) =>
    event(
      'event_msg',
      {
        type: 'item_completed',
        turn_id: T,
        item: payload,
        started_at_ms: at(from),
        completed_at_ms: at(to),
      },
      at(to)
    );
  const mcp = { type: 'McpToolCall', server: 'acme-eval', tool: 'search' };
  /** A native call and, when `out` is given, its output paired by call_id. */
  function call(
    callId: string,
    fields: Fields,
    t0: number,
    out?: { at: number; output?: unknown; meta?: Fields }
  ): NativeEvent[] {
    const type = 'input' in fields ? 'custom_tool_call' : 'function_call';
    const start = { type, id: `item_${callId}`, call_id: callId, ...fields };
    const output = out && {
      type: `${type}_output`,
      call_id: callId,
      output: out.output ?? [{ type: 'input_text', text: 'redacted' }],
      ...meta(out.at, out.meta),
    };
    return [
      event('response_item', { ...start, ...meta(t0) }, at(t0)),
      ...(output ? [event('response_item', output, at(out.at))] : []),
    ];
  }
  const exec = (id: string, input: string, t0: number, t1?: number) =>
    call(id, { name: 'exec', input }, t0, t1 ? { at: t1 } : undefined);
  const complete = { type: 'task_complete', turn_id: T, duration_ms: 5000 };
  const parse = (
    body: NativeEvent[],
    {
      done = true,
      surface = 'chatgpt-work' as 'chatgpt-work' | 'codex',
      mcpServers = ['acme-eval'],
    } = {}
  ) =>
    parseChatgptTranscript(
      serialize(
        [
          event('event_msg', { type: 'task_started', turn_id: T }, at(0)),
          event('turn_context', { turn_id: T, model: 'gpt-test' }),
          item({
            type: 'UserMessage',
            id: 'user',
            content: [{ text: 'Find docs.\n' }],
          }),
          ...body,
          event(
            'token_usage_record',
            {
              turn_id: T,
              response_id: 'r',
              turn_token_usage: { input_tokens: 100, output_tokens: 10 },
            },
            at(4)
          ),
          ...(done ? [event('event_msg', complete, at(5))] : []),
        ],
        'session',
        expectedChatgptOriginator(surface)
      ),
      exact('Find docs.'),
      0,
      Infinity,
      { surface, mcpServers }
    )!;

  it('pairs a custom_tool_call exec with its output as a client call without raw input', () => {
    const input = 'const r = await tools.web__run({ q: "redacted" }); r';
    const transcript = parse(exec('call_web', input, 1, 2));
    expect(transcript.toolCalls).toEqual([
      expect.objectContaining({
        source: 'builtin',
        id: 'call_web',
        name: 'exec',
        rawName: 'exec',
        durationMs: 1000,
        output: JSON.stringify([{ type: 'input_text', text: 'redacted' }]),
        arguments: {
          nestedTools: ['web__run'],
          inputLength: input.length,
          inputSha256: createHash('sha256').update(input).digest('hex'),
        },
      }),
    ]);
    expect(JSON.stringify(transcript.toolCalls)).not.toContain('await tools');
    expect(transcript.telemetry).toMatchObject({ mcpToolCallCount: 0 });
    expect(transcript.telemetry.partial).toBeUndefined();
    expect(transcript.limitations.join(' ')).not.toContain('code-mode');
    expect(transcript.usage).toMatchObject({
      inputTokens: 100,
      durationMs: 5000,
    });
  });

  it.each(['list_mcp_resources', 'list_mcp_resource_templates'])(
    'keeps direct and code-mode codex %s helpers out of MCP evidence',
    (name) => {
      const direct = parse(
        call(
          'resource',
          { name, namespace: 'mcp__codex', arguments: '{}' },
          1,
          { at: 2 }
        ),
        { surface: 'codex' }
      );
      expect(direct.toolCalls).toMatchObject([
        { source: 'builtin', server: 'codex', name, rawName: `codex.${name}` },
      ]);
      expect(direct.telemetry).toMatchObject({
        mcpToolCallCount: 0,
        builtinToolCallCount: 1,
      });
      const nested = parse(
        exec('resource', `await tools.mcp__codex__${name}({})`, 1, 2)
      );
      expect(nested.toolCalls).toMatchObject([
        { source: 'builtin', name: 'exec' },
        { source: 'builtin', server: 'codex', name, rawName: `codex.${name}` },
      ]);
      expect(nested.telemetry).toMatchObject({
        mcpToolCallCount: 0,
        builtinToolCallCount: 2,
      });
    }
  );

  it('attributes nested code-mode MCP references inside exec to the configured label', () => {
    const transcript = parse(
      exec(
        'call_mcp',
        'await tools.mcp__acme_eval__search({ query: "x" }); await tools.web__run({})',
        1,
        2
      )
    );
    expect(transcript.toolCalls).toMatchObject([
      { source: 'builtin', arguments: { nestedTools: ['web__run'] } },
      {
        source: 'mcp',
        server: 'acme-eval',
        name: 'search',
        rawName: 'exec:mcp__acme_eval__search',
        arguments: {},
      },
    ]);
    expect(transcript.toolCalls[1]!.durationMs).toBeUndefined();
    expect(transcript.mcpDurationMs).toBeUndefined();
    expect(transcript.telemetry).toMatchObject({
      mcpToolCallCount: 1,
      builtinToolCallCount: 1,
      toolProvenance: [
        { id: 'call_mcp', source: 'builtin' },
        { id: 'call_mcp#1', source: 'mcp', viaCodeMode: true },
      ],
    });
    expect(transcript.limitations.join(' ')).toContain('code-mode exec runner');
    // executed_tool_calls supplies nested arguments and counts.
    const confirmed = call('call_mcp', { name: 'exec', input: 'code' }, 1, {
      at: 2,
      meta: executed(
        { name: 'mcp__acme_eval__search', arguments: { query: 'a' } },
        { name: 'mcp__acme_eval__search', arguments: { query: 'b' } }
      ),
    });
    expect(
      parse(confirmed).toolCalls.filter((c) => c.source === 'mcp')
    ).toMatchObject([
      { arguments: { query: 'a' } },
      { arguments: { query: 'b' } },
    ]);
  });

  it.each(
    ['list_mcp_resources', 'list_mcp_resource_templates'].flatMap((tool) =>
      [
        'text(r)',
        'text(JSON.stringify(r))',
        'text ( r )',
        'text ( JSON . stringify ( r ) )',
      ].map((output) => [tool, output])
    )
  )(
    'attributes a targeted %s helper with %s output to the client and retains its failure',
    (tool, output) => {
      // Observed native shape: the helper's requested server, including a typo,
      // becomes item.server even though exec called tools.list_mcp_resources.
      const native = {
        type: 'McpToolCall',
        id: 'resource-item',
        server: 'acme_eval',
        tool,
        arguments: { server: 'acme_eval' },
        status: 'failed',
        error: {
          message: "resources/list failed: unknown MCP server 'acme_eval'",
        },
      };
      const body = [
        ...exec(
          'resource',
          `const r = await tools.${tool}({server:"acme_eval"}); ${output};`,
          1,
          2
        ),
        item(native, 1.2, 1.3),
      ];
      const transcript = parse(
        [...body, item({ ...mcp, id: 'real-mcp', arguments: {} }, 3, 4)],
        { surface: 'codex' }
      );
      expect(transcript.toolCalls).toMatchObject([
        { source: 'builtin', name: 'exec' },
        {
          source: 'builtin',
          name: tool,
          server: 'acme_eval',
          arguments: { server: 'acme_eval' },
          isError: true,
          output: JSON.stringify(native.error),
          durationMs: 100,
        },
        { source: 'mcp', server: 'acme-eval', name: 'search' },
      ]);
      expect(transcript.telemetry).toMatchObject({
        mcpToolCallCount: 1,
        mcpToolErrorCount: 0,
        builtinToolCallCount: 2,
        builtinToolErrorCount: 1,
        mcpWallDurationMs: 1000,
      });
      expect(parse(body).telemetry.mcpToolCallCount).toBe(0);
      // The shape also occurs for an existing target and a successful lookup.
      const existing = parse([
        ...exec(
          'resource',
          `await tools.${tool}({"server":"acme-eval"});`,
          1,
          2
        ),
        item(
          {
            ...native,
            server: 'acme-eval',
            arguments: { server: 'acme-eval' },
            status: 'completed',
            error: undefined,
            result: { resources: [] },
          },
          1.2,
          1.3
        ),
      ]);
      expect(existing.toolCalls[1]).toMatchObject({
        source: 'builtin',
        isError: false,
      });
      expect(existing.telemetry.mcpToolCallCount).toBe(0);
    }
  );

  it.each([
    'await tools . list_mcp_resources ({server:"acme_eval"});',
    'await tools.list_mcp_resources ( { server : "acme_eval" } ) ;',
    'const r = await tools\n  .list_mcp_resources({server:"acme_eval"});\ntext(r);',
  ])('allows whitespace between the tokens of a helper: %s', (input) => {
    const transcript = parse([
      ...exec('resource', input, 1, 2),
      item(
        {
          type: 'McpToolCall',
          id: 'native',
          server: 'acme_eval',
          tool: 'list_mcp_resources',
          arguments: { server: 'acme_eval' },
        },
        1.2,
        1.3
      ),
    ]);
    expect(transcript.toolCalls.find((c) => c.id === 'native')).toMatchObject({
      source: 'builtin',
    });
    expect(transcript.telemetry.mcpToolCallCount).toBe(0);
  });

  it('counts a replayed helper record once, so the helper stays built-in', () => {
    const native = item(
      {
        type: 'McpToolCall',
        id: 'native',
        server: 'acme_eval',
        tool: 'list_mcp_resources',
        arguments: { server: 'acme_eval' },
      },
      1.2,
      1.3
    );
    const call = exec(
      'resource',
      'await tools.list_mcp_resources({server:"acme_eval"});',
      1,
      2
    );
    // The transcript repeats both the native item and its enclosing exec.
    for (const body of [
      [...call, native, native],
      [...call, ...call, native],
    ]) {
      const transcript = parse(body);
      expect(transcript.toolCalls.find((c) => c.id === 'native')).toMatchObject(
        {
          source: 'builtin',
        }
      );
      expect(transcript.telemetry.mcpToolCallCount).toBe(0);
    }
  });

  it.each([
    '// await tools.list_mcp_resources({server:"acme_eval"});',
    `text('await tools.list_mcp_resources({server:"acme_eval"});');`,
    'if (false) { await tools.list_mcp_resources({server:"acme_eval"}); }',
    'await tools.mcp__acme_eval__list_mcp_resources({server:"acme_eval"});',
    'await tools.list_mcp_resources({server:"acme_eval"}); await tools.mcp__other__search({});',
    'const r = await tools.list_mcp_resources({server:"other"}); text(r);',
    'const r = await tools.list_mcp_resources({server:"acme_eval"}); text(JSON.stringify(other));',
    'const r = await tools.list_mcp_resources({server:"acme_eval"}); text(JSON.stringify(r, transform));',
    'const r = await tools.list_mcp_resources({server:"acme_eval"}); text(JSON.stringify(await tools.mcp__other__search({})));',
    'const r = await tools.list_mcp_resources({server:"acme_eval"}); text(JSON.stringify(r)); await tools.mcp__other__search({});',
    'const r = await tools.list_mcp_resources({server:"acme_eval"}); text(r.toJSON());',
    'await tools.list_mcp_resources({server:target});',
    'await tools.list_mcp_resources({server:"acme_eval", extra:true});',
  ])(
    'does not use ambiguous or unrelated exec code as helper provenance: %s',
    (input) => {
      const transcript = parse([
        ...exec('resource', input, 1, 2),
        item(
          {
            type: 'McpToolCall',
            id: 'native',
            server: 'acme_eval',
            tool: 'list_mcp_resources',
            arguments: { server: 'acme_eval' },
          },
          1.2,
          1.3
        ),
      ]);
      expect(transcript.toolCalls.find((c) => c.id === 'native')).toMatchObject(
        {
          source: 'mcp',
        }
      );
    }
  );

  it.each([
    'no-output',
    'outside-span',
    'multiple-children',
    'overlap',
    'pending-overlap',
    'wrong-arguments',
  ])('requires unambiguous completed native correlation: %s', (condition) => {
    const body = exec(
      'resource',
      'await tools.list_mcp_resources({server:"acme_eval"});',
      1,
      condition === 'no-output' ? undefined : 2
    );
    const native = {
      type: 'McpToolCall',
      id: 'native',
      server: 'acme_eval',
      tool: 'list_mcp_resources',
      arguments: {
        server: condition === 'wrong-arguments' ? 'other' : 'acme_eval',
      },
    };
    body.push(
      item(
        native,
        condition === 'outside-span' ? 3 : 1.2,
        condition === 'outside-span' ? 4 : 1.3
      )
    );
    if (condition === 'multiple-children')
      body.push(item({ ...mcp, id: 'other', arguments: {} }, 1.4, 1.5));
    if (condition === 'overlap' || condition === 'pending-overlap')
      body.push(
        ...exec(
          'other',
          'await tools.mcp__other__search({});',
          1,
          condition === 'pending-overlap' ? undefined : 2
        )
      );
    expect(parse(body).toolCalls.find((c) => c.id === 'native')).toMatchObject({
      source: 'mcp',
    });
  });

  it('counts each MCP call once when a native McpToolCall also exists', () => {
    // Observed on Linux ChatGPT Work 26.915.31945: exec references the tool and
    // the client also records a timed McpToolCall item for the same call.
    const viaExec = parse([
      ...exec('call_mcp', 'await tools.mcp__acme_eval__search({})', 1, 3),
      item({ ...mcp, id: 'mcp-item-1', arguments: {} }, 1.5, 2.5),
    ]);
    expect(
      viaExec.toolCalls.map((c) => [c.source, c.name, c.durationMs])
    ).toEqual([
      ['builtin', 'exec', 2000],
      ['mcp', 'search', 1000],
    ]);
    expect(viaExec.telemetry.mcpToolCallCount).toBe(1);
    expect(viaExec.limitations.join(' ')).not.toContain(
      'code-mode exec runner'
    );
    const direct = parse([
      ...call('shared', { name: 'search', namespace: 'mcp__acme_eval' }, 1),
      item({ ...mcp, id: 'shared', arguments: {} }),
    ]);
    expect(direct.toolCalls).toHaveLength(1);
    expect(direct.telemetry.toolProvenance?.[0]?.nativeItemType).toBe(
      'McpToolCall'
    );
  });

  it('pairs a direct function_call with its output by call_id and checks native confirmation', () => {
    const direct = (namespace: string, runs: Fields[] = [], name = 'search') =>
      call('call_fc', { name, namespace, arguments: '{"query":"x"}' }, 1, {
        at: 1.5,
        output: 'redacted',
        meta: executed(...runs),
      });
    const codex = { surface: 'codex' as const };
    const confirmed = [{ name: 'mcp__acme_eval__search' }];
    const transcript = parse(direct('mcp__acme_eval', confirmed), codex);
    expect(transcript.toolCalls).toEqual([
      expect.objectContaining({
        source: 'mcp',
        id: 'call_fc',
        server: 'acme-eval',
        name: 'search',
        arguments: { query: 'x' },
        output: 'redacted',
        durationMs: 500,
      }),
    ]);
    expect(transcript).toMatchObject({
      mcpDurationMs: 500,
      llmDurationMs: 4500,
    });
    expect(transcript.telemetry).toMatchObject({
      mcpToolCallCount: 1,
      mcpWallDurationMs: 500,
      toolProvenance: [
        {
          source: 'mcp',
          nativeServer: 'acme-eval',
          nativeItemType: 'function_call',
        },
      ],
    });
    // Unknown namespaces stay external MCP calls.
    expect(parse(direct('mcp__other'), codex).toolCalls[0]).toMatchObject({
      source: 'mcp',
      server: 'other',
    });
    // Disagreeing native confirmation fails closed.
    expect(() => parse(direct('mcp__other', confirmed), codex)).toThrow(
      'Malformed native MCP'
    );
    // cua_repl stays a built-in tool even when a configured label impersonates it.
    const cua = parse(direct('mcp__cua_repl', [], 'js'), {
      mcpServers: ['cua_repl'],
    });
    expect(cua.toolCalls).toMatchObject([
      { source: 'builtin', server: 'cua_repl', rawName: 'cua_repl.js' },
    ]);
    expect(cua.telemetry.mcpToolCallCount).toBe(0);
  });

  it('returns partial calls and usage for a turn that timed out mid-call', () => {
    const transcript = parse(
      [
        ...exec('call_1', 'await tools.exec_command({})', 1, 2),
        ...exec('call_2', 'await tools.mcp__acme_eval__search({})', 3),
      ],
      { done: false }
    );
    expect(transcript.complete).toBe(false);
    expect(transcript.response).toBeUndefined();
    expect(transcript.toolCalls).toMatchObject([
      {
        id: 'call_1',
        source: 'builtin',
        arguments: { nestedTools: ['exec_command'] },
      },
      { id: 'call_2', source: 'builtin', output: undefined },
      { id: 'call_2#1', source: 'mcp' },
    ]);
    expect(transcript.telemetry).toMatchObject({
      partial: true,
      resultCount: 0,
      mcpToolCallCount: 1,
      builtinToolCallCount: 2,
      toolProvenance: [{ id: 'call_1' }, { id: 'call_2', pending: true }, {}],
    });
    // Elapsed native time so far (task_started to last record), not a turn total.
    expect(transcript.usage).toMatchObject({
      inputTokens: 100,
      durationMs: 4000,
    });
    expect(transcript.limitations).toEqual(
      expect.arrayContaining([
        'Turn did not complete; tool calls and usage are partial.',
        'Some native tool calls have no recorded output and are pending.',
      ])
    );
  });
});

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected the parser to throw');
}

describe('ChatGPT transcript failures carry their kind', () => {
  it('marks ambiguous turns and a non-initial exact prompt where they are detected', () => {
    expect(
      thrown(() =>
        parseChatgptTranscript(
          serialize([...turn(), ...turn('duplicate')]),
          marker
        )
      )
    ).toMatchObject({ failureKind: 'ambiguous_matching_sessions' });
    expect(
      thrown(() =>
        parseChatgptTranscript(
          serialize([
            ...exactTurn('Find docs', 'one'),
            ...exactTurn('Find docs', 'two'),
          ]),
          exact('Find docs')
        )
      )
    ).toMatchObject({ failureKind: 'ambiguous_matching_sessions' });
    expect(
      thrown(() =>
        parseChatgptTranscript(
          serialize([
            ...exactTurn('Prior question', 'one'),
            ...exactTurn('Find docs', 'two'),
          ]),
          exact('Find docs')
        )
      )
    ).toMatchObject({ failureKind: 'client_run_failed' });
    // A malformed transcript is left unclassified: the caller reports a parse failure.
    expect(
      thrown(() => parseChatgptTranscript(serialize() + '{bad}\n', marker))
    ).not.toBeInstanceOf(NativeTranscriptError);
  });
});
