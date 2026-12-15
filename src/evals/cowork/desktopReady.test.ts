import { describe, expect, it } from 'vitest';
import {
  desktopReady,
  lastLine,
  startGaveUp,
  vmReady,
  type ReadyDesktop,
  type ReadyOptions,
} from './desktopReady.js';
import type { LinuxUiNode } from './linuxUi.js';

function node(role: string, name: string, id = `${role}:${name}`): LinuxUiNode {
  return {
    id,
    name,
    role,
    visible: true,
    showing: true,
    enabled: true,
    selected: false,
  };
}

const PROMPT = node('entry', 'Write your prompt to Claude');
const START = node('button', 'Start task');
const SUBMITS = ['Start task', 'Send message'];
/** Desktop 19's unified new-task screen. */
const NEW_SESSION = node('heading', 'New session');
const SEND = node('button', 'Send message');

/** A scripted desktop on a fake clock: every tick advances `now`. */
class FakeDesktop implements ReadyDesktop {
  time = 0;
  vm = '';
  opened: string[] = [];
  pressed: string[] = [];
  lines: string[] = [];
  /** What the app shows; read on every nodes(). */
  screen: () => readonly LinuxUiNode[] | undefined = () => [PROMPT];
  /** What a press of the submit button appends to the VM log, by press count. */
  onStart: (count: number) => string = () => '';

  async nodes() {
    return this.screen();
  }
  async press(target: LinuxUiNode) {
    this.pressed.push(target.name);
    if (SUBMITS.includes(target.name))
      this.vm += this.onStart(
        this.pressed.filter((name) => SUBMITS.includes(name)).length
      );
    return true;
  }
  async open(url: string) {
    this.opened.push(url);
  }
  async vmLog(offset: number) {
    return this.vm.slice(offset);
  }
  async vmLogSize() {
    return this.vm.length;
  }
  log(line: string) {
    this.lines.push(line);
  }

  options(overrides: Partial<ReadyOptions> = {}): ReadyOptions {
    return {
      promptDeadlineS: 10,
      warmVm: false,
      warmDeadlineS: 60,
      stallS: 1000,
      now: () => this.time,
      tick: async (ms) => {
        this.time += ms;
      },
      ...overrides,
    };
  }
}

describe('desktopReady', () => {
  it('is ready once the prompt shows, without acting', async () => {
    const desktop = new FakeDesktop();
    await expect(
      desktopReady(desktop, desktop.options())
    ).resolves.toBeUndefined();
    expect(desktop.pressed).toEqual([]);
    expect(desktop.opened).toEqual([]);
  });

  it('waits while the app is not on the bus, then reports the deadline', async () => {
    const desktop = new FakeDesktop();
    desktop.screen = () => undefined;
    await expect(desktopReady(desktop, desktop.options())).resolves.toBe(
      "Cowork's prompt didn't appear within 10 s"
    );
    expect(desktop.time).toBe(10_000);
  });

  it('presses Continue on the gateway notice once', async () => {
    const desktop = new FakeDesktop();
    const notice = [
      node('label', 'This app uses a custom inference gateway'),
      node('button', 'Continue'),
    ];
    desktop.screen = () => (desktop.time < 3000 ? notice : [PROMPT]);
    await expect(
      desktopReady(desktop, desktop.options())
    ).resolves.toBeUndefined();
    expect(desktop.pressed).toEqual(['Continue']);
  });

  it('presses Continue on the newer "custom gateway" wording of the notice', async () => {
    // Observed on Linux Claude Desktop in MST 2.0.0-rc.7's Cowork image
    // (December 2026): the notice no longer says "inference".
    const desktop = new FakeDesktop();
    const notice = [
      node('heading', 'Welcome to Claude'),
      node(
        'static',
        'Your organization has set up Claude to run through a custom gateway. No Claude.ai account needed.'
      ),
      node('button', 'Continue'),
    ];
    desktop.screen = () => (desktop.time < 3000 ? notice : [PROMPT]);
    await expect(
      desktopReady(desktop, desktop.options())
    ).resolves.toBeUndefined();
    expect(desktop.pressed).toEqual(['Continue']);
  });

  it('presses Continue when a signed-out launch shows the prompt before the gateway notice', async () => {
    // Observed on Linux Claude Desktop 18.35363.2: a signed-out launch shows
    // the new-task screen for under a second, then the gateway notice.
    const desktop = new FakeDesktop();
    const notice = [
      node(
        'static',
        'Your organization has set up Claude to run through a custom inference gateway. No Claude.ai account needed.'
      ),
      node('button', 'Continue'),
    ];
    let continued = false;
    desktop.press = async (target) => {
      desktop.pressed.push(target.name);
      continued ||= target.name === 'Continue';
      return true;
    };
    desktop.screen = () => {
      if (continued) return [PROMPT, START];
      if (desktop.time < 1000) return [];
      if (desktop.time < 2000) return [PROMPT, START];
      if (desktop.time < 3000) return [];
      return notice;
    };
    await expect(
      desktopReady(desktop, desktop.options())
    ).resolves.toBeUndefined();
    expect(desktop.pressed).toEqual(['Continue']);
  });

  it('counts the prompt only once it has stayed up', async () => {
    const desktop = new FakeDesktop();
    desktop.screen = () => (desktop.time < 1000 ? undefined : [PROMPT]);
    await expect(
      desktopReady(desktop, desktop.options())
    ).resolves.toBeUndefined();
    expect(desktop.time).toBe(4000);
  });

  it('waits out a gateway notice shown over a prompt already on the bus', async () => {
    const desktop = new FakeDesktop();
    const notice = [
      node('label', 'This app uses a custom inference gateway'),
      node('button', 'Continue'),
      PROMPT,
    ];
    let continued = false;
    desktop.press = async (target) => {
      desktop.pressed.push(target.name);
      continued ||= target.name === 'Continue';
      return true;
    };
    desktop.screen = () =>
      continued && desktop.time >= 2000 ? [PROMPT] : notice;
    await expect(
      desktopReady(desktop, desktop.options())
    ).resolves.toBeUndefined();
    expect(desktop.pressed).toEqual(['Continue']);
    expect(desktop.time).toBeGreaterThanOrEqual(2000);
  });

  it('warms the VM with one task, then opens a new task', async () => {
    const desktop = new FakeDesktop();
    desktop.screen = () => [PROMPT, START];
    desktop.onStart = () => '[Keepalive] Starting\n';
    await expect(
      desktopReady(desktop, desktop.options({ warmVm: true }))
    ).resolves.toBeUndefined();
    expect(desktop.opened).toEqual([
      'claude://claude.ai/new?q=Reply%20with%20OK.',
      'claude://claude.ai/new',
    ]);
    expect(desktop.pressed).toEqual(['Start task']);
  });

  it('starts another warm-up task when Claude gives up on a start', async () => {
    const desktop = new FakeDesktop();
    desktop.screen = () => [PROMPT, START];
    desktop.onStart = (count) =>
      count === 1
        ? 'Startup failed\nAll files ready\n'
        : 'sdk_install completed\n';
    await expect(
      desktopReady(desktop, desktop.options({ warmVm: true }))
    ).resolves.toBeUndefined();
    expect(desktop.pressed).toEqual(['Start task', 'Start task']);
  });

  it('starts another warm-up task when the VM log stalls', async () => {
    const desktop = new FakeDesktop();
    desktop.screen = () => [PROMPT, START];
    desktop.onStart = (count) =>
      count === 1 ? 'booting\n' : 'sdk_install completed\n';
    await expect(
      desktopReady(desktop, desktop.options({ warmVm: true, stallS: 5 }))
    ).resolves.toBeUndefined();
    expect(desktop.pressed).toEqual(['Start task', 'Start task']);
    expect(desktop.lines).toEqual([
      "Cowork's VM log was silent for 5 s; starting another warm-up task",
    ]);
  });

  it("reports the VM log's last line when the VM never warms", async () => {
    const desktop = new FakeDesktop();
    desktop.screen = () => [PROMPT, START];
    desktop.onStart = () => 'booting\n';
    await expect(
      desktopReady(
        desktop,
        desktop.options({ warmVm: true, warmDeadlineS: 20 })
      )
    ).resolves.toBe(
      "Cowork's VM wasn't ready within 20 s (its log last said: booting)"
    );
    expect(desktop.pressed).toEqual(['Start task']);
  });

  it('continues past a gateway notice that replaces the prompt, then starts the warm-up task', async () => {
    const desktop = new FakeDesktop();
    const notice = [
      node('label', 'This app uses a custom inference gateway'),
      node('button', 'Continue'),
    ];
    let continued = false;
    const press = desktop.press.bind(desktop);
    desktop.press = async (target) => {
      continued ||= target.name === 'Continue';
      return press(target);
    };
    // The prompt shows first; the notice covers it once the warm-up begins.
    desktop.screen = () =>
      desktop.opened.length === 0
        ? [PROMPT]
        : continued
          ? [PROMPT, START]
          : notice;
    desktop.onStart = () => '[Keepalive] Starting\n';
    await expect(
      desktopReady(desktop, desktop.options({ warmVm: true }))
    ).resolves.toBeUndefined();
    expect(desktop.pressed).toEqual(['Continue', 'Start task']);
    expect(desktop.opened).toEqual([
      'claude://claude.ai/new?q=Reply%20with%20OK.',
      'claude://claude.ai/new?q=Reply%20with%20OK.',
      'claude://claude.ai/new',
    ]);
  });

  it('stops continuing past a gateway notice that keeps coming back', async () => {
    const desktop = new FakeDesktop();
    desktop.screen = () =>
      desktop.opened.length === 0
        ? [PROMPT]
        : [
            node('label', 'This app uses a custom inference gateway'),
            node('button', 'Continue'),
          ];
    await expect(
      desktopReady(desktop, desktop.options({ warmVm: true }))
    ).resolves.toBe("the warm-up task couldn't be started");
    expect(desktop.pressed).toEqual(['Continue', 'Continue', 'Continue']);
  });

  it('never presses a Start task on the bus behind a gateway notice', async () => {
    const desktop = new FakeDesktop();
    desktop.screen = () =>
      desktop.opened.length === 0
        ? [PROMPT]
        : [
            node('label', 'This app uses a custom inference gateway'),
            node('button', 'Continue'),
            START,
          ];
    await expect(
      desktopReady(desktop, desktop.options({ warmVm: true }))
    ).resolves.toBe("the warm-up task couldn't be started");
    expect(desktop.pressed).toEqual(['Continue', 'Continue', 'Continue']);
  });

  it("starts the warm-up task with Desktop 19's Send message on a new session", async () => {
    const desktop = new FakeDesktop();
    desktop.screen = () => [NEW_SESSION, PROMPT, SEND];
    desktop.onStart = () => '[Keepalive] Starting\n';
    await expect(
      desktopReady(desktop, desktop.options({ warmVm: true }))
    ).resolves.toBeUndefined();
    expect(desktop.pressed).toEqual(['Send message']);
  });

  it('prefers Start task to Send message when a desktop shows both', async () => {
    const desktop = new FakeDesktop();
    desktop.screen = () => [NEW_SESSION, PROMPT, SEND, START];
    desktop.onStart = () => '[Keepalive] Starting\n';
    await expect(
      desktopReady(desktop, desktop.options({ warmVm: true }))
    ).resolves.toBeUndefined();
    expect(desktop.pressed).toEqual(['Start task']);
  });

  it('sends nothing beside two New session headings', async () => {
    const desktop = new FakeDesktop();
    desktop.screen = () => [
      NEW_SESSION,
      node('heading', 'New session', 'heading:2'),
      PROMPT,
      SEND,
    ];
    await expect(
      desktopReady(desktop, desktop.options({ warmVm: true }))
    ).resolves.toBe("the warm-up task couldn't be started");
    expect(desktop.pressed).toEqual([]);
  });

  it("never sends the warm-up into a session's reply composer", async () => {
    // A session view's reply composer also says Send message, without the
    // New session heading.
    const desktop = new FakeDesktop();
    desktop.screen = () => [node('heading', 'OK reply'), PROMPT, SEND];
    await expect(
      desktopReady(desktop, desktop.options({ warmVm: true }))
    ).resolves.toBe("the warm-up task couldn't be started");
    expect(desktop.pressed).toEqual([]);
  });

  it('reports a warm-up task that could not start', async () => {
    const desktop = new FakeDesktop();
    await expect(
      desktopReady(desktop, desktop.options({ warmVm: true }))
    ).resolves.toBe("the warm-up task couldn't be started");
    expect(desktop.pressed).toEqual([]);
  });
});

describe('the VM log', () => {
  it('is ready only after a startup completes after the last failure', () => {
    expect(vmReady('')).toBe(false);
    expect(vmReady('sdk_install completed\n')).toBe(true);
    expect(vmReady('[Keepalive] Starting\nStartup failed\n')).toBe(false);
    expect(vmReady('Startup failed\n[Keepalive] Starting\n')).toBe(true);
    expect(vmReady('sdk_install completed\nPost-connect setup failed\n')).toBe(
      false
    );
  });

  it('gives up on a failed start once files are ready or reinstall is skipped', () => {
    expect(startGaveUp('booting')).toBe(false);
    expect(startGaveUp('Post-connect setup failed')).toBe(true);
    expect(startGaveUp('Startup failed')).toBe(false);
    expect(startGaveUp('Startup failed\nAll files ready')).toBe(true);
    expect(startGaveUp('All files ready\nStartup failed')).toBe(false);
    expect(startGaveUp('Startup failed\nSkipping auto-reinstall')).toBe(true);
  });

  it('keeps the last non-blank line, at most 200 characters', () => {
    expect(lastLine('')).toBe('');
    expect(lastLine('one\n  two  \n\n')).toBe('two');
    expect(lastLine(`${'x'.repeat(300)}\r\n`)).toBe('x'.repeat(200));
  });
});
