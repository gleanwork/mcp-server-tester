import {
  COMPOSER,
  QUESTION_HEADING,
  QUESTION_NAVIGATION,
  QUESTION_OTHER_ENTRY,
  QUESTION_SKIP,
} from './claudeDesktopUi.js';
import type { LinuxUiNode } from './linuxUi.js';

/**
 * Claude Desktop's open question (AskUserQuestion) card, as both Linux
 * drivers read it: every question gets its first option, whatever it says,
 * so a question never fails or stops a case. A free-text question has no
 * option: it is skipped.
 */

const TEXT_ROLES = ['static', 'text', 'label', 'paragraph', 'heading'];
/** The roles of a card's options when they aren't plain buttons. */
const CHOICE_ROLES = ['radio button', 'check box', 'checkbox', 'toggle button'];
const ADVANCE = /^(?:Submit|Send|Next|Continue)(?: (?:answers?|question))?$/i;
/**
 * The pager of a card of several questions ("Previous question", "2 of 3",
 * "Next question"), as Claude Desktop 19 shows it above the card's own Next
 * or Submit.
 */
const PAGER_NEXT = /^Next question$/i;

function normalized(text: string): string {
  return text.trim().replace(/\s+/gu, ' ');
}

/** A control's name without a trailing keyboard-shortcut digit. */
function label(node: LinuxUiNode): string {
  return normalized(node.name).replace(/ [0-9]$/, '');
}

/**
 * The open question card's nodes: those after the last question heading, up
 * to the composer, in tree order. Undefined when no card shows.
 */
export function questionCard(
  nodes: readonly LinuxUiNode[]
): readonly LinuxUiNode[] | undefined {
  let start = -1;
  nodes.forEach((node, index) => {
    if (
      node.visible &&
      TEXT_ROLES.includes(node.role) &&
      QUESTION_HEADING.test(normalized(node.name))
    )
      start = index;
  });
  if (start < 0) return undefined;
  const rest = nodes.slice(start + 1);
  const end = rest.findIndex(
    (node) =>
      node.role === 'entry' &&
      normalized(node.name).replace(/ [0-9]$/, '') === COMPOSER
  );
  return end < 0 ? rest : rest.slice(0, end);
}

/**
 * The control that moves an open question on: its first option (scrolled
 * into view first when off screen), or the card's one Submit/Next once that
 * option is checked (into view first too), or else its one Skip, so a
 * checked question never holds the trial. The first option is the card's
 * first radio, check or toggle control, whatever it says; a card without
 * those has plain-button options, and its first button that isn't one of the
 * card's own controls is the first option. A free-text question (a text
 * entry other than the card's "Something else", and no option) is moved on
 * by the card's one Skip (into view first too). Undefined when the card shows
 * no option yet, or its first option can't be pressed yet: a later pass looks
 * again, and never presses the second option instead.
 */
export function questionAction(
  card: readonly LinuxUiNode[]
):
  | { node: LinuxUiNode; kind: 'option' | 'advance' | 'skip' | 'reveal' }
  | undefined {
  const named = card.filter((node) => node.visible && label(node) !== '');
  const first =
    named.find((node) => CHOICE_ROLES.includes(node.role)) ??
    named.find(
      (node) => node.role === 'button' && !QUESTION_NAVIGATION.test(label(node))
    );
  if (!first) return freeTextSkip(card);
  if (!first.enabled) return undefined;
  // Once checked, it stays checked out of view: revealing the advance
  // control may scroll it away.
  if (!first.selected)
    return { node: first, kind: first.showing ? 'option' : 'reveal' };
  const advance = card.filter(
    (node) =>
      node.visible &&
      node.enabled &&
      node.role === 'button' &&
      ADVANCE.test(label(node))
  );
  // A card of several questions has its pager's Next question beside its
  // own Next or Submit: the card's own control is the way on, never the
  // pager, which would leave a checked option unanswered.
  const own =
    advance.length > 1
      ? advance.filter((node) => !PAGER_NEXT.test(label(node)))
      : advance;
  // No single way on: skip the question rather than hold the trial.
  if (own.length !== 1) return cardSkip(card);
  // A long card can scroll it out of view.
  return own[0]!.showing
    ? { node: own[0]!, kind: 'advance' }
    : { node: own[0]!, kind: 'reveal' };
}

/**
 * A free-text question's Skip: only on a card with a text entry of its own
 * (not the choice question's "Something else") and one enabled Skip. A card
 * whose options haven't rendered yet has neither, and waits.
 */
function freeTextSkip(
  card: readonly LinuxUiNode[]
): { node: LinuxUiNode; kind: 'skip' | 'reveal' } | undefined {
  const answer = card.some(
    (node) =>
      node.visible &&
      node.role === 'entry' &&
      !QUESTION_OTHER_ENTRY.test(normalized(node.name))
  );
  if (!answer) return undefined;
  return cardSkip(card);
}

/** The card's one enabled Skip, if it has exactly one. */
function cardSkip(
  card: readonly LinuxUiNode[]
): { node: LinuxUiNode; kind: 'skip' | 'reveal' } | undefined {
  const skips = card.filter(
    (node) =>
      node.visible &&
      node.enabled &&
      node.role === 'button' &&
      QUESTION_SKIP.test(label(node))
  );
  if (skips.length !== 1) return undefined;
  const skip = skips[0]!;
  return { node: skip, kind: skip.showing ? 'skip' : 'reveal' };
}
