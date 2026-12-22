import { describe, expect, it, vi } from 'vitest';
import { LinuxUiError, type LinuxUi, type LinuxUiNode } from './linuxUi.js';
import {
  fileCards,
  fileViewer,
  nextPage,
  walkThroughFiles,
} from './linuxWalkthrough.js';

type Spec = Partial<LinuxUiNode> & Pick<LinuxUiNode, 'id' | 'name' | 'role'>;

function node(spec: Spec): LinuxUiNode {
  return {
    visible: true,
    showing: true,
    enabled: true,
    selected: false,
    ...spec,
  };
}

interface FakeOptions {
  /** Each file's card title and its number of lines. */
  files: Array<[string, number]>;
  /** Lines the viewer shows at once. */
  page?: number;
  /** The wide viewer's control to narrow it; none when undefined. */
  collapse?: string;
  /** The viewer's landmark: "Side panel" in 3P, the file's title in 1P. */
  landmark?: string;
}

/**
 * Desktop 19's chat with its file cards and side-panel viewer, as the AT-SPI
 * tree shows them; `reveal` scrolls the viewer so the line ends the screen.
 */
function fakeClaude(options: FakeOptions) {
  const page = options.page ?? 5;
  const actions: string[] = [];
  let open: number | undefined;
  let wide = false;
  let top = 0;
  const lines = () => options.files[open!]![1];
  const snapshot = (): LinuxUiNode[] => {
    const nodes: LinuxUiNode[] = [
      node({ id: 'chat', name: 'Chat messages', role: 'panel' }),
      node({ id: 'reply', parentId: 'chat', name: 'Done.', role: 'static' }),
      // Not a file's card: outside Claude's messages.
      node({ id: 'all', name: 'View all', role: 'button' }),
    ];
    options.files.forEach(([title], index) =>
      nodes.push(
        node({
          id: `card${index}`,
          parentId: 'chat',
          name: `View ${title}`,
          role: 'button',
          showing: !wide,
        })
      )
    );
    if (open === undefined) return nodes;
    nodes.push(
      node({
        id: 'side',
        name: options.landmark ?? 'Side panel',
        role: 'landmark',
      }),
      // The controls sit a level down, in the viewer's header.
      node({ id: 'header', parentId: 'side', name: '', role: 'panel' }),
      node({
        id: 'controls',
        parentId: 'header',
        name: 'Side panel controls',
        role: 'panel',
      })
    );
    if (!wide || options.collapse === undefined)
      nodes.push(
        node({
          id: 'expand',
          parentId: 'controls',
          name: 'Expand',
          role: 'button',
          selected: false,
          // Widened with no way back: Expand is gone.
          showing: !wide,
        })
      );
    else
      nodes.push(
        node({
          id: 'collapse',
          parentId: 'controls',
          name: options.collapse,
          role: 'button',
        })
      );
    nodes.push(
      node({ id: 'pane', parentId: 'side', name: 'f', role: 'scroll pane' })
    );
    for (let line = 0; line < lines(); line += 1)
      nodes.push(
        node({
          id: `line${line}`,
          parentId: 'pane',
          name: `line ${line}`,
          role: 'static',
          showing: line >= top && line < top + page,
        })
      );
    return nodes;
  };
  const ui = {
    snapshot: async () => snapshot(),
    async activate(target: LinuxUiNode) {
      actions.push(`activate ${target.name}`);
      const card = /^card(\d+)$/.exec(target.id);
      if (card) {
        open = Number(card[1]);
        top = 0;
      } else if (target.id === 'expand') wide = true;
      else if (target.id === 'collapse') wide = false;
    },
    async reveal(target: LinuxUiNode) {
      actions.push(`reveal ${target.name}`);
      const line = /^line(\d+)$/.exec(target.id);
      if (line) top = Math.max(0, Number(line[1]) - page + 1);
    },
  } as unknown as LinuxUi;
  return { ui, actions };
}

const run = (ui: LinuxUi, maxActions = 64) =>
  walkThroughFiles(ui, {
    deadlineAt: Date.now() + 90_000,
    maxActions,
    wait: async () => {},
  });

describe('walkThroughFiles', () => {
  it('opens each presented file, widens it, pages to its end, and narrows it', async () => {
    const { ui, actions } = fakeClaude({
      files: [
        ['Summary', 12],
        ['Notes', 3],
      ],
      collapse: 'Show chat',
    });
    const receipt = await run(ui);
    expect(receipt).toMatchObject({
      status: 'walked',
      files_shown: 2,
      pages_shown: 2,
    });
    expect(actions).toEqual([
      'activate View Summary',
      'activate Expand',
      // Five lines a screen: the next page ends four lines further on.
      'reveal line 8',
      'reveal line 11',
      'activate Show chat',
      'activate View Notes',
      'activate Expand',
      'activate Show chat',
    ]);
    expect(receipt.action_count).toBe(actions.length);
  });

  it("finds the viewer signed in to claude.ai, whose landmark is the file's title", async () => {
    const { ui } = fakeClaude({
      files: [['Mst summary', 7]],
      collapse: 'Show chat',
      landmark: 'Mst summary · MD',
    });
    expect(await run(ui)).toMatchObject({
      status: 'walked',
      files_shown: 1,
      pages_shown: 1,
    });
  });

  it('stops after a widened file it has no control to narrow', async () => {
    const { ui, actions } = fakeClaude({
      files: [
        ['Summary', 7],
        ['Notes', 3],
      ],
    });
    const receipt = await run(ui);
    expect(receipt).toMatchObject({
      status: 'walked',
      files_shown: 1,
      pages_shown: 1,
    });
    expect(actions).not.toContain('activate View Notes');
  });

  it('keeps within its action budget', async () => {
    const { ui, actions } = fakeClaude({
      files: [['Summary', 100]],
      collapse: 'Show chat',
    });
    const receipt = await run(ui, 5);
    expect(receipt.status).toBe('walked');
    expect(actions.length).toBeLessThanOrEqual(5);
    // The budget keeps the action that narrows the viewer again.
    expect(actions.at(-1)).toBe('activate Show chat');
  });

  it('waits on real timers by default', async () => {
    vi.useFakeTimers();
    try {
      const { ui, actions } = fakeClaude({ files: [['Summary', 3]] });
      const walked = walkThroughFiles(ui, {
        deadlineAt: Date.now() + 90_000,
        maxActions: 64,
      });
      await vi.runAllTimersAsync();
      expect(await walked).toMatchObject({ status: 'walked', files_shown: 1 });
      expect(actions).toEqual(['activate View Summary', 'activate Expand']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('walks nothing when the answer presents no file', async () => {
    const { ui, actions } = fakeClaude({ files: [] });
    expect(await run(ui)).toMatchObject({
      status: 'walked',
      files_shown: 0,
      pages_shown: 0,
      action_count: 0,
    });
    expect(actions).toEqual([]);
  });

  it('reports a failed action by its code', async () => {
    const { ui } = fakeClaude({ files: [['Summary', 3]] });
    ui.activate = async () => {
      throw new LinuxUiError('action_acknowledgement_uncertain');
    };
    expect(await run(ui)).toMatchObject({
      status: 'failed',
      error: 'action_acknowledgement_uncertain',
    });
  });
});

describe('file viewer parts', () => {
  it("finds only cards inside Claude's messages", () => {
    const { ui } = fakeClaude({ files: [['Summary', 3]] });
    return ui.snapshot().then((nodes) => {
      expect(fileCards(nodes)).toEqual(['View Summary']);
      expect(fileViewer(nodes)).toBeUndefined();
    });
  });

  it('has no next page at the end of the file', () => {
    const lines = [0, 1, 2].map((index) =>
      node({ id: `l${index}`, name: `l${index}`, role: 'static' })
    );
    expect(nextPage(lines)).toBeUndefined();
  });
});
