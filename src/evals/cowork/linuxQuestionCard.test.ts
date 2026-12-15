import { describe, expect, it } from 'vitest';
import { questionAction, questionCard } from './linuxQuestionCard.js';
import type { LinuxUiNode } from './linuxUi.js';

type Spec = Partial<LinuxUiNode> & Pick<LinuxUiNode, 'name' | 'role'>;

function nodes(...specs: Spec[]): LinuxUiNode[] {
  return specs.map((spec, index) => ({
    id: `n${index}`,
    visible: true,
    showing: true,
    enabled: true,
    selected: false,
    ...spec,
  }));
}

function pick(...specs: Spec[]) {
  const card = questionCard(
    nodes(
      { name: 'Asking a question', role: 'button' },
      { name: 'Claude asked you a question', role: 'heading' },
      ...specs,
      { name: 'Write your prompt to Claude', role: 'entry' },
      { name: 'Stop response', role: 'button' }
    )
  );
  const action = card && questionAction(card);
  return action && [action.kind, action.node.name];
}

describe('question card', () => {
  it('gives Desktop 19 its first option, never the card’s Minimize', () => {
    // As Claude Desktop 19 shows it; the first option starts with Continue.
    expect(
      pick(
        {
          name: 'How should I deliver it? Choose one of 2 options.',
          role: 'panel',
        },
        { name: 'Minimize', role: 'button' },
        {
          name: 'Continue with a quick summary A short overview.',
          role: 'toggle button',
        },
        {
          name: 'Rewrite as a detailed report A full report.',
          role: 'toggle button',
        },
        { name: 'Something else', role: 'entry' },
        { name: 'Skip', role: 'button' }
      )
    ).toEqual(['option', 'Continue with a quick summary A short overview.']);
  });

  it('takes the first choice control whatever it says', () => {
    for (const name of ['Skip', 'Next', 'Submit', 'Close'])
      expect(
        pick(
          { name: 'Minimize', role: 'button' },
          { name, role: 'radio button' },
          { name: 'Other', role: 'radio button' }
        )
      ).toEqual(['option', name]);
  });

  it('falls back to plain-button options, past the card’s own buttons', () => {
    expect(
      pick(
        { name: 'Minimize', role: 'button' },
        { name: 'Skip', role: 'button' },
        { name: 'Continue with a quick summary', role: 'button' },
        { name: 'Rewrite', role: 'button' }
      )
    ).toEqual(['option', 'Continue with a quick summary']);
    // The card's own buttons only: nothing to press.
    expect(
      pick(
        { name: 'Minimize', role: 'button' },
        { name: 'Skip', role: 'button' }
      )
    ).toBeUndefined();
  });

  it('waits on a first option it can’t press yet, never taking the second', () => {
    expect(
      pick(
        { name: 'One', role: 'toggle button', enabled: false },
        { name: 'Two', role: 'toggle button' }
      )
    ).toBeUndefined();
    expect(
      pick(
        { name: 'One', role: 'toggle button', showing: false },
        { name: 'Two', role: 'toggle button' }
      )
    ).toEqual(['reveal', 'One']);
  });

  it('moves a checked first option on with the card’s one Submit or Next', () => {
    for (const advance of ['Submit', 'Next question', 'Submit answers 3'])
      expect(
        pick(
          { name: 'Minimize', role: 'button' },
          { name: 'One', role: 'check box', selected: true },
          { name: 'Two', role: 'check box' },
          { name: advance, role: 'button' }
        )
      ).toEqual(['advance', advance]);
    // Two ways on: neither is pressed.
    expect(
      pick(
        { name: 'One', role: 'check box', selected: true },
        { name: 'Submit', role: 'button' },
        { name: 'Next', role: 'button' }
      )
    ).toBeUndefined();
    // One scrolled out of a long card is brought into view first.
    expect(
      pick(
        { name: 'One', role: 'check box', selected: true },
        { name: 'Submit', role: 'button', showing: false }
      )
    ).toEqual(['reveal', 'Submit']);
    // Revealing it scrolled the checked option away: still Submit, never
    // back to the option.
    expect(
      pick(
        { name: 'One', role: 'check box', selected: true, showing: false },
        { name: 'Submit', role: 'button' }
      )
    ).toEqual(['advance', 'Submit']);
  });

  it('reads no card without its heading', () => {
    expect(
      questionCard(nodes({ name: 'Option one', role: 'toggle button' }))
    ).toBeUndefined();
  });
});
