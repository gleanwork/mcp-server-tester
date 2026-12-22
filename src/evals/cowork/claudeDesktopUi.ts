/**
 * The Claude Desktop labels and wording the Linux Cowork drivers match on, for
 * every Desktop release MST drives, in one place.
 *
 * - Match Claude's UI by role, structure and these labels. Never read,
 *   compare or branch on the Desktop version: one image's Desktop is not the
 *   next image's, and a driver tied to one release fails on every other.
 * - When a release renames or adds a control, add its label here beside the
 *   old one (don't replace it), and add the release's screens to
 *   `claudeDesktopReleases.test.ts`, whose cases every release must keep
 *   passing.
 * - `claudeDesktopUi.guard.test.ts` fails when driver code names a Desktop
 *   version or spells one of these labels outside this module.
 *
 * The release a label was first seen in is noted beside it, for history only.
 */
import type { LinuxUiNode } from './linuxUi.js';

/** The new-task composer's submit button on the classic screen (Desktop 18). */
export const START_TASK = 'Start task';
/**
 * The submit button of the unified screen's new-task composer, and of a
 * session's reply composer too (Desktop 19).
 */
export const SEND_MESSAGE = 'Send message';
/** The heading over an empty task on the unified screen (Desktop 19). */
export const NEW_SESSION = 'New session';
/** Every new-task submit label, for checks that must never press one. */
export const SUBMIT_LABELS: readonly string[] = [START_TASK, SEND_MESSAGE];
/** The button a running task shows: Stop response (3P), Stop task (1P classic). */
export const STOP_LABELS: readonly string[] = ['Stop response', 'Stop task'];
/** The prompt composer's entry. */
export const COMPOSER = 'Write your prompt to Claude';
/**
 * What the composer shows while Claude fetches a pasted file link (a Google
 * Drive file, say) as an attachment. Send is disabled meanwhile.
 */
export const ATTACHMENT_LOADING = 'Loading attachment';
/**
 * The first-run gateway notice: "... a custom inference gateway" (Desktop 18),
 * "... a custom gateway" (Desktop 19). Matched against lowercased text.
 */
export const GATEWAY_NOTICE = /custom (?:inference )?gateway/;
/**
 * Claude's heading over an open question card: "Claude asked you a question",
 * or "Claude asked you 2 questions" over a card of several (Desktop 19).
 */
export const QUESTION_HEADING =
  /^Claude asked you (?:a question|[0-9]+ questions)$/i;
/**
 * A question card's own Skip: it moves a question on unanswered, the only
 * way past a free-text question, which has no option to press.
 */
export const QUESTION_SKIP = /^Skip$/i;
/**
 * The text entry a choice question shows below its options (Desktop 19):
 * the card's own "type something else", never a free-text question's answer.
 */
export const QUESTION_OTHER_ENTRY = /^Something else$/i;
/**
 * A question card's own controls, never one of its options, by whole name: an
 * option may start with one of these words ("Continue with a quick summary").
 * Desktop 19's card has a Minimize button before its options, which folds the
 * card away.
 */
export const QUESTION_NAVIGATION =
  /^(?:Skip|Back|Previous(?: question)?|Next(?: question)?|Submit(?: answers?)?|Send|Continue|Something else|Dismiss|Close|Minimize|Maximize|Restore|Expand|Collapse)$/i;

/**
 * The panel of a session's messages, where a file the answer presents has its
 * card (Desktop 19).
 */
export const CHAT_MESSAGES = 'Chat messages';
/**
 * A presented file's card in Claude's message: "View <the file's title>"
 * (Desktop 19). Pressing it opens the file in the side panel's viewer.
 */
export const FILE_CARD = /^View \S.*$/;
/**
 * The file viewer's own controls, inside the landmark that holds the viewer
 * beside the chat (Desktop 19). The landmark is named "Side panel" in 3P and
 * after the file ("Mst summary · MD") signed in to claude.ai, so MST finds
 * the viewer by its controls.
 */
export const VIEWER_CONTROLS = 'Side panel controls';
/** The file viewer's control that widens it over the chat (Desktop 19). */
export const EXPAND_VIEWER = 'Expand';
/**
 * What an expanded viewer shows to narrow it again and bring the chat back:
 * "Show chat" (Desktop 19). A walkthrough that finds none stops after the
 * file it expanded.
 */
export const COLLAPSE_VIEWER: readonly string[] = ['Show chat'];

export interface ControlFilter {
  /** Only enabled controls (default true). */
  enabled?: boolean;
  /** Only controls on screen (default true). */
  showing?: boolean;
}

/** A control's name without a trailing keyboard-shortcut digit. */
function label(node: LinuxUiNode): string {
  return node.name.trim().replace(/ [0-9]$/, '');
}

function matching(
  nodes: readonly LinuxUiNode[],
  name: string,
  role: string,
  { enabled = true, showing = true }: ControlFilter
): LinuxUiNode[] {
  return nodes.filter(
    (node) =>
      node.role === role &&
      label(node) === name &&
      node.visible &&
      (!showing || node.showing) &&
      (!enabled || node.enabled)
  );
}

/**
 * The new-task composer's submit control, filtered as asked: Start task on
 * the classic screen, or Send message on the unified one. A session's reply
 * composer also says Send message, so that counts only beside one New
 * session heading. A Start task that can't be pressed yet (disabled, or below
 * the window) is still the one to press: never Send message beside it.
 */
export function newTaskSubmit(
  nodes: readonly LinuxUiNode[],
  filter: ControlFilter = {}
): LinuxUiNode[] {
  const any = { enabled: false, showing: false };
  if (matching(nodes, START_TASK, 'button', any).length)
    return matching(nodes, START_TASK, 'button', filter);
  const fresh = matching(nodes, NEW_SESSION, 'heading', { enabled: false });
  return fresh.length === 1
    ? matching(nodes, SEND_MESSAGE, 'button', filter)
    : [];
}
