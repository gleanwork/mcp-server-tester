/**
 * Every Claude Desktop release MST drives, by its screens. The drivers match
 * the UI through `claudeDesktopUi.ts`, so each release's screens must keep
 * passing every case below. A new release adds an entry here; never change or
 * drop an older one to make a newer one pass.
 */
import { describe, expect, it } from 'vitest';
import {
  COMPOSER,
  GATEWAY_NOTICE,
  STOP_LABELS,
  newTaskSubmit,
} from './claudeDesktopUi.js';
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

interface Release {
  /** An empty new task in third-party (gateway) Cowork. */
  newTask: Spec[];
  /** The new task's submit control. */
  submit: string;
  /** A session's reply composer, where no new-task submit counts. */
  reply?: Spec[];
  /** The first-run gateway notice's text. */
  notice: string;
  /**
   * The heading over the open question card. Default: "Claude asked you a
   * question".
   */
  heading?: string;
  /** An open question card's nodes between its heading and the composer. */
  card: Spec[];
  /** The card's first option. */
  firstOption: string;
  /** A running task's stop control. */
  stop: string;
}

const RELEASES: Record<string, Release> = {
  'Desktop 18 (classic new-task screen)': {
    newTask: [
      { name: COMPOSER, role: 'entry' },
      { name: 'Start task', role: 'button' },
    ],
    submit: 'Start task',
    notice:
      'Your organization has set up Claude to run through a custom inference gateway. No Claude.ai account needed.',
    card: [
      { name: 'Option one Its description', role: 'toggle button' },
      { name: 'Option two', role: 'toggle button' },
      { name: 'Something else', role: 'button' },
    ],
    firstOption: 'Option one Its description',
    stop: 'Stop response',
  },
  'Desktop 19 (unified screen)': {
    newTask: [
      { name: 'New session', role: 'heading' },
      { name: COMPOSER, role: 'entry' },
      { name: 'Send message', role: 'button' },
    ],
    submit: 'Send message',
    reply: [
      { name: 'Hello', role: 'paragraph' },
      { name: COMPOSER, role: 'entry' },
      { name: 'Send message', role: 'button' },
    ],
    notice:
      'Your organization has set up Claude to run through a custom gateway. No Claude.ai account needed.',
    card: [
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
      { name: 'Skip', role: 'button' },
    ],
    firstOption: 'Continue with a quick summary A short overview.',
    stop: 'Stop response',
  },
  'Desktop 19 (a card of several questions)': {
    newTask: [
      { name: 'New session', role: 'heading' },
      { name: COMPOSER, role: 'entry' },
      { name: 'Send message', role: 'button' },
    ],
    submit: 'Send message',
    notice:
      'Your organization has set up Claude to run through a custom gateway. No Claude.ai account needed.',
    heading: 'Claude asked you 2 questions',
    card: [
      {
        name: 'Which team or scope is this hiring plan for? Choose one of 3 options. Question 1 of 2',
        role: 'panel',
      },
      {
        name: 'Support (Recommended) The only approved-headcount source I found',
        role: 'toggle button',
      },
      { name: 'Engineering', role: 'toggle button' },
      { name: 'Something else', role: 'entry' },
      { name: 'Skip', role: 'button' },
    ],
    firstOption:
      'Support (Recommended) The only approved-headcount source I found',
    stop: 'Stop response',
  },
};

describe.each(Object.entries(RELEASES))('Claude %s', (_, release) => {
  it("finds the new task's submit control", () => {
    expect(
      newTaskSubmit(nodes(...release.newTask)).map((node) => node.name)
    ).toEqual([release.submit]);
  });

  it('waits for a submit control that cannot be pressed yet', () => {
    const blocked = release.newTask.map((spec) =>
      spec.name === release.submit ? { ...spec, enabled: false } : spec
    );
    expect(newTaskSubmit(nodes(...blocked))).toEqual([]);
    expect(
      newTaskSubmit(nodes(...blocked), { enabled: false }).map(
        (node) => node.name
      )
    ).toEqual([release.submit]);
  });

  it("never takes a session's reply composer for a new task", () => {
    if (release.reply)
      expect(newTaskSubmit(nodes(...release.reply))).toEqual([]);
  });

  it('recognizes the gateway notice', () => {
    expect(GATEWAY_NOTICE.test(release.notice.toLowerCase())).toBe(true);
  });

  it("presses a question card's first option", () => {
    const card = questionCard(
      nodes(
        {
          name: release.heading ?? 'Claude asked you a question',
          role: 'heading',
        },
        ...release.card,
        { name: COMPOSER, role: 'entry' },
        { name: release.stop, role: 'button' }
      )
    );
    const action = card && questionAction(card);
    expect(action && [action.kind, action.node.name]).toEqual([
      'option',
      release.firstOption,
    ]);
  });

  it('knows a running task by its stop control', () => {
    expect(STOP_LABELS).toContain(release.stop);
  });
});
