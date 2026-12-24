import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runFirstPartyLinux } from './linuxFirstPartyDriver.js';
import {
  LinuxUiError,
  PASTE_SETTLE_MS,
  type LinuxUi,
  type LinuxUiNode,
} from './linuxUi.js';

function node(
  id: string,
  name: string,
  role = 'button',
  extra: Partial<LinuxUiNode> = {}
): LinuxUiNode {
  return {
    id,
    name,
    role,
    visible: true,
    showing: true,
    enabled: true,
    selected: false,
    ...extra,
  };
}

/** The chip Claude shows for a paste it took as an attachment. */
const PASTED_TEXT = 'Pasted text, Pasted, 40 lines';

/** A stateful native UI seam, not a mock of the workflow's private predicates. */
class AccountUi implements LinuxUi {
  cowork = node('cowork', 'Cowork', 'radio button', { selected: true });
  chat = node('chat', 'Chat', 'radio button');
  entry = node('entry', 'Write your prompt to Claude', 'entry');
  model = node('model', 'Model: Opus 5.5 Medium');
  options = [
    node(
      'sonnet',
      'Sonnet 5.5 Most efficient for simpler tasks',
      'radio menu item'
    ),
    node(
      'opus',
      'Opus 5.5 For complex work and everyday tasks',
      'radio menu item'
    ),
  ];
  start = node('start', 'Start task');
  send = node('send', 'Send message');
  /**
   * Classic Cowork shows a Chat | Cowork switch and starts a task; unified
   * Claude has no switch and sends a message.
   */
  layout: 'classic' | 'unified' = 'classic';
  /** What `claude://claude.ai/new` shows; unset leaves the screen as it is. */
  opens?: 'unified' | 'classic chat';
  /** Navigation never changes the mode on screen. */
  stuck = false;
  menu = false;
  prompt = '';
  actions: string[] = [];
  extra: LinuxUiNode[] = [];
  scans = 0;
  keepDraft = false;
  /** The prompt Send or Start task took; Claude empties the composer. */
  sent?: string;
  /** Claude ignores the submit press, as it once did on a GCE VM. */
  ignoresSubmit = false;
  uncertain?: string;
  rendered?: (text: string) => string;
  afterPaste?: () => void;
  onSnapshot?: () => void;

  async snapshot(): Promise<readonly LinuxUiNode[]> {
    this.scans += 1;
    this.onSnapshot?.();
    const classic = this.layout === 'classic';
    return [
      ...(classic ? [this.cowork, this.chat] : []),
      this.entry,
      this.model,
      ...this.extra,
      ...(this.menu ? this.options : []),
      ...(this.prompt ? [classic ? this.start : this.send] : []),
    ].map((n) => ({ ...n }));
  }
  async readText(): Promise<string> {
    return this.rendered ? this.rendered(this.prompt) : this.prompt;
  }
  async openCowork(): Promise<void> {
    this.actions.push('open cowork');
    if (this.opens === 'unified') this.layout = 'unified';
    if (this.opens === 'classic chat') {
      this.layout = 'classic';
      this.cowork.selected = false;
      this.chat.selected = true;
    }
    if (!this.keepDraft) this.prompt = '';
  }
  async openClassicCowork(): Promise<void> {
    this.actions.push('open classic cowork');
    if (!this.stuck) {
      this.layout = 'classic';
      this.cowork.selected = true;
      this.chat.selected = false;
    }
    if (!this.keepDraft) this.prompt = '';
  }
  async openBlankManagedTask(): Promise<void> {
    throw new Error('the first-party driver never opens the managed route');
  }
  async openNewTask(): Promise<void> {
    throw new Error('the first-party driver never opens a new-task link');
  }
  async activate(target: LinuxUiNode): Promise<void> {
    this.actions.push(target.name);
    if (target.name === this.uncertain)
      throw new LinuxUiError('action_acknowledgement_uncertain');
    if (
      [this.start.id, this.send.id].includes(target.id) &&
      !this.ignoresSubmit
    ) {
      this.sent = this.prompt;
      this.prompt = '';
    }
    if (target.id === this.model.id) this.menu = true;
    if (this.options.some((option) => option.id === target.id)) {
      this.model.name = `Model: ${target.name.split(' ').slice(0, 2).join(' ')} Medium`;
      this.menu = false;
    }
  }
  async reveal(): Promise<void> {
    this.actions.push('reveal');
    this.start.showing = true;
    this.send.showing = true;
  }
  async paste(_entry: LinuxUiNode, text: string): Promise<void> {
    this.actions.push('paste');
    this.prompt += text;
    this.afterPaste?.();
  }
  async clear(): Promise<void> {
    this.actions.push('clear');
    this.prompt = '';
  }
  close(): void {
    /* The caller owns the transport. */
  }
}

async function run(
  operation: Parameters<typeof runFirstPartyLinux>[0],
  ui: LinuxUi,
  payload: Parameters<typeof runFirstPartyLinux>[1] = {},
  timeout = 60_000,
  maxActions = 8
) {
  const result = runFirstPartyLinux(operation, payload, ui, {
    deadlineAt: Date.now() + timeout,
    maxActions,
  });
  await vi.runAllTimersAsync();
  return result;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => {
  vi.useRealTimers();
});

async function submit(ui: AccountUi, prompt = 'query', maxActions = 8) {
  const result = runFirstPartyLinux(
    'submit',
    { prompt, targetModel: 'claude-sonnet-5-5' },
    ui,
    { deadlineAt: Date.now() + 60_000, maxActions }
  );
  await vi.runAllTimersAsync();
  return result;
}

describe('first-party Linux workflow', () => {
  it('opens an empty Cowork task, selects the exact decorated model, pastes unchanged and submits once', async () => {
    const ui = new AccountUi();
    const prompt = '  Find 中文 & "quoted" text\nunchanged  ';
    const receipt = await submit(ui, prompt);
    expect(receipt).toEqual({
      status: 'submitted',
      action_count: 5,
      duration_ms: 0,
    });
    expect(ui.actions).toEqual([
      'open cowork',
      'Model: Opus 5.5 Medium',
      'Sonnet 5.5 Most efficient for simpler tasks',
      'paste',
      'Start task',
    ]);
    expect(ui.sent).toBe(prompt);
  });

  it('probes the empty hosted surface without Start task or any native action', async () => {
    const ui = new AccountUi();
    expect(await run('probe', ui)).toEqual({
      status: 'ready',
      action_count: 0,
      duration_ms: 0,
    });
    expect(ui.scans).toBe(1);
    expect(ui.actions).toEqual([]);
  });

  it.each([
    'Model: Sonnet 5.5',
    'Model: Sonnet 5.5 Low',
    'Model: Sonnet 5.5 Medium',
    'Model: Sonnet 5.5 High',
    'Model: Sonnet 5.5 Max',
  ])(
    'accepts exact selected header %s without reopening the picker',
    async (header) => {
      const ui = new AccountUi();
      ui.model.name = header;
      expect(await submit(ui, 'query', 3)).toMatchObject({
        status: 'submitted',
        action_count: 3,
      });
      expect(ui.actions).toEqual(['open cowork', 'paste', 'Start task']);
    }
  );

  it.each([
    'chat',
    'both modes',
    'neither mode',
    'sidebar',
    'missing chat',
    'duplicate composer',
    'missing model',
    'bare model',
    'corrupt header',
    'duplicate model',
    'draft',
    'running',
  ])('probe rejects %s without acting', async (kind) => {
    const ui = new AccountUi();
    if (kind === 'chat') {
      ui.cowork.selected = false;
      ui.chat.selected = true;
    }
    if (kind === 'both modes') ui.chat.selected = true;
    if (kind === 'neither mode') ui.cowork.selected = false;
    if (kind === 'sidebar') ui.cowork.role = 'button';
    if (kind === 'missing chat') ui.chat.visible = false;
    if (kind === 'duplicate composer')
      ui.extra.push(node('extra', ui.entry.name, 'entry'));
    if (kind === 'missing model') ui.model.visible = false;
    if (kind === 'bare model') ui.model.name = 'Opus 5.5';
    if (kind === 'corrupt header')
      ui.model.name = 'Model: Opus 5.5 Medium unknown';
    if (kind === 'duplicate model') ui.extra.push(node('extra', ui.model.name));
    if (kind === 'draft') ui.prompt = 'existing draft';
    if (kind === 'running') ui.extra.push(node('stop', 'Stop response'));
    expect(await run('probe', ui)).toMatchObject({
      status: 'failed',
      action_count: 0,
    });
    expect(ui.actions).toEqual([]);
  });

  it.each(['chat', 'draft', 'attachment'])(
    'never pastes into %s after navigation fails to clear it',
    async (kind) => {
      const ui = new AccountUi();
      if (kind === 'chat') {
        ui.cowork.selected = false;
        ui.chat.selected = true;
        ui.stuck = true;
      } else if (kind === 'attachment') {
        ui.extra.push(node('chip', PASTED_TEXT, 'button'));
      } else {
        ui.prompt = 'existing draft';
        ui.keepDraft = true;
      }
      expect(await submit(ui)).toMatchObject({
        status: 'failed',
        error: 'first_party_cowork_not_ready',
        action_count: 2,
        duration_ms: 20_000,
      });
      // The classic screen is tried once; neither link is retried.
      expect(ui.actions).toEqual(['open cowork', 'open classic cowork']);
    }
  );

  it('submits unified Claude with Send message, never Start task', async () => {
    const ui = new AccountUi();
    ui.opens = 'unified';
    expect(await submit(ui)).toEqual({
      status: 'submitted',
      action_count: 5,
      duration_ms: 0,
    });
    expect(ui.actions).toEqual([
      'open cowork',
      'Model: Opus 5.5 Medium',
      'Sonnet 5.5 Most efficient for simpler tasks',
      'paste',
      'Send message',
    ]);
  });

  it('probes and resets to an empty unified composer', async () => {
    const ui = new AccountUi();
    ui.layout = 'unified';
    expect(await run('probe', ui)).toMatchObject({ status: 'ready' });
    ui.prompt = 'earlier draft';
    ui.opens = 'unified';
    expect(await run('reset', ui)).toMatchObject({
      status: 'ready',
      action_count: 1,
    });
    expect(ui.actions).toEqual(['open cowork']);
    expect(ui.prompt).toBe('');
  });

  it('never submits unified Claude through a Start task control', async () => {
    const ui = new AccountUi();
    ui.model.name = 'Model: Sonnet 5.5 Medium';
    ui.opens = 'unified';
    ui.send.name = 'Send';
    ui.extra.push(
      node('stray-start', 'Start task', 'button', { showing: false })
    );
    expect(await submit(ui, 'query', 3)).toMatchObject({
      status: 'failed',
      error: 'submission_control_missing',
    });
    expect(ui.actions).toEqual(['open cowork', 'paste']);
  });

  it('falls back to the classic Cowork screen once when claude.ai/new shows plain chat', async () => {
    const ui = new AccountUi();
    ui.model.name = 'Model: Sonnet 5.5 Medium';
    ui.opens = 'classic chat';
    expect(await submit(ui, 'query', 4)).toEqual({
      status: 'submitted',
      action_count: 4,
      duration_ms: 10_000,
    });
    expect(ui.actions).toEqual([
      'open cowork',
      'open classic cowork',
      'paste',
      'Start task',
    ]);
  });

  it('refuses to submit when the composer changes between unified and classic', async () => {
    const ui = new AccountUi();
    ui.model.name = 'Model: Sonnet 5.5 Medium';
    ui.opens = 'unified';
    ui.afterPaste = () => {
      ui.layout = 'classic';
    };
    expect(await submit(ui, 'query', 3)).toMatchObject({
      status: 'failed',
      error: 'composer_changed_before_submit',
    });
    expect(ui.actions).toEqual(['open cowork', 'paste']);
  });

  it('waits read-only for asynchronous Cowork navigation', async () => {
    const ui = new AccountUi();
    ui.cowork.selected = false;
    ui.chat.selected = true;
    setTimeout(() => {
      ui.cowork.selected = true;
      ui.chat.selected = false;
    }, 250);
    expect(await submit(ui)).toMatchObject({
      status: 'submitted',
      action_count: 5,
      duration_ms: 300,
    });
    expect(
      ui.actions.filter((action) => action === 'open cowork')
    ).toHaveLength(1);
  });

  it.each([
    '',
    ' ',
    'Sonnet or Opus',
    'claude-sonnet',
    'claude-sonnet-5-5-20261001',
    'claude-sonnet-latest',
    'claude-sonnet-5-5\n',
  ])('rejects target %j before navigation', async (targetModel) => {
    const ui = new AccountUi();
    expect(
      await run('submit', ui, { prompt: 'query', targetModel })
    ).toMatchObject({
      status: 'failed',
      error: 'invalid_target_model',
      action_count: 0,
    });
    expect(ui.actions).toEqual([]);
  });

  it.each([undefined, '', ' \n '])(
    'rejects empty prompt %j before navigation',
    async (prompt) => {
      const ui = new AccountUi();
      expect(await run('submit', ui, { prompt })).toMatchObject({
        status: 'failed',
        error: 'invalid_prompt',
        action_count: 0,
      });
      expect(ui.scans).toBe(0);
    }
  );

  it.each([
    ['Sonnet 5.50'],
    ['Sonnet 5.5.1'],
    ['Sonnet 5.5x'],
    ['Sonnet 5.5 A', 'Sonnet 5.5 B'],
    ['Opus 5.5 Sonnet 5.5 is recommended'],
    ['???'],
  ])(
    'never selects the wrong or ambiguous model from %j',
    async (...names: string[]) => {
      const ui = new AccountUi();
      ui.options = names.map((name, i) =>
        node(`option-${i}`, name, 'radio menu item')
      );
      expect(await submit(ui)).toMatchObject({
        status: 'failed',
        error: 'model_unavailable_or_ambiguous',
        action_count: 2,
      });
      expect(ui.actions).toEqual(['open cowork', 'Model: Opus 5.5 Medium']);
    }
  );

  it('caps a dropdown that never appears instead of consuming the full call deadline', async () => {
    const ui = new AccountUi();
    ui.options = [];
    expect(await submit(ui)).toMatchObject({
      status: 'failed',
      error: 'model_unavailable_or_ambiguous',
      action_count: 2,
      duration_ms: 10_000,
    });
    expect(ui.actions).toEqual(['open cowork', 'Model: Opus 5.5 Medium']);
  });

  it.each(['wrong header', 'picker remains open'])(
    'does not paste when model selection has %s',
    async (kind) => {
      const ui = new AccountUi();
      ui.onSnapshot = () => {
        if (ui.actions.includes(ui.options[0]!.name)) {
          if (kind === 'wrong header') ui.model.name = 'Model: Opus 5.5 Medium';
          else ui.menu = true;
        }
      };
      expect(await submit(ui)).toMatchObject({
        status: 'failed',
        error: 'model_selection_not_confirmed',
        action_count: 3,
        duration_ms: 10_000,
      });
      expect(ui.actions).not.toContain('paste');
    }
  );

  it.each(['model', 'mode'])(
    'rejects a changed %s after paste before submitting',
    async (kind) => {
      const ui = new AccountUi();
      ui.afterPaste = () => {
        if (kind === 'model') ui.model.name = 'Model: Opus 5.5 Medium';
        else {
          ui.cowork.selected = false;
          ui.chat.selected = true;
        }
      };
      expect(await submit(ui)).toMatchObject({
        status: 'failed',
        action_count: 4,
      });
      expect(ui.actions).not.toContain('Start task');
    }
  );

  it('checks the model even when no target was supplied', async () => {
    const ui = new AccountUi();
    ui.afterPaste = () => {
      ui.model.name = 'Model: Sonnet 5.5';
    };
    expect(await run('submit', ui, { prompt: 'query' })).toMatchObject({
      error: 'model_changed_before_submit',
      action_count: 2,
    });
    expect(ui.actions).not.toContain('Start task');
  });

  it('tolerates a long rendered prompt that omits its beginning and normalizes whitespace', async () => {
    const ui = new AccountUi();
    ui.rendered = (text) => text.slice(-500).replace(/\s+/g, '\n');
    const prompt =
      'long paragraph '.repeat(1000) +
      'unique tail 中文 https://example.com/a/b\n\n/Writing Style';
    expect(await submit(ui, prompt)).toMatchObject({ status: 'submitted' });
    expect(ui.sent).toBe(prompt);
  });

  it('pastes a long prompt a piece at a time, each once the last is in the composer', async () => {
    const ui = new AccountUi();
    const pastes: number[] = [];
    ui.afterPaste = () => pastes.push(Date.now());
    ui.rendered = (text) => (Date.now() - pastes.at(-1)! < 300 ? '' : text);
    const prompt = `${'a line of a long prompt\n'.repeat(40)}end`;
    expect(await submit(ui, prompt)).toMatchObject({
      status: 'submitted',
      action_count: 5,
    });
    expect(ui.sent).toBe(prompt);
    // 40 line breaks, at most 9 a paste; one action.
    expect(pastes).toHaveLength(5);
    expect(pastes.slice(1).every((at, i) => at - pastes[i]! >= 300)).toBe(true);
  });

  it("lets a piece the composer can't show settle before the next paste", async () => {
    const ui = new AccountUi();
    const pastes: number[] = [];
    ui.afterPaste = () => pastes.push(Date.now());
    // Rendering collapses whitespace, so a piece of it changes nothing shown.
    ui.rendered = (text) => text.replace(/\s+/g, ' ');
    // Nine bare line breaks are a piece of their own.
    const prompt = `start${'\n'.repeat(19)}end`;
    expect(await submit(ui, prompt)).toMatchObject({ status: 'submitted' });
    expect(pastes).toHaveLength(3);
    expect(pastes[1]! - pastes[0]!).toBeLessThan(PASTE_SETTLE_MS);
    expect(pastes[2]! - pastes[1]!).toBeGreaterThanOrEqual(PASTE_SETTLE_MS);
  });

  it('stops when Claude takes a paste as an attachment', async () => {
    const ui = new AccountUi();
    ui.afterPaste = () => {
      ui.prompt = '';
      ui.extra = [node('chip', PASTED_TEXT, 'button')];
    };
    expect(await submit(ui)).toMatchObject({
      status: 'failed',
      error: 'prompt_became_attachment',
    });
    expect(ui.actions.filter((action) => action === 'paste')).toHaveLength(1);
    expect(ui.actions).not.toContain('Start task');
  });

  it('waits for asynchronous rendered text without pasting again', async () => {
    const ui = new AccountUi();
    ui.rendered = (text) => (Date.now() < 350 ? '' : text);
    expect(await submit(ui)).toMatchObject({
      status: 'submitted',
      action_count: 5,
      duration_ms: 400,
    });
    expect(ui.actions.filter((action) => action === 'paste')).toHaveLength(1);
  });

  it('caps a paste whose rendered tail never arrives', async () => {
    const ui = new AccountUi();
    ui.rendered = (text) => (text ? 'wrong text' : '');
    expect(await submit(ui)).toMatchObject({
      status: 'failed',
      error: 'prompt_not_pasted',
      action_count: 4,
      duration_ms: 30_000,
    });
    expect(ui.actions).not.toContain('Start task');
  });

  it('rechecks the rendered prompt immediately before submitting', async () => {
    const ui = new AccountUi();
    let pastedScans = 0;
    ui.onSnapshot = () => {
      if (ui.actions.includes('paste') && ++pastedScans === 2)
        ui.prompt += ' unexpected';
    };
    expect(await submit(ui)).toMatchObject({
      status: 'failed',
      error: 'prompt_changed_before_submit',
      action_count: 4,
    });
    expect(ui.actions).not.toContain('Start task');
  });

  it('reveals a hidden Start task once, then submits once', async () => {
    const ui = new AccountUi();
    ui.start.showing = false;
    expect(await submit(ui)).toMatchObject({
      status: 'submitted',
      action_count: 6,
      duration_ms: 100,
    });
    expect(ui.actions.slice(-2)).toEqual(['reveal', 'Start task']);
  });

  it('never retries reveal when Start task stays hidden', async () => {
    const ui = new AccountUi();
    ui.onSnapshot = () => {
      ui.start.showing = false;
    };
    expect(await submit(ui)).toMatchObject({
      status: 'failed',
      error: 'submission_control_missing',
      action_count: 5,
      duration_ms: 10_000,
    });
    expect(ui.actions.filter((action) => action === 'reveal')).toHaveLength(1);
    expect(ui.actions).not.toContain('Start task');
  });

  it.each(['disabled', 'invisible'])(
    'never activates a %s Start task',
    async (kind) => {
      const ui = new AccountUi();
      if (kind === 'disabled') ui.start.enabled = false;
      else ui.start.visible = false;
      expect(await submit(ui)).toMatchObject({
        status: 'failed',
        error: 'submission_control_missing',
        action_count: 4,
      });
      expect(ui.actions).not.toContain('Start task');
    }
  );

  it.each([true, false])(
    'refuses duplicate Start task even when the duplicate showing state is %s',
    async (showing) => {
      const ui = new AccountUi();
      ui.extra.push(
        node('duplicate-start', 'Start task', 'button', { showing })
      );
      expect(await submit(ui)).toMatchObject({
        status: 'failed',
        error: 'submission_control_ambiguous',
        action_count: 4,
      });
      expect(ui.actions).not.toContain('Start task');
    }
  );

  it.each([
    'Model: Opus 5.5 Medium',
    'Sonnet 5.5 Most efficient for simpler tasks',
    'Start task',
  ])('never retries uncertain activation of %s', async (uncertain) => {
    const ui = new AccountUi();
    ui.uncertain = uncertain;
    const receipt = await submit(ui);
    expect(receipt).toMatchObject({
      status: 'failed',
      error: 'action_acknowledgement_uncertain',
      action_count: ui.actions.length,
    });
    expect(ui.actions.filter((action) => action === uncertain)).toHaveLength(1);
    expect(ui.actions.at(-1)).toBe(uncertain);
  });

  it.each([1, 2, 3, 4])(
    'enforces the action budget %i before the next native action',
    async (maxActions) => {
      const ui = new AccountUi();
      expect(await submit(ui, 'query', maxActions)).toMatchObject({
        status: 'failed',
        error: 'action_budget_exhausted',
        action_count: maxActions,
      });
      expect(ui.actions).toHaveLength(maxActions);
      expect(ui.actions).not.toContain('Start task');
    }
  );

  it.each([0, -1, 65, 1.5, NaN])(
    'rejects invalid maxActions %s before any UI call',
    async (maxActions) => {
      const ui = new AccountUi();
      expect(
        await run('submit', ui, { prompt: 'query' }, 1000, maxActions)
      ).toMatchObject({
        status: 'failed',
        error: 'invalid_budget',
        action_count: 0,
      });
      expect(ui.scans).toBe(0);
    }
  );

  it('enforces the call deadline before any native action', async () => {
    const ui = new AccountUi();
    expect(await run('submit', ui, { prompt: 'query' }, 0)).toEqual({
      status: 'failed',
      error: 'deadline_exceeded',
      action_count: 0,
      duration_ms: 0,
    });
    expect(ui.actions).toEqual([]);
  });

  it('limits readiness polling to a shorter call deadline', async () => {
    const ui = new AccountUi();
    ui.chat.selected = true;
    expect(await run('submit', ui, { prompt: 'query' }, 250)).toEqual({
      status: 'failed',
      error: 'deadline_exceeded',
      action_count: 1,
      duration_ms: 250,
    });
    expect(ui.actions).toEqual(['open cowork']);
    expect(ui.scans).toBe(3);
  });

  it('bounds a hung snapshot by the read-only stage, not just a long call deadline', async () => {
    class StalledUi extends AccountUi {
      override async snapshot(): Promise<readonly LinuxUiNode[]> {
        return new Promise(() => {});
      }
    }
    const ui = new StalledUi();
    expect(await submit(ui)).toEqual({
      status: 'failed',
      error: 'first_party_cowork_not_ready',
      action_count: 2,
      duration_ms: 20_000,
    });
    expect(ui.actions).toEqual(['open cowork', 'open classic cowork']);
  });

  it('bounds a hung native submission and still counts the one uncertain attempt', async () => {
    class StalledUi extends AccountUi {
      override async activate(target: LinuxUiNode): Promise<void> {
        await super.activate(target);
        if (target.name === 'Start task') await new Promise(() => {});
      }
    }
    const ui = new StalledUi();
    expect(await run('submit', ui, { prompt: 'query' }, 250)).toEqual({
      status: 'failed',
      error: 'deadline_exceeded',
      action_count: 3,
      duration_ms: 250,
    });
    expect(ui.actions).toEqual(['open cowork', 'paste', 'Start task']);
  });

  it.each(['classic', 'unified'] as const)(
    'clears its own prompt and fails when %s Claude never takes the submit press',
    async (layout) => {
      const ui = new AccountUi();
      ui.layout = layout;
      ui.ignoresSubmit = true;
      const submitControl =
        layout === 'classic' ? 'Start task' : 'Send message';
      expect(await submit(ui)).toEqual({
        status: 'failed',
        error: 'submission_not_taken',
        action_count: 6,
        duration_ms: 20_000,
      });
      expect(ui.actions.slice(-2)).toEqual([submitControl, 'clear']);
      expect(ui.actions.filter((action) => action === submitControl)).toEqual([
        submitControl,
      ]);
      expect(ui.prompt).toBe('');
    }
  );

  it('waits out the attachment fetch of a pasted link before its one press', async () => {
    // Claude starts fetching a pasted Google Drive link about a second after
    // the paste and drops a press while "Loading attachment" shows.
    class FetchingUi extends AccountUi {
      pressedAt?: number;
      override async activate(target: LinuxUiNode): Promise<void> {
        if (target.name === 'Start task') {
          this.pressedAt = Date.now();
          this.ignoresSubmit = this.extra.length > 0;
        }
        await super.activate(target);
      }
    }
    const ui = new FetchingUi();
    let pasted: number | undefined;
    ui.afterPaste = () => {
      pasted = Date.now();
    };
    ui.onSnapshot = () => {
      const since = pasted === undefined ? -1 : Date.now() - pasted;
      ui.extra =
        since >= 1_200 && since < 1_800
          ? [node('loading', 'Loading attachment', 'static')]
          : [];
    };
    const prompt = 'Read https://docs.google.com/document/d/x/edit';
    expect(await submit(ui, prompt)).toMatchObject({
      status: 'submitted',
      action_count: 5,
    });
    expect(ui.sent).toBe(prompt);
    expect(ui.actions.filter((action) => action === 'Start task')).toEqual([
      'Start task',
    ]);
    expect(ui.pressedAt).toBeGreaterThanOrEqual(1_700 + 3_000);
  });

  it('clears its own prompt and never presses when a link attachment never loads', async () => {
    const ui = new AccountUi();
    ui.afterPaste = () => {
      ui.extra = [node('loading', 'Loading attachment', 'static')];
    };
    expect(
      await run(
        'submit',
        ui,
        { prompt: 'See https://drive.google.com/x' },
        300_000
      )
    ).toEqual({
      status: 'failed',
      error: 'attachment_not_loaded',
      action_count: 3,
      duration_ms: 60_000,
    });
    expect(ui.actions).toEqual(['open cowork', 'paste', 'clear']);
    expect(ui.prompt).toBe('');
  });

  it.each(['snapshot', 'readText', 'clear'] as const)(
    'still fails attachment_not_loaded when its cleanup %s fails',
    async (failing) => {
      // Cleanup runs after the attachment wait gives up; a failed scan, read
      // or clear there must not replace the case's real failure.
      let pastedAt = Infinity;
      const late = () => Date.now() - pastedAt >= 60_000;
      class FailingUi extends AccountUi {
        override async snapshot(): Promise<readonly LinuxUiNode[]> {
          if (failing === 'snapshot' && late()) throw new Error('scan failed');
          return super.snapshot();
        }
        override async readText(): Promise<string> {
          if (failing === 'readText' && late()) throw new Error('read failed');
          return super.readText();
        }
        override async clear(): Promise<void> {
          if (failing === 'clear') {
            this.actions.push('clear');
            throw new Error('clear failed');
          }
          await super.clear();
        }
      }
      const ui = new FailingUi();
      ui.afterPaste = () => {
        pastedAt = Date.now();
        ui.extra = [node('loading', 'Loading attachment', 'static')];
      };
      expect(
        await run(
          'submit',
          ui,
          { prompt: 'See https://drive.google.com/x' },
          300_000
        )
      ).toMatchObject({ status: 'failed', error: 'attachment_not_loaded' });
      expect(ui.actions.includes('clear')).toBe(failing === 'clear');
      expect(ui.actions).not.toContain('Start task');
    }
  );

  it('fails on the deadline, not the attachment, when the call ends during the wait', async () => {
    const ui = new AccountUi();
    ui.afterPaste = () => {
      ui.extra = [node('loading', 'Loading attachment', 'static')];
    };
    expect(
      await run(
        'submit',
        ui,
        { prompt: 'See https://drive.google.com/x' },
        20_000
      )
    ).toMatchObject({ status: 'failed', error: 'deadline_exceeded' });
    expect(ui.actions).not.toContain('clear');
    expect(ui.actions).not.toContain('Start task');
  });

  it('presses at once for a prompt without a link', async () => {
    const ui = new AccountUi();
    ui.extra = [node('loading', 'Loading attachment', 'static')];
    expect(await run('submit', ui, { prompt: 'no link here' })).toEqual({
      status: 'submitted',
      action_count: 3,
      duration_ms: 0,
    });
  });

  it('leaves an unchanged composer to session binding when Claude starts the task', async () => {
    const ui = new AccountUi();
    ui.ignoresSubmit = true;
    ui.afterPaste = () => {
      ui.onSnapshot = () => {
        if (ui.actions.includes('Start task'))
          ui.extra = [node('stop', 'Stop task')];
      };
    };
    expect(await submit(ui)).toMatchObject({
      status: 'submitted',
      action_count: 5,
    });
    expect(ui.actions).not.toContain('clear');
  });

  it('leaves a lost press to session binding when a scan after it fails', async () => {
    class FailingScanUi extends AccountUi {
      override async snapshot(): Promise<readonly LinuxUiNode[]> {
        if (this.actions.includes('Start task'))
          throw new LinuxUiError('accessibility_scan_timeout');
        return super.snapshot();
      }
    }
    const ui = new FailingScanUi();
    ui.ignoresSubmit = true;
    expect(await submit(ui)).toMatchObject({ status: 'submitted' });
    expect(ui.actions).not.toContain('clear');
  });

  it('leaves a lost press to session binding when the deadline is too close to tell', async () => {
    const ui = new AccountUi();
    ui.ignoresSubmit = true;
    expect(await run('submit', ui, { prompt: 'query' }, 10_000)).toMatchObject({
      status: 'submitted',
    });
    expect(ui.actions).not.toContain('clear');
  });

  it('resets by opening one empty task without submitting', async () => {
    const ui = new AccountUi();
    ui.prompt = 'earlier draft';
    expect(await run('reset', ui)).toMatchObject({
      status: 'ready',
      action_count: 1,
    });
    expect(ui.actions).toEqual(['open cowork']);
  });

  it.each(['Stop response', 'Stop task'])(
    'never resets away from a running task with %s',
    async (stop) => {
      const ui = new AccountUi();
      ui.extra.push(node('stop', stop));
      expect(await run('reset', ui)).toMatchObject({
        status: 'failed',
        error: 'first_party_task_running',
        action_count: 0,
      });
      expect(ui.actions).toEqual([]);
    }
  );
});

describe('account approval policy', () => {
  it.each([undefined, false])(
    'never approves writes under policy %s',
    async (approveWrites) => {
      const ui = new AccountUi();
      ui.extra = [node('once', 'Allow once'), node('always', 'Always allow')];
      expect(await run('hitl', ui, { approveWrites })).toMatchObject({
        status: 'failed',
        error: 'approval_requires_explicit_write_policy',
        action_count: 0,
      });
      expect(ui.actions).toEqual([]);
      expect(ui.scans).toBe(1);
    }
  );

  it('allows only the one-time action with an explicit write policy', async () => {
    const ui = new AccountUi();
    ui.extra = [node('once', 'Allow once'), node('always', 'Always allow')];
    expect(await run('hitl', ui, { approveWrites: true })).toMatchObject({
      status: 'hitl_checked',
      action_count: 1,
    });
    expect(ui.actions).toEqual(['Allow once']);
    expect(ui.scans).toBe(1);
  });

  it.each([
    'Allow',
    'Always allow',
    'Allow always',
    'Full access',
    'Allow full access',
  ])('never grants persistent permission through %s', async (name) => {
    const ui = new AccountUi();
    ui.extra = [node('approval', name)];
    expect(await run('hitl', ui, { approveWrites: true })).toMatchObject({
      status: 'failed',
      error: 'account_approval_scope_unsupported',
      action_count: 0,
    });
    expect(ui.actions).toEqual([]);
  });

  it.each(['Create', 'Update', 'Schedule', 'Run', 'Delete'])(
    'refuses unclassified account write card %s even when writes are enabled',
    async (name) => {
      const ui = new AccountUi();
      ui.extra = [node('write', name), node('cancel', 'Cancel')];
      expect(await run('hitl', ui, { approveWrites: true })).toMatchObject({
        status: 'failed',
        error: 'account_approval_scope_unsupported',
        action_count: 0,
      });
      expect(ui.actions).toEqual([]);
    }
  );

  it('fails closed on duplicate one-time controls', async () => {
    const ui = new AccountUi();
    ui.extra = [node('a', 'Allow once'), node('b', 'Allow once')];
    expect(await run('hitl', ui, { approveWrites: true })).toMatchObject({
      status: 'failed',
      error: 'approval_control_ambiguous',
      action_count: 0,
    });
    expect(ui.actions).toEqual([]);
  });

  it.each([false, true])(
    'denies a folder request under write policy %s',
    async (approveWrites) => {
      const ui = new AccountUi();
      ui.extra = [node('folder', 'Choose folder'), node('deny', 'Deny')];
      expect(await run('hitl', ui, { approveWrites })).toMatchObject({
        status: 'hitl_checked',
        denied: 'folder_request',
        action_count: 1,
      });
      expect(ui.actions).toEqual(['Deny']);
    }
  );

  it.each(['duplicate deny', 'duplicate folder', 'missing deny'])(
    'fails closed for folder request with %s',
    async (kind) => {
      const ui = new AccountUi();
      ui.extra = [node('folder', 'Choose folder')];
      if (kind !== 'missing deny') ui.extra.push(node('deny', 'Deny'));
      if (kind === 'duplicate deny') ui.extra.push(node('deny2', 'Deny'));
      if (kind === 'duplicate folder')
        ui.extra.push(node('folder2', 'Choose folder'));
      expect(await run('hitl', ui, { approveWrites: true })).toMatchObject({
        status: 'failed',
        error: 'folder_request_ambiguous',
        action_count: 0,
      });
      expect(ui.actions).toEqual([]);
    }
  );

  it('does not continue onboarding, select a folder or activate unrelated page buttons', async () => {
    const ui = new AccountUi();
    ui.extra = ['Deny', 'Continue', 'Get started', 'Create'].map((name) =>
      node(name, name)
    );
    expect(await run('hitl', ui, { approveWrites: true })).toMatchObject({
      status: 'hitl_checked',
      action_count: 0,
    });
    expect(ui.actions).toEqual([]);
  });
});

function approvalUi(buttons: readonly string[]): AccountUi {
  const ui = new AccountUi();
  ui.extra = [
    node('app', 'Claude', 'application'),
    node('card', 'Permission request: Add Repo', 'panel', { parentId: 'app' }),
    ...buttons.map((name, index) =>
      node(`button-${index}`, name, 'button', { parentId: 'card' })
    ),
  ];
  return ui;
}

describe('account approval decline', () => {
  it('presses only Decline on the one approval card', async () => {
    const ui = approvalUi(['Decline', 'Always allow', 'Allow once']);
    expect(await run('decline', ui)).toMatchObject({
      status: 'hitl_checked',
      denied: 'approval',
      action_count: 1,
    });
    expect(ui.actions).toEqual(['Decline']);
  });

  it.each([
    ['no card', []],
    ['a Decline without Allow once', ['Decline']],
    ['an Allow once without Decline', ['Always allow', 'Allow once']],
    ['two cards', ['Decline', 'Allow once', 'Decline', 'Allow once']],
  ])('acts on nothing with %s', async (_name, buttons) => {
    const ui = approvalUi(buttons);
    const receipt = await run('decline', ui);
    expect(receipt).toMatchObject({ status: 'hitl_checked', action_count: 0 });
    expect(receipt).not.toHaveProperty('denied');
    expect(ui.actions).toEqual([]);
  });
});

function questionUi(selected = false): AccountUi {
  const ui = new AccountUi();
  ui.extra = [
    node('app', 'Claude', 'application'),
    node('question', 'Choose a format', 'section', { parentId: 'app' }),
    node('table', 'Table Rows and columns', 'radio button', {
      parentId: 'question',
      selected,
    }),
    node('chart', 'Table with chart Adds a chart', 'radio button', {
      parentId: 'question',
    }),
    node('advance', 'Submit answers', 'button', { parentId: 'question' }),
    node('other', 'Next', 'button', { parentId: 'app' }),
  ];
  return ui;
}
const formatQuestion = [{ labels: ['Table', 'Table with chart'] }];

describe('account question safety', () => {
  it('matches the first option description without stealing a longer option label', async () => {
    const ui = questionUi();
    expect(
      await run('answer', ui, { questions: formatQuestion })
    ).toMatchObject({
      status: 'hitl_checked',
      answered: 'option',
      action_count: 1,
    });
    expect(ui.actions).toEqual(['Table Rows and columns']);
    expect(ui.scans).toBe(1);
  });

  it('picks a longer label when it is the first option', async () => {
    const ui = questionUi();
    expect(
      await run('answer', ui, {
        questions: [{ labels: ['Table with chart', 'Table'] }],
      })
    ).toMatchObject({ answered: 'option' });
    expect(ui.actions).toEqual(['Table with chart Adds a chart']);
  });

  it('advances only within the selected option question, not an unrelated Next button', async () => {
    const ui = questionUi(true);
    expect(
      await run('answer', ui, { questions: formatQuestion })
    ).toMatchObject({ answered: 'advance', action_count: 1 });
    expect(ui.actions).toEqual(['Submit answers']);
    expect(ui.scans).toBe(1);
  });

  it.each([
    'missing sibling',
    'missing parent',
    'cycle',
    'outside advance',
    'duplicate advance',
  ])('does not act on question metadata with %s', async (kind) => {
    const ui = questionUi(true);
    if (kind === 'missing sibling')
      ui.extra = ui.extra.filter((item) => item.id !== 'chart');
    if (kind === 'missing parent')
      ui.extra = ui.extra.filter((item) => item.id !== 'question');
    if (kind === 'cycle') {
      ui.extra.find((item) => item.id === 'table')!.parentId = 'cycle';
      ui.extra.push(node('cycle', '', 'section', { parentId: 'cycle' }));
    }
    if (kind === 'outside advance')
      ui.extra = ui.extra.filter((item) => item.id !== 'advance');
    if (kind === 'duplicate advance')
      ui.extra.push(
        node('advance2', 'Next', 'button', { parentId: 'question' })
      );
    expect(
      await run('answer', ui, { questions: formatQuestion })
    ).toMatchObject({ status: 'hitl_checked', action_count: 0 });
    expect(ui.actions).toEqual([]);
  });

  it('does not choose a lone exact button outside a question when parent metadata exists', async () => {
    const ui = questionUi();
    ui.extra = ui.extra.filter((item) => !['table', 'chart'].includes(item.id));
    ui.extra.push(node('stray', 'Table', 'button', { parentId: 'app' }));
    expect(
      await run('answer', ui, { questions: formatQuestion })
    ).toMatchObject({ action_count: 0 });
    expect(ui.actions).toEqual([]);
  });

  it('finds an advance sibling of a nested option group within the question', async () => {
    const ui = questionUi(true);
    ui.extra.push(node('group', '', 'panel', { parentId: 'question' }));
    for (const option of ui.extra.filter((item) =>
      ['table', 'chart'].includes(item.id)
    ))
      option.parentId = 'group';
    expect(
      await run('answer', ui, { questions: formatQuestion })
    ).toMatchObject({ answered: 'advance', action_count: 1 });
    expect(ui.actions).toEqual(['Submit answers']);
  });

  it.each([
    'Allow',
    'Always allow',
    'Allow always',
    'Full access',
    'Allow full access',
    'Allow once',
    'Create',
    'Update',
    'Schedule',
    'Run',
    'Delete',
    'Start task',
    'Send message',
    'Always allow for this account',
    'Connect',
    'Approve',
    'Accept',
    'Deny',
    'Cancel',
    'Stop task',
  ])(
    'does not turn question label %s into an approval or submission',
    async (name) => {
      const ui = new AccountUi();
      ui.extra = [node('unsafe', name)];
      expect(
        await run('answer', ui, {
          approveWrites: true,
          questions: [{ labels: [name] }],
        })
      ).toMatchObject({
        status: 'failed',
        error: 'account_question_action_conflict',
        action_count: 0,
      });
      expect(ui.actions).toEqual([]);
    }
  );

  it('blocks an unrelated approval card before answering an otherwise safe question', async () => {
    const ui = questionUi();
    ui.extra.push(node('approval', 'Allow once'));
    expect(
      await run('answer', ui, { questions: formatQuestion })
    ).toMatchObject({
      error: 'account_question_action_conflict',
      action_count: 0,
    });
    expect(ui.actions).toEqual([]);
  });

  it('does not bypass the policy through a radio option', async () => {
    const ui = new AccountUi();
    ui.extra = [node('approval', 'Always allow', 'radio button')];
    expect(
      await run('answer', ui, { questions: [{ labels: ['Always allow'] }] })
    ).toMatchObject({
      error: 'account_question_action_conflict',
      action_count: 0,
    });
    expect(ui.actions).toEqual([]);
  });

  it.each(['Brief 1', 'Q3 2025', 'Version 1'])(
    'matches shortcut or literal numeric label %s',
    async (name) => {
      const ui = new AccountUi();
      ui.extra = [node('option', name, 'radio button')];
      const first = name === 'Brief 1' ? 'Brief' : name;
      expect(
        await run('answer', ui, { questions: [{ labels: [first, 'Other'] }] })
      ).toMatchObject({ answered: 'option', action_count: 1 });
      expect(ui.actions).toEqual([name]);
    }
  );

  it('retains exact non-approval option labels that resemble form controls', async () => {
    const ui = new AccountUi();
    ui.extra = [node('option', 'Continue with defaults')];
    expect(
      await run('answer', ui, {
        questions: [{ labels: ['Continue with defaults', 'Ask me later'] }],
      })
    ).toMatchObject({ answered: 'option' });
    expect(ui.actions).toEqual(['Continue with defaults']);
  });

  it("answers beside the composer's own Send message and Stop controls", async () => {
    const ui = questionUi();
    ui.extra.push(
      node('send', 'Send message', 'button', { parentId: 'app' }),
      node('stop', 'Stop response', 'button', { parentId: 'app' })
    );
    expect(
      await run('answer', ui, { questions: formatQuestion })
    ).toMatchObject({ answered: 'option', action_count: 1 });
    expect(ui.actions).toEqual(['Table Rows and columns']);
  });

  it("answers beside the app's update notice and sidebar task titles", async () => {
    const ui = questionUi();
    ui.extra.push(
      node('bar', 'Sidebar', 'landmark', { parentId: 'app' }),
      // A past task's title and the update notice, as Cowork shows them.
      node('past', 'Update the Q3 roadmap', 'button', { parentId: 'bar' }),
      node('more', 'More options for Update the Q3 roadmap', 'button', {
        parentId: 'bar',
      }),
      node('update', 'Update available v5.11492.5', 'button', {
        parentId: 'app',
      }),
      node('stop', 'Stop response', 'button', { parentId: 'app' })
    );
    expect(
      await run('answer', ui, { questions: formatQuestion })
    ).toMatchObject({ answered: 'option', action_count: 1 });
    expect(ui.actions).toEqual(['Table Rows and columns']);
  });

  it('still refuses beside a write card outside the sidebar', async () => {
    const ui = questionUi();
    ui.extra.push(
      node('bar', 'Sidebar', 'landmark', { parentId: 'app' }),
      node('write', 'Update', 'button', { parentId: 'app' })
    );
    expect(
      await run('answer', ui, { questions: formatQuestion })
    ).toMatchObject({
      status: 'failed',
      error: 'account_question_action_conflict',
    });
    expect(ui.actions).toEqual([]);
  });

  it('matches an option whose shortcut digit comes before its label', async () => {
    const ui = new AccountUi();
    ui.extra = [
      node('send', 'Send message'),
      node('q', 'Question', 'section'),
      node(
        'one',
        '1 Current state (Recommended) Lead with where things stand',
        'button',
        { parentId: 'q' }
      ),
      node('two', '2 Write it as of mid-July Follow the framing', 'button', {
        parentId: 'q',
      }),
      node('skip', 'Skip', 'button', { parentId: 'q' }),
    ];
    expect(
      await run('answer', ui, {
        questions: [
          {
            labels: ['Current state (Recommended)', 'Write it as of mid-July'],
          },
        ],
      })
    ).toMatchObject({ answered: 'option', action_count: 1 });
    expect(ui.actions).toEqual([
      '1 Current state (Recommended) Lead with where things stand',
    ]);
  });

  it('finds the page of a multi-question form without a page marker', async () => {
    const ui = new AccountUi();
    ui.extra = [
      node('send', 'Send message'),
      node('prev', 'Previous question'),
      node('next', 'Next question'),
      node('links', "1 I'll send links Pause until they arrive"),
      node('go', '2 Go without them Build from what exists'),
    ];
    expect(
      await run('answer', ui, {
        questions: [
          { labels: ['Current state', 'Mid-July'] },
          { labels: ["I'll send links", 'Go without them'] },
        ],
      })
    ).toMatchObject({ answered: 'option', action_count: 1 });
    expect(ui.actions).toEqual(["1 I'll send links Pause until they arrive"]);
  });

  it('uses the displayed page number for multi-question forms', async () => {
    const ui = new AccountUi();
    ui.extra = [
      node('page', '2 of 3', 'static'),
      node('a', 'A', 'radio button'),
      node('weekly', 'Weekly', 'radio button'),
      node('monthly', 'Monthly', 'radio button'),
    ];
    expect(
      await run('answer', ui, {
        questions: [
          { labels: ['A', 'B'] },
          { labels: ['Weekly', 'Monthly'] },
          { labels: ['X', 'Y'] },
        ],
      })
    ).toMatchObject({ answered: 'option', action_count: 1 });
    expect(ui.actions).toEqual(['Weekly']);
  });

  it.each([
    'none',
    'wrong total',
    'out of range',
    'conflicting markers',
    'duplicate option',
  ])('acts on nothing with %s in a multi-question form', async (kind) => {
    const ui = new AccountUi();
    ui.extra = [node('a', 'A', 'radio button'), node('b', 'B', 'radio button')];
    if (kind === 'wrong total') ui.extra.push(node('page', '1 of 3', 'static'));
    if (kind === 'out of range')
      ui.extra.push(node('page', '3 of 2', 'static'));
    if (kind === 'conflicting markers')
      ui.extra.push(
        node('page1', '1 of 2', 'static'),
        node('page2', '2 of 2', 'static')
      );
    if (kind === 'duplicate option')
      ui.extra.push(
        node('page', '1 of 2', 'static'),
        node('dup', 'A', 'button')
      );
    expect(
      await run('answer', ui, {
        questions: [{ labels: ['A'] }, { labels: ['B'] }],
      })
    ).toMatchObject({ status: 'hitl_checked', action_count: 0 });
    expect(ui.actions).toEqual([]);
  });

  it.each([undefined, [], [{ labels: [] }], [{ labels: [' '] }]])(
    'acts on nothing for questions %j when no card shows',
    async (questions) => {
      const ui = new AccountUi();
      expect(await run('answer', ui, { questions })).toMatchObject({
        status: 'hitl_checked',
        action_count: 0,
      });
      expect(ui.actions).toEqual([]);
    }
  );
});

describe('the open question card', () => {
  /** The card as Claude 18.35363 shows it: heading, question, options, then the composer. */
  function cardUi(...options: LinuxUiNode[]): AccountUi {
    const ui = new AccountUi();
    ui.extra = [
      node('asking', 'Asking a question'),
      node('heading', 'Claude asked you a question', 'heading'),
      node('text', 'How should I scale this?', 'panel'),
      ...options,
      node('else', 'Something else'),
    ];
    return ui;
  }
  const first = node(
    'a',
    'Parallel subagents (Recommended) Split the 6 months into monthly windows',
    'toggle button'
  );

  it('gives the first option, whatever it says and whatever labels were asked', async () => {
    const ui = cardUi(
      first,
      node('b', 'Search-narrowed pass Use Slack search', 'toggle button')
    );
    expect(
      await run('answer', ui, { questions: [{ labels: ['Something else'] }] })
    ).toMatchObject({ answered: 'option', action_count: 1 });
    expect(ui.actions).toEqual([first.name]);
  });

  it('answers with no labels at all', async () => {
    const ui = cardUi(first);
    expect(await run('answer', ui, { questions: [] })).toMatchObject({
      answered: 'option',
    });
    expect(ui.actions).toEqual([first.name]);
  });

  it('gives an option named like an approval, since it is only an answer', async () => {
    const ui = cardUi(node('a', 'Always allow', 'toggle button'));
    ui.extra.push(node('approval', 'Allow once'));
    expect(await run('answer', ui)).toMatchObject({ answered: 'option' });
    expect(ui.actions).toEqual(['Always allow']);
  });

  it('scrolls an off-screen first option into view before it is pressed', async () => {
    const ui = cardUi({ ...first, showing: false });
    expect(await run('answer', ui)).toMatchObject({
      status: 'hitl_checked',
      action_count: 1,
    });
    expect(ui.actions).toEqual(['reveal']);
  });

  it('skips the card navigation to its first option', async () => {
    const ui = cardUi(
      node('prev', 'Previous question'),
      node('page', '1 of 2', 'static'),
      node('next', 'Next question'),
      first
    );
    expect(await run('answer', ui)).toMatchObject({ answered: 'option' });
    expect(ui.actions).toEqual([first.name]);
  });

  it('submits a checked first option with the card’s one Submit', async () => {
    const ui = cardUi({ ...first, selected: true }, node('submit', 'Submit'));
    expect(await run('answer', ui)).toMatchObject({ answered: 'advance' });
    expect(ui.actions).toEqual(['Submit']);
  });

  it('answers a card of several questions under its own heading, off screen too', async () => {
    // As Claude Desktop 19 showed it on 2026-12-16, below tall tool results.
    const ui = new AccountUi();
    ui.extra = [
      node('asking', 'Asking a question'),
      node('heading', 'Claude asked you 2 questions', 'heading'),
      node(
        'text',
        'Which set should I analyze? Choose one of 3 options. Question 1 of 2',
        'panel'
      ),
      { ...first, showing: false },
      node('b', 'Search-narrowed pass', 'toggle button'),
      node('else', 'Something else', 'entry'),
      node('skip', 'Skip'),
    ];
    expect(
      await run('answer', ui, { questions: [{ labels: ['Other'] }] })
    ).toMatchObject({ status: 'hitl_checked', action_count: 1 });
    expect(ui.actions).toEqual(['reveal']);
    ui.extra[3] = first;
    expect(await run('answer', ui)).toMatchObject({ answered: 'option' });
    expect(ui.actions).toEqual(['reveal', first.name]);
  });

  it('skips a free-text question, which has no option', async () => {
    const ui = new AccountUi();
    ui.extra = [
      node('heading', 'Claude asked you 2 questions', 'heading'),
      node('text', 'Which GitHub repo is the docs repository?', 'panel'),
      node('answer', 'owner/repo, e.g. gleanwork/docs', 'entry'),
      node('skip', 'Skip'),
    ];
    expect(await run('answer', ui)).toMatchObject({
      answered: 'skip',
      action_count: 1,
    });
    expect(ui.actions).toEqual(['Skip']);
  });

  it('acts on nothing while the card shows no option yet', async () => {
    const ui = cardUi();
    expect(await run('answer', ui)).toMatchObject({
      status: 'hitl_checked',
      action_count: 0,
    });
  });

  it('releases a question with no Skip by its first option before Stop', async () => {
    class HeldUi extends AccountUi {
      held = true;
      running = true;
      render() {
        this.extra = this.held
          ? [node('heading', 'Claude asked you a question', 'heading'), first]
          : this.running
            ? [node('stop', 'Stop response')]
            : [];
      }
      override async activate(target: LinuxUiNode): Promise<void> {
        await super.activate(target);
        if (target.id === first.id) this.held = false;
        if (target.name === 'Stop response') this.running = false;
        this.render();
      }
    }
    const ui = new HeldUi();
    ui.render();
    expect(await run('stop', ui)).toMatchObject({
      status: 'ready',
      action_count: 2,
    });
    expect(ui.actions).toEqual([first.name, 'Stop response']);
  });

  it("never takes a question it can't answer yet for a stopped task", async () => {
    const ui = new AccountUi();
    // Stop hides while the question shows; its first option isn't enabled.
    ui.extra = [
      node('heading', 'Claude asked you a question', 'heading'),
      { ...first, enabled: false },
    ];
    expect(await run('stop', ui)).toMatchObject({
      status: 'failed',
      error: 'task_not_stopped',
      action_count: 0,
    });
  });
});

describe('stopping a task held by a question', () => {
  /** Skip moves through the question's pages; Stop shows once they are gone. */
  class QuestionTaskUi extends AccountUi {
    pages: number;
    stopTakes: boolean;
    constructor(pages: number, stopTakes = true) {
      super();
      this.pages = pages;
      this.stopTakes = stopTakes;
      this.render();
    }
    running = true;
    render() {
      this.extra = this.pages
        ? [node(`skip${this.pages}`, 'Skip'), node('send', 'Send message')]
        : this.running
          ? [node('stop', 'Stop response')]
          : [];
    }
    override async activate(target: LinuxUiNode): Promise<void> {
      await super.activate(target);
      if (target.name === 'Skip') this.pages -= 1;
      if (target.name === 'Stop response' && this.stopTakes)
        this.running = false;
      this.render();
    }
  }

  it('skips each question page before pressing Stop', async () => {
    const ui = new QuestionTaskUi(2);
    expect(await run('stop', ui)).toMatchObject({
      status: 'ready',
      action_count: 3,
    });
    expect(ui.actions).toEqual(['Skip', 'Skip', 'Stop response']);
  });

  it('presses Stop once and fails when the task keeps running', async () => {
    const ui = new QuestionTaskUi(0, false);
    expect(await run('stop', ui)).toMatchObject({
      status: 'failed',
      error: 'task_not_stopped',
      action_count: 1,
    });
    expect(ui.actions).toEqual(['Stop response']);
  });

  it('bounds Skip presses on a question that never leaves', async () => {
    const ui = new AccountUi();
    ui.extra = [node('skip', 'Skip')];
    expect(await run('stop', ui)).toMatchObject({
      status: 'failed',
      error: 'task_not_stopped',
      action_count: 6,
    });
  });
});

describe('safe receipts and bounded diagnosis', () => {
  it.each(['accessibility_tree_budget', 'accessibility_scan_timeout'])(
    'treats %s as an incomplete HITL scan with no action',
    async (code) => {
      class IncompleteUi extends AccountUi {
        override async snapshot(): Promise<readonly LinuxUiNode[]> {
          throw new LinuxUiError(code);
        }
      }
      for (const operation of ['hitl', 'answer'] as const) {
        const ui = new IncompleteUi();
        expect(
          await run(operation, ui, { questions: [{ labels: ['Yes'] }] })
        ).toEqual({
          status: 'hitl_checked',
          scan: 'incomplete',
          action_count: 0,
          duration_ms: 0,
        });
        expect(ui.actions).toEqual([]);
      }
      expect(await run('probe', new IncompleteUi())).toMatchObject({
        status: 'failed',
        error: code,
      });
    }
  );

  it.each([
    [new Error('secret prompt and credentials'), 'desktop_driver_failed'],
    [new LinuxUiError('SECRET_TOKEN=private'), 'desktop_driver_failed'],
    [new LinuxUiError('unknown_transport_code'), 'desktop_driver_failed'],
    [
      new LinuxUiError('desktop_missing_or_ambiguous'),
      'desktop_missing_or_ambiguous',
    ],
    [
      new LinuxUiError('accessibility_bus_disconnected'),
      'accessibility_bus_disconnected',
    ],
    [
      new LinuxUiError('accessibility_text_unavailable'),
      'accessibility_text_unavailable',
    ],
  ])(
    'sanitizes transport errors into an allowlisted receipt: %s',
    async (error, expected) => {
      class FailedUi extends AccountUi {
        override async snapshot(): Promise<readonly LinuxUiNode[]> {
          throw error;
        }
      }
      const receipt = await run('probe', new FailedUi());
      expect(receipt).toEqual({
        status: 'failed',
        error: expected,
        action_count: 0,
        duration_ms: 0,
      });
      expect(JSON.stringify(receipt)).not.toContain('secret');
    }
  );

  it('records elapsed duration and the failed paste attempt without leaking its error', async () => {
    class FailedUi extends AccountUi {
      override async paste(): Promise<void> {
        this.actions.push('paste');
        await new Promise<void>((resolve) => setTimeout(resolve, 125));
        throw new Error('clipboard contains secret prompt');
      }
    }
    const ui = new FailedUi();
    expect(await run('submit', ui, { prompt: 'query' })).toEqual({
      status: 'failed',
      error: 'desktop_driver_failed',
      action_count: 2,
      duration_ms: 125,
    });
    expect(ui.actions).toEqual(['open cowork', 'paste']);
  });

  it('does not downgrade an incomplete scan error from an attempted action to successful HITL', async () => {
    class FailedUi extends AccountUi {
      override async activate(): Promise<void> {
        throw new LinuxUiError('accessibility_scan_timeout');
      }
    }
    const ui = new FailedUi();
    ui.extra = [node('once', 'Allow once')];
    expect(await run('hitl', ui, { approveWrites: true })).toMatchObject({
      status: 'failed',
      error: 'accessibility_scan_timeout',
      action_count: 1,
    });
  });

  it('writes only a bounded accessibility dump, without a native action or screenshot', async () => {
    vi.useRealTimers();
    const directory = await mkdtemp(join(tmpdir(), 'mst-1p-diagnose-'));
    try {
      const ui = new AccountUi();
      ui.extra = Array.from({ length: 5100 }, (_, i) =>
        node(`extra-${i}`, 'x'.repeat(500), 'label')
      );
      const receipt = await runFirstPartyLinux(
        'diagnose',
        { dir: directory },
        ui,
        { deadlineAt: Date.now() + 5000, maxActions: 1 }
      );
      expect(receipt).toMatchObject({ status: 'diagnosed', action_count: 0 });
      expect(await readdir(directory)).toEqual(['accessibility.txt']);
      const dump = await readFile(join(directory, 'accessibility.txt'), 'utf8');
      expect(dump.split('\n')).toHaveLength(5001);
      expect(dump.length).toBeLessThan(1_500_000);
      expect(dump).not.toContain('x'.repeat(201));
      expect(ui.actions).toEqual([]);
      expect(ui.scans).toBe(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('does not follow an accessibility dump symlink', async () => {
    vi.useRealTimers();
    const directory = await mkdtemp(join(tmpdir(), 'mst-1p-diagnose-'));
    try {
      const target = join(directory, 'keep.txt');
      await writeFile(target, 'unchanged');
      await symlink(target, join(directory, 'accessibility.txt'));
      const receipt = await runFirstPartyLinux(
        'diagnose',
        { dir: directory },
        new AccountUi(),
        { deadlineAt: Date.now() + 5000, maxActions: 1 }
      );
      expect(receipt.status).toBe('failed');
      expect(await readFile(target, 'utf8')).toBe('unchanged');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('walks through no file when the answer presents none', async () => {
    const ui = new AccountUi();
    expect(await run('walkthrough', ui)).toMatchObject({
      status: 'walked',
      files_shown: 0,
      pages_shown: 0,
      action_count: 0,
    });
  });

  it.each([undefined, 'relative'])(
    'rejects invalid diagnostic directory %s',
    async (dir) => {
      const ui = new AccountUi();
      expect(await run('diagnose', ui, { dir })).toMatchObject({
        status: 'failed',
        error: 'invalid_directory',
        action_count: 0,
      });
      expect(ui.scans).toBe(0);
    }
  );
});
