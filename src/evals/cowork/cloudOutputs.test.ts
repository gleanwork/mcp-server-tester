import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_CLOUD_OUTPUT_BYTES,
  cloudOutputName,
  cloudOutputPaths,
  cloudTaskFinished,
  saveCloudOutputs,
  setCloudOutputRetryDelaysForTests,
  type CloudFileRead,
} from './cloudOutputs.js';
import { CoworkCloudControlRequestSchema } from './cloudControlProtocol.js';
import type { CloudSessionEvent } from './claudeAi.js';
import type { CloudArtifactRead, CloudDocRead } from './cloudDeliverables.js';

const OUT = '/mnt/user-data/outputs/';
const use = (name: string, input: Record<string, unknown>) => ({
  payload: {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', name, input }],
    },
  },
});
const toolResult = (text: string) => ({
  payload: {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', content: text }],
    },
  },
});
const result = { payload: { type: 'result', subtype: 'success' } };
const base64 = (text: string) => Buffer.from(text).toString('base64');

describe('cloudOutputName', () => {
  it('names files under the outputs folder only', () => {
    expect(cloudOutputName(`${OUT}Q3 report.docx`)).toBe('Q3 report.docx');
    expect(cloudOutputName(`${OUT}charts/a.png`)).toBe('charts/a.png');
    for (const path of [
      OUT,
      `${OUT}charts/`,
      `${OUT}../secrets.txt`,
      `${OUT}a/./b.txt`,
      `${OUT}a//b.txt`,
      `${OUT}a\\b.txt`,
      '/mnt/user-data/uploads/a.txt',
      '/sessions/x/mnt/outputs/a.txt',
      `${OUT}${'a'.repeat(600)}.txt`,
    ])
      expect(cloudOutputName(path)).toBeUndefined();
  });
});

describe('cloudOutputPaths', () => {
  it('takes sent files first, then written ones, then mentions', () => {
    const events: CloudSessionEvent[] = [
      toolResult(
        `Saved ${OUT}orders.xlsx',data_only=True and ${OUT}notes.v2.md.`
      ),
      use('Write', { file_path: `${OUT}evals-lesson.html`, content: '<html>' }),
      use('Write', { file_path: '/tmp/scratch.py', content: '' }),
      use('NotebookEdit', { notebook_path: `${OUT}model.ipynb` }),
      use('SendUserFile', {
        files: [`${OUT}Glean DPA - Section 6 redline.docx`, 7],
      }),
      toolResult(
        `1 file delivered to user.\n  ${OUT}Glean DPA - Section 6 redline.docx → file_uuid: c358`
      ),
      {
        payload: {
          type: 'assistant',
          message: { content: 'Open `' + OUT + 'evals-lesson.html`.' },
        },
      },
    ];
    expect(cloudOutputPaths(events)).toEqual([
      { path: `${OUT}Glean DPA - Section 6 redline.docx`, source: 'sent' },
      { path: `${OUT}evals-lesson.html`, source: 'written' },
      { path: `${OUT}model.ipynb`, source: 'written' },
      { path: `${OUT}orders.xlsx`, source: 'mentioned' },
      { path: `${OUT}notes.v2`, source: 'mentioned' },
      { path: `${OUT}notes.v2.md`, source: 'mentioned' },
    ]);
  });
});

describe('cloudTaskFinished', () => {
  it('is true only when a result follows the last reply', () => {
    expect(cloudTaskFinished([use('Write', {})])).toBe(false);
    expect(cloudTaskFinished([use('Write', {}), result])).toBe(true);
    expect(cloudTaskFinished([result, use('Write', {})])).toBe(false);
    expect(cloudTaskFinished([])).toBe(false);
  });
});

describe('saveCloudOutputs', () => {
  let dir: string;
  let restoreDelays: () => void;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mst-cloud-outputs-'));
    restoreDelays = setCloudOutputRetryDelaysForTests([0, 0]);
  });
  afterEach(async () => {
    restoreDelays();
    await rm(dir, { recursive: true, force: true });
  });
  const manifest = async () =>
    JSON.parse(await readFile(join(dir, 'outputs.json'), 'utf8')) as {
      root: string;
      files: unknown[];
    };

  it('saves what claude.ai serves, records the rest, and drops guesses', async () => {
    const events: CloudSessionEvent[] = [
      use('SendUserFile', { files: [`${OUT}report.docx`, `${OUT}gone.pdf`] }),
      use('Write', { file_path: `${OUT}charts/a.png`, content: '' }),
      use('Write', { file_path: `${OUT}huge.bin`, content: '' }),
      toolResult(`see ${OUT}maybe.txt`),
      result,
    ];
    let flaky = 0;
    const read = async (path: string): Promise<CloudFileRead> => {
      if (path.endsWith('report.docx'))
        return { status: 'saved', content: base64('report') };
      if (path.endsWith('a.png')) {
        if (flaky++ < 2) throw new Error('claude.ai reading failed (502).');
        return { status: 'saved', content: base64('png') };
      }
      if (path.endsWith('huge.bin')) return { status: 'too_large' };
      return { status: 'missing' };
    };
    const records = await saveCloudOutputs(dir, events, read);
    expect(await readFile(join(dir, 'outputs', 'report.docx'), 'utf8')).toBe(
      'report'
    );
    expect(
      await readFile(join(dir, 'outputs', 'charts', 'a.png'), 'utf8')
    ).toBe('png');
    expect(records).toEqual([
      { path: `${OUT}report.docx`, source: 'sent', status: 'saved', bytes: 6 },
      { path: `${OUT}gone.pdf`, source: 'sent', status: 'missing' },
      {
        path: `${OUT}charts/a.png`,
        source: 'written',
        status: 'saved',
        bytes: 3,
      },
      { path: `${OUT}huge.bin`, source: 'written', status: 'too_large' },
    ]);
    expect(await manifest()).toEqual({ root: OUT, files: records });
    expect(await readdir(dir)).toEqual(['outputs', 'outputs.json']);
  });

  it('records a read that keeps failing, without failing the trial', async () => {
    const events = [use('SendUserFile', { files: [`${OUT}a.txt`] }), result];
    let calls = 0;
    const records = await saveCloudOutputs(dir, events, async () => {
      calls++;
      throw new Error('claude.ai reading failed (503).');
    });
    expect(calls).toBe(3);
    expect(records).toEqual([
      {
        path: `${OUT}a.txt`,
        source: 'sent',
        status: 'error',
        error: 'claude.ai reading failed (503).',
      },
    ]);
    expect(await readdir(dir)).toEqual(['outputs.json']);
  });

  it('replaces an earlier copy and refuses a file past the size limit', async () => {
    await mkdir(join(dir, 'outputs'), { recursive: true });
    await writeFile(join(dir, 'outputs', 'stale.txt'), 'old');
    const big = Buffer.alloc(MAX_CLOUD_OUTPUT_BYTES + 1).toString('base64');
    const records = await saveCloudOutputs(
      dir,
      [use('Write', { file_path: `${OUT}big.bin` }), result],
      async () => ({ status: 'saved', content: big })
    );
    expect(records).toEqual([
      {
        path: `${OUT}big.bin`,
        source: 'written',
        status: 'too_large',
        bytes: MAX_CLOUD_OUTPUT_BYTES + 1,
      },
    ]);
    expect(await readdir(dir)).toEqual(['outputs.json']);
  });
});

describe('cloud-control file request', () => {
  const request = (path: string) => ({
    protocol: 'mst.cowork-cloud-control/v1',
    id: 1,
    method: 'file',
    sessionId: 'cse_abc',
    path,
  });
  it('carries only an output file path', () => {
    expect(
      CoworkCloudControlRequestSchema.safeParse(request(`${OUT}a.docx`)).success
    ).toBe(true);
    for (const path of [`${OUT}../x`, '/etc/passwd', OUT])
      expect(
        CoworkCloudControlRequestSchema.safeParse(request(path)).success
      ).toBe(false);
  });
});

describe('saveCloudOutputs: refused files and deliverables', () => {
  let dir: string;
  let restoreDelays: () => void;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mst-cloud-deliverables-'));
    restoreDelays = setCloudOutputRetryDelaysForTests([0, 0]);
  });
  afterEach(async () => {
    restoreDelays();
    await rm(dir, { recursive: true, force: true });
  });
  const manifest = async () =>
    JSON.parse(await readFile(join(dir, 'outputs.json'), 'utf8')) as {
      files: unknown[];
      deliverables?: unknown[];
    };
  const saved = async (name: string) =>
    readFile(join(dir, 'outputs', name), 'utf8');
  const call = (id: string, name: string, input: unknown) => ({
    payload: {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id, name, input }],
      },
    },
  });
  const reply = (id: string, content: unknown, toolUseResult?: unknown) => ({
    payload: {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id, content }],
      },
      ...(toolUseResult === undefined
        ? {}
        : { tool_use_result: toolUseResult }),
    },
  });
  /** A Write call and its result, which carries the file's text. */
  const wrote = (id: string, path: string, content: string) => [
    call(id, 'Write', { file_path: path, content }),
    reply(id, 'ok', { filePath: path, type: 'create', content }),
  ];
  const uuid = (n: number) =>
    `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
  const link = (n: number) => `https://claude.ai/artifact/Link${n}xxxxxxxx`;

  it('rebuilds only a refused file from its Write and Edit results', async () => {
    const huge = 'x'.repeat(MAX_CLOUD_OUTPUT_BYTES + 1);
    const events: CloudSessionEvent[] = [
      ...wrote('a', `${OUT}a.md`, 'alpha'),
      ...wrote('b', `${OUT}b.md`, 'beta'),
      ...wrote('c', `${OUT}c.md`, 'gamma'),
      ...wrote('d', `${OUT}d.md`, huge),
      ...wrote('e', `${OUT}e.md`, 'epsilon'),
      result,
    ];
    const records = await saveCloudOutputs(dir, events, async (path) => {
      if (path.endsWith('b.md'))
        throw new Error('claude.ai reading failed (502).');
      if (path.endsWith('c.md')) return { status: 'missing' };
      if (path.endsWith('e.md'))
        return { status: 'saved', content: base64('served') };
      return { status: 'too_large' };
    });
    expect(records).toEqual([
      {
        path: `${OUT}a.md`,
        source: 'written',
        status: 'rebuilt',
        bytes: 5,
        refused: 'too_large',
      },
      {
        path: `${OUT}b.md`,
        source: 'written',
        status: 'rebuilt',
        bytes: 4,
        refused: 'error',
        error: 'claude.ai reading failed (502).',
      },
      { path: `${OUT}c.md`, source: 'written', status: 'missing' },
      { path: `${OUT}d.md`, source: 'written', status: 'too_large' },
      { path: `${OUT}e.md`, source: 'written', status: 'saved', bytes: 6 },
    ]);
    expect(await saved('a.md')).toBe('alpha');
    expect(await saved('b.md')).toBe('beta');
    expect(await saved('e.md')).toBe('served');
    expect(await readdir(join(dir, 'outputs'))).toEqual([
      'a.md',
      'b.md',
      'e.md',
    ]);
    expect(await manifest()).toEqual({ root: OUT, files: records });
  });

  it('saves files sent from elsewhere in the sandbox under their name', async () => {
    const sends = [
      { path: '/work/report.md', size: 2 },
      { path: '/work/dup/report.md', size: 2 },
      { path: '/work/REPORT.md', size: 5 },
      { path: '/work/claude-widgets', size: 1 },
      { path: '/work/charts', size: 1 },
      { path: '/work/none.txt', size: 1 },
      { path: '/work/nosize.txt' },
      { path: '/work/wrong.txt', size: 5 },
      { path: '/work/..', size: 1 },
    ];
    const events: CloudSessionEvent[] = [
      ...wrote('w1', '/work/report.md', 'v1'),
      ...wrote('w2', '/work/dup/report.md', 'v1'),
      ...wrote('w3', '/work/REPORT.md', 'other'),
      ...wrote('w4', '/work/claude-widgets', 'x'),
      ...wrote('w5', '/work/charts', 'x'),
      ...wrote('w6', '/work/nosize.txt', 'x'),
      ...wrote('w7', '/work/wrong.txt', 'abc'),
      call('s', 'SendUserFile', { files: [`${OUT}charts/a.png`] }),
      reply('s', 'sent', { attachments: sends }),
      result,
    ];
    await saveCloudOutputs(dir, events, async () => ({
      status: 'saved',
      content: base64('png'),
    }));
    expect(await saved('report.md')).toBe('v1');
    expect((await manifest()).deliverables).toEqual([
      {
        kind: 'sent',
        path: '/work/report.md',
        status: 'saved',
        files: ['report.md'],
      },
      {
        kind: 'sent',
        path: '/work/dup/report.md',
        status: 'saved',
        files: ['report.md'],
      },
      {
        kind: 'sent',
        path: '/work/REPORT.md',
        status: 'error',
        error: 'report.md is already saved.',
      },
      {
        kind: 'sent',
        path: '/work/claude-widgets',
        status: 'error',
        error: 'A saved folder has its name.',
      },
      {
        kind: 'sent',
        path: '/work/charts',
        status: 'error',
        error: 'A saved folder has its name.',
      },
      {
        kind: 'sent',
        path: '/work/none.txt',
        status: 'error',
        error: 'Its content is not in the Write/Edit results.',
      },
      {
        kind: 'sent',
        path: '/work/nosize.txt',
        status: 'error',
        error:
          'SendUserFile reported no size to check its Write/Edit results against.',
      },
      {
        kind: 'sent',
        path: '/work/wrong.txt',
        status: 'error',
        error: 'Its Write/Edit results rebuild 3 bytes, not the 5 sent.',
      },
      {
        kind: 'sent',
        path: '/',
        status: 'error',
        error: 'Its file name is unsafe.',
      },
    ]);
  });

  /** An Artifact tool call and its result, which publish `result`. */
  const publish = (id: string, result: Record<string, unknown>) => [
    call(id, 'mcp__claude-artifacts__publish_files', {}),
    reply(id, 'ok', result),
  ];
  /** An Artifact tool call and its result, which publish Artifact `n`. */
  const published = (n: number, extra: Record<string, unknown> = {}) =>
    publish(`p${n}`, {
      owned: true,
      url: link(n),
      artifact_id: uuid(n),
      ...extra,
    });
  /** A Claude Docs call and result that create doc `n`. */
  const createdDoc = (n: number, name: string, rev: number, url = link(n)) => [
    call(`d${n}`, 'mcp__Claude_Docs__write', {
      container: { create: { name } },
    }),
    reply(
      `d${n}`,
      `${JSON.stringify({
        verdict: 'allow',
        frame: { slug: uuid(n), url },
        created: { verdict: 'allow', minted: uuid(n) },
        rev,
      })}\nEdit next.`
    ),
  ];
  const file = (path: string, text: string) => ({
    path,
    content: base64(text),
  });

  it('saves published Artifacts and created docs the readers return', async () => {
    const events: CloudSessionEvent[] = [
      ...published(1, { version: 'v1', title: 'Dash' }),
      ...published(1, { version: 'v2' }),
      ...[2, 3, 4, 5, 6, 7].flatMap((n) => published(n)),
      // Same link as Artifact 1: its files would land on 1's.
      ...publish('p8', { owned: true, url: link(1), artifact_id: uuid(8) }),
      // A doc is an owned Artifact too; it is saved once, as a page.
      ...published(10),
      ...createdDoc(10, 'Q3 plan', 2),
      ...createdDoc(11, 'Old', 5),
      ...createdDoc(12, 'Broken', 1),
      ...createdDoc(13, 'Unread', 1),
      ...createdDoc(14, 'Q3 plan', 1, link(10)),
      ...createdDoc(15, '', 1),
      result,
    ];
    const artifacts: Record<string, () => Promise<CloudArtifactRead>> = {
      [uuid(1)]: async () => ({
        status: 'ok',
        servedVersion: 'v2',
        coworkSessions: ['cse_task'],
        files: [
          file('index.html', '<p>dash</p>'),
          file('assets/app.js', 'go()'),
        ],
      }),
      [uuid(2)]: async () => ({
        status: 'ok',
        servedVersion: 'v1',
        coworkSessions: ['cse_other'],
        files: [file('index.html', 'x')],
      }),
      [uuid(3)]: async () => {
        throw new Error('Cloud task cse_task has no published Artifact.');
      },
      [uuid(4)]: async () => ({
        status: 'error',
        reason: 'claude.ai read timed out',
      }),
      [uuid(5)]: async () => ({
        status: 'ok',
        servedVersion: 'v1',
        coworkSessions: ['cse_task'],
        files: [],
      }),
      [uuid(6)]: async () => ({
        status: 'ok',
        servedVersion: 'v1',
        coworkSessions: ['cse_task'],
        files: [file('../escape.html', 'x')],
      }),
      [uuid(7)]: async () => ({
        status: 'ok',
        servedVersion: 'v1',
        coworkSessions: ['cse_task'],
        files: [
          file('a.html', 'x'),
          { path: 'b.css', reason: 'HTTP 404' },
          { path: 'c.css' },
        ],
      }),
      [uuid(8)]: async () => ({
        status: 'ok',
        servedVersion: 'v1',
        coworkSessions: ['cse_task'],
        files: [file('INDEX.html', 'x')],
      }),
    };
    const docs: Record<string, () => Promise<CloudDocRead>> = {
      [uuid(10)]: async () => ({
        status: 'ok',
        rev: 3,
        doc: '<doc><p heading="1">Plan</p></doc>',
      }),
      [uuid(11)]: async () => ({ status: 'ok', rev: 4, doc: '<p/>' }),
      [uuid(12)]: async () => ({ status: 'ok', rev: 1, doc: '<p>' }),
      [uuid(13)]: async () => ({
        status: 'error',
        reason: 'the doc page returned HTTP 404',
      }),
      [uuid(14)]: async () => ({ status: 'ok', rev: 1, doc: '<p/>' }),
      [uuid(15)]: async () => ({
        status: 'ok',
        rev: 1,
        doc: '<p>untitled</p>',
      }),
    };
    const asked: string[] = [];
    await saveCloudOutputs(dir, events, async () => ({ status: 'missing' }), {
      sessionId: 'cse_task',
      async artifact(ref) {
        asked.push(`artifact ${ref.artifactId}`);
        return artifacts[ref.artifactId]!();
      },
      async doc(ref) {
        asked.push(`doc ${ref.artifactId}`);
        return docs[ref.artifactId]!();
      },
    });
    expect(asked).not.toContain(`artifact ${uuid(10)}`);
    expect(await saved('claude-artifacts/Link1xxxxxxxx/index.html')).toBe(
      '<p>dash</p>'
    );
    expect(await saved('claude-artifacts/Link1xxxxxxxx/assets/app.js')).toBe(
      'go()'
    );
    expect(await saved('claude-docs/Link10xxxxxxxx/Q3-plan.html')).toContain(
      '<h1>Plan</h1>'
    );
    expect(await saved('claude-docs/Link15xxxxxxxx/doc.html')).toContain(
      '<p>untitled</p>'
    );
    const ref = (n: number) => ({ url: link(n), artifactId: uuid(n) });
    expect((await manifest()).deliverables).toEqual([
      {
        kind: 'artifact',
        status: 'saved',
        ...ref(1),
        title: 'Dash',
        publishedVersion: 'v2',
        servedVersion: 'v2',
        files: [
          'claude-artifacts/Link1xxxxxxxx/assets/app.js',
          'claude-artifacts/Link1xxxxxxxx/index.html',
        ],
      },
      {
        kind: 'artifact',
        status: 'error',
        ...ref(2),
        error:
          "claude.ai does not list this session among the Artifact's Cowork editors.",
      },
      {
        kind: 'artifact',
        status: 'error',
        ...ref(3),
        error: 'Cloud task cse_task has no published Artifact.',
      },
      {
        kind: 'artifact',
        status: 'error',
        ...ref(4),
        error: 'claude.ai read timed out',
      },
      {
        kind: 'artifact',
        status: 'error',
        ...ref(5),
        error: 'The Artifact serves no files.',
      },
      {
        kind: 'artifact',
        status: 'error',
        ...ref(6),
        error: 'The Artifact serves an unsafe path: ../escape.html',
      },
      {
        kind: 'artifact',
        status: 'error',
        ...ref(7),
        error: "The Artifact's b.css was not readable (HTTP 404).",
      },
      {
        kind: 'artifact',
        status: 'error',
        url: link(1),
        artifactId: uuid(8),
        error: 'Its served file names collide with saved outputs.',
      },
      {
        kind: 'doc',
        status: 'saved',
        ...ref(10),
        title: 'Q3 plan',
        sessionRevision: 2,
        servedRevision: 3,
        files: ['claude-docs/Link10xxxxxxxx/Q3-plan.html'],
      },
      {
        kind: 'doc',
        status: 'error',
        ...ref(11),
        title: 'Old',
        sessionRevision: 5,
        error:
          "claude.ai serves revision 4, older than the session's revision 5.",
      },
      {
        kind: 'doc',
        status: 'error',
        ...ref(12),
        title: 'Broken',
        sessionRevision: 1,
        error: expect.stringMatching(
          /^claude\.ai served doc markup that is not well-formed: unclosed <p>/
        ),
      },
      {
        kind: 'doc',
        status: 'error',
        ...ref(13),
        title: 'Unread',
        sessionRevision: 1,
        error: 'the doc page returned HTTP 404',
      },
      {
        kind: 'doc',
        status: 'error',
        url: link(10),
        artifactId: uuid(14),
        title: 'Q3 plan',
        sessionRevision: 1,
        error: 'The doc file name collides with saved outputs.',
      },
      {
        kind: 'doc',
        status: 'saved',
        ...ref(15),
        sessionRevision: 1,
        servedRevision: 1,
        files: ['claude-docs/Link15xxxxxxxx/doc.html'],
      },
    ]);
  });

  it('reads no Artifact or doc without readers', async () => {
    await saveCloudOutputs(
      dir,
      [...published(1), ...createdDoc(2, 'Plan', 1), result],
      async () => ({ status: 'missing' }),
      { sessionId: 'cse_task' }
    );
    expect(await manifest()).toEqual({ root: OUT, files: [] });
    expect(await readdir(dir)).toEqual(['outputs.json']);
  });

  it('records what it could not write or render, and saves the rest', async () => {
    // A file name longer than any filesystem allows fails to write.
    const long = 'n'.repeat(300);
    const events: CloudSessionEvent[] = [
      call('o', 'Write', { file_path: `${OUT}${long}.txt`, content: '' }),
      ...wrote('r', `${OUT}r${long}.md`, 'rebuilt'),
      call('k', 'Write', { file_path: `${OUT}ok.txt`, content: '' }),
      ...wrote('w', `/work/${long}.md`, 'hi'),
      call('s', 'SendUserFile', { files: [] }),
      reply('s', 'sent', {
        attachments: [{ path: `/work/${long}.md`, size: 2 }],
      }),
      ...published(1),
      ...published(2),
      ...published(3),
      ...createdDoc(4, 'Deep', 1),
      ...createdDoc(5, 'Odd', 1),
      ...createdDoc(6, 'Plan', 1),
      call('v', 'mcp__visualize__show_widget', {
        title: 'W',
        widget_code: 'w',
      }),
      reply('v', 'shown'),
      result,
    ];
    const nested = '<b>'.repeat(20_000) + '</b>'.repeat(20_000);
    const docs: Record<string, string> = {
      [uuid(4)]: nested,
      [uuid(5)]: { toString: 7 } as unknown as string,
      [uuid(6)]: '<p>plan</p>',
    };
    const served: Record<string, { path: string; content: string }[]> = {
      [uuid(1)]: [file('a.html', 'x'), file(`${long}.html`, 'y')],
      [uuid(2)]: [file('a.html', 'x'), file('A.html', 'y')],
      [uuid(3)]: [file('index.html', 'ok')],
    };
    const records = await saveCloudOutputs(
      dir,
      events,
      async (path) =>
        path.includes(`${OUT}r`)
          ? { status: 'too_large' }
          : { status: 'saved', content: base64('served') },
      {
        sessionId: 'cse_task',
        artifact: async ({ artifactId }) => ({
          status: 'ok',
          servedVersion: 'v1',
          coworkSessions: ['cse_task'],
          files: served[artifactId]!,
        }),
        doc: async ({ artifactId }) => ({
          status: 'ok',
          rev: 1,
          doc: docs[artifactId]!,
        }),
      }
    );
    const unwritable = expect.stringMatching(
      /^MST could not write it: .*ENAMETOOLONG/
    );
    expect(records).toEqual([
      {
        path: `${OUT}${long}.txt`,
        source: 'written',
        status: 'error',
        bytes: 6,
        error: unwritable,
      },
      {
        path: `${OUT}r${long}.md`,
        source: 'written',
        status: 'error',
        bytes: 7,
        error: unwritable,
      },
      { path: `${OUT}ok.txt`, source: 'written', status: 'saved', bytes: 6 },
    ]);
    expect((await manifest()).deliverables).toMatchObject([
      { kind: 'sent', status: 'error', error: unwritable },
      { kind: 'artifact', status: 'error', error: unwritable },
      {
        kind: 'artifact',
        status: 'error',
        error: 'Its served file names collide with each other.',
      },
      { kind: 'artifact', status: 'saved' },
      {
        kind: 'doc',
        status: 'error',
        error:
          'MST could not render the doc: The doc nests elements deeper than 256 levels, at offset 768.',
      },
      {
        kind: 'doc',
        status: 'error',
        error: expect.stringMatching(/^MST could not render the doc: /),
      },
      { kind: 'doc', status: 'saved' },
      { kind: 'widget', status: 'saved' },
    ]);
    // A failed Artifact leaves none of its files.
    await expect(
      saved('claude-artifacts/Link1xxxxxxxx/a.html')
    ).rejects.toThrow('ENOENT');
    expect(await saved('ok.txt')).toBe('served');
    expect(await saved('claude-artifacts/Link3xxxxxxxx/index.html')).toBe('ok');
    expect(await saved('claude-docs/Link6xxxxxxxx/Plan.html')).toContain(
      '<p>plan</p>'
    );
    expect(await saved('claude-widgets/W.html')).toContain('w');
  });

  const widget = (id: string, title: string, code: string) => [
    call(id, 'mcp__visualize__show_widget', { title, widget_code: code }),
    reply(id, 'shown'),
  ];

  it('saves each drawn widget as a page, without overwriting', async () => {
    const events: CloudSessionEvent[] = [
      ...widget('w1', 'Sales', '<table></table>'),
      ...widget('w2', 'sales', '<b>again</b>'),
      ...widget('w3', '', '<!DOCTYPE html><p>whole</p>'),
      result,
    ];
    await saveCloudOutputs(dir, events, async () => ({ status: 'missing' }));
    expect(await saved('claude-widgets/Sales.html')).toContain(
      '<table></table>'
    );
    expect(await saved('claude-widgets/sales-2.html')).toContain(
      '<b>again</b>'
    );
    expect(await saved('claude-widgets/widget.html')).toBe(
      '<!DOCTYPE html><p>whole</p>'
    );
    expect((await manifest()).deliverables).toEqual([
      {
        kind: 'widget',
        title: 'Sales',
        status: 'saved',
        files: ['claude-widgets/Sales.html'],
      },
      {
        kind: 'widget',
        title: 'sales',
        status: 'saved',
        files: ['claude-widgets/sales-2.html'],
      },
      {
        kind: 'widget',
        status: 'saved',
        files: ['claude-widgets/widget.html'],
      },
    ]);
  });

  it('saves no widget when an output is named like the widgets folder', async () => {
    const events: CloudSessionEvent[] = [
      call('o', 'SendUserFile', { files: [`${OUT}Claude-Widgets`] }),
      ...widget('w1', 'Sales', '<table></table>'),
      result,
    ];
    await saveCloudOutputs(dir, events, async () => ({
      status: 'saved',
      content: base64('x'),
    }));
    expect((await manifest()).deliverables).toEqual([
      {
        kind: 'widget',
        title: 'Sales',
        status: 'error',
        error: 'A saved output is named claude-widgets.',
      },
    ]);
  });

  it('stops at the per-task file and byte limits', async () => {
    const many = Array.from({ length: 201 }, (_, n) =>
      widget(`w${n}`, `w${n}`, 'x')
    ).flat();
    await saveCloudOutputs(dir, [...many, result], async () => ({
      status: 'missing',
    }));
    const deliverables = (await manifest()).deliverables!;
    expect(
      deliverables.filter((d) => (d as { status: string }).status === 'saved')
    ).toHaveLength(200);
    expect(deliverables.at(-1)).toEqual({
      kind: 'widget',
      title: 'w200',
      status: 'error',
      error: 'MST saves at most 200 files per task.',
    });
    const big = 'x'.repeat(MAX_CLOUD_OUTPUT_BYTES - 1000);
    const heavy = Array.from({ length: 11 }, (_, n) =>
      widget(`h${n}`, `h${n}`, big)
    ).flat();
    await saveCloudOutputs(dir, [...heavy, result], async () => ({
      status: 'missing',
    }));
    expect((await manifest()).deliverables!.at(-1)).toEqual({
      kind: 'widget',
      title: 'h10',
      status: 'error',
      error: 'MST saves at most 100 MiB of output files per task.',
    });
  }, 30_000);
});
