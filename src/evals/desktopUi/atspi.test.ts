import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as atspiBus from '../linuxAtspiBus.js';
import type { AtspiRef } from '../linuxAtspiBus.js';

interface Item {
  name: string;
  role: string;
  text?: string;
  hypertext?: boolean;
  children?: Item[];
  /** The link objects, in order, that the text's U+FFFC markers stand for. */
  links?: Item[];
}

/**
 * The offset at which a link is found: AT-SPI's character offset, or the
 * UTF-16 offset Chromium uses, which runs ahead after an emoji.
 */
let offsets: 'characters' | 'utf16' = 'utf16';
let items = new Map<string, Item>();
let app: Item;

function ref(item: Item): AtspiRef {
  const path = `/item/${[...items.values()].indexOf(item)}`;
  return { destination: ':1.1', path };
}
function item(target: AtspiRef): Item {
  const found = [...items.values()][Number(target.path.split('/').pop())];
  if (!found) throw new Error(`no item ${target.path}`);
  return found;
}
function register(root: Item): void {
  items.set(root.name, root);
  for (const child of [...(root.children ?? []), ...(root.links ?? [])])
    register(child);
}
function markerOffsets(text: string): number[] {
  const found: number[] = [];
  let characters = 0;
  let units = 0;
  for (const character of text) {
    if (character === '\ufffc')
      found.push(offsets === 'utf16' ? units : characters);
    characters += 1;
    units += character.length;
  }
  return found;
}

const fakeBus = {
  async applications() {
    return [{ ref: ref(app), name: app.name }];
  },
  async role(target: AtspiRef) {
    return item(target).role;
  },
  async name(target: AtspiRef) {
    return item(target).name;
  },
  async states() {
    return () => true;
  },
  async children(target: AtspiRef) {
    return (item(target).children ?? []).map(ref);
  },
  async interfaces(target: AtspiRef) {
    const found = item(target);
    return [
      ...(found.text !== undefined ? ['org.a11y.atspi.Text'] : []),
      ...(found.hypertext ? ['org.a11y.atspi.Hypertext'] : []),
    ];
  },
  async text(target: AtspiRef) {
    return item(target).text ?? '';
  },
  async linkIndex(target: AtspiRef, offset: number) {
    const found = item(target);
    const index = markerOffsets(found.text ?? '').indexOf(offset);
    return index < (found.links?.length ?? 0) ? index : -1;
  },
  async link(target: AtspiRef, index: number) {
    return { destination: ':1.1', path: `${target.path}/link/${index}` };
  },
  async anchorCount() {
    return 1;
  },
  async linkObject(link: AtspiRef) {
    const [, , owner, , index] = link.path.split('/');
    const found = [...items.values()][Number(owner)]!;
    return ref(found.links![Number(index)]!);
  },
  async close() {},
};

vi.mock('../linuxAtspiBus.js', async (importActual) => ({
  ...(await importActual<typeof atspiBus>()),
  openAtspiBus: vi.fn(async () => fakeBus),
}));

const { connectAtspiDesktopUi } = await import('./atspi.js');

function link(name: string): Item {
  return { name, role: 'link', text: name };
}

/** The composer's text through a fresh connection and snapshot. */
async function composerText(text: string, links: Item[]): Promise<string> {
  const entry: Item = {
    name: 'Write your prompt to Claude',
    role: 'entry',
    text,
    hypertext: true,
    links,
  };
  app = { name: 'Claude', role: 'application', children: [entry] };
  items = new Map();
  register(app);
  const ui = await connectAtspiDesktopUi({}, Date.now() + 60_000, {
    application: (name) => name === 'Claude',
  });
  const nodes = await ui.snapshot();
  return ui.readText(nodes.find((node) => node.role === 'entry')!);
}

describe('connectAtspiDesktopUi readText', () => {
  beforeEach(() => {
    offsets = 'utf16';
  });

  it.each(['utf16', 'characters'] as const)(
    'reads inline links after an emoji when links are found by %s offset',
    async (kind) => {
      offsets = kind;
      expect(
        await composerText('Find 🔍 tests. Report: \ufffc and \ufffc.', [
          link('https://a.example/x'),
          link('https://b.example/y'),
        ])
      ).toBe(
        'Find 🔍 tests. Report: https://a.example/x and https://b.example/y.'
      );
    }
  );

  it('never takes the link before for a marker that follows it', async () => {
    // The second marker's character offset is the first's UTF-16 offset.
    expect(
      await composerText('x🔍\ufffc\ufffc', [link('one'), link('two')])
    ).toBe('x🔍onetwo');
  });

  it('fails closed when neither offset names a link', async () => {
    // Two markers, one link: the second marker names none at either offset.
    await expect(
      composerText('Find 🔍 \ufffc\ufffc', [link('https://a.example')])
    ).rejects.toMatchObject({ code: 'accessibility_text_unavailable' });
  });
});
