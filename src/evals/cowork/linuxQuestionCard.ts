import type { LinuxUiNode } from './linuxUi.js';

/**
 * Claude Desktop's open question (AskUserQuestion) card, as both Linux
 * drivers read it: every question gets its first option, whatever it says,
 * so a question never fails or stops a case.
 */

const COMPOSER = 'Write your prompt to Claude';
const TEXT_ROLES = ['static', 'text', 'label', 'paragraph', 'heading'];
const OPTION_ROLES = [
  'radio button',
  'check box',
  'checkbox',
  'toggle button',
  'button',
];
const ADVANCE = /^(?:Submit|Send|Next|Continue)(?: answers?)?$/i;
/** Claude's heading over an open question card. */
const QUESTION_HEADING = /^Claude asked you a question$/i;
/** A question card's own navigation, never one of its options. */
const QUESTION_NAVIGATION =
  /^(?:Skip|Back|Previous|Next|Submit|Send|Continue|Something else|Dismiss|Close)(?:\b|$)/i;

function normalized(text: string): string {
  return text.trim().replace(/\s+/gu, ' ');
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
 * option is checked. Undefined when the card shows no option yet.
 */
export function questionAction(
  card: readonly LinuxUiNode[]
): { node: LinuxUiNode; kind: 'option' | 'advance' | 'reveal' } | undefined {
  const first = card.find(
    (node) =>
      node.visible &&
      node.enabled &&
      OPTION_ROLES.includes(node.role) &&
      normalized(node.name) !== '' &&
      !QUESTION_NAVIGATION.test(normalized(node.name))
  );
  if (!first) return undefined;
  if (!first.showing) return { node: first, kind: 'reveal' };
  if (!first.selected) return { node: first, kind: 'option' };
  const advance = card.filter(
    (node) =>
      node.visible &&
      node.showing &&
      node.enabled &&
      node.role === 'button' &&
      ADVANCE.test(node.name.replace(/ [0-9]$/, '').trim())
  );
  return advance.length === 1
    ? { node: advance[0]!, kind: 'advance' }
    : undefined;
}
