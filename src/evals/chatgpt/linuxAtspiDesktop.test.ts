/** The Linux ChatGPT driver's AT-SPI desktop against a fake accessibility bus. No live app. */
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { openSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ATSPI_COORDS,
  ATSPI_STATE,
  AtspiError,
  type AtspiBus,
  type AtspiRect,
  type AtspiRef,
} from '../linuxAtspiBus.js';
import {
  AtspiChatgptDesktop,
  type AtspiChatgptNode,
  type AtspiChatgptOptions,
} from './linuxAtspiDesktop.js';
import {
  ChatgptDriver,
  DriverFailure,
  INPUT_LIMIT,
  composer,
} from './linuxDriver.js';
import type { ChatgptPromptWhitespace } from './promptText.js';

const PROMPT = '  π 😀e\u0301\n\nExact.  \n';
const UNREADABLE = [
  'composerRootCount',
  'observedSurface',
  'sendControlCount',
  'textReadable',
];

interface FakeAccessible {
  name: string;
  role: string;
  states: Set<number>;
  interfaces: string[];
  children: (FakeAccessible | null)[];
  value: string;
  links: Map<number, (FakeAccessible | null)[]>;
  actions: string[];
  acknowledge: boolean | Error;
  window?: AtspiRect;
  screen?: AtspiRect;
  hit: boolean;
}

function accessible(
  name: string,
  role = 'button',
  {
    editable = false,
    children = [],
    value = '',
  }: { editable?: boolean; children?: FakeAccessible[]; value?: string } = {}
): FakeAccessible {
  const states = new Set<number>([
    ATSPI_STATE.showing,
    ATSPI_STATE.visible,
    ATSPI_STATE.enabled,
    ATSPI_STATE.sensitive,
  ]);
  const interfaces = ['Accessible', 'Action', 'Component'];
  if (editable) {
    states.add(ATSPI_STATE.editable);
    interfaces.push('Text');
  }
  return {
    name,
    role,
    states,
    interfaces,
    children,
    value,
    links: new Map(),
    actions: ['click'],
    acknowledge: true,
    hit: true,
  };
}

type Method = keyof FakeBus;

/** The AT-SPI calls the driver makes, over a tree of fake accessibles. */
class FakeBus {
  readonly calls: [string, string][] = [];
  /** Replaces one method's reply, or throws from it. */
  readonly hooks: Partial<
    Record<string, (node: FakeAccessible, ...args: number[]) => unknown>
  > = {};
  private readonly refs = new Map<string, FakeAccessible>();
  private readonly links = new Map<string, (FakeAccessible | null)[]>();
  private readonly ids = new WeakMap<object, string>();
  private next = 0;

  constructor(readonly desktop: FakeAccessible[]) {}

  ref(item: FakeAccessible): AtspiRef {
    let id = this.ids.get(item);
    if (!id) {
      id = `/fake/${this.next++}`;
      this.ids.set(item, id);
      this.refs.set(id, item);
    }
    return { destination: ':1.1', path: id };
  }

  private node(
    ref: AtspiRef,
    method: string,
    ...args: number[]
  ): FakeAccessible {
    const item = this.refs.get(ref.path);
    if (!item) throw new AtspiError('accessibility_node_defunct');
    this.calls.push([method, item.name]);
    const hook = this.hooks[method];
    if (hook) {
      const value = hook(item, ...args);
      if (value instanceof Error) throw value;
    }
    return item;
  }

  private reply<T>(
    method: string,
    item: FakeAccessible,
    fallback: T,
    ...args: number[]
  ): T {
    const hook = this.hooks[method];
    return hook ? ((hook(item, ...args) as T) ?? fallback) : fallback;
  }

  private reference(item: FakeAccessible | null): AtspiRef {
    if (!item) throw new AtspiError('accessibility_invalid_reply');
    return this.ref(item);
  }

  async applications() {
    const hook = this.hooks.applications;
    if (hook) {
      const value = hook(this.desktop[0]!);
      if (value instanceof Error) throw value;
    }
    return this.desktop.map((app) => ({ ref: this.ref(app), name: app.name }));
  }
  async name(ref: AtspiRef) {
    const item = this.node(ref, 'name');
    return item.name;
  }
  async children(ref: AtspiRef) {
    const item = this.node(ref, 'children');
    return item.children.map((child) => this.reference(child));
  }
  async role(ref: AtspiRef) {
    const item = this.node(ref, 'role');
    return item.role === 'push button' ? 'button' : item.role;
  }
  async states(ref: AtspiRef) {
    const item = this.node(ref, 'states');
    return (bit: number) => item.states.has(bit);
  }
  async interfaces(ref: AtspiRef) {
    const item = this.node(ref, 'interfaces');
    return item.interfaces.map((name) => `org.a11y.atspi.${name}`);
  }
  async characterCount(ref: AtspiRef) {
    const item = this.node(ref, 'characterCount');
    return this.reply('characterCount', item, [...item.value].length);
  }
  async text(ref: AtspiRef, start: number, end: number) {
    const item = this.node(ref, 'text', start, end);
    return this.reply(
      'text',
      item,
      [...item.value].slice(start, end).join(''),
      start,
      end
    );
  }
  async linkIndex(ref: AtspiRef, offset: number) {
    const item = this.node(ref, 'linkIndex', offset);
    return this.reply(
      'linkIndex',
      item,
      item.links.has(offset) ? offset : -1,
      offset
    );
  }
  async link(ref: AtspiRef, index: number) {
    const item = this.node(ref, 'link', index);
    const anchors = item.links.get(index);
    if (!anchors) throw new AtspiError('accessibility_invalid_reply');
    const path = `${this.ref(item).path}/link/${index}`;
    this.links.set(path, anchors);
    return { destination: ':1.1', path };
  }
  async anchorCount(link: AtspiRef) {
    this.calls.push(['anchorCount', link.path]);
    const hook = this.hooks.anchorCount;
    if (hook) {
      const value = hook(this.desktop[0]!);
      if (value instanceof Error) throw value;
    }
    return this.links.get(link.path)!.length;
  }
  async linkObject(link: AtspiRef, index: number) {
    this.calls.push(['linkObject', link.path]);
    const hook = this.hooks.linkObject;
    if (hook) {
      const value = hook(this.desktop[0]!);
      if (value instanceof Error) throw value;
    }
    return this.reference(this.links.get(link.path)![index] ?? null);
  }
  async actionNames(ref: AtspiRef) {
    return this.node(ref, 'actionNames').actions;
  }
  async doAction(ref: AtspiRef, index: number) {
    const item = this.node(ref, 'doAction', index);
    if (item.acknowledge instanceof Error) throw item.acknowledge;
    return item.acknowledge;
  }
  async extents(ref: AtspiRef, coords: number) {
    const item = this.node(ref, 'extents', coords);
    return coords === ATSPI_COORDS.window ? item.window! : item.screen!;
  }
  async contains(ref: AtspiRef, x: number, y: number, coords: number) {
    const item = this.node(ref, 'contains', x, y, coords);
    return item.hit;
  }

  count(method: Method): number {
    return this.calls.filter(([name]) => name === method).length;
  }
}

/** A ChatGPT app with a mode switch, Send and one composer. */
function chatgpt(value = '') {
  const editor = accessible('private composer', 'text', {
    editable: true,
    value,
  });
  const app = accessible('ChatGPT', 'application', {
    children: [
      accessible('Switch mode, current mode: ChatGPT Work'),
      accessible('Send'),
      editor,
    ],
  });
  return { editor, app };
}

function desktopFor(
  bus: FakeBus,
  options: Partial<AtspiChatgptOptions> = {}
): AtspiChatgptDesktop {
  return new AtspiChatgptDesktop({
    bus: bus as unknown as AtspiBus,
    deadlineAt: Date.now() + 30_000,
    connect: () => {
      throw new Error('no channel in this test');
    },
    ...options,
  });
}

async function snapshotFor(bus: FakeBus, desktop = desktopFor(bus)) {
  const nodes = await desktop.snapshot();
  return { desktop, nodes };
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof DriverFailure || error instanceof AtspiError)
      return error instanceof DriverFailure ? error.message : error.code;
    throw error;
  }
  throw new Error('expected a failure');
}

describe('snapshot', () => {
  it('reads the one app and marks only visible enabled editable text roles as a composer', async () => {
    const { editor, app } = chatgpt(PROMPT);
    const bus = new FakeBus([accessible('gnome-shell', 'application'), app]);
    const { desktop, nodes } = await snapshotFor(bus);
    expect(nodes.map((n) => n.name)).toEqual([
      'ChatGPT',
      'Switch mode, current mode: ChatGPT Work',
      'Send',
      'private composer',
    ]);
    expect(nodes.map((n) => n.ancestors)).toEqual([[], [0], [0], [0]]);
    const current = composer(nodes);
    expect(current.textInterface).toBe(true);
    expect(current.editableInterface).toBe(false); // Text alone suffices for readback.
    // The snapshot queries interfaces only for candidate editors.
    expect(
      bus.calls.filter(([m]) => m === 'interfaces').map(([, n]) => n)
    ).toEqual(['private composer']);
    expect(await desktop.text(current)).toBe(PROMPT);
    editor.interfaces.push('EditableText');
    expect(composer((await snapshotFor(bus)).nodes).editableInterface).toBe(
      true
    );

    const mutations: Record<string, () => void> = {
      static: () => editor.states.delete(ATSPI_STATE.editable),
      password: () => void (editor.role = 'password text'),
      'wrong-role': () => void (editor.role = 'document web'),
      hidden: () => editor.states.delete(ATSPI_STATE.showing),
      disabled: () => editor.states.delete(ATSPI_STATE.sensitive),
      'no-text': () => void (editor.interfaces = ['EditableText']),
    };
    for (const mutate of Object.values(mutations)) {
      const fresh = chatgpt();
      Object.assign(editor, fresh.editor);
      mutate();
      const { nodes: changed } = await snapshotFor(new FakeBus([app]));
      expect(() => composer(changed)).toThrow('composer_missing_or_ambiguous');
    }
  });

  it('is empty without an app and ambiguous with two', async () => {
    expect(
      (
        await snapshotFor(
          new FakeBus([accessible('gnome-shell', 'application')])
        )
      ).nodes
    ).toEqual([]);
    const bus = new FakeBus([
      chatgpt().app,
      accessible('codex', 'application'),
    ]);
    expect(await code(desktopFor(bus).snapshot())).toBe('desktop_ambiguous');
  });

  it('reads checked and selected states and nested ancestry', async () => {
    const choice = accessible('Engineering', 'radio button');
    choice.states.add(ATSPI_STATE.checked);
    const frame = accessible('ChatGPT', 'frame', { children: [choice] });
    const app = accessible('Codex-Launcher', 'application', {
      children: [frame],
    });
    const { nodes } = await snapshotFor(new FakeBus([app]));
    expect(nodes.map((n) => [n.name, n.ancestors, n.selected])).toEqual([
      ['Codex-Launcher', [], false],
      ['ChatGPT', [0], false],
      ['Engineering', [0, 1], true],
    ]);
  });

  it('retries only a transient read, at most three times', async () => {
    const bus = new FakeBus([chatgpt().app]);
    for (const transient of [
      'accessibility_dbus_error',
      'accessibility_node_defunct',
      'accessibility_invalid_reply',
      // A node that moved under a new parent mid-scan is seen twice.
      'accessibility_tree_invalid',
    ] as const) {
      let failures = 2;
      bus.hooks.applications = () =>
        failures-- > 0 ? new AtspiError(transient) : undefined;
      expect((await desktopFor(bus).snapshot()).length).toBe(4);
    }
    let calls = 0;
    bus.hooks.applications = () => {
      calls += 1;
      return new AtspiError('accessibility_node_defunct');
    };
    expect(await code(desktopFor(bus).snapshot())).toBe(
      'accessibility_node_defunct'
    );
    expect(calls).toBe(3);
    calls = 0;
    bus.hooks.applications = () => {
      calls += 1;
      return new AtspiError('accessibility_bus_closed');
    };
    expect(await code(desktopFor(bus).snapshot())).toBe(
      'accessibility_bus_closed'
    );
    expect(calls).toBe(1);
  });
});

describe('activate', () => {
  async function send(configure: (send: FakeAccessible) => void) {
    const { app } = chatgpt();
    const target = app.children[1]!;
    configure(target);
    const bus = new FakeBus([app]);
    const { desktop, nodes } = await snapshotFor(bus);
    const control = nodes.find((n) => n.name === 'Send')!;
    return { bus, result: code(desktop.activate(control, ['click', 'press'])) };
  }

  it('runs the one observed allowed action, once', async () => {
    const { app } = chatgpt();
    const bus = new FakeBus([app]);
    const { desktop, nodes } = await snapshotFor(bus);
    await desktop.activate(nodes.find((n) => n.name === 'Send')!, ['click']);
    expect(bus.calls.filter(([m]) => m === 'doAction')).toEqual([
      ['doAction', 'Send'],
    ]);
  });

  it('prefers a specific action when the same control also exposes click', async () => {
    const { app } = chatgpt();
    const target = app.children[1]!;
    target.actions = ['click', 'open'];
    const bus = new FakeBus([app]);
    let selected = -1;
    bus.hooks.doAction = (_, index) => {
      selected = index;
    };
    const { desktop, nodes } = await snapshotFor(bus);
    await desktop.activate(nodes.find((n) => n.name === 'Send')!, [
      'open',
      'click',
    ]);
    expect(selected).toBe(1);
    expect(bus.calls.filter(([m]) => m === 'doAction')).toEqual([
      ['doAction', 'Send'],
    ]);
  });

  it('fails without acting on a missing, ambiguous or unavailable action', async () => {
    for (const actions of [['delete'], ['click', 'click']]) {
      const { bus, result } = await send((n) => void (n.actions = actions));
      expect(await result).toBe('action_missing_or_ambiguous');
      expect(bus.count('doAction')).toBe(0);
    }
    const { bus, result } = await send(
      (n) => void (n.interfaces = ['Accessible'])
    );
    expect(await result).toBe('action_unavailable');
    expect(bus.count('actionNames')).toBe(0);
  });

  it('does not retry an uncertain acknowledgement', async () => {
    for (const acknowledge of [
      false,
      new AtspiError('accessibility_dbus_error'),
    ]) {
      const { bus, result } = await send(
        (n) => void (n.acknowledge = acknowledge)
      );
      expect(await result).toBe('action_acknowledgement_uncertain');
      expect(bus.count('doAction')).toBe(1);
    }
  });
});

describe('composer text', () => {
  /** An entry whose one marker links to an editable paragraph. */
  function linked(value = '') {
    const { editor, app } = chatgpt();
    editor.role = 'entry';
    editor.value = '\ufffc';
    const paragraph = accessible('private paragraph name', 'paragraph', {
      editable: true,
      value,
    });
    paragraph.children = [accessible('private static name', 'static')];
    editor.children = [paragraph];
    link(editor, 0, paragraph);
    return { bus: new FakeBus([app]), editor, paragraph };
  }

  function link(
    parent: FakeAccessible,
    offset: number,
    ...anchors: (FakeAccessible | null)[]
  ) {
    if (!parent.interfaces.includes('Hypertext'))
      parent.interfaces.push('Hypertext');
    parent.links.set(offset, anchors);
  }

  /** The editor's one owned child, with no hyperlink. */
  function structural(value = '', isStatic = false, hypertext = false) {
    const fixture = linked(value);
    fixture.editor.interfaces = [
      'Accessible',
      'Text',
      ...(hypertext ? ['Hypertext'] : []),
    ];
    fixture.editor.links = new Map();
    if (isStatic) {
      fixture.paragraph.value = '\ufffc';
      fixture.paragraph.children[0]!.name = value;
    }
    return fixture;
  }

  async function read(
    bus: FakeBus,
    editor: FakeAccessible,
    limit?: number,
    options = {}
  ) {
    const desktop = desktopFor(bus, options);
    const control = { ref: bus.ref(editor) } as AtspiChatgptNode;
    return desktop.text(control, limit);
  }

  async function unavailable(
    bus: FakeBus,
    editor: FakeAccessible,
    limit?: number
  ) {
    try {
      await read(bus, editor, limit);
    } catch (error) {
      expect(error).toBeInstanceOf(DriverFailure);
      expect((error as Error).message).toBe('composer_text_unavailable');
      return;
    }
    throw new Error('expected composer_text_unavailable');
  }

  function names(bus: FakeBus): string[] {
    return bus.calls.filter(([m]) => m === 'name').map(([, n]) => n);
  }

  it('reads a linked paragraph exactly, without names', async () => {
    for (const value of [
      '',
      'single line',
      '  π 😀e\u0301\t\r\n\nExact.  \n',
      'a\ufffcb',
    ]) {
      const { bus, editor, paragraph } = linked(value);
      paragraph.interfaces.push('Hypertext'); // An unlinked marker stays literal.
      expect(await read(bus, editor)).toBe(value);
      expect(names(bus)).toEqual([]);
      expect(bus.calls.filter(([m]) => m === 'text')).toEqual([
        ['text', 'private composer'],
        ['text', 'private paragraph name'],
      ]);
      expect(bus.count('linkObject')).toBe(1);
    }
  });

  it('expands only linked markers, at character offsets, with the separators the app reports', async () => {
    const first = linked('child');
    first.editor.value = '😀\ufffc \n\ufffc\t';
    first.editor.links = new Map();
    link(first.editor, 4, first.paragraph);
    expect(await read(first.bus, first.editor)).toBe('😀\ufffc \nchild\t');
    expect(first.bus.calls.filter(([m]) => m === 'linkIndex')).toHaveLength(2);
    expect(first.bus.count('link')).toBe(1);

    const nested = linked('before\ufffcafter');
    const child = accessible('private nested name', 'text', {
      editable: true,
      value: 'inner\n',
    });
    link(nested.paragraph, 6, child);
    nested.editor.value = '\ufffc\r\n\ufffc';
    link(nested.editor, 3, child);
    expect(await read(nested.bus, nested.editor)).toBe(
      'beforeinner\nafter\r\ninner\n'
    );
  });

  /** Observed shape: adjacent root markers explicitly link to plain paragraphs. */
  function paragraphs(
    values = ['Read https://example.com/report ', 'Then summarize.']
  ) {
    const fixture = linked(values[0]);
    const items = values.map((value) =>
      accessible('synthetic paragraph', 'paragraph', {
        editable: true,
        value,
      })
    );
    fixture.editor.value = '\ufffc'.repeat(items.length);
    // Deliberately reverse child order: only Hypertext offsets supply order.
    fixture.editor.children = [...items].reverse();
    fixture.editor.links.clear();
    items.forEach((item, index) => link(fixture.editor, index, item));
    return { ...fixture, items };
  }

  it('preserves explicit paragraph boundaries without guessing the number of input LFs', async () => {
    const { bus, editor } = paragraphs();
    expect(await read(bus, editor)).toBe(
      'Read https://example.com/report \nThen summarize.'
    );
    expect(names(bus)).toEqual([]);
    const desktop = desktopFor(bus);
    const control = { ref: bus.ref(editor) } as AtspiChatgptNode;
    for (const separator of ['\n', '\n\n']) {
      expect(
        await desktop.matchesPrompt(
          control,
          `Read https://example.com/report ${separator}Then summarize.`
        )
      ).toBe(true);
    }
    expect(
      await desktop.matchesPrompt(
        control,
        'Read https://example.com/report Then summarize.'
      )
    ).toBe(false);
  });

  it('accepts the observed blank-line paragraph only between two plain paragraphs', async () => {
    // Observed on Linux ChatGPT 26.1120.50957: `A\n\nB` exposes A, a paragraph
    // whose whole text is one LF, then B.
    const { bus, editor } = paragraphs(['First.', '\n', 'Second.']);
    const desktop = desktopFor(bus);
    const control = { ref: bus.ref(editor) } as AtspiChatgptNode;
    expect(await read(bus, editor)).toBe('First.\nSecond.');
    expect(await desktop.matchesPrompt(control, 'First.\n\nSecond.')).toBe(
      true
    );
    for (const prompt of [
      'First.Second.',
      'First.\n\n\nSecond.',
      'First.\n\nChanged.',
      '- First.\n\nSecond.',
    ])
      expect(await desktop.matchesPrompt(control, prompt)).toBe(false);

    for (const values of [
      ['\n', 'First.', 'Second.'],
      ['First.', 'Second.', '\n'],
      ['First.', '\n', '\n', 'Second.'],
      ['First.', '\n\n', 'Second.'],
      ['First.', '\nSecond.'],
      ['First.', '', 'Second.'],
    ]) {
      // No paragraph evidence: only the strict flat projection can match.
      const fixture = paragraphs(values);
      const strict = desktopFor(fixture.bus);
      const node = { ref: fixture.bus.ref(fixture.editor) } as AtspiChatgptNode;
      const flat = values.join('');
      for (const prompt of ['First.\n\nSecond.', 'First.\nSecond.'])
        expect(await strict.matchesPrompt(node, prompt)).toBe(prompt === flat);
    }
  });

  it('accepts exact Linux plain lines, including indentation and blank-line runs', async () => {
    // Observed on Linux ChatGPT 26.1120.50957: an unmarked plain prompt is one
    // paragraph per line, a blank line is a paragraph whose Text is one LF.
    for (const [values, prompt] of [
      [
        ['Explain:', '  at a.js:1', '  at b.js:2'],
        'Explain:\n  at a.js:1\n  at b.js:2',
      ],
      [
        ['Explain:', '    line one', '\tline two'],
        'Explain:\n    line one\n\tline two',
      ],
      [['First.', '\n', ' lead line'], 'First.\n\n lead line'],
      [['First.', '\n', '\n', 'Second.'], 'First.\n\n\nSecond.'],
      [['First.', 'Second.', '\n'], 'First.\nSecond.\n'],
      [['\n', 'First.'], '\nFirst.'],
      [['First. ', 'Second '], 'First. \nSecond '],
    ] as const) {
      const fixture = paragraphs([...values]);
      const desktop = desktopFor(fixture.bus);
      const node = { ref: fixture.bus.ref(fixture.editor) } as AtspiChatgptNode;
      expect(await desktop.matchesPrompt(node, prompt)).toBe(true);
      for (const other of [
        prompt.replace(/ (?=\S)/u, ''),
        prompt.replaceAll('\t', '    '),
        `${prompt}\n`,
        prompt.replace('\n', '\n\n\n\n'),
        prompt.trimStart() === prompt ? ` ${prompt}` : prompt.trimStart(),
      ])
        if (other !== prompt)
          expect(await desktop.matchesPrompt(node, other)).toBe(false);
    }
    // Only plain paragraph targets and the exact one-LF marker are lines.
    for (const values of [
      ['First.', '', 'Second.'],
      ['First.', '\n\n', 'Second.'],
      ['First.', 'Second.\n'],
    ]) {
      const fixture = paragraphs(values);
      const desktop = desktopFor(fixture.bus);
      const node = { ref: fixture.bus.ref(fixture.editor) } as AtspiChatgptNode;
      for (const prompt of ['First.\n\nSecond.', 'First.\nSecond.\n'])
        expect(await desktop.matchesPrompt(node, prompt)).toBe(
          prompt === values.join('')
        );
    }
    const listed = paragraphs(['Explain:', '  at a.js:1']);
    listed.items[1]!.role = 'list item';
    const desktop = desktopFor(listed.bus);
    const node = { ref: listed.bus.ref(listed.editor) } as AtspiChatgptNode;
    expect(await desktop.matchesPrompt(node, 'Explain:\n  at a.js:1')).toBe(
      false
    );
  });

  it('accepts a rendered Markdown draft by letters and digits only with promptWhitespace renderedText', async () => {
    // Observed on Linux ChatGPT 26.1120.50957: the editor renders a Markdown
    // prompt. List items carry their marker as text ("• " or "1. ") and drop
    // the source marker; code, emphasis and escape syntax are not shown.
    const rendered = (values: string[], listItems: number[]) => {
      const fixture = paragraphs(values);
      for (const index of listItems) fixture.items[index]!.role = 'list item';
      return {
        node: { ref: fixture.bus.ref(fixture.editor) } as AtspiChatgptNode,
        desktop: (promptWhitespace?: ChatgptPromptWhitespace) =>
          desktopFor(fixture.bus, promptWhitespace ? { promptWhitespace } : {}),
      };
    };
    for (const [values, listItems, prompt] of [
      [
        ['Find docs:', '\u2022 onboarding guide'],
        [1],
        'Find docs:\n- onboarding guide',
      ],
      [
        ['Find `docs`:', '\u2022 onboarding_guide', '\u2022 setup'],
        [1, 2],
        'Find `docs`:\n* onboarding\\_guide\n  * **setup**',
      ],
      [
        ['# Plan', '1. first step', '2. second step'],
        [1, 2],
        '# Plan\n1. first step\n2. second step',
      ],
      [['Find docs:', '1. first step'], [1], '## Find docs:\n\n1. first step'],
    ] as const) {
      const { node, desktop } = rendered([...values], [...listItems]);
      expect(await desktop('renderedText').matchesPrompt(node, prompt)).toBe(
        true
      );
      for (const mode of [undefined, 'exact', 'lineEdges'] as const)
        expect(await desktop(mode).matchesPrompt(node, prompt)).toBe(false);
      // Every letter and digit, and their order, must still match.
      for (const other of [
        prompt.replace('docs', 'doc').replace('Plan', 'Plans'),
        prompt.replace('first', 'frist').replace('Find', 'find'),
        `${prompt}\nMore.`,
        prompt.split('\n').reverse().join('\n'),
        prompt.replace(/step|guide/u, 'step 3'),
      ])
        if (other !== prompt)
          expect(await desktop('renderedText').matchesPrompt(node, other)).toBe(
            false
          );
    }
    // A rendered ordered list's numbers are content.
    const ordered = rendered(['Do:', '1. first'], [1]);
    expect(
      await ordered
        .desktop('renderedText')
        .matchesPrompt(ordered.node, 'Do:\n- first')
    ).toBe(false);
    // A prompt without letters or digits has nothing to compare.
    const blank = rendered(['\u2022 -'], [0]);
    expect(
      await blank.desktop('renderedText').matchesPrompt(blank.node, '- -')
    ).toBe(false);
  });

  it('accepts Markdown-parsed line-edge whitespace only with promptWhitespace lineEdges', async () => {
    // Observed on Linux ChatGPT 26.1120.50957: with a URL the editor parses the
    // prompt as Markdown, dropping line-edge spaces and blank lines and keeping
    // soft line breaks as LFs inside one paragraph.
    const url = 'https://example.test/doc?a=1';
    for (const [values, prompt] of [
      [[url, 'Summarize this page.'], `${url}\n\n Summarize this page.`],
      [[url, 'Summarize this page.'], `${url}\n\n\n  Summarize this page.`],
      [
        [`Read this:\n${url}`, 'Summarize it.'],
        `Read this:\n${url}\n\n Summarize it.`,
      ],
      [
        [url, `First line\n${url}`, 'Second\nThird'],
        `${url} \n\nFirst line\n${url}\n\nSecond\nThird`,
      ],
    ] as const) {
      const fixture = paragraphs([...values]);
      const node = { ref: fixture.bus.ref(fixture.editor) } as AtspiChatgptNode;
      const edges = desktopFor(fixture.bus, { promptWhitespace: 'lineEdges' });
      expect(await edges.matchesPrompt(node, prompt)).toBe(true);
      expect(await desktopFor(fixture.bus).matchesPrompt(node, prompt)).toBe(
        false
      );
      // Every other character, and the order of the lines, must still match.
      for (const other of [
        prompt.replace('Summ', 'summ').replace('Sec', 'sec'),
        prompt.replace(url, `${url}x`),
        prompt.replace(/ (?=\S)/u, '  ').replace(/(\S) (\S)/u, '$1$2'),
        `${prompt}\nMore.`,
        prompt.split('\n').reverse().join('\n'),
      ])
        if (other !== prompt)
          expect(await edges.matchesPrompt(node, other)).toBe(false);
    }
    // One linked paragraph: its soft breaks are the prompt's lines.
    const single = linked(`${url}\nSummarize it.`);
    const node = { ref: single.bus.ref(single.editor) } as AtspiChatgptNode;
    const edges = desktopFor(single.bus, { promptWhitespace: 'lineEdges' });
    expect(await edges.matchesPrompt(node, `${url} \nSummarize it.`)).toBe(
      true
    );
    expect(await edges.matchesPrompt(node, `${url} \nSummarise it.`)).toBe(
      false
    );
    expect(
      await desktopFor(single.bus).matchesPrompt(node, `${url} \nSummarize it.`)
    ).toBe(false);
    // A list item is not a paragraph line; its marker is content.
    const listed = paragraphs([url, 'Summarize it.']);
    listed.items[1]!.role = 'list item';
    expect(
      await desktopFor(listed.bus, {
        promptWhitespace: 'lineEdges',
      }).matchesPrompt(
        { ref: listed.bus.ref(listed.editor) } as AtspiChatgptNode,
        `${url}\n\nSummarize it.`
      )
    ).toBe(false);
    // A whitespace-only prompt has no lines to compare.
    const blank = paragraphs(['\n', '\n']);
    expect(
      await desktopFor(blank.bus, {
        promptWhitespace: 'lineEdges',
      }).matchesPrompt(
        { ref: blank.bus.ref(blank.editor) } as AtspiChatgptNode,
        ' \n'
      )
    ).toBe(false);
  });

  it('sends an indented plain-line prompt once after both exact readbacks', async () => {
    const { bus, editor } = paragraphs(['Explain:', '\n', '  at a.js:1']);
    editor.value = '';
    const desktop = desktopFor(bus);
    const opened: string[] = [];
    desktop.openPrompt = async (prompt) => {
      opened.push(prompt);
      editor.value = '\ufffc\ufffc\ufffc';
    };
    const prompt = 'Explain:\n\n  at a.js:1';
    const driver = new ChatgptDriver(desktop, 60_000, 24);
    expect((await driver.submit(prompt, 'chatgpt-work')).status).toBe(
      'submitted'
    );
    expect(opened).toEqual([prompt]);
    expect(bus.calls.filter(([method]) => method === 'doAction')).toEqual([
      ['doAction', 'Send'],
    ]);
  });

  it('opens unchanged plain multiline prompts and sends once only after both structural readbacks', async () => {
    for (const separator of ['\n', '\n\n']) {
      const { bus, editor } = paragraphs();
      editor.value = '';
      const desktop = desktopFor(bus);
      const opened: string[] = [];
      desktop.openPrompt = async (prompt) => {
        opened.push(prompt);
        editor.value = '\ufffc\ufffc';
      };
      const prompt = `Read https://example.com/report ${separator}Then summarize.`;
      const driver = new ChatgptDriver(desktop, 60_000, 24);
      expect((await driver.submit(prompt, 'chatgpt-work')).status).toBe(
        'submitted'
      );
      expect(opened).toEqual([prompt]);
      expect(bus.calls.filter(([method]) => method === 'doAction')).toEqual([
        ['doAction', 'Send'],
      ]);
      expect(bus.count('linkObject')).toBe(4); // Both readbacks, two paragraphs each.
    }
  });

  it('keeps ordinary explicit-link expansion without granting paragraph equivalence', async () => {
    for (const roles of [
      ['text', 'text'],
      ['paragraph', 'text'],
      ['paragraph', 'list'],
    ]) {
      const { bus, editor, items } = paragraphs(['hello', 'world']);
      items.forEach((item, index) => {
        item.role = roles[index]!;
      });
      const desktop = desktopFor(bus);
      const control = { ref: bus.ref(editor) } as AtspiChatgptNode;
      expect(await read(bus, editor)).toBe('helloworld');
      expect(await desktop.matchesPrompt(control, 'helloworld')).toBe(true);
      expect(await desktop.matchesPrompt(control, 'hello\nworld')).toBe(false);
      expect(await desktop.matchesPrompt(control, 'hello\n\nworld')).toBe(
        false
      );
    }
    const { bus, editor, items } = paragraphs(['hello', 'world']);
    items[0]!.role = 'text';
    link(editor, 1, items[0]!);
    expect(await read(bus, editor)).toBe('hellohello');
  });

  it('preserves strict flat expansion for non-plain or repeated paragraph targets', async () => {
    for (const suffix of ['\n', '\r', '\ufffc']) {
      const { bus, editor } = paragraphs([`First${suffix}`, 'Second']);
      const desktop = desktopFor(bus);
      const control = { ref: bus.ref(editor) } as AtspiChatgptNode;
      expect(await read(bus, editor)).toBe(`First${suffix}Second`);
      expect(await desktop.matchesPrompt(control, `First${suffix}Second`)).toBe(
        true
      );
      expect(
        await desktop.matchesPrompt(control, `First${suffix}\n\nSecond`)
      ).toBe(false);
    }
    const nested = paragraphs(['A \ufffc', ' B']);
    link(
      nested.items[0]!,
      2,
      accessible('inline content', 'text', { editable: true, value: 'link' })
    );
    expect(await read(nested.bus, nested.editor)).toBe('A link B');
    const duplicate = paragraphs(['hello', 'world']);
    link(duplicate.editor, 1, duplicate.items[0]!);
    expect(await read(duplicate.bus, duplicate.editor)).toBe('hellohello');
    expect(
      await desktopFor(duplicate.bus).matchesPrompt(
        { ref: duplicate.bus.ref(duplicate.editor) } as AtspiChatgptNode,
        'hello\n\nhello'
      )
    ).toBe(false);
  });

  it('does not infer paragraphs from unresolved markers or multiple unlinked children', async () => {
    const { bus, editor } = paragraphs();
    editor.links.delete(1);
    expect(await read(bus, editor)).toBe(
      'Read https://example.com/report \ufffc'
    );
    editor.links.clear();
    expect(await read(bus, editor)).toBe('\ufffc\ufffc');
    editor.interfaces = editor.interfaces.filter(
      (name) => name !== 'Hypertext'
    );
    expect(await read(bus, editor)).toBe('\ufffc\ufffc');
  });

  it('keeps literal newline readback strict even when Hypertext is advertised', async () => {
    const { bus, editor } = paragraphs();
    editor.value = 'First\nSecond';
    const desktop = desktopFor(bus);
    const control = { ref: bus.ref(editor) } as AtspiChatgptNode;
    expect(await desktop.matchesPrompt(control, 'First\nSecond')).toBe(true);
    expect(await desktop.matchesPrompt(control, 'First\n\nSecond')).toBe(false);
  });

  it('bounds paragraph reads and rejects invalid link metadata', async () => {
    const fixture = paragraphs(['😀', 'x']);
    expect(await read(fixture.bus, fixture.editor, 11)).toBe('😀\nx');
    await unavailable(fixture.bus, fixture.editor, 10);
    const tooMany = paragraphs(Array.from({ length: 256 }, () => 'x'));
    await unavailable(tooMany.bus, tooMany.editor);
    expect(tooMany.bus.count('text')).toBe(256); // Root plus at most 255 targets.
    for (const kind of ['index', 'anchor', 'rpc', 'surrogate']) {
      const { bus, editor, items } = paragraphs();
      if (kind === 'index') bus.hooks.linkIndex = () => -2;
      else if (kind === 'anchor') link(editor, 1);
      else if (kind === 'rpc')
        bus.hooks.linkObject = () => new AtspiError('accessibility_dbus_error');
      else items[1]!.value = 'bad\ud800';
      await unavailable(bus, editor);
      expect(names(bus)).toEqual([]);
    }
  });

  it('fails closed if the second structural readback differs, without a repeated hand-off', async () => {
    const { bus, editor, items } = paragraphs();
    editor.value = '';
    const desktop = desktopFor(bus);
    const opened: string[] = [];
    desktop.openPrompt = async (prompt) => {
      opened.push(prompt);
      editor.value = '\ufffc\ufffc';
    };
    const original = desktop.matchesPrompt.bind(desktop);
    let reads = 0;
    desktop.matchesPrompt = async (control, prompt) => {
      if (++reads === 2) items[1]!.value = 'Changed.';
      return original(control, prompt);
    };
    const clock = { now: () => 0, sleep: async () => {} };
    const driver = new ChatgptDriver(desktop, 60_000, 24, { clock });
    const prompt = 'Read https://example.com/report \n\nThen summarize.';
    expect(await code(driver.submit(prompt, 'chatgpt-work'))).toBe(
      'state_transition_unobserved'
    );
    expect(opened).toEqual([prompt]);
    expect(bus.count('doAction')).toBe(0);
    expect(driver.step).toBe('draft-readback');
  });

  it('falls back to one owned child or a static leaf', async () => {
    for (const hypertext of [false, true])
      for (const isStatic of [false, true])
        for (const value of [
          '',
          '  π 😀e\u0301\r\n\nExact. \t\n',
          'a\ufffcb',
        ]) {
          const { bus, editor, paragraph } = structural(
            value,
            isStatic,
            hypertext
          );
          if (!isStatic) {
            paragraph.role = 'text';
            paragraph.states.delete(ATSPI_STATE.editable);
          }
          expect(await read(bus, editor)).toBe(value);
          expect(bus.count('link')).toBe(0);
          if (!isStatic) expect(names(bus)).toEqual([]);
        }
    const withText = structural('name', true);
    const leaf = withText.paragraph.children[0]!;
    leaf.interfaces.push('Text');
    leaf.value = 'actual Text value';
    expect(await read(withText.bus, withText.editor)).toBe('actual Text value'); // Text beats the name.
    expect(names(withText.bus)).toEqual([]);

    const both = linked('linked value');
    both.editor.children = [
      accessible('x', 'paragraph', { editable: true, value: 'structural' }),
    ];
    expect(await read(both.bus, both.editor)).toBe('linked value'); // Hypertext wins.
  });

  it('never guesses order, ownership or literals', async () => {
    for (const value of ['literal', ' \ufffc', '\ufffc\n', '\ufffc\ufffc']) {
      const { bus, editor } = structural('not content');
      editor.value = value;
      expect(await read(bus, editor)).toBe(value);
    }
    for (const hypertext of [false, true])
      for (const count of [0, 2]) {
        const { bus, editor, paragraph } = structural('', false, hypertext);
        editor.children = Array.from({ length: count }, () => paragraph);
        expect(await read(bus, editor)).toBe('\ufffc');
        expect(bus.count('role')).toBe(1); // Only the editor's own role.
      }
    const notOwned = structural('not owned');
    notOwned.editor.states.delete(ATSPI_STATE.editable);
    expect(await read(notOwned.bus, notOwned.editor)).toBe('\ufffc');
    const linkOnly = linked('\ufffc');
    linkOnly.editor.children = []; // A hyperlink alone does not establish ownership.
    expect(await read(linkOnly.bus, linkOnly.editor)).toBe('\ufffc');
    expect(names(linkOnly.bus)).toEqual([]);
  });

  it('fails on unsafe children, links and metadata without reading names', async () => {
    const cases: Record<string, (f: ReturnType<typeof linked>) => void> = {
      image: (f) => void (f.paragraph.role = 'image'),
      password: (f) => void (f.paragraph.role = 'password text'),
      'no-text': (f) => void (f.paragraph.interfaces = ['Accessible']),
      'no-anchor': (f) => link(f.editor, 0),
      'none-anchor': (f) => link(f.editor, 0, null),
      'two-anchors': (f) =>
        link(f.editor, 0, accessible('private'), accessible('private')),
      cycle: (f) => link(f.paragraph, 0, f.editor),
      'bad-count': (f) => void (f.bus.hooks.characterCount = () => -1),
      'huge-count': (f) =>
        void (f.bus.hooks.characterCount = () => INPUT_LIMIT + 1),
      'short-text': (f) => void (f.bus.hooks.text = () => 'private incomplete'),
      'index--2': (f) => void (f.bus.hooks.linkIndex = () => -2),
    };
    for (const [kind, mutate] of Object.entries(cases)) {
      const fixture = linked(kind === 'cycle' ? '\ufffc' : 'private');
      mutate(fixture);
      await unavailable(fixture.bus, fixture.editor);
      expect(names(fixture.bus)).toEqual([]);
    }
    for (const kind of ['label', 'entry', 'static-not-leaf', 'hidden', 'rpc']) {
      const { bus, editor, paragraph } = structural('private', true);
      const leaf = paragraph.children[0]!;
      if (kind === 'label' || kind === 'entry') paragraph.role = kind;
      else if (kind === 'static-not-leaf')
        leaf.children = [accessible('private')];
      else if (kind === 'hidden') leaf.states.delete(ATSPI_STATE.visible);
      else
        bus.hooks.children = () => new AtspiError('accessibility_dbus_error');
      await unavailable(bus, editor);
      expect(names(bus)).toEqual([]);
    }
  });

  it('bounds depth, cycles, bytes and the deadline', async () => {
    const deep = structural('\ufffc');
    let current = deep.paragraph;
    for (let depth = 0; depth < 16; depth++) {
      const child = accessible('private', 'paragraph', {
        editable: true,
        value: '\ufffc',
      });
      current.children = [child];
      current = child;
    }
    await unavailable(deep.bus, deep.editor); // Depth, not a stack overflow.
    const cyclic = structural('\ufffc');
    cyclic.paragraph.children = [cyclic.paragraph];
    await unavailable(cyclic.bus, cyclic.editor); // Structural cycle.

    for (const isStatic of [false, true]) {
      // Source and expanded UTF-8 bytes share one caller limit.
      const total = isStatic ? 10 : 7;
      const fixture = structural('😀', isStatic);
      expect(await read(fixture.bus, fixture.editor, total)).toBe('😀');
      await unavailable(fixture.bus, fixture.editor, total - 1);
    }
    const emoji = linked('😀');
    await unavailable(emoji.bus, emoji.editor, 0);
    expect(emoji.bus.count('text')).toBe(0);
    await expect(
      read(emoji.bus, emoji.editor, undefined, { deadlineAt: Date.now() - 1 })
    ).rejects.toThrow('deadline_exceeded');
  });

  it('hides RPC errors and leaves the draft unreadable in diagnostics', async () => {
    for (const method of [
      'text',
      'linkIndex',
      'link',
      'anchorCount',
      'linkObject',
    ]) {
      const { bus, editor } = linked('private prompt');
      bus.hooks[method] = () => new AtspiError('accessibility_dbus_error');
      await unavailable(bus, editor);
      const driver = new ChatgptDriver(desktopFor(bus), 60_000, 24);
      await driver.snapshot();
      const receipt = await driver.receipt('failed');
      expect(Object.keys(receipt.draftState!).sort()).toEqual(UNREADABLE);
      expect(JSON.stringify(receipt)).not.toContain('private');
    }
  });

  it('measures a bounded diagnostic read', async () => {
    const { bus, editor } = linked('\ufffc');
    editor.links = new Map();
    editor.interfaces = ['Accessible', 'Text'];
    editor.children = [];
    const driver = new ChatgptDriver(desktopFor(bus), 60_000, 24);
    await driver.snapshot();
    expect((await driver.receipt('failed')).draftState).toMatchObject({
      textReadable: true,
      textLength: 1,
      embeddedObjectCount: 1,
    });
    editor.value = 'a'.repeat(INPUT_LIMIT + 1);
    await driver.snapshot();
    const before = bus.count('text');
    expect((await driver.receipt('failed')).draftState!.textReadable).toBe(
      false
    );
    expect(bus.count('text')).toBe(before);
  });
});

describe('hand-off channel', () => {
  let root: string;
  let server: Server;
  let requests: string[];
  let replies: (Buffer | string | null)[];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'mst-chatgpt-open-'));
    requests = [];
    replies = [];
    server = createServer((socket: Socket) => {
      let data = '';
      socket.on('data', (chunk) => {
        data += String(chunk);
        if (!data.includes('\n')) return;
        requests.push(data);
        const reply = replies.shift();
        if (reply === null || reply === undefined) return;
        if (reply === '') socket.end();
        else socket.write(reply);
      });
      socket.on('error', () => {});
    });
    await new Promise<void>((resolve) =>
      server.listen(join(root, 'open.sock'), resolve)
    );
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });

  function opener(options: Partial<AtspiChatgptOptions> = {}) {
    return desktopFor(new FakeBus([]), {
      connect: () => connect(join(root, 'open.sock')),
      ...options,
    });
  }

  it('requests once with only the UTF-8 SHA-256 of the draft', async () => {
    for (const prompt of ['  π 😀\n\nprivate "quoted" \\draft\t  \n', '']) {
      requests = [];
      replies.push('{"opened":true}\n');
      const desktop = opener();
      desktop.requireHelpers();
      await desktop.openPrompt(prompt);
      const digest = createHash('sha256').update(prompt, 'utf8').digest('hex');
      expect(requests).toEqual([`${JSON.stringify({ open: digest })}\n`]);
      expect(requests[0]).not.toContain('private');
    }
  });

  it('makes one request per process and never retries', async () => {
    replies.push('{"opened":false}\n');
    const desktop = opener();
    for (let attempt = 0; attempt < 2; attempt++)
      await expect(desktop.openPrompt('private')).rejects.toThrow(
        /^helper_failed$/
      );
    expect(requests).toHaveLength(1);
  });

  it('rejects invalid or oversized receipts without their output', async () => {
    for (const output of [
      'private-query\n',
      '{"opened":false}\n',
      '{"opened":1}\n',
      '{"opened":true,"url":"private-query"}\n',
      '{"opened":true,"opened":true}\n',
      '[["opened",true]]\n',
      '{"opened":true}\n{}',
      'x'.repeat(1025),
      '',
    ]) {
      replies.push(output);
      const error = await code(opener().openPrompt('private'));
      expect(error).toBe('helper_failed');
    }
  });

  it('never requests an oversized or unencodable prompt, or without a channel', async () => {
    const desktop = opener();
    expect(
      await code(desktop.openPrompt('😀'.repeat(INPUT_LIMIT / 4 + 1)))
    ).toBe('input_too_large');
    expect(await code(desktop.openPrompt('bad\ud800'))).toBe('invalid_prompt');
    expect(requests).toEqual([]);
    const regular = join(root, 'regular');
    await writeFile(regular, '');
    const fd = openSync(regular, 'r');
    try {
      for (const openFd of [undefined, 0, 2, 999, fd]) {
        const missing = desktopFor(new FakeBus([]), {
          openFd,
          connect: undefined,
        });
        expect(() => missing.requireHelpers()).toThrow(/^helper_missing$/);
      }
    } finally {
      closeSync(fd);
    }
  });

  it('times out within the driver deadline, without a retry', async () => {
    replies.push(null);
    const started = Date.now();
    expect(
      await code(opener({ deadlineAt: Date.now() + 80 }).openPrompt('private'))
    ).toBe('helper_timeout');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(requests).toHaveLength(1);
  });
});

describe('profession click', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'mst-chatgpt-xdotool-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function xdotool(body: string): Promise<string> {
    const path = join(root, 'xdotool');
    await writeFile(path, `#!/bin/sh\n${body}\n`);
    await chmod(path, 0o755);
    return path;
  }

  function geometry() {
    const choice = accessible('Engineering', 'radio button');
    choice.window = { x: 20, y: 40, width: 100, height: 40 };
    const frame = accessible('ChatGPT', 'frame', { children: [choice] });
    frame.screen = { x: 300, y: 200, width: 800, height: 600 };
    const app = accessible('ChatGPT', 'application', { children: [frame] });
    return { bus: new FakeBus([app]), choice, frame };
  }

  async function click(
    fixture: ReturnType<typeof geometry>,
    helper: string,
    change?: (nodes: AtspiChatgptNode[]) => AtspiChatgptNode[]
  ) {
    const desktop = desktopFor(fixture.bus, {
      xdotool: helper,
      env: {
        DISPLAY: ':99',
        HOME: '/home/mst',
        OPENAI_API_KEY: 'private',
        PATH: '/usr/bin:/bin',
      },
    });
    let nodes = await desktop.snapshot();
    if (change) nodes = change(nodes);
    const choice = nodes.find((n) => n.name === 'Engineering')!;
    return desktop.selectProfession(nodes, choice);
  }

  it('clicks once at the live window plus screen geometry', async () => {
    const log = join(root, 'argv');
    const helper = await xdotool(`echo "$@" > ${log}; env > ${log}.env`);
    const fixture = geometry();
    await click(fixture, helper);
    expect((await readFile(log, 'utf8')).trim()).toBe(
      'mousemove 370 260 click 1'
    );
    const env = await readFile(`${log}.env`, 'utf8');
    expect(env).toContain('DISPLAY=:99');
    expect(env).not.toContain('OPENAI_API_KEY');
    expect(fixture.bus.calls.filter(([m]) => m === 'contains')).toEqual([
      ['contains', 'Engineering'],
    ]);
  });

  it('clicks an observed control at its geometry without an AT-SPI action', async () => {
    for (const [index, [name, role]] of (
      [
        ['Switch mode, current mode: Codex', 'button'],
        ['ChatGPT Work Create, learn, and explore', 'menu item'],
        ['Switch to Work', 'button'],
        ['Send', 'button'],
      ] as const
    ).entries()) {
      const log = join(root, `surface-${index}`);
      const helper = await xdotool(`echo "$@" > ${log}`);
      const fixture = geometry();
      fixture.choice.name = name;
      fixture.choice.role = role;
      fixture.choice.actions = [];
      const desktop = desktopFor(fixture.bus, { xdotool: helper });
      const nodes = await desktop.snapshot();
      await desktop.clickObservedControl(
        nodes,
        nodes.find((node) => node.name === name)!
      );
      expect((await readFile(log, 'utf8')).trim()).toBe(
        'mousemove 370 260 click 1'
      );
      expect(fixture.bus.count('doAction')).toBe(0);
    }
  });

  it('scrolls over an observed model option without clicking it', async () => {
    const log = join(root, 'model-scroll');
    const helper = await xdotool(`echo "$@" >> ${log}`);
    const fixture = geometry();
    fixture.choice.name = 'GPT-6.2 Sol';
    fixture.choice.role = 'radio menu item';
    const desktop = desktopFor(fixture.bus, { xdotool: helper });
    const nodes = await desktop.snapshot();
    const option = nodes.find((node) => node.name === 'GPT-6.2 Sol')!;
    await desktop.scrollObservedControl(nodes, option, 'down');
    await desktop.scrollObservedControl(nodes, option, 'up');
    expect((await readFile(log, 'utf8')).trim().split('\n')).toEqual([
      'mousemove 370 260 click 5',
      'mousemove 370 260 click 4',
    ]);
    expect(fixture.bus.count('doAction')).toBe(0);
  });

  it('settles hover before clicking an observed model row', async () => {
    const log = join(root, 'model-click');
    const helper = await xdotool(`echo "$@" > ${log}`);
    const fixture = geometry();
    fixture.choice.name = 'GPT-6.1 Sol';
    fixture.choice.role = 'radio menu item';
    const desktop = desktopFor(fixture.bus, { xdotool: helper });
    const nodes = await desktop.snapshot();
    await desktop.clickObservedControl(
      nodes,
      nodes.find((node) => node.name === 'GPT-6.1 Sol')!
    );
    expect((await readFile(log, 'utf8')).trim()).toBe(
      'mousemove 370 260 sleep 0.3 click 1'
    );
  });

  it('hovers over an observed model row without clicking it', async () => {
    const log = join(root, 'model-hover');
    const helper = await xdotool(`echo "$@" > ${log}`);
    const fixture = geometry();
    fixture.choice.name = 'GPT-6.1 Sol';
    fixture.choice.role = 'radio menu item';
    const desktop = desktopFor(fixture.bus, { xdotool: helper });
    const nodes = await desktop.snapshot();
    await desktop.hoverObservedControl(
      nodes,
      nodes.find((node) => node.name === 'GPT-6.1 Sol')!
    );
    expect((await readFile(log, 'utf8')).trim()).toBe('mousemove 370 260');
  });

  it('never clicks on invalid geometry, a missing frame or component, or a missed hit test', async () => {
    const log = join(root, 'argv');
    const helper = await xdotool(`echo "$@" >> ${log}`);
    const cases: Record<
      string,
      (
        f: ReturnType<typeof geometry>
      ) => ((n: AtspiChatgptNode[]) => AtspiChatgptNode[]) | void
    > = {
      'x<0': (f) => void (f.choice.window!.x = -1),
      'width=0': (f) => void (f.choice.window!.width = 0),
      'y-outside': (f) => void (f.choice.window!.y = 900),
      miss: (f) => void (f.choice.hit = false),
      'no-frame': () => (nodes) =>
        nodes.map((n) =>
          n.name === 'Engineering' ? { ...n, ancestors: [] } : n
        ),
      'two-frames': () => (nodes) => {
        const frame = nodes.find((n) => n.role === 'frame')!;
        const copy = [...nodes, frame];
        return copy.map((n) =>
          n.name === 'Engineering'
            ? { ...n, ancestors: [1, copy.length - 1] }
            : n
        );
      },
      'no-component': (f) =>
        void (f.choice.interfaces = ['Accessible', 'Action']),
    };
    for (const mutate of Object.values(cases)) {
      const fixture = geometry();
      const change = mutate(fixture) ?? undefined;
      expect(await code(click(fixture, helper, change))).toBe(
        'profession_geometry_invalid'
      );
    }
    await expect(readFile(log, 'utf8')).rejects.toThrow();
  });

  it('maps a failed or slow mouse helper to a fixed code, without a retry', async () => {
    const count = join(root, 'count');
    const failing = await xdotool(
      `echo x >> ${count}; echo private >&2; exit 1`
    );
    expect(await code(click(geometry(), failing))).toBe('helper_failed');
    expect((await readFile(count, 'utf8')).trim().split('\n')).toHaveLength(1);
    const slow = await xdotool('sleep 5');
    const fixture = geometry();
    const desktop = desktopFor(fixture.bus, {
      xdotool: slow,
      deadlineAt: Date.now() + 300,
    });
    const nodes = await desktop.snapshot();
    expect(
      await code(
        desktop.selectProfession(
          nodes,
          nodes.find((n) => n.name === 'Engineering')!
        )
      )
    ).toBe('helper_timeout');
    expect(await code(click(geometry(), join(root, 'missing')))).toBe(
      'helper_missing'
    );
  });
});
