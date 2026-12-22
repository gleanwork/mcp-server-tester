/**
 * What Cowork's drivers see of Claude Desktop: the desktop interface
 * (`desktopUi/desktopUi.ts`), with Claude's own links. Mode selection and
 * workflow policy stay in the drivers.
 */
import {
  DesktopUiError,
  type DesktopUi,
  type DesktopUiNode,
} from '../desktopUi/desktopUi.js';
import { hasLoneSurrogate, percentEncodeUtf8 } from '../urlComponent.js';

export type LinuxUiNode = DesktopUiNode;

export interface LinuxUi {
  /** A complete bounded snapshot of the single Claude application, or an error. */
  snapshot(): Promise<readonly LinuxUiNode[]>;
  readText(node: LinuxUiNode): Promise<string>;
  activate(node: LinuxUiNode): Promise<void>;
  reveal(node: LinuxUiNode): Promise<void>;
  /** One paste of `text` into the entry. The driver verifies the result. */
  paste(node: LinuxUiNode, text: string): Promise<void>;
  /** Empties the entry, once. Never sends. The driver verifies the result. */
  clear(node: LinuxUiNode): Promise<void>;
  /**
   * Open a new task the way the app's own New does: claude.ai's new-conversation
   * page, which is unified Claude (chat and Cowork in one composer) when the
   * account has it, and runs its work in the cloud.
   */
  openCowork(): Promise<void>;
  /** Open the classic Cowork screen (Chat | Cowork switch), for accounts without unified Claude. */
  openClassicCowork(): Promise<void>;
  /** Open the managed new-task route without a draft parameter. Never sends. */
  openBlankManagedTask(): Promise<void>;
  /** One new-task link with `prompt` as its draft (empty for a blank task). Never sends. */
  openNewTask(prompt: string): Promise<void>;
  /** Stop input, then allow at most one extra second solely for modifier cleanup. */
  close(): void | Promise<void>;
}

export { DesktopUiError as LinuxUiError };

/** Claude Desktop's accessible application names, compared case-insensitively. */
export function isClaude(name: string): boolean {
  return ['claude', 'claude-desktop'].includes(name.toLowerCase());
}

/**
 * Claude turns one large paste into a "Pasted text" attachment, which the
 * model gets as a file instead of the prompt. A paste of 1,037 characters on
 * 10 lines stayed text; one of 4,619 on 40 lines did not.
 */
const PASTE_PIECE_CHARS = 1_000;
const PASTE_PIECE_LINE_BREAKS = 9;

/**
 * How long a driver waits for a piece that leaves the rendered tail as it was
 * (only whitespace, or text that repeats) before the next paste replaces the
 * clipboard: the composer can't show that it landed.
 */
export const PASTE_SETTLE_MS = 1_000;

/**
 * The prompt as pastes that each stay text: at most 1,000 characters and 9
 * line breaks, ending after a line break when it has one. Joined, they are
 * the prompt; a prompt that fits is one piece.
 */
export function pastePieces(text: string): string[] {
  const chars = [...text];
  const pieces: string[] = [];
  for (let start = 0; start < chars.length; ) {
    let end = Math.min(start + PASTE_PIECE_CHARS, chars.length);
    let breaks = 0;
    let cut = -1;
    let more = end < chars.length;
    for (let i = start; i < end; i += 1) {
      if (chars[i] !== '\n') continue;
      if (breaks === PASTE_PIECE_LINE_BREAKS) {
        more = true;
        break;
      }
      breaks += 1;
      cut = i + 1;
    }
    // More of the prompt follows: end after the last line break kept.
    if (more && cut > 0) end = cut;
    pieces.push(chars.slice(start, end).join(''));
    start = end;
  }
  return pieces;
}

/** A paste Claude took as a "Pasted text" attachment instead of text. */
export function hasPastedTextAttachment(
  nodes: readonly LinuxUiNode[]
): boolean {
  return nodes.some(
    (node) =>
      node.visible &&
      node.role === 'button' &&
      node.name.startsWith('Pasted text')
  );
}

/** Claude Desktop over any transport of the desktop interface. */
export function coworkUi(ui: DesktopUi): LinuxUi {
  return {
    snapshot: () => ui.snapshot(),
    readText: (node) => ui.readText(node),
    activate: (node) => ui.activate(node),
    reveal: (node) => ui.reveal(node),
    paste: (node, text) => ui.enterText(node, text),
    clear: (node) => ui.clearText(node),
    async openCowork() {
      await ui.openLink('claude://claude.ai/new', 'open_cowork_failed');
    },
    async openClassicCowork() {
      await ui.openLink('claude://cowork/new', 'open_cowork_failed');
    },
    async openBlankManagedTask() {
      await ui.openLink('claude://claude.ai/new', 'open_task_failed');
    },
    async openNewTask(prompt) {
      if (hasLoneSurrogate(prompt)) throw new DesktopUiError('invalid_prompt');
      await ui.openLink(
        `claude://claude.ai/new?q=${percentEncodeUtf8(prompt)}`,
        'open_task_failed'
      );
    },
    close: () => ui.close(),
  };
}

export type LinuxDriverOperation =
  | 'probe'
  | 'reset'
  | 'submit'
  | 'hitl'
  | 'answer'
  | 'decline'
  | 'stop'
  | 'diagnose'
  | 'walkthrough';

export interface LinuxDriverReceipt {
  status:
    | 'ready'
    | 'submitted'
    | 'hitl_checked'
    | 'diagnosed'
    | 'walked'
    | 'failed';
  action_count: number;
  duration_ms: number;
  error?: string;
  scan?: 'incomplete';
  denied?: 'folder_request' | 'approval';
  answered?: 'option' | 'advance' | 'skip';
  /** A walkthrough's files whose viewer opened, and its page steps through them. */
  files_shown?: number;
  pages_shown?: number;
}

export interface LinuxDriverPayload {
  prompt?: string;
  targetModel?: string;
  approveWrites?: boolean;
  questions?: readonly { labels: readonly string[] }[];
  dir?: string;
}
