/**
 * The walkthrough a recorded Cowork trial ends with (ADR 0023): after the
 * answer and its files are captured, the driver opens each file the answer
 * presents in Claude's file viewer, widens the viewer when it can, and pages
 * through the file, so the trial's recording shows what Claude made. Both of
 * Cowork's Linux drivers run it.
 *
 * It only shows. It presses a file's card and the viewer's own controls and
 * scrolls the viewer by bringing the file's next lines into view; it never
 * clicks into a file, so a link in one is never followed, and never types,
 * sends, answers or approves. It stops at its deadline or its action budget,
 * and a file it couldn't show stays unshown: the recording is evidence, not
 * the trial's output.
 */
import {
  CHAT_MESSAGES,
  COLLAPSE_VIEWER,
  EXPAND_VIEWER,
  FILE_CARD,
  VIEWER_CONTROLS,
} from './claudeDesktopUi.js';
import {
  LinuxUiError,
  type LinuxDriverReceipt,
  type LinuxUi,
  type LinuxUiNode,
} from './linuxUi.js';

/** At most this many files, and this many page steps through each. */
const WALKTHROUGH_LIMITS = { files: 5, pagesPerFile: 15 } as const;
/** How long a file stays on screen after it opens, and after each page step. */
const OPEN_MS = 1_500;
const PAGE_MS = 1_500;
/** Time kept back from the deadline for the receipt. */
const RESERVE_MS = 500;

export interface WalkthroughOptions {
  deadlineAt: number;
  maxActions: number;
  /** Waits `ms`; tests pass a fake clock. */
  wait?: (ms: number) => Promise<void>;
}

/** `root`'s descendants, in the snapshot's order. */
function within(
  nodes: readonly LinuxUiNode[],
  root: LinuxUiNode
): LinuxUiNode[] {
  const parent = new Map(nodes.map((node) => [node.id, node.parentId]));
  const inside = (node: LinuxUiNode): boolean => {
    // Bounded: a malformed tree can't loop.
    let id = node.parentId;
    for (let depth = 0; id !== undefined && depth < 256; depth += 1) {
      if (id === root.id) return true;
      id = parent.get(id);
    }
    return false;
  };
  return nodes.filter(inside);
}

/** The cards of the files Claude's messages present, by name, in order. */
export function fileCards(nodes: readonly LinuxUiNode[]): string[] {
  const names = nodes
    .filter((node) => node.role === 'panel' && node.name === CHAT_MESSAGES)
    .flatMap((chat) => within(nodes, chat))
    .filter(
      (node) =>
        node.role === 'button' &&
        node.visible &&
        node.enabled &&
        FILE_CARD.test(node.name.trim())
    )
    .map((node) => node.name);
  return [...new Set(names)];
}

interface Viewer {
  /** The file's scroll pane. */
  pane: LinuxUiNode;
  /** Its named lines, in order. */
  lines: LinuxUiNode[];
  expand?: LinuxUiNode;
  collapse?: LinuxUiNode;
}

/** The side panel's file viewer as `nodes` show it, if one is open. */
export function fileViewer(nodes: readonly LinuxUiNode[]): Viewer | undefined {
  // The landmark around the viewer's controls.
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const landmarks = new Set<LinuxUiNode>();
  for (const controls of nodes) {
    if (controls.role !== 'panel' || controls.name !== VIEWER_CONTROLS)
      continue;
    let up = controls.parentId ? byId.get(controls.parentId) : undefined;
    for (let depth = 0; up && up.role !== 'landmark' && depth < 256; depth++)
      up = up.parentId ? byId.get(up.parentId) : undefined;
    if (up?.showing) landmarks.add(up);
  }
  if (landmarks.size !== 1) return undefined;
  const panel = within(nodes, [...landmarks][0]!);
  const panes = panel.filter(
    (node) => node.role === 'scroll pane' && node.showing
  );
  const pane = panes.at(-1);
  if (!pane) return undefined;
  const button = (names: readonly string[], selected?: boolean) =>
    panel.find(
      (node) =>
        node.role === 'button' &&
        node.showing &&
        node.enabled &&
        names.includes(node.name.trim()) &&
        (selected === undefined || node.selected === selected)
    );
  const expand = button([EXPAND_VIEWER], false);
  // A viewer that widened shows a control to narrow it: one of the known
  // labels, or Expand itself, pressed.
  const collapse = button(COLLAPSE_VIEWER) ?? button([EXPAND_VIEWER], true);
  return {
    pane,
    lines: within(nodes, pane).filter(
      (node) => node.visible && node.name.trim()
    ),
    ...(expand && !collapse ? { expand } : {}),
    ...(collapse ? { collapse } : {}),
  };
}

/**
 * The line to bring into view for the next page: about one screen past the
 * last line on screen, so the viewer moves by a page. None at the file's end.
 */
export function nextPage(
  lines: readonly LinuxUiNode[]
): LinuxUiNode | undefined {
  let last = -1;
  let shown = 0;
  lines.forEach((line, index) => {
    if (!line.showing) return;
    last = index;
    shown += 1;
  });
  if (last < 0 || last === lines.length - 1) return undefined;
  const target = Math.min(last + Math.max(1, shown - 1), lines.length - 1);
  return lines[target]!.showing ? undefined : lines[target];
}

/** Walks through the files the session's answer presents; see the module. */
export async function walkThroughFiles(
  ui: LinuxUi,
  options: WalkthroughOptions
): Promise<LinuxDriverReceipt> {
  const started = Date.now();
  const wait =
    options.wait ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let actions = 0;
  let files = 0;
  let pages = 0;
  const left = () => options.deadlineAt - Date.now() - RESERVE_MS;
  const pause = (ms: number) => wait(Math.max(0, Math.min(ms, left())));
  /** One action, within the budget, or none. */
  const act = async (run: () => Promise<void>): Promise<boolean> => {
    if (actions >= options.maxActions || left() <= 0) return false;
    actions += 1;
    await run();
    return true;
  };
  const receipt = (
    status: LinuxDriverReceipt['status'],
    error?: string
  ): LinuxDriverReceipt => ({
    status,
    action_count: actions,
    duration_ms: Math.max(0, Date.now() - started),
    files_shown: files,
    pages_shown: pages,
    ...(error ? { error } : {}),
  });
  try {
    const cards = fileCards(await ui.snapshot()).slice(
      0,
      WALKTHROUGH_LIMITS.files
    );
    for (const name of cards) {
      if (left() < OPEN_MS) break;
      let nodes = await ui.snapshot();
      const card = fileCards(nodes).includes(name)
        ? nodes.find(
            (node) =>
              node.role === 'button' && node.name === name && node.enabled
          )
        : undefined;
      if (!card) continue;
      if (!card.showing && !(await act(() => ui.reveal(card)))) break;
      if (!(await act(() => ui.activate(card)))) break;
      await pause(OPEN_MS);
      nodes = await ui.snapshot();
      let viewer = fileViewer(nodes);
      if (!viewer) continue;
      files += 1;
      let widened = false;
      if (viewer.expand) {
        const expand = viewer.expand;
        if (!(await act(() => ui.activate(expand)))) break;
        widened = true;
        await pause(OPEN_MS);
        viewer = fileViewer(await ui.snapshot());
        if (!viewer) continue;
      }
      // Keep an action for narrowing the viewer again.
      const reserve = widened ? 1 : 0;
      for (let page = 0; page < WALKTHROUGH_LIMITS.pagesPerFile; page += 1) {
        const line = nextPage(viewer.lines);
        if (
          !line ||
          left() < PAGE_MS ||
          actions + reserve >= options.maxActions
        )
          break;
        await act(() => ui.reveal(line));
        pages += 1;
        await pause(PAGE_MS);
        const next = fileViewer(await ui.snapshot());
        if (!next) break;
        viewer = next;
      }
      if (!widened) continue;
      // A wide viewer covers the chat, and the next file's card: narrow it,
      // or stop when no control MST knows does.
      const collapse = viewer.collapse;
      if (!collapse || !(await act(() => ui.activate(collapse)))) break;
      await pause(OPEN_MS / 3);
      if (fileViewer(await ui.snapshot())?.collapse) break;
    }
    return receipt('walked');
  } catch (error) {
    return receipt(
      'failed',
      error instanceof LinuxUiError && /^[a-z_]{1,64}$/.test(error.code)
        ? error.code
        : 'walkthrough_failed'
    );
  }
}
