import { constants } from 'node:fs';
import { stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
  LinuxUiError,
  type LinuxDriverOperation,
  type LinuxDriverPayload,
  type LinuxDriverReceipt,
  type LinuxUi,
  type LinuxUiNode,
  PASTE_SETTLE_MS,
  hasPastedTextAttachment,
  pastePieces,
} from './linuxUi.js';
import { questionAction, questionCard } from './linuxQuestionCard.js';
import { walkThroughFiles } from './linuxWalkthrough.js';
import {
  ATTACHMENT_LOADING,
  COMPOSER,
  SEND_MESSAGE,
  START_TASK,
  STOP_LABELS,
  SUBMIT_LABELS,
} from './claudeDesktopUi.js';

const HEADER =
  /^Model: ((?:Opus|Sonnet|Haiku) [0-9]+\.[0-9]+)(?: (?:Low|Medium|High|Max))?$/;
const OPTION = /^((?:Opus|Sonnet|Haiku) [0-9]+\.[0-9]+)(?=$| )/;
const SCAN_INCOMPLETE = new Set([
  'accessibility_tree_budget',
  'accessibility_scan_timeout',
]);
const TRANSPORT_ERRORS = new Set([
  ...SCAN_INCOMPLETE,
  'desktop_missing_or_ambiguous',
  'accessibility_unavailable',
  'action_acknowledgement_uncertain',
  'reveal_failed',
  'clipboard_unavailable',
  'composer_not_focused',
  'invalid_url_opener',
  'deadline_exceeded',
  'accessibility_dbus_unavailable',
  'invalid_dbus_address',
  'accessibility_bus_disconnected',
  'accessibility_dbus_error',
  'accessibility_bus_closed',
  'accessibility_invalid_reply',
  'accessibility_node_defunct',
  'accessibility_tree_invalid',
  'accessibility_unknown_node',
  'accessibility_text_unavailable',
  'invalid_prompt',
  'open_cowork_failed',
  'agent_desktop_not_installed',
]);
const PERSISTENT = [
  'Allow',
  'Always allow',
  'Allow always',
  'Full access',
  'Allow full access',
];
const WRITE_CARDS = ['Create', 'Update', 'Schedule', 'Run', 'Delete'];
const UNSAFE_QUESTION = [
  ...PERSISTENT,
  ...WRITE_CARDS,
  'Allow once',
  ...SUBMIT_LABELS,
  'Connect',
  'Approve',
  'Accept',
  'Deny',
  'Cancel',
  'Stop',
];
/**
 * The composer's own controls show beside every open question. Answering
 * never activates them, so the window-wide denylist scan passes over them;
 * a question option with one of these labels is still refused.
 */
const COMPOSER_CONTROLS = new Set(
  [SEND_MESSAGE, ...STOP_LABELS].map((name) => name.toLowerCase())
);
/**
 * Claude Desktop's update notice ("Update available v5.11492.5"). It is app
 * chrome, never an approval card, whose write action is named `Update` alone.
 */
const UPDATE_NOTICE = /^Update available(?: v?[0-9][0-9.]*)?$/i;
/**
 * The app's sidebar lists past tasks by title ("Update the roadmap") and app
 * notices: none is an approval for the open question, so the denylist scan
 * passes over it. Approval cards render in the task's own pane.
 */
const SIDEBAR = /^Sidebar$/i;
const SIDEBAR_ROLES = ['landmark', 'panel', 'navigation'];
/** Skip presses per stop: one per question page, bounded. */
const MAX_SKIPS = 6;
/** Time for a skipped page to leave the screen before Skip is pressed again. */
const SKIP_SETTLE_MS = 1_500;
/**
 * Time for Claude to take the prompt after Send: it empties the composer at
 * once. A press it never took leaves the whole prompt there.
 */
const SEND_TAKEN_MS = 20_000;
/** A link's attachment fetch: the quiet time before Send, and its limit. */
const ATTACHMENT_QUIET_MS = 3_000;
const ATTACHMENT_LOAD_MS = 60_000;
const LINK = /https?:\/\//i;
/** Scans while waiting for Send to be taken, spaced to spare the bus. */
const SEND_SCAN_INTERVAL_MS = 1_000;
const TEXT_ROLES = ['static', 'text', 'label', 'paragraph', 'heading'];
const OPTION_ROLES = [
  'radio button',
  'check box',
  'checkbox',
  'toggle button',
  'button',
];
const NOT_OPTION =
  /^(?:Skip|Next|Back|Previous|Continue|Submit|Send|Cancel|Dismiss|Create|Allow|Accept|Connect|Approve|Stop|Show|Copy|Edit|Retry|More options|Read aloud|Restart conversation|Add |Press and hold|Progress|Working folder|Context|Start task|Deny)(?:\b|,)/i;
const ADVANCE = /^(?:Submit|Send|Next|Continue)(?: answers?)?$/i;
const PAGE = /^(\d+) of (\d+)$/i;

class DriverFailure extends Error {}

function normalized(text: string): string {
  return text.trim().replace(/\s+/gu, ' ');
}

function label(node: LinuxUiNode): string {
  return node.name.replace(/ [0-9]$/, '');
}

/**
 * The names an option can be matched by. Cowork shows a keyboard shortcut
 * digit before the label ("1 Current state") or after it ("Brief 1"); a
 * label that itself starts or ends with a number still matches as written.
 */
function optionNames(node: LinuxUiNode): string[] {
  const name = normalized(node.name);
  const trailing = name.replace(/ [0-9]$/, '');
  return [
    ...new Set([
      name,
      trailing,
      name.replace(/^[0-9] /, ''),
      trailing.replace(/^[0-9] /, ''),
    ]),
  ];
}

function controls(
  nodes: readonly LinuxUiNode[],
  names: readonly string[] | ((name: string) => boolean),
  roles: readonly string[] = ['button'],
  enabled = true,
  showing = true
): LinuxUiNode[] {
  return nodes.filter(
    (node) =>
      node.visible &&
      (!showing || node.showing) &&
      (!enabled || node.enabled) &&
      roles.includes(node.role) &&
      (typeof names === 'function'
        ? names(label(node))
        : names.includes(label(node)))
  );
}

function targetLabel(target: string): string {
  const match = /^claude-(opus|sonnet|haiku)-([0-9]+)-([0-9]+)$/.exec(target);
  if (!match || target.length > 128)
    throw new DriverFailure('invalid_target_model');
  const family = match[1]!;
  return `${family[0]!.toUpperCase()}${family.slice(1)} ${match[2]}.${match[3]}`;
}

interface Surface {
  entry: LinuxUiNode;
  header: LinuxUiNode;
  model: string;
  /**
   * The composer's one native submit control: unified Claude sends a message;
   * the classic Cowork screen starts a task.
   */
  submit: typeof SEND_MESSAGE | typeof START_TASK;
}

class FirstPartyDriver {
  readonly started = Date.now();
  actions = 0;

  constructor(
    readonly ui: LinuxUi,
    readonly deadlineAt: number,
    readonly maxActions: number
  ) {}

  receipt(status: LinuxDriverReceipt['status']): LinuxDriverReceipt {
    return {
      status,
      action_count: this.actions,
      duration_ms: Math.max(0, Date.now() - this.started),
    };
  }

  check(until = this.deadlineAt, code = 'deadline_exceeded'): void {
    if (Date.now() >= this.deadlineAt)
      throw new DriverFailure('deadline_exceeded');
    if (Date.now() >= until) throw new DriverFailure(code);
  }

  /** A stalled native call must not extend a read-only stage or the overall call. */
  async bounded<T>(
    operation: () => Promise<T>,
    until = this.deadlineAt,
    code = 'deadline_exceeded'
  ): Promise<T> {
    this.check(until, code);
    const end = Math.min(until, this.deadlineAt);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        operation(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new DriverFailure(
                  end === this.deadlineAt ? 'deadline_exceeded' : code
                )
              ),
            end - Date.now()
          );
        }),
      ]);
      this.check(until, code);
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  async action(operation: () => Promise<void>): Promise<void> {
    this.check();
    if (this.actions >= this.maxActions)
      throw new DriverFailure('action_budget_exhausted');
    // Count the attempt, including a native action with an uncertain acknowledgement.
    this.actions += 1;
    await this.bounded(operation);
  }

  async poll<T>(
    milliseconds: number,
    code: string,
    inspect: (nodes: readonly LinuxUiNode[], until: number) => Promise<T | null>
  ): Promise<T> {
    const until = Math.min(this.deadlineAt, Date.now() + milliseconds);
    while (Date.now() < until) {
      this.check(until, code);
      const nodes = await this.bounded(() => this.ui.snapshot(), until, code);
      const result = await inspect(nodes, until);
      if (result !== null) return result;
      this.check(until, code);
      await new Promise<void>((resolve) =>
        setTimeout(resolve, Math.min(100, until - Date.now()))
      );
    }
    throw new DriverFailure(
      Date.now() >= this.deadlineAt ? 'deadline_exceeded' : code
    );
  }

  async surface(
    nodes: readonly LinuxUiNode[],
    empty = false,
    until = this.deadlineAt,
    code = 'deadline_exceeded'
  ): Promise<Surface> {
    // Unified Claude has no Chat | Cowork switch. The classic screen has one,
    // and only its Cowork side runs a task; plain chat is never submitted.
    const cowork = controls(nodes, ['Cowork'], ['radio button'], false);
    const chat = controls(nodes, ['Chat'], ['radio button'], false);
    const unified = cowork.length === 0 && chat.length === 0;
    if (
      !unified &&
      (cowork.length !== 1 ||
        chat.length !== 1 ||
        !cowork[0]!.selected ||
        chat[0]!.selected)
    ) {
      throw new DriverFailure('first_party_cowork_not_ready');
    }
    const entries = controls(nodes, [COMPOSER], ['entry']);
    if (entries.length !== 1)
      throw new DriverFailure('composer_missing_or_ambiguous');
    const headers = controls(nodes, (name) => name.startsWith('Model:'));
    const model =
      headers.length === 1 ? HEADER.exec(label(headers[0]!))?.[1] : undefined;
    if (!model) throw new DriverFailure('model_control_missing_or_ambiguous');
    if (controls(nodes, STOP_LABELS).length)
      throw new DriverFailure('first_party_task_running');
    const entry = entries[0]!;
    if (
      empty &&
      (hasPastedTextAttachment(nodes) ||
        (await this.bounded(() => this.ui.readText(entry), until, code)).trim())
    ) {
      throw new DriverFailure('composer_not_empty');
    }
    return {
      entry,
      header: headers[0]!,
      model,
      submit: unified ? SEND_MESSAGE : START_TASK,
    };
  }

  async waitEmpty(): Promise<Surface> {
    return this.poll(
      10_000,
      'first_party_cowork_not_ready',
      async (nodes, until) => {
        try {
          return await this.surface(
            nodes,
            true,
            until,
            'first_party_cowork_not_ready'
          );
        } catch (error) {
          if (
            error instanceof DriverFailure &&
            [
              'first_party_cowork_not_ready',
              'composer_missing_or_ambiguous',
              'model_control_missing_or_ambiguous',
              'composer_not_empty',
            ].includes(error.message)
          )
            return null;
          throw error;
        }
      }
    );
  }

  /**
   * Opens an empty task composer: unified Claude first, as the app's own New
   * does; the classic Cowork screen only when that never shows one.
   */
  async openTask(): Promise<Surface> {
    await this.action(() => this.ui.openCowork());
    try {
      return await this.waitEmpty();
    } catch (error) {
      if (
        !(error instanceof DriverFailure) ||
        error.message !== 'first_party_cowork_not_ready'
      )
        throw error;
    }
    await this.action(() => this.ui.openClassicCowork());
    return this.waitEmpty();
  }

  async probe(): Promise<LinuxDriverReceipt> {
    await this.surface(await this.bounded(() => this.ui.snapshot()), true);
    return this.receipt('ready');
  }

  async reset(): Promise<LinuxDriverReceipt> {
    const nodes = await this.bounded(() => this.ui.snapshot());
    if (controls(nodes, STOP_LABELS).length)
      throw new DriverFailure('first_party_task_running');
    await this.openTask();
    return this.receipt('ready');
  }

  /**
   * Stops the task on screen, the failed case's own. Stop is hidden while
   * the task waits on a question, so an open question is skipped first, or
   * given its first option where its card has no Skip. Never types, submits
   * a prompt or opens another task. Ready once neither Stop nor a question
   * shows; the caller still proves the task's terminal result.
   */
  async stop(): Promise<LinuxDriverReceipt> {
    // A pending question holds the task: Stop's interrupt is not processed
    // until it is answered or skipped. Release each page first, then Stop once.
    let skips = 0;
    let lastSkip = 0;
    let stopped = false;
    return this.poll(25_000, 'task_not_stopped', async (nodes) => {
      const skip = controls(nodes, ['Skip']);
      if (skip.length > 1) throw new DriverFailure('skip_control_ambiguous');
      const card = questionCard(nodes);
      const release =
        skip.length === 1
          ? skip[0]!
          : card
            ? questionAction(card)?.node
            : undefined;
      if (release) {
        if (skips >= MAX_SKIPS || Date.now() - lastSkip < SKIP_SETTLE_MS)
          return null;
        await this.action(() =>
          release.showing ? this.ui.activate(release) : this.ui.reveal(release)
        );
        skips++;
        lastSkip = Date.now();
        return null;
      }
      // Stop hides behind an open question: wait for a way to release it.
      if (card) return null;
      const stops = controls(nodes, STOP_LABELS);
      if (stops.length > 1) throw new DriverFailure('stop_control_ambiguous');
      if (stops.length === 1) {
        if (stopped) return null;
        await this.action(() => this.ui.activate(stops[0]!));
        stopped = true;
        return null;
      }
      return this.receipt('ready');
    });
  }

  async selectModel(target: string, current: Surface): Promise<void> {
    if (current.model === target) return;
    await this.action(() => this.ui.activate(current.header));
    const option = await this.poll(
      10_000,
      'model_unavailable_or_ambiguous',
      async (nodes) => {
        const options = controls(nodes, () => true, ['radio menu item']);
        const matches = options.filter(
          (item) => OPTION.exec(label(item))?.[1] === target
        );
        if (matches.length > 1 || (options.length && !matches.length))
          throw new DriverFailure('model_unavailable_or_ambiguous');
        return matches[0] ?? null;
      }
    );
    await this.action(() => this.ui.activate(option));
    await this.poll(
      10_000,
      'model_selection_not_confirmed',
      async (nodes, until) => {
        const surface = await this.surface(
          nodes,
          true,
          until,
          'model_selection_not_confirmed'
        );
        return surface.model === target &&
          !controls(nodes, () => true, ['radio menu item']).length
          ? surface
          : null;
      }
    );
  }

  async submit(payload: LinuxDriverPayload): Promise<LinuxDriverReceipt> {
    const prompt = payload.prompt;
    if (typeof prompt !== 'string' || !prompt.trim())
      throw new DriverFailure('invalid_prompt');
    const target =
      payload.targetModel === undefined
        ? undefined
        : targetLabel(payload.targetModel);
    const initial = await this.openTask();
    if (target !== undefined) await this.selectModel(target, initial);
    const nodes = await this.bounded(() => this.ui.snapshot());
    const before = await this.surface(nodes, true);
    if (controls(nodes, () => true, ['radio menu item']).length)
      throw new DriverFailure('model_selection_not_confirmed');
    if (target !== undefined && before.model !== target)
      throw new DriverFailure('model_changed_before_submit');
    // One action: a paste per piece, each in the composer before the next
    // replaces the clipboard. AT-SPI can omit the start of long rendered
    // drafts. Session binding checks the complete submitted prompt; this guard
    // checks the same tail as the managed driver (linuxThirdPartyDriver.ts).
    await this.action(async () => {
      let entry = before.entry;
      let entered = '';
      for (const piece of pastePieces(prompt)) {
        const tail = normalized(entered + piece).slice(-200);
        // A piece that leaves the tail as it was (only whitespace, or text
        // that repeats) lands when the composer's text changes, or settles.
        const unshown = tail === normalized(entered).slice(-200);
        const shown = unshown
          ? await this.bounded(() => this.ui.readText(entry))
          : '';
        await this.ui.paste(entry, piece);
        const pasted = Date.now();
        entered += piece;
        const settled = (text: string) =>
          !unshown || text !== shown || Date.now() - pasted >= PASTE_SETTLE_MS;
        entry = await this.poll(
          30_000,
          'prompt_not_pasted',
          async (snapshot, until) => {
            if (hasPastedTextAttachment(snapshot))
              throw new DriverFailure('prompt_became_attachment');
            const surface = await this.surface(
              snapshot,
              false,
              until,
              'prompt_not_pasted'
            );
            if (surface.model !== before.model)
              throw new DriverFailure('model_changed_before_submit');
            const text = await this.bounded(
              () => this.ui.readText(surface.entry),
              until,
              'prompt_not_pasted'
            );
            return normalized(text).endsWith(tail) && settled(text)
              ? surface.entry
              : null;
          }
        );
      }
    });
    const tail = normalized(prompt).slice(-200);
    if (LINK.test(prompt)) await this.attachmentsSettled(tail);
    let revealed = false;
    await this.poll(
      10_000,
      'submission_control_missing',
      async (snapshot, until) => {
        const surface = await this.surface(
          snapshot,
          false,
          until,
          'submission_control_missing'
        );
        if (surface.model !== before.model)
          throw new DriverFailure('model_changed_before_submit');
        if (surface.submit !== before.submit)
          throw new DriverFailure('composer_changed_before_submit');
        const text = await this.bounded(
          () => this.ui.readText(surface.entry),
          until,
          'submission_control_missing'
        );
        if (!normalized(text).endsWith(tail))
          throw new DriverFailure('prompt_changed_before_submit');
        const starts = controls(
          snapshot,
          [before.submit],
          ['button'],
          true,
          false
        );
        if (starts.length > 1)
          throw new DriverFailure('submission_control_ambiguous');
        const start = starts[0];
        if (start?.showing) {
          // One native submission. Never retry or press Enter after uncertainty.
          await this.action(() => this.ui.activate(start));
          return true;
        }
        if (start && !revealed) {
          revealed = true;
          await this.action(() => this.ui.reveal(start));
        }
        return null;
      }
    );
    const unsent = await this.unsentDraft(tail);
    if (unsent) {
      // Claude never took the press. Its draft outlives a reset and a
      // restart, so every later case would find the composer full. Clear
      // MST's own unsent prompt and fail this case; never press Send again.
      await this.action(() => this.ui.clear(unsent)).catch(() => {});
      throw new DriverFailure('submission_not_taken');
    }
    return this.receipt('submitted');
  }

  /**
   * Claude fetches a pasted file link (a Google Drive file, say) as an
   * attachment. The fetch starts up to a second or more after the paste, and
   * Claude drops a Send press while it shows "Loading attachment"; a fetch
   * that fails keeps the prompt. So a prompt with a link waits until no
   * attachment has loaded for ATTACHMENT_QUIET_MS before its one press. A
   * fetch that never ends clears MST's unsent prompt and fails the case.
   */
  async attachmentsSettled(tail: string): Promise<void> {
    let quietSince = Date.now();
    try {
      await this.poll(
        ATTACHMENT_LOAD_MS,
        'attachment_not_loaded',
        async (nodes) => {
          if (
            nodes.some(
              (node) => node.visible && node.name.startsWith(ATTACHMENT_LOADING)
            )
          ) {
            quietSince = Date.now();
            return null;
          }
          return Date.now() - quietSince >= ATTACHMENT_QUIET_MS ? true : null;
        }
      );
    } catch (error) {
      if (
        !(error instanceof DriverFailure) ||
        error.message !== 'attachment_not_loaded'
      )
        throw error;
      const nodes = await this.bounded(() => this.ui.snapshot()).catch(
        () => []
      );
      const entries = controls(nodes, [COMPOSER], ['entry']);
      if (entries.length === 1) {
        const text = await this.bounded(() =>
          this.ui.readText(entries[0]!)
        ).catch(() => '');
        if (normalized(text).endsWith(tail))
          await this.action(() => this.ui.clear(entries[0]!)).catch(() => {});
      }
      throw error;
    }
  }

  /**
   * The composer, when it shows the whole prompt on every scan for
   * SEND_TAKEN_MS after Send. Anything else, including a scan that fails or
   * the call's deadline, is not proof: session binding decides, as before.
   */
  async unsentDraft(tail: string): Promise<LinuxUiNode | undefined> {
    const until = Date.now() + SEND_TAKEN_MS;
    if (until > this.deadlineAt) return undefined;
    let entry: LinuxUiNode | undefined;
    for (;;) {
      try {
        const nodes = await this.bounded(() => this.ui.snapshot());
        if (controls(nodes, STOP_LABELS).length) return undefined;
        const entries = controls(nodes, [COMPOSER], ['entry']);
        if (entries.length !== 1) return undefined;
        entry = entries[0]!;
        const text = await this.bounded(() => this.ui.readText(entry!));
        if (!normalized(text).endsWith(tail)) return undefined;
      } catch {
        return undefined;
      }
      if (Date.now() >= until) return entry;
      await new Promise<void>((resolve) =>
        setTimeout(
          resolve,
          Math.max(0, Math.min(SEND_SCAN_INTERVAL_MS, until - Date.now()))
        )
      );
    }
  }

  async hitl(approveWrites: boolean): Promise<LinuxDriverReceipt> {
    const nodes = await this.bounded(() => this.ui.snapshot());
    const folders = controls(nodes, ['Choose folder']);
    if (folders.length) {
      const denies = controls(nodes, ['Deny']);
      if (folders.length !== 1 || denies.length !== 1)
        throw new DriverFailure('folder_request_ambiguous');
      await this.action(() => this.ui.activate(denies[0]!));
      return { ...this.receipt('hitl_checked'), denied: 'folder_request' };
    }
    const once = controls(nodes, ['Allow once']);
    if (once.length > 1) throw new DriverFailure('approval_control_ambiguous');
    if (once.length) {
      if (!approveWrites)
        throw new DriverFailure('approval_requires_explicit_write_policy');
      await this.action(() => this.ui.activate(once[0]!));
    } else if (
      controls(nodes, PERSISTENT).length ||
      (controls(nodes, ['Cancel']).length &&
        controls(nodes, WRITE_CARDS).length)
    ) {
      throw new DriverFailure('account_approval_scope_unsupported');
    }
    return this.receipt('hitl_checked');
  }

  /**
   * Declines the task's one open approval card: a policy that allows no
   * approval never lets a held tool call run, and the task goes on without
   * it. Presses only Decline, never Allow once or Always allow, and only when
   * exactly one card shows both Decline and Allow once.
   */
  async decline(): Promise<LinuxDriverReceipt> {
    const nodes = await this.bounded(() => this.ui.snapshot());
    const declines = controls(nodes, ['Decline']);
    const once = controls(nodes, ['Allow once']);
    if (declines.length !== 1 || once.length !== 1)
      return this.receipt('hitl_checked');
    await this.action(() => this.ui.activate(declines[0]!));
    return { ...this.receipt('hitl_checked'), denied: 'approval' };
  }

  /**
   * Gives the open question its first option, whatever that option says:
   * one control per call. A card shows under Claude's question heading; its
   * first option is the first option control there, in tree order. One off
   * screen is scrolled into view first; a checked one (multi-select) is
   * followed by the card's own Submit/Next, or its Skip when it has no one
   * way on. Acts on nothing when no card or
   * option shows yet, and the caller looks again.
   */
  async answer(
    questions: LinuxDriverPayload['questions']
  ): Promise<LinuxDriverReceipt> {
    const nodes = await this.bounded(() => this.ui.snapshot());
    const card = questionCard(nodes);
    if (card) {
      const next = questionAction(card);
      if (!next) return this.receipt('hitl_checked');
      if (next.kind === 'reveal') {
        await this.action(() => this.ui.reveal(next.node));
        return this.receipt('hitl_checked');
      }
      await this.action(() => this.ui.activate(next.node));
      return { ...this.receipt('hitl_checked'), answered: next.kind };
    }
    // A build without the heading: the question's labels find its page.
    if (!validQuestions(questions)) return this.receipt('hitl_checked');
    return this.answerByLabels(nodes, questions);
  }

  async answerByLabels(
    nodes: readonly LinuxUiNode[],
    questions: NonNullable<LinuxDriverPayload['questions']>
  ): Promise<LinuxDriverReceipt> {
    const byId = new Map(nodes.map((item) => [item.id, item]));
    const sidebars = nodes
      .filter(
        (item) =>
          SIDEBAR_ROLES.includes(item.role) &&
          SIDEBAR.test(normalized(item.name))
      )
      .map((item) => item.id);
    if (
      controls(
        nodes,
        (name) =>
          !COMPOSER_CONTROLS.has(normalized(name).toLowerCase()) &&
          !UPDATE_NOTICE.test(normalized(name)) &&
          unsafeQuestionAction(name),
        OPTION_ROLES
      ).filter(
        (item) => !sidebars.some((id) => withinContainer(byId, item, id))
      ).length
    )
      throw new DriverFailure('account_question_action_conflict');
    // Page totals are literal text, not keyboard shortcut suffixes.
    const markers = controls(nodes, () => true, TEXT_ROLES, false).filter(
      (item) => PAGE.test(item.name.trim())
    );
    const pages = new Set(
      markers.map((item) => item.name.trim().toLowerCase())
    );
    let page = questions.length === 1 ? 0 : undefined;
    if (pages.size) {
      const match = pages.size === 1 ? PAGE.exec([...pages][0]!) : null;
      page =
        match &&
        Number(match[2]) === questions.length &&
        Number(match[1]) >= 1 &&
        Number(match[1]) <= questions.length
          ? Number(match[1]) - 1
          : undefined;
    } else if (questions.length > 1) {
      // No page marker: the page is the one question whose first option is
      // the only match on screen and whose other options show beside it.
      const shown = questions.flatMap((question, index) => {
        const values = question.labels.map(normalized);
        return values.every(
          (value) => questionOptions(nodes, values, value).length === 1
        )
          ? [index]
          : [];
      });
      if (shown.length === 1) page = shown[0];
    }
    const idle = this.receipt('hitl_checked');
    if (page === undefined) return idle;
    const labels: string[] = questions[page]!.labels.map(normalized);
    const first = labels[0]!;
    // Exact labels do not bypass the account approval denylist either.
    if (unsafeQuestionAction(first))
      throw new DriverFailure('account_question_action_conflict');
    const matches = questionOptions(nodes, labels, first);
    if (matches.length !== 1) return idle;
    let target = matches[0]!;
    // Apply scope proof to selection as well as advancement: a unique exact
    // label elsewhere in the app is not evidence of a question option.
    const scope =
      target.parentId === undefined
        ? undefined
        : questionScope(nodes, byId, target, labels);
    if (target.parentId !== undefined && !scope) return idle;
    let answered: 'option' | 'advance' = 'option';
    if (target.selected) {
      const advance = controls(nodes, (name) =>
        ADVANCE.test(name.trim())
      ).filter(
        (item) => scope === undefined || withinContainer(byId, item, scope)
      );
      if (advance.length !== 1) return idle;
      target = advance[0]!;
      answered = 'advance';
    }
    await this.action(() => this.ui.activate(target));
    return { ...this.receipt('hitl_checked'), answered };
  }

  async diagnose(directory: string | undefined): Promise<LinuxDriverReceipt> {
    if (
      typeof directory !== 'string' ||
      !isAbsolute(directory) ||
      !(await this.bounded(() => stat(directory))).isDirectory()
    )
      throw new DriverFailure('invalid_directory');
    const nodes = await this.bounded(() => this.ui.snapshot());
    const dump =
      nodes
        .slice(0, 5000)
        .filter((item) => item.showing && item.name)
        .map(
          (item) =>
            `${item.role.replace(/[\r\n]/g, ' ').slice(0, 80)}: ${item.name.replace(/[\r\n]/g, ' ').slice(0, 200)}${item.enabled ? '' : ' [disabled]'}`
        )
        .join('\n') + '\n';
    // Never follow an existing dump symlink or collect a screenshot/account data.
    await this.bounded(() =>
      writeFile(join(directory, 'accessibility.txt'), dump, {
        flag:
          constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_TRUNC |
          constants.O_NOFOLLOW,
        mode: 0o600,
      })
    );
    return this.receipt('diagnosed');
  }
}

function validQuestions(
  value: unknown
): value is NonNullable<LinuxDriverPayload['questions']> {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (question: unknown) =>
        typeof question === 'object' &&
        question !== null &&
        'labels' in question &&
        Array.isArray(question.labels) &&
        question.labels.length > 0 &&
        question.labels.every(
          (item: unknown) => typeof item === 'string' && item.trim().length > 0
        )
    )
  );
}

function unsafeQuestionAction(value: string): boolean {
  const text = normalized(value).toLowerCase();
  return UNSAFE_QUESTION.some(
    (name) =>
      text === name.toLowerCase() || text.startsWith(`${name.toLowerCase()} `)
  );
}

function questionOptions(
  nodes: readonly LinuxUiNode[],
  labels: readonly string[],
  wanted: string
): LinuxUiNode[] {
  const options = controls(nodes, () => true, OPTION_ROLES);
  const exact = options.filter((item) => optionNames(item).includes(wanted));
  if (exact.length) return exact;
  const starts = (name: string, value: string) =>
    name === value || name.startsWith(`${value} `);
  return options.filter((item) =>
    optionNames(item).some(
      (name) =>
        starts(name, wanted) &&
        !NOT_OPTION.test(name) &&
        !labels.some(
          (other) => other.length > wanted.length && starts(name, other)
        )
    )
  );
}

function withinContainer(
  byId: ReadonlyMap<string, LinuxUiNode>,
  node: LinuxUiNode,
  id: string
): boolean {
  const visited = new Set<string>();
  let parent = node.parentId;
  while (parent && !visited.has(parent) && visited.size < 64) {
    if (parent === id) return true;
    visited.add(parent);
    parent = byId.get(parent)?.parentId;
  }
  return false;
}

function questionScope(
  nodes: readonly LinuxUiNode[],
  byId: ReadonlyMap<string, LinuxUiNode>,
  target: LinuxUiNode,
  labels: readonly string[]
): string | undefined {
  const visited = new Set<string>();
  let parent = target.parentId;
  while (parent && !visited.has(parent) && visited.size < 64) {
    visited.add(parent);
    const container = byId.get(parent);
    if (
      !container ||
      ['application', 'frame', 'document web', 'document frame'].includes(
        container.role
      )
    )
      return undefined;
    const children = nodes.filter((item) =>
      withinContainer(byId, item, parent!)
    );
    // A nested radio group can have its advance button in the surrounding form.
    // Do not walk out of a complete semantic question into unrelated page chrome.
    const complete = labels.every(
      (value) => questionOptions(children, labels, value).length === 1
    );
    if (
      complete &&
      (!target.selected ||
        controls(children, (name) => ADVANCE.test(name.trim())).length ||
        ['section', 'form', 'dialog'].includes(container.role))
    )
      return parent;
    parent = container.parentId;
  }
  return undefined;
}

/** Account-backed Cowork policy over the native UI seam; the caller owns ui.close(). */
export async function runFirstPartyLinux(
  operation: LinuxDriverOperation,
  payload: LinuxDriverPayload,
  ui: LinuxUi,
  options: { deadlineAt: number; maxActions: number }
): Promise<LinuxDriverReceipt> {
  const driver = new FirstPartyDriver(
    ui,
    options.deadlineAt,
    options.maxActions
  );
  try {
    if (
      !Number.isFinite(options.deadlineAt) ||
      !Number.isInteger(options.maxActions) ||
      options.maxActions < 1 ||
      options.maxActions > 64
    ) {
      throw new DriverFailure('invalid_budget');
    }
    driver.check();
    switch (operation) {
      case 'probe':
        return await driver.probe();
      case 'reset':
        return await driver.reset();
      case 'submit':
        return await driver.submit(payload);
      case 'hitl':
        return await driver.hitl(payload.approveWrites === true);
      case 'answer':
        return await driver.answer(payload.questions);
      case 'decline':
        return await driver.decline();
      case 'stop':
        return await driver.stop();
      case 'diagnose':
        return await driver.diagnose(payload.dir);
      case 'walkthrough':
        // Shows the files the answer presents; never acts on the task.
        return await walkThroughFiles(ui, options);
      default:
        throw new DriverFailure('invalid_operation');
    }
  } catch (error) {
    if (
      (operation === 'hitl' ||
        operation === 'answer' ||
        operation === 'decline') &&
      driver.actions === 0 &&
      error instanceof LinuxUiError &&
      SCAN_INCOMPLETE.has(error.code)
    ) {
      return { ...driver.receipt('hitl_checked'), scan: 'incomplete' };
    }
    const code =
      error instanceof DriverFailure
        ? error.message
        : error instanceof LinuxUiError && TRANSPORT_ERRORS.has(error.code)
          ? error.code
          : 'desktop_driver_failed';
    return { ...driver.receipt('failed'), error: code };
  }
}
