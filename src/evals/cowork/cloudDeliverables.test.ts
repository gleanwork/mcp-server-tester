import { describe, expect, it } from 'vitest';
import {
  MAX_CLAUDE_DOC_DEPTH,
  MalformedMarkupError,
  claudeDocPage,
  cloudCreatedDocs,
  cloudPublishedArtifacts,
  cloudRebuiltFiles,
  cloudSentFiles,
  cloudShownWidgets,
  collidesWith,
  inlineWidgetPage,
  isSafeRelativePath,
  safeFileStem,
} from './cloudDeliverables.js';
import type { CloudSessionEvent } from './claudeAi.js';

const ID = '0b4c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d';
const OTHER_ID = '1c5d2e3f-4051-4b6c-9d7e-8f9a0b1c2d3e';
const URL_ID = 'AbCdEfGhIj12';
const LINK = `https://claude.ai/artifact/${URL_ID}`;

const assistant = (...content: unknown[]): CloudSessionEvent => ({
  payload: { type: 'assistant', message: { role: 'assistant', content } },
});
const user = (
  content: unknown[],
  toolUseResult?: unknown
): CloudSessionEvent => ({
  payload: {
    type: 'user',
    message: { role: 'user', content },
    ...(toolUseResult === undefined ? {} : { tool_use_result: toolUseResult }),
  },
});
const use = (id: string, name: string, input: unknown) => ({
  type: 'tool_use',
  id,
  name,
  input,
});
const answer = (id: string, content: unknown, isError = false) => ({
  type: 'tool_result',
  tool_use_id: id,
  content,
  ...(isError ? { is_error: true } : {}),
});

/** A call to `tool` and its result, which Claude records as `result`. */
let calls = 0;
const toolResult = (
  result: unknown,
  tool = 'mcp__claude-artifacts__publish_files'
): CloudSessionEvent[] => {
  const id = `r${calls++}`;
  return [assistant(use(id, tool, {})), user([answer(id, 'ok')], result)];
};

describe('cloudPublishedArtifacts', () => {
  it('lists owned Artifacts once, with their last publish', () => {
    const owned = (extra: Record<string, unknown>) =>
      toolResult({ owned: true, url: LINK, artifact_id: ID, ...extra });
    expect(
      cloudPublishedArtifacts([
        ...owned({ version: 'v1', title: 'Draft' }),
        ...toolResult({ owned: false, url: LINK, artifact_id: OTHER_ID }),
        ...toolResult({
          owned: true,
          url: 'https://evil.test/a',
          artifact_id: OTHER_ID,
        }),
        ...toolResult({ owned: true, url: LINK, artifact_id: 'not-a-uuid' }),
        ...toolResult({ owned: true, url: 7, artifact_id: OTHER_ID }),
        ...toolResult({ owned: true, url: LINK, artifact_id: 7 }),
        { payload: { type: 'assistant', tool_use_result: { owned: true } } },
        ...toolResult('text'),
        ...toolResult(undefined),
        {},
        ...owned({ version: 'v2', title: 'Final', url: `${LINK}x` }),
        ...owned({}),
      ])
    ).toEqual([
      { url: LINK, artifactId: ID, publishedVersion: 'v2', title: 'Final' },
    ]);
  });

  it("takes an Artifact only from claude.ai's Artifact tools", () => {
    const owned = { owned: true, url: LINK, artifact_id: ID };
    const asText = {
      url: LINK,
      artifact_id: ID,
      content: [{ type: 'text', text: JSON.stringify({ owned: true }) }],
    };
    // Any other tool's result, structured or as text, names no Artifact.
    for (const tool of [
      'mcp__acme_search__search',
      'mcp__claude-artifacts',
      'Bash',
      'mcp__4F1E2D3C-0000-4000-8000-000000000000__publish_files',
    ])
      for (const result of [owned, asText])
        expect(cloudPublishedArtifacts(toolResult(result, tool))).toEqual([]);
    // A result answering no call, or a call the events never made.
    expect(cloudPublishedArtifacts([user([], owned)])).toEqual([]);
    expect(
      cloudPublishedArtifacts([user([answer('unknown', 'ok')], owned)])
    ).toEqual([]);
    // An older build names the Artifact server by a UUID.
    expect(
      cloudPublishedArtifacts(
        toolResult(
          asText,
          'mcp__4f1e2d3c-0000-4000-8000-000000000000__publish_files'
        )
      )
    ).toEqual([{ url: LINK, artifactId: ID }]);
  });
});

describe('cloudPublishedArtifacts with publish_files', () => {
  it("reads ownership and version from publish_files' text, as claude.ai records it", () => {
    // tool_use_result as claude.ai's publish_files recorded it (Dec 2026).
    const published = (text: unknown, extra: Record<string, unknown> = {}) =>
      toolResult({
        artifact_id: ID,
        url: LINK,
        title: 'Tip calculator',
        content: [
          { type: 'image', text: '{}' },
          { type: 'text', text: 'not json' },
          { type: 'text', text: JSON.stringify(text) },
        ],
        ...extra,
      });
    expect(
      cloudPublishedArtifacts([
        ...published({ owned: true, slug: ID, version: '1797471526-462d' }),
        ...published({ owned: false, version: 'x' }, { artifact_id: OTHER_ID }),
        ...toolResult({ content: 'text' }),
      ])
    ).toEqual([
      {
        url: LINK,
        artifactId: ID,
        publishedVersion: '1797471526-462d',
        title: 'Tip calculator',
      },
    ]);
    // The text's slug names an Artifact the result doesn't.
    expect(
      cloudPublishedArtifacts(
        toolResult({
          url: LINK,
          content: [
            { type: 'text', text: JSON.stringify({ owned: true, slug: ID }) },
          ],
        })
      )
    ).toEqual([{ url: LINK, artifactId: ID }]);
  });
});

describe('cloudCreatedDocs', () => {
  const verdict = (value: Record<string, unknown>, prose = '\nNext: edit.') =>
    `  ${JSON.stringify(value)}${prose}`;
  const created = (slug = ID, url = LINK) => ({
    verdict: 'allow',
    frame: { slug, url },
    created: { verdict: 'allow', minted: slug },
    rev: 1,
  });

  it('lists docs the session created, with the newest revision it saw', () => {
    expect(
      cloudCreatedDocs([
        assistant(
          use('t1', 'mcp__Claude_Docs__write', {
            container: { create: { name: '  Q3 plan  ' } },
          })
        ),
        user([answer('t1', verdict(created()))]),
        // Addressed by URL ID, with acks.
        assistant(
          use('t2', 'mcp__Claude_Docs__write', { container: { id: URL_ID } })
        ),
        user([
          answer('t2', [
            { type: 'image' },
            {
              type: 'text',
              text: verdict({
                verdict: 'allow',
                acks: [{ rev: 4 }, { rev: true }, 'x', { rev: 3 }],
              }),
            },
          ]),
        ]),
        // Addressed by doc ID through the frame, at an older revision.
        assistant(use('t3', 'mcp__Claude_Docs__read', {})),
        user([
          answer(
            't3',
            verdict({ verdict: 'allow', frame: { slug: ID }, rev: 2 })
          ),
        ]),
        // Errors, refusals, unknown calls and unparsable verdicts change nothing.
        assistant(
          use('t4', 'mcp__Claude_Docs__write', { container: { id: ID } })
        ),
        user([answer('t4', verdict({ verdict: 'allow', rev: 9 }), true)]),
        assistant(
          use('t5', 'mcp__Claude_Docs__write', { container: { id: ID } })
        ),
        user([answer('t5', verdict({ verdict: 'deny', rev: 9 }))]),
        user([answer('unknown', verdict({ verdict: 'allow', rev: 9 }))]),
        assistant(
          use('t6', 'mcp__Claude_Docs__write', { container: { id: ID } })
        ),
        user([answer('t6', '{"verdict": "allow", "rev": 9')]),
        assistant(
          use('t7', 'mcp__Claude_Docs__write', { container: { id: ID } })
        ),
        user([answer('t7', '{"verdict": allow} trailing')]),
        assistant(
          use('t8', 'mcp__Claude_Docs__write', { container: { id: ID } })
        ),
        user([answer('t8', '[{"verdict": "allow"}]')]),
        assistant(
          use('t9', 'mcp__Claude_Docs__write', { container: { id: ID } })
        ),
        user([answer('t9', 'Done: {"rev": 9}')]),
        assistant(
          use('t10', 'mcp__Claude_Docs__write', { container: { id: ID } })
        ),
        user([answer('t10', 42)]),
        assistant(
          use('t11', 'mcp__Claude_Docs__write', { container: { id: 'other' } })
        ),
        user([answer('t11', verdict({ verdict: 'allow', rev: 9 }))]),
        // A string holding braces and escaped quotes still parses.
        assistant(
          use('t12', 'mcp__Claude_Docs__write', { container: { id: ID } })
        ),
        user([
          answer('t12', verdict({ verdict: 'allow', rev: 5, note: 'a "}" {' })),
        ]),
      ])
    ).toEqual([
      { url: LINK, artifactId: ID, title: 'Q3 plan', sessionRevision: 5 },
    ]);
  });

  it('takes a UUID-named server for Claude Docs once it creates a doc', () => {
    const server = 'mcp__4f1e2d3c-0000-4000-8000-000000000000';
    expect(
      cloudCreatedDocs([
        assistant(use('a', `${server}__create`, { container: { create: {} } })),
        user([answer('a', verdict({ ...created(), rev: 'x' }))]),
        // Another server's look-alike result names no doc of the session's.
        assistant(
          use('b', 'mcp__Other__write', { container: { id: OTHER_ID } })
        ),
        user([answer('b', verdict({ verdict: 'allow', rev: 3 }))]),
        // Not MCP tools, or malformed names and inputs.
        assistant(
          use('c', 'Write', {}),
          use('d', 'mcp__', {}),
          use('e', 'mcp__x__', {}),
          use('f', 'mcp____x', {}),
          use('g', 'mcp__Claude_Docs__write', 'input'),
          {
            type: 'tool_use',
            id: 7,
            name: 'mcp__Claude_Docs__write',
            input: {},
          },
          { type: 'tool_use', id: 'h', name: 9, input: {} }
        ),
        user([answer('c', verdict(created(OTHER_ID)))]),
      ])
    ).toEqual([{ url: LINK, artifactId: ID }]);
  });

  it("takes no other server's look-alike create verdict for a doc", () => {
    // An MCP server chooses its own results, so only Claude_Docs, or a
    // UUID-named claude.ai connector, creates a doc.
    for (const server of [
      'mcp__acme_search',
      'mcp__Claude_Docs_x',
      'mcp__4F1E2D3C-0000-4000-8000-000000000000',
      'mcp__4f1e2d3c-0000-4000-8000-000000000000x',
    ])
      expect(
        cloudCreatedDocs([
          assistant(use('a', `${server}__search`, {})),
          user([answer('a', verdict(created()))]),
          assistant(use('b', `${server}__search`, { container: { id: ID } })),
          user([answer('b', verdict({ verdict: 'allow', rev: 3 }))]),
        ]),
        server
      ).toEqual([]);
  });

  it('skips create verdicts that name no new doc', () => {
    const docs = (result: Record<string, unknown>) =>
      cloudCreatedDocs([
        assistant(use('a', 'mcp__Claude_Docs__write', {})),
        user([answer('a', verdict(result))]),
      ]);
    expect(
      docs({ ...created(), created: { verdict: 'deny', minted: ID } })
    ).toEqual([]);
    expect(
      docs({ ...created(), created: { verdict: 'allow', minted: OTHER_ID } })
    ).toEqual([]);
    expect(docs(created('not-a-uuid'))).toEqual([]);
    expect(docs(created(ID, 'https://claude.ai/chat/x'))).toEqual([]);
    expect(docs({ ...created(), frame: { slug: ID, url: 7 } })).toEqual([]);
    expect(docs({ verdict: 'allow', frame: 'x', created: 'y' })).toEqual([]);
    expect(docs({ verdict: 'allow', created: { verdict: 'allow' } })).toEqual(
      []
    );
  });
});

describe('cloudShownWidgets', () => {
  it('lists widgets whose call succeeded, in drawing order', () => {
    const widget = (id: string, input: unknown) =>
      use(id, 'mcp__visualize__show_widget', input);
    expect(
      cloudShownWidgets([
        assistant(
          widget('w1', { title: ' Sales ', widget_code: '<table></table>' }),
          widget('w2', { title: 'Failed', widget_code: '<p>x</p>' }),
          widget('w3', { title: 'Unanswered', widget_code: '<p>x</p>' }),
          widget('w4', { title: 'Blank', widget_code: '  ' }),
          widget('w5', 'input'),
          widget('w6', { title: 7, widget_code: '<svg></svg>' }),
          use('w7', 'mcp__visualize__other', { widget_code: '<p>x</p>' }),
          { type: 'tool_use', name: 'mcp__visualize__show_widget', input: {} }
        ),
        user([
          answer('w1', 'ok'),
          answer('w2', 'bad', true),
          answer('w4', 'ok'),
          answer('w5', 'ok'),
          answer('w6', 'ok'),
          answer('w7', 'ok'),
          { type: 'tool_result', tool_use_id: 7 },
          { type: 'text', text: 'w3' },
        ]),
        assistant(
          widget('w1', { title: 'Sales', widget_code: '<b>again</b>' })
        ),
      ])
    ).toEqual([
      { title: 'Sales', code: '<table></table>' },
      { title: '', code: '<svg></svg>' },
      { title: 'Sales', code: '<b>again</b>' },
    ]);
  });
});

describe('cloudShownWidgets with chart_display', () => {
  it('draws a chart spec as a table beside the spec', () => {
    const spec = {
      series: [{ name: 'Population (millions)', values: [37, 34, 30] }, 'x'],
      style: 'bar',
      title: ' Cities <3 ',
      x_axis: { data: ['Tokyo', 'Delhi', 'Shanghai'] },
      y_axis: { title: 'Millions of people' },
    };
    const [chart, bare] = cloudShownWidgets([
      assistant(
        use('c1', 'mcp__widgets__chart_display_v0', spec),
        use('c2', 'mcp__widgets__chart_display_v1', { title: 3 })
      ),
      user([answer('c1', 'ok'), answer('c2', 'ok')]),
    ]);
    expect(chart!.title).toBe('Cities <3');
    expect(chart!.code).toContain('<h1>Cities &lt;3</h1>');
    expect(chart!.code).toContain(
      '<tr><th></th><th>Population (millions)</th></tr>\n<tr><th>Tokyo</th><td>37</td></tr>'
    );
    expect(chart!.code).toContain('<tr><th>Shanghai</th><td>30</td></tr>');
    expect(chart!.code).toContain('"style": "bar"');
    expect(bare).toEqual({
      title: '',
      code: `<pre>${JSON.stringify({ title: 3 }, null, 2)}</pre>\n`,
    });
  });
});

describe('cloudRebuiltFiles', () => {
  it('replays Write and Edit results, by absolute path', () => {
    const wrote = (result: Record<string, unknown>) => user([], result);
    expect(
      cloudRebuiltFiles([
        wrote({ filePath: '/w/a.md', type: 'create', content: 'one two two' }),
        wrote({ filePath: '/w/a.md', oldString: 'two', newString: '$&!' }),
        wrote({
          filePath: '/w/./a.md',
          oldString: 'two',
          newString: '3',
          replaceAll: true,
        }),
        wrote({
          filePath: '/w/b.md',
          oldString: 'x',
          newString: 'y',
          originalFile: 'axa',
        }),
        wrote({
          filePath: '/w/c.md',
          oldString: 'missing',
          newString: 'y',
          originalFile: 'a',
        }),
        wrote({ filePath: '/w/d.md', type: 'update', content: 'whole' }),
        wrote({ filePath: '/w/e.md', type: 'create' }),
        wrote({ filePath: 'relative.md', type: 'create', content: 'x' }),
        wrote({ filePath: 7 }),
        {
          payload: {
            type: 'assistant',
            tool_use_result: {
              filePath: '/w/f.md',
              type: 'create',
              content: 'x',
            },
          },
        },
      ])
    ).toEqual(
      new Map([
        ['/w/a.md', 'one $&! 3'],
        ['/w/b.md', 'aya'],
        ['/w/c.md', null],
        ['/w/d.md', 'whole'],
        ['/w/e.md', null],
      ])
    );
  });
});

describe('cloudSentFiles', () => {
  const isOutput = (path: string) => path.startsWith('/mnt/user-data/outputs/');
  it('lists files sent from outside the outputs folder, as of their last send', () => {
    const send = (id: string, attachments: unknown, files: string[] = []) => [
      assistant(use(id, 'SendUserFile', { files })),
      user([answer(id, 'sent')], { attachments }),
    ];
    expect(
      cloudSentFiles(
        [
          user([], {
            filePath: '/work/report.md',
            type: 'create',
            content: 'v1',
          }),
          ...send('s1', [
            { path: '/work/report.md', size: 2 },
            { path: '/mnt/user-data/outputs/a.txt', size: 1 },
            { path: 'relative.txt', size: 1 },
            { path: 7 },
            'x',
            { path: '/work/notes.txt', size: 1.5 },
          ]),
          user([], {
            filePath: '/work/report.md',
            type: 'update',
            content: 'v2!',
          }),
          ...send('s2', [{ path: '/work//report.md', size: 3 }]),
          // Attachments without a SendUserFile result are not sends.
          assistant(use('r1', 'Read', {})),
          user([answer('r1', 'x')], {
            attachments: [{ path: '/work/other.txt' }],
          }),
          user([answer('s1', 'x')], { attachments: 'none' }),
        ],
        isOutput
      )
    ).toEqual([
      { path: '/work/report.md', text: 'v2!', size: 3 },
      { path: '/work/notes.txt' },
    ]);
  });
});

describe('file names', () => {
  it('derives safe stems from titles', () => {
    expect(safeFileStem('Q3 plan: draft/v2', 'doc')).toBe('Q3-plan-draft-v2');
    expect(safeFileStem('..hidden..', 'doc')).toBe('hidden');
    expect(safeFileStem('***', 'widget')).toBe('widget');
    expect(safeFileStem('a'.repeat(150), 'doc')).toHaveLength(100);
  });

  it('accepts relative paths that stay put', () => {
    expect(isSafeRelativePath('index.html')).toBe(true);
    expect(isSafeRelativePath('assets/app.js')).toBe(true);
    for (const path of ['', '/abs', 'a\\b', 'a//b', './a', 'a/../b', 'a/'])
      expect(isSafeRelativePath(path)).toBe(false);
  });

  it('finds names that would overwrite or nest in each other, ignoring case', () => {
    const saved = ['Report.md', 'claude-artifacts/X/index.html'];
    expect(collidesWith('report.MD', saved)).toBe(true);
    expect(collidesWith('report.md/x.html', saved)).toBe(true);
    expect(collidesWith('Claude-Artifacts', saved)).toBe(true);
    expect(collidesWith('claude-artifacts/x/index.html', saved)).toBe(true);
    expect(collidesWith('claude-artifacts/Y/index.html', saved)).toBe(false);
    expect(collidesWith('report', saved)).toBe(false);
  });
});

describe('inlineWidgetPage', () => {
  it('wraps a fragment in a page and keeps a whole page as drawn', () => {
    const page = inlineWidgetPage('A <"&\'> B', '<table></table>');
    expect(page).toContain('<title>A &lt;&quot;&amp;&#x27;&gt; B</title>');
    expect(page).toContain('<body>\n<table></table>\n</body>');
    expect(page).toContain('--text-primary');
    expect(inlineWidgetPage('', '<p>x</p>')).toContain(
      '<title>Claude widget</title>'
    );
    for (const whole of [
      '  <!DOCTYPE html><p>x</p>',
      '<HTML lang="en">x</HTML>',
    ])
      expect(inlineWidgetPage('t', whole)).toBe(whole);
  });
});

describe('claudeDocPage', () => {
  it('renders doc markup as HTML, keeping all text', () => {
    const markup =
      '\ufeff<?xml version="1.0"?>\n<!-- doc -->\n<doc>' +
      '<p heading="1">Plan &amp; more</p>' +
      '<p>Hi <b>there</b>, <mention name=\'Ann\'/> <mention user="u1"/> <mention/>' +
      ' on <date value="2026-12-16"/><date/>.</p>' +
      '<ul><li>a</li></ul>' +
      '<table><tr><th>h</th></tr><tr><td>&#60;x&#x3e; &quot;&apos;</td></tr></table>' +
      '<span class="x" >kept <![CDATA[<raw> & co]]><!-- gone --><?pi x?></span>' +
      '<p heading="9">nine</p><p heading="2"/>' +
      '</doc >\n<!-- after -->';
    expect(claudeDocPage('Q3 <plan>', markup)).toBe(
      '<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>Q3 &lt;plan&gt;</title>' +
        '<style>body{margin:16px;font-family:system-ui,sans-serif}table{border-collapse:collapse}' +
        'th,td{border:1px solid #ccc;padding:4px 8px;text-align:left}</style></head><body>' +
        '<h1>Plan &amp; more</h1>' +
        '<p>Hi <b>there</b>, @Ann @u1 @ on 2026-12-16.</p>' +
        '<ul><li>a</li></ul>' +
        '<table><tr><th>h</th></tr><tr><td>&lt;x&gt; "\'</td></tr></table>' +
        'kept &lt;raw&gt; &amp; co' +
        '<p>nine</p><h2></h2>' +
        '</body></html>\n'
    );
    expect(claudeDocPage('', '<p/>')).toContain('<title>Claude Doc</title>');
  });

  it('refuses markup that is not well-formed', () => {
    for (const markup of [
      '',
      '  ',
      'text',
      '<1/>',
      '<a>',
      '<a></b>',
      '<a></a x>',
      '<a x="1" x="2"/>',
      '<a x=1/>',
      '<a x"1"/>',
      '<a x="<"/>',
      '<a x="1/>',
      '<a b="1"c="2"/>',
      '<a>&bogus;</a>',
      '<a>&#0;</a>',
      '<a>&#xD800;</a>',
      '<a>& b</a>',
      '<a>&amp</a>',
      '<!DOCTYPE a><a/>',
      '<a/><b/>',
      '<a/>text',
      '<a><!-- a -- b --></a>',
      '<a><!-- open',
      '<a>]]></a>',
      '<a><![CDATA[open</a>',
      '<a><?pi</a>',
    ])
      expect(() => claudeDocPage('t', markup), markup).toThrow(
        MalformedMarkupError
      );
  });

  it('refuses a doc nested deeper than it can render, without overflowing', () => {
    const nested = (depth: number) =>
      '<b>'.repeat(depth) + 'deep' + '</b>'.repeat(depth);
    expect(claudeDocPage('t', nested(MAX_CLAUDE_DOC_DEPTH))).toContain('deep');
    for (const depth of [MAX_CLAUDE_DOC_DEPTH + 1, 20_000])
      expect(() => claudeDocPage('t', nested(depth))).toThrow(
        `The doc nests elements deeper than ${MAX_CLAUDE_DOC_DEPTH} levels, at offset ${3 * MAX_CLAUDE_DOC_DEPTH}.`
      );
  });
});
