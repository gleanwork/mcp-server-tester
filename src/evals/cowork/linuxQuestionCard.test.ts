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
  return pickUnder('Claude asked you a question', ...specs);
}

function pickUnder(heading: string, ...specs: Spec[]) {
  const card = questionCard(
    nodes(
      { name: 'Asking a question', role: 'button' },
      { name: heading, role: 'heading' },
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

  it('moves a checked multi-select question on with its own Next, never its pager', () => {
    // As Claude Desktop 19 showed question 2 of 3 on 2026-12-21: the pager's
    // Next question sits above the card's own Next.
    const card = (selected: boolean, own: string) =>
      pickUnder(
        'Claude asked you 3 questions',
        {
          name: 'Which Acme teams should the summary cover? Choose one or more of 4 options. Question 2 of 3',
          role: 'panel',
        },
        { name: 'Previous question', role: 'button' },
        { name: '2 of 3', role: 'static' },
        { name: 'Next question', role: 'button' },
        { name: 'Billing Invoices and refunds', role: 'check box', selected },
        { name: 'Support Tickets and escalations', role: 'check box' },
        { name: 'Something else', role: 'entry' },
        { name: 'Skip', role: 'button' },
        { name: own, role: 'button' }
      );
    expect(card(false, 'Next')).toEqual([
      'option',
      'Billing Invoices and refunds',
    ]);
    expect(card(true, 'Next')).toEqual(['advance', 'Next']);
    expect(card(true, 'Submit')).toEqual(['advance', 'Submit']);
    // The pager alone still moves it on.
    expect(
      pick(
        { name: 'One', role: 'check box', selected: true },
        { name: 'Next question', role: 'button' }
      )
    ).toEqual(['advance', 'Next question']);
    // Two ways on besides the pager: neither is pressed.
    expect(
      pick(
        { name: 'One', role: 'check box', selected: true },
        { name: 'Next question', role: 'button' },
        { name: 'Submit', role: 'button' },
        { name: 'Next', role: 'button' }
      )
    ).toBeUndefined();
  });

  it('skips a checked question it can’t move on, rather than hold the trial', () => {
    // Two ways on: the card's Skip instead of either.
    expect(
      pick(
        { name: 'One', role: 'check box', selected: true },
        { name: 'Submit', role: 'button' },
        { name: 'Next', role: 'button' },
        { name: 'Skip', role: 'button' }
      )
    ).toEqual(['skip', 'Skip']);
    // No enabled way on.
    expect(
      pick(
        { name: 'One', role: 'check box', selected: true },
        { name: 'Next', role: 'button', enabled: false },
        { name: 'Skip', role: 'button', showing: false }
      )
    ).toEqual(['reveal', 'Skip']);
  });

  it('reads the card of several questions under its heading', () => {
    // As Claude Desktop 19 showed a two-question card on 2026-12-16.
    const page = [
      {
        name: 'Which team or scope is this hiring plan for? Choose one of 3 options. Question 1 of 2',
        role: 'panel',
      },
      { name: 'Minimize', role: 'button' },
      {
        name: 'Support (Recommended) The only approved-headcount source I found',
        role: 'toggle button',
      },
      { name: 'Engineering', role: 'toggle button' },
      { name: 'Something else', role: 'entry' },
      { name: 'Skip', role: 'button' },
    ];
    for (const heading of [
      'Claude asked you 2 questions',
      'Claude asked you 12 questions',
    ])
      expect(pickUnder(heading, ...page)).toEqual([
        'option',
        'Support (Recommended) The only approved-headcount source I found',
      ]);
    // Scrolled out of view behind tall tool results: brought into view first.
    expect(
      pickUnder(
        'Claude asked you 2 questions',
        ...page.map((spec) => ({ ...spec, showing: false }))
      )
    ).toEqual([
      'reveal',
      'Support (Recommended) The only approved-headcount source I found',
    ]);
    expect(
      questionCard(
        nodes(
          { name: 'Claude asked you some questions', role: 'heading' },
          { name: 'One', role: 'toggle button' }
        )
      )
    ).toBeUndefined();
  });

  it('skips a free-text question, which has no option to press', () => {
    const question = {
      name: 'Which GitHub repo is the docs repository? Question 1 of 2',
      role: 'panel',
    };
    expect(
      pickUnder(
        'Claude asked you 2 questions',
        question,
        { name: 'Minimize', role: 'button' },
        { name: 'owner/repo, e.g. gleanwork/docs', role: 'entry' },
        { name: 'Skip', role: 'button' }
      )
    ).toEqual(['skip', 'Skip']);
    // Off screen: brought into view first.
    expect(
      pick(
        question,
        { name: '', role: 'entry', showing: false },
        { name: 'Skip', role: 'button', showing: false }
      )
    ).toEqual(['reveal', 'Skip']);
    // A choice question whose options haven't rendered yet waits.
    expect(
      pick(
        question,
        { name: 'Something else', role: 'entry' },
        { name: 'Skip', role: 'button' }
      )
    ).toBeUndefined();
    // No Skip, or a Skip it can't press or tell apart: nothing to press.
    for (const skips of [
      [],
      [{ name: 'Skip', role: 'button', enabled: false }],
      [
        { name: 'Skip', role: 'button' },
        { name: 'Skip', role: 'button' },
      ],
    ])
      expect(
        pick(question, { name: 'Your answer', role: 'entry' }, ...skips)
      ).toBeUndefined();
  });

  it('reads no card without its heading', () => {
    expect(
      questionCard(nodes({ name: 'Option one', role: 'toggle button' }))
    ).toBeUndefined();
  });
});
