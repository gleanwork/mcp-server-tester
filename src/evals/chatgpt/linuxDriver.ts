/**
 * Bounded ChatGPT setup and submission over AT-SPI. MST owns the app and the
 * draft hand-off.
 *
 * No inference API, shell, arbitrary keyboard input, answer extraction, or
 * action retry. A receipt never carries query text or accessible names. The
 * draft is opened by one request to the MST parent (the `--open-fd` channel);
 * MST performs the codex://new deep-link hand-off and replies with a fixed
 * receipt.
 */
import { createHash } from 'node:crypto';
import { AtspiError } from '../linuxAtspiBus.js';
import { hasLoneSurrogate } from '../urlComponent.js';
import { plainPromptParagraphs } from './promptText.js';
import {
  LINUX_CHATGPT_ERROR_CODES,
  type LinuxChatgptErrorCode,
} from './linuxContract.js';

export class DriverFailure extends Error {}

export type ChatgptSurface = 'chatgpt-work' | 'codex';

const SURFACES: Record<ChatgptSurface, string> = {
  'chatgpt-work': 'ChatGPT Work',
  codex: 'Codex',
};
const MODE_LABELS: Record<ChatgptSurface, string> = {
  'chatgpt-work': `Switch mode, current mode: ${SURFACES['chatgpt-work']}`,
  codex: `Switch mode, current mode: ${SURFACES.codex}`,
};
const ALL_MODE_LABELS = Object.values(MODE_LABELS);
const MENU_LABELS: Record<ChatgptSurface, string> = {
  'chatgpt-work': 'ChatGPT Work Create, learn, and explore',
  codex: 'Codex Build, debug, and ship',
};
const BUTTONS = ['button', 'push button'];
const RUN_LOCATION_TRIGGER = 'Choose where to run this chat';
const RUN_LOCATION_ITEMS = ['menu item', 'check menu item', 'radio button'];
const MODEL_ID = /^gpt-(\d+(?:\.\d+)?)-([a-z]+)(?:-wm)?$/;
const MODEL_BUTTON = /^GPT-\d+(?:\.\d+)? [A-Z][a-z]+(?: .*)?$/;
export const INPUT_LIMIT = 2 * 1024 * 1024;
/**
 * After the one deep-link hand-off the draft usually appears in 1-3 s, but
 * live runs rarely exceeded 10 s. Waiting is read-only; the hand-off is never
 * repeated.
 */
export const DRAFT_POLLS = 300;
/**
 * Read-only settle before a later submission (2 seconds). The previous
 * conversation view never shows the new-chat surface, so this is not a gate.
 */
export const IDLE_POLLS = 20;
/**
 * The app routes each deep link asynchronously and does not order them. If
 * the setup route lands after the first submission's route, it replaces that
 * draft with an empty new chat. Setup observes read-only for 5 seconds after
 * its hand-off so that its route lands first. Nothing is repeated.
 */
export const SETUP_SETTLE_POLLS = 50;
/**
 * A fresh profile can open a model announcement ("Introducing ...") over the
 * main window right after the first-run screens. It is modal: while it is
 * open the window's other controls, the mode switch among them, leave the
 * AT-SPI tree. Its keep-the-model button is the only one MST presses; it
 * never picks the announced model.
 */
const ANNOUNCEMENT_KEEP = 'Continue with current model';
const PROFESSION_ROLES = ['radio button', 'toggle button'];

/** One node of a snapshot. `ancestors` are indices into the same snapshot. */
export interface ChatgptNode {
  ancestors: readonly number[];
  name: string;
  role: string;
  showing: boolean;
  visible: boolean;
  enabled: boolean;
  sensitive: boolean;
  /** An editor role with the EDITABLE state and the Text interface. */
  editable: boolean;
  editableState: boolean;
  editableInterface: boolean;
  textInterface: boolean;
  selected: boolean;
}

/** The native desktop the driver reads and acts on. Every call is bounded. */
export interface ChatgptLinuxDesktop<N extends ChatgptNode = ChatgptNode> {
  /** Fails before any UI action when MST's hand-off channel is missing. */
  requireHelpers(): void;
  /** One complete snapshot of the single ChatGPT app, or [] while it has none. */
  snapshot(): Promise<N[]>;
  /** The first uniquely observed action in preference order. Never retried. */
  activate(control: N, allowed: readonly string[]): Promise<void>;
  /** Composer text with observed paragraph boundaries, at most `limit` UTF-8 bytes. Never exported. */
  text(control: N, limit?: number): Promise<string>;
  /** Optional structural readback; flat-text desktops retain strict text matching. */
  matchesPrompt?(control: N, prompt: string): Promise<boolean>;
  /** One request to MST to open a draft holding `prompt`. Once per process. */
  openPrompt(prompt: string): Promise<void>;
  /** One real mouse click on the profession choice, at its live geometry. */
  selectProfession(nodes: readonly N[], choice: N): Promise<void>;
  /** One real mouse click on a selected control, at its live geometry. */
  clickObservedControl(nodes: readonly N[], control: N): Promise<void>;
  /** One mouse wheel tick over an observed, showing model option. */
  scrollObservedControl(
    nodes: readonly N[],
    control: N,
    direction: 'up' | 'down'
  ): Promise<void>;
  /** One pointer move to an observed model option, without clicking. */
  hoverObservedControl(nodes: readonly N[], control: N): Promise<void>;
}

export interface DriverClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const REAL_CLOCK: DriverClock = {
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))),
};

export function available(node: ChatgptNode, enabled = true): boolean {
  return (
    node.showing &&
    node.visible &&
    (!enabled || (node.enabled && node.sensitive))
  );
}

function controls<N extends ChatgptNode>(
  nodes: readonly N[],
  names: readonly string[],
  roles: readonly string[] = BUTTONS,
  enabled = true
): N[] {
  return nodes.filter(
    (node) =>
      available(node, enabled) &&
      roles.includes(node.role) &&
      names.includes(node.name)
  );
}

export function unique<T>(items: readonly T[], code: string): T {
  if (items.length !== 1) throw new DriverFailure(code);
  return items[0]!;
}

/**
 * Chromium exposes an editable entry and editable paragraphs inside it.
 * Select the containing editor by live ancestry, not role priority or order.
 */
function editorRoots<N extends ChatgptNode>(nodes: readonly N[]): N[] {
  const eligible = new Set<number>();
  nodes.forEach((node, index) => {
    if (available(node) && node.editable) eligible.add(index);
  });
  return nodes.filter(
    (node, index) =>
      eligible.has(index) &&
      !node.ancestors.some((parent) => eligible.has(parent))
  );
}

/** Separate editors (including dialogs) stay ambiguous and cannot authorize input. */
export function composer<N extends ChatgptNode>(nodes: readonly N[]): N {
  return unique(editorRoots(nodes), 'composer_missing_or_ambiguous');
}

/**
 * The composer shows `code` as a code span, so AT-SPI text omits its two
 * backticks. Match exactly that rendering: single backticks, not part of a
 * longer run, around text without backticks or newlines.
 */
const INLINE_CODE = /(?<!`)`([^`\n]+)`(?!`)/g;

/**
 * Plain paragraph equivalence is only available with explicit ordered AT-SPI
 * paragraph evidence. The observed editor maps either one or two input LFs
 * to the same boundary. Never normalize flat text, spaces, or native transcript
 * correlation, and never change the prompt handed to MST.
 */
export function matchesPrompt(
  text: string,
  prompt: string,
  paragraphs?: readonly string[]
): boolean {
  const candidates = new Set([prompt, prompt.replace(INLINE_CODE, '$1')]);
  if (paragraphs === undefined)
    return [...candidates].some(
      (value) => text === value || text === `${value}\n`
    );

  if (
    paragraphs.length < 2 ||
    text !== paragraphs.join('\n') ||
    paragraphs.some((paragraph) => /[\r\n]/u.test(paragraph)) ||
    !plainPromptParagraphs(text)
  )
    return false;
  return [...candidates].some((value) => {
    const expected = plainPromptParagraphs(value);
    return (
      expected?.length === paragraphs.length &&
      expected.every((paragraph, index) => paragraph === paragraphs[index])
    );
  });
}

function sha256(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest();
}

function isErrorCode(code: string): code is LinuxChatgptErrorCode {
  return (LINUX_CHATGPT_ERROR_CODES as readonly string[]).includes(code);
}

/** A receipt's error: only contract codes, never native or private detail. */
export function errorCode(error: unknown): LinuxChatgptErrorCode {
  const code =
    error instanceof DriverFailure
      ? error.message
      : error instanceof AtspiError
        ? error.code
        : undefined;
  return code !== undefined && isErrorCode(code)
    ? code
    : 'desktop_driver_failed';
}

function codeOf(error: unknown): string | undefined {
  return error instanceof DriverFailure
    ? error.message
    : error instanceof AtspiError
      ? error.code
      : undefined;
}

/** Transient while the draft's accessibility tree changes; only predicate reads may tolerate them. */
const TRANSIENT_READS = new Set([
  'composer_missing_or_ambiguous',
  'send_missing_or_ambiguous',
  'composer_text_unavailable',
]);
const SURFACE_OVERLAP = new Set([
  'composer_missing_or_ambiguous',
  'send_missing_or_ambiguous',
]);

export interface DraftState {
  observedSurface: ChatgptSurface | 'unknown' | 'ambiguous';
  composerRootCount: number;
  sendControlCount: number;
  textReadable: boolean;
  textLength?: number;
  textSha256?: string;
  embeddedObjectCount?: number;
  newlineCount?: number;
}

export interface ChatgptReceipt {
  status: 'ready' | 'submitted' | 'failed';
  action_count: number;
  duration_ms: number;
  surface?: ChatgptSurface;
  phase?: string;
  step?: string;
  draftState?: DraftState;
  modelState?: {
    requestedVisible: boolean;
    modelButtonCount: number;
    workReady: boolean;
    draftIntact: boolean;
    pickerOptionCount: number;
    targetOptionShowing: boolean;
    effortOptionCount: number;
    targetOptionSelected: boolean;
    targetButtonTextVisible: boolean;
  };
  error?: LinuxChatgptErrorCode;
}

function isSurface(value: unknown): value is ChatgptSurface {
  return value === 'chatgpt-work' || value === 'codex';
}

function modelDisplay(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new DriverFailure('invalid_model');
  const match = MODEL_ID.exec(value);
  if (!match) throw new DriverFailure('invalid_model');
  return `GPT-${match[1]} ${match[2]![0]!.toUpperCase()}${match[2]!.slice(1)}`;
}

type Predicate<N> = (nodes: N[]) => Promise<boolean> | boolean;

export interface DriverOptions {
  clock?: DriverClock;
  /** Read-only polls after setup's hand-off; tests set 0 to model a late route. */
  setupSettlePolls?: number;
}

export class ChatgptDriver<N extends ChatgptNode = ChatgptNode> {
  readonly started: number;
  readonly deadline: number;
  actions = 0;
  phase: string | undefined;
  step: string | undefined;
  lastSnapshot: N[] | undefined;
  modelState: ChatgptReceipt['modelState'];
  readonly clock: DriverClock;
  private readonly setupSettlePolls: number;

  constructor(
    readonly desktop: ChatgptLinuxDesktop<N>,
    timeoutMs: number,
    readonly maxActions: number,
    options: DriverOptions = {}
  ) {
    this.clock = options.clock ?? REAL_CLOCK;
    this.setupSettlePolls = options.setupSettlePolls ?? SETUP_SETTLE_POLLS;
    this.started = this.clock.now();
    this.deadline = this.started + timeoutMs;
  }

  check(): void {
    if (this.clock.now() >= this.deadline)
      throw new DriverFailure('deadline_exceeded');
  }

  async action(operation: () => Promise<void>): Promise<void> {
    this.check();
    if (this.actions >= this.maxActions)
      throw new DriverFailure('action_budget_exhausted');
    this.actions += 1;
    await operation();
  }

  async click(
    node: N,
    allowed: readonly string[] = ['click', 'press']
  ): Promise<void> {
    await this.action(() => this.desktop.activate(node, allowed));
  }

  async snapshot(): Promise<N[]> {
    this.check();
    const nodes = await this.desktop.snapshot();
    this.lastSnapshot = nodes;
    this.check();
    return nodes;
  }

  /**
   * Polls only: an acknowledged action that does not change state is NOT
   * retried. The cold-app wait gets 30 seconds; all waits share the overall
   * deadline.
   */
  async wait(predicate: Predicate<N>, polls = 100): Promise<N[]> {
    const waitDeadline = Math.min(
      this.deadline,
      this.clock.now() + polls * 100
    );
    let ambiguity: DriverFailure | undefined;
    for (let poll = 0; poll < polls; poll++) {
      let nodes: N[];
      try {
        nodes = await this.snapshot();
      } catch (error) {
        if (codeOf(error) === 'deadline_exceeded' && ambiguity) throw ambiguity;
        throw error;
      }
      if (this.clock.now() >= waitDeadline) break;
      let matched: boolean;
      try {
        matched = await predicate(nodes);
      } catch (error) {
        // Only predicate reads may tolerate transient editor/Send overlap or
        // text RPC failures while the draft's accessibility tree changes.
        // Snapshot failures and every action stay fail-closed, with no retry.
        const code = codeOf(error);
        if (code === undefined || !TRANSIENT_READS.has(code)) throw error;
        ambiguity ??= new DriverFailure(code);
        await this.clock.sleep(
          Math.min(100, Math.max(0, waitDeadline - this.clock.now()))
        );
        continue;
      }
      ambiguity = undefined;
      if (matched) return nodes;
      await this.clock.sleep(
        Math.min(100, Math.max(0, waitDeadline - this.clock.now()))
      );
    }
    if (ambiguity) throw ambiguity;
    throw new DriverFailure('state_transition_unobserved');
  }

  /**
   * Read-only observation for a fixed time. It never acts, matches, or
   * retries, and it shares the overall deadline.
   */
  async settle(polls: number): Promise<void> {
    const settleDeadline = this.clock.now() + polls * 100;
    for (let poll = 0; poll < polls; poll++) {
      await this.snapshot();
      const remaining = settleDeadline - this.clock.now();
      if (remaining <= 0) break;
      await this.clock.sleep(Math.min(100, remaining));
    }
  }

  /**
   * In-memory SHA-256 of the unique composer's text, or undefined. Read-only;
   * it is never exported and it cannot authorize an action.
   */
  async composerDigest(nodes: N[]): Promise<Buffer | undefined> {
    try {
      const roots = editorRoots(nodes);
      if (roots.length !== 1) return undefined;
      const text = await this.desktop.text(roots[0]!);
      return typeof text === 'string' ? sha256(text) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * True only if the last snapshot is a ready surface whose composer text is
   * still exactly the text from before the hand-off (for example, only the
   * empty-chat placeholder). Diagnosis only: nothing is reopened or retried.
   */
  async promptNotApplied(baseline: Buffer | undefined): Promise<boolean> {
    const nodes = this.lastSnapshot;
    if (!baseline || !nodes) return false;
    try {
      if (!this.readyAny(nodes)) return false;
    } catch {
      return false;
    }
    const digest = await this.composerDigest(nodes);
    return digest !== undefined && digest.equals(baseline);
  }

  selected(nodes: readonly N[], surface: ChatgptSurface): boolean {
    const switches = controls(nodes, ALL_MODE_LABELS);
    return switches.length === 1 && switches[0]!.name === MODE_LABELS[surface];
  }

  private cloudLocationItem(nodes: readonly N[]): N[] {
    return nodes.filter(
      (node) =>
        available(node) &&
        RUN_LOCATION_ITEMS.includes(node.role) &&
        (node.name === 'In the cloud' || node.name.startsWith('In the cloud '))
    );
  }

  private locationTriggers(nodes: readonly N[]): N[] {
    return nodes.filter(
      (node) =>
        available(node) &&
        [...BUTTONS, 'toggle button'].includes(node.role) &&
        node.name.startsWith(RUN_LOCATION_TRIGGER)
    );
  }

  private modelButtons(nodes: readonly N[]): N[] {
    return nodes.filter(
      (node) =>
        available(node) &&
        BUTTONS.includes(node.role) &&
        (MODEL_BUTTON.test(node.name) || node.name === 'Select ChatGPT model')
    );
  }

  private modelShownByButton(nodes: readonly N[], requested: string): boolean {
    return nodes.some(
      (button, index) =>
        available(button) &&
        BUTTONS.includes(button.role) &&
        (MODEL_BUTTON.test(button.name) ||
          button.name === 'Select ChatGPT model') &&
        (button.name === requested ||
          button.name.startsWith(`${requested} `) ||
          nodes.some(
            (child) =>
              available(child, false) &&
              child.ancestors.includes(index) &&
              child.name.startsWith(requested)
          ))
    );
  }

  private modelCheckedInPicker(
    nodes: readonly N[],
    requested: string
  ): boolean {
    return (
      nodes.filter(
        (node) =>
          node.role === 'radio menu item' &&
          node.name === requested &&
          node.selected
      ).length === 1
    );
  }

  private async closeModelPicker(nodes: N[], prompt: string): Promise<N[]> {
    this.step = 'model-close';
    await this.action(() =>
      this.desktop.clickObservedControl(
        nodes,
        unique(this.modelButtons(nodes), 'model_missing_or_ambiguous')
      )
    );
    return this.wait(
      async (ns) =>
        !ns.some(
          (node) =>
            available(node) &&
            node.role === 'radio menu item' &&
            MODEL_BUTTON.test(node.name)
        ) &&
        this.ready(ns, 'chatgpt-work') &&
        (await this.draftMatches(composer(ns), prompt))
    );
  }

  /** Select the exact Work model in the native picker before sending a draft. */
  async selectModel(
    nodes: N[],
    requested: string,
    prompt: string
  ): Promise<N[]> {
    const current = unique(
      this.modelButtons(nodes),
      'model_missing_or_ambiguous'
    );
    if (this.modelShownByButton(nodes, requested)) return nodes;
    this.step = 'model-open';
    await this.action(() => this.desktop.clickObservedControl(nodes, current));
    const menu = await this.wait(
      (ns) => controls(ns, ['Select model'], ['menu item']).length === 1
    );
    const openPicker = unique(
      controls(menu, ['Select model'], ['menu item']),
      'model_missing_or_ambiguous'
    );
    await this.action(() =>
      this.desktop.clickObservedControl(menu, openPicker)
    );
    let picker: N[];
    try {
      picker = await this.wait(
        (ns) =>
          ns.filter(
            (node) =>
              node.visible &&
              node.enabled &&
              node.sensitive &&
              node.role === 'radio menu item' &&
              node.name === requested
          ).length === 1,
        30
      );
    } catch (error) {
      if (codeOf(error) === 'state_transition_unobserved')
        throw new DriverFailure('model_unavailable');
      throw error;
    }
    if (this.modelCheckedInPicker(picker, requested))
      return this.closeModelPicker(picker, prompt);
    let scrolled = false;
    let stalledScrolls = 0;
    for (let scrolls = 0; scrolls < 12; scrolls++) {
      const options = picker.filter(
        (node) =>
          node.visible &&
          node.enabled &&
          node.sensitive &&
          node.role === 'radio menu item' &&
          MODEL_BUTTON.test(node.name)
      );
      const targetIndex = options.findIndex((node) => node.name === requested);
      if (targetIndex < 0) throw new DriverFailure('model_unavailable');
      if (available(options[targetIndex]!)) break;
      const showing = options.flatMap((node, index) =>
        available(node) ? [index] : []
      );
      if (!showing.length) throw new DriverFailure('model_unavailable');
      const first = showing[0]!;
      const last = showing[showing.length - 1]!;
      const direction =
        targetIndex > last ? 'down' : targetIndex < first ? 'up' : undefined;
      if (!direction) throw new DriverFailure('model_unavailable');
      const anchor = options[direction === 'down' ? last : first]!;
      const before = showing.map((index) => options[index]!.name).join('|');
      this.step = 'model-scroll';
      await this.action(() =>
        this.desktop.scrollObservedControl(picker, anchor, direction)
      );
      scrolled = true;
      try {
        picker = await this.wait((ns) => {
          const visible = ns.filter(
            (node) =>
              available(node) &&
              node.role === 'radio menu item' &&
              MODEL_BUTTON.test(node.name)
          );
          return (
            visible.some((node) => node.name === requested) ||
            visible.map((node) => node.name).join('|') !== before
          );
        }, 10);
      } catch (error) {
        if (codeOf(error) !== 'state_transition_unobserved') throw error;
        // A wheel tick can be lost while the native picker animates. Refresh
        // its observed state before attempting another tick; never infer that
        // the requested model was selected from a mouse action alone.
        picker = await this.snapshot();
        const refreshed = picker.filter((node) =>
          available(node) && node.role === 'radio menu item' &&
          MODEL_BUTTON.test(node.name)
        );
        if (refreshed.some((node) => node.name === requested) ||
            refreshed.map((node) => node.name).join('|') !== before) {
          stalledScrolls = 0;
          continue;
        }
        if (++stalledScrolls >= 3) throw new DriverFailure('model_unavailable');
        continue;
      }
      stalledScrolls = 0;
    }
    if (scrolled) {
      // The picker animates after a wheel event. Refresh the target before its
      // sole click so a stale accessibility rectangle cannot authorize it.
      await this.clock.sleep(400);
      picker = await this.snapshot();
    }
    const item = unique(
      picker.filter(
        (node) =>
          available(node) &&
          node.role === 'radio menu item' &&
          node.name === requested
      ),
      'model_unavailable'
    );
    this.step = 'model-hover';
    await this.action(() => this.desktop.hoverObservedControl(picker, item));
    let afterModel: N[] | undefined;
    try {
      afterModel = await this.wait(
        (ns) =>
          this.modelCheckedInPicker(ns, requested) ||
          this.modelButtons(ns).some(
            (button) =>
              button.name === requested ||
              button.name.startsWith(`${requested} `)
          ) ||
          ns.some((node) => available(node) && node.name === 'Medium'),
        15
      );
    } catch (error) {
      if (codeOf(error) !== 'state_transition_unobserved') throw error;
    }
    if (!afterModel) {
      picker = await this.snapshot();
      const refreshed = unique(
        picker.filter(
          (node) =>
            available(node) &&
            node.role === 'radio menu item' &&
            node.name === requested
        ),
        'model_unavailable'
      );
      this.step = 'model-select';
      await this.action(() =>
        this.desktop.clickObservedControl(picker, refreshed)
      );
      afterModel = await this.wait(
        (ns) =>
          this.modelCheckedInPicker(ns, requested) ||
          this.modelButtons(ns).some(
            (button) =>
              button.name === requested ||
              button.name.startsWith(`${requested} `)
          ) ||
          ns.some((node) => available(node) && node.name === 'Medium')
      );
    }
    if (
      !this.modelCheckedInPicker(afterModel, requested) &&
      !this.modelButtons(afterModel).some(
        (button) =>
          button.name === requested || button.name.startsWith(`${requested} `)
      )
    ) {
      const effort = unique(
        afterModel.filter((node) => available(node) && node.name === 'Medium'),
        'model_unavailable'
      );
      this.step = 'model-effort-select';
      await this.action(() =>
        this.desktop.clickObservedControl(afterModel, effort)
      );
    }
    this.step = 'model-verify';
    try {
      const verified = await this.wait(async (ns) => {
        const selected = this.modelButtons(ns);
        return (
          selected.length === 1 &&
          (this.modelShownByButton(ns, requested) ||
            this.modelCheckedInPicker(ns, requested)) &&
          this.ready(ns, 'chatgpt-work') &&
          (await this.draftMatches(composer(ns), prompt))
        );
      });
      return this.modelCheckedInPicker(verified, requested)
        ? await this.closeModelPicker(verified, prompt)
        : verified;
    } catch (error) {
      if (codeOf(error) === 'state_transition_unobserved') {
        const last = this.lastSnapshot ?? [];
        const buttons = this.modelButtons(last);
        let draftIntact = false;
        let workReady = false;
        try {
          draftIntact = await this.draftMatches(composer(last), prompt);
          workReady = this.ready(last, 'chatgpt-work');
        } catch {
          // Failure diagnostics never authorize a retry.
        }
        this.modelState = {
          requestedVisible: buttons.some(
            (button) =>
              button.name === requested ||
              button.name.startsWith(`${requested} `)
          ),
          modelButtonCount: buttons.length,
          workReady,
          draftIntact,
          pickerOptionCount: last.filter(
            (node) =>
              available(node) &&
              node.role === 'radio menu item' &&
              MODEL_BUTTON.test(node.name)
          ).length,
          targetOptionShowing: last.some(
            (node) =>
              available(node) &&
              node.role === 'radio menu item' &&
              node.name === requested
          ),
          effortOptionCount: last.filter(
            (node) =>
              available(node) &&
              /^(Low|Medium|High|Extra high|Max)$/.test(node.name)
          ).length,
          targetOptionSelected: last.some(
            (node) =>
              node.role === 'radio menu item' &&
              node.name === requested &&
              node.selected
          ),
          targetButtonTextVisible: last.some(
            (button, index) =>
              BUTTONS.includes(button.role) &&
              (MODEL_BUTTON.test(button.name) ||
                button.name === 'Select ChatGPT model') &&
              last.some(
                (child) =>
                  available(child, false) &&
                  child.ancestors.includes(index) &&
                  child.name.startsWith(requested)
              )
          ),
        };
        throw new DriverFailure('model_not_selected');
      }
      throw error;
    }
  }

  /** Select Cloud, then verify the menu and unchanged draft before Send. */
  async selectCloudLocation(nodes: N[], prompt: string): Promise<N[]> {
    const trigger = unique(
      this.locationTriggers(nodes),
      'work_location_missing_or_ambiguous'
    );
    this.step = 'work-location-open';
    await this.action(() => this.desktop.clickObservedControl(nodes, trigger));
    let menu = await this.wait((ns) => this.cloudLocationItem(ns).length === 1);
    const cloud = unique(
      this.cloudLocationItem(menu),
      'work_location_missing_or_ambiguous'
    );
    this.step = 'work-location-select';
    await this.action(() => this.desktop.clickObservedControl(menu, cloud));
    nodes = await this.wait(
      (ns) =>
        this.cloudLocationItem(ns).length === 0 &&
        this.locationTriggers(ns).length === 1 &&
        this.ready(ns, 'chatgpt-work')
    );
    const reopen = unique(
      this.locationTriggers(nodes),
      'work_location_missing_or_ambiguous'
    );
    this.step = 'work-location-verify';
    await this.action(() => this.desktop.clickObservedControl(nodes, reopen));
    menu = await this.wait((ns) => this.cloudLocationItem(ns).length === 1);
    // This app version draws the selected checkmark as an icon but does not
    // expose its checked state through AT-SPI. The collector later requires a
    // fresh Cloud-origin task for the exact prompt on this pinned account.
    unique(this.cloudLocationItem(menu), 'work_location_missing_or_ambiguous');
    const close = unique(
      this.locationTriggers(menu),
      'work_location_missing_or_ambiguous'
    );
    this.step = 'work-location-close';
    await this.action(() => this.desktop.clickObservedControl(menu, close));
    return this.wait(
      async (ns) =>
        this.cloudLocationItem(ns).length === 0 &&
        this.ready(ns, 'chatgpt-work') &&
        controls(ns, ['Send']).length === 1 &&
        (await this.draftMatches(composer(ns), prompt))
    );
  }

  async selectSurface(
    nodes: N[],
    surface: ChatgptSurface,
    allowWorkDialog = false
  ): Promise<N[]> {
    if (this.selected(nodes, surface)) return nodes;
    const toggle = unique(
      controls(nodes, ALL_MODE_LABELS),
      'mode_missing_or_ambiguous'
    );
    this.step = 'mode-open';
    await this.action(() => this.desktop.clickObservedControl(nodes, toggle));
    const menu = await this.wait(
      (ns) => controls(ns, [MENU_LABELS[surface]], ['menu item']).length > 0
    );
    const item = unique(
      controls(menu, [MENU_LABELS[surface]], ['menu item']),
      'surface_item_ambiguous'
    );
    this.step = 'mode-select';
    await this.action(() => this.desktop.clickObservedControl(menu, item));
    return this.wait(
      (ns) =>
        this.selected(ns, surface) ||
        (allowWorkDialog &&
          surface === 'chatgpt-work' &&
          controls(ns, ['Switch to Work']).length > 0)
    );
  }

  /** Only in a snapshot already taken, so it adds no polls; one click, never retried. */
  async dismissAnnouncement(nodes: N[]): Promise<N[]> {
    const keep = controls(nodes, [ANNOUNCEMENT_KEEP]);
    if (!keep.length) return nodes;
    await this.click(unique(keep, 'announcement_ambiguous'));
    return this.wait(
      (ns) =>
        !controls(ns, [ANNOUNCEMENT_KEEP]).length &&
        controls(ns, ALL_MODE_LABELS).length > 0
    );
  }

  ready(nodes: readonly N[], surface: ChatgptSurface): boolean {
    if (!this.selected(nodes, surface)) return false;
    const editors = editorRoots(nodes);
    const sends = controls(nodes, ['Send'], BUTTONS, false);
    if (!editors.length || !sends.length) return false;
    unique(editors, 'composer_missing_or_ambiguous');
    unique(sends, 'send_missing_or_ambiguous');
    return true;
  }

  /** A new Work chat may show Voice until a draft makes Send visible. */
  draftable(nodes: readonly N[], surface: ChatgptSurface): boolean {
    if (!this.selected(nodes, surface)) return false;
    const editors = editorRoots(nodes);
    if (!editors.length) return false;
    unique(editors, 'composer_missing_or_ambiguous');
    if (controls(nodes, ['Send'], BUTTONS, false).length > 1)
      throw new DriverFailure('send_missing_or_ambiguous');
    return true;
  }

  /** Python's `any(...)`: stops at the first surface that is ready. */
  readyAny(nodes: readonly N[]): boolean {
    return (Object.keys(SURFACES) as ChatgptSurface[]).some((candidate) =>
      this.ready(nodes, candidate)
    );
  }

  async prepare(surface: unknown): Promise<ChatgptReceipt> {
    if (!isSurface(surface)) throw new DriverFailure('invalid_surface');
    this.desktop.requireHelpers();
    this.phase = 'waiting-for-initial-ui';
    const firstScreens = [
      'Leave a note on my Desktop',
      'Go to ChatGPT',
      ANNOUNCEMENT_KEEP,
      'Switch to Work',
      ...ALL_MODE_LABELS,
    ];
    let nodes = await this.wait(
      (ns) =>
        controls(ns, ['Engineering'], PROFESSION_ROLES).length > 0 ||
        controls(ns, firstScreens).length > 0,
      300
    );
    const engineering = controls(nodes, ['Engineering'], PROFESSION_ROLES);
    if (engineering.length) {
      this.phase = 'profession-selected';
      const choice = unique(engineering, 'profession_ambiguous');
      if (!choice.selected) {
        const observed = nodes;
        await this.action(() =>
          this.desktop.selectProfession(observed, choice)
        );
      }
      // Chromium can keep the checked bit stale after a real selection.
      // Observe the same profession page and enabled Continue, not that bit.
      this.phase = 'continue-ready';
      nodes = await this.wait(
        (ns) =>
          controls(ns, ['Engineering'], PROFESSION_ROLES).length === 1 &&
          controls(ns, ['Continue']).length > 0
      );
      await this.click(
        unique(controls(nodes, ['Continue']), 'continue_missing_or_ambiguous')
      );
      this.phase = 'intro-dismiss';
      nodes = await this.wait(
        (ns) =>
          !controls(ns, ['Engineering'], PROFESSION_ROLES).length &&
          controls(ns, firstScreens).length > 0
      );
    }
    this.phase = 'intro-dismiss';
    // Only skip the observed, specific product-introduction screen.
    if (
      controls(nodes, ['Leave a note on my Desktop']).length &&
      controls(nodes, ['Turn this spreadsheet into a chart']).length
    ) {
      await this.click(
        unique(controls(nodes, ['Skip']), 'skip_missing_or_ambiguous')
      );
      nodes = await this.wait(
        (ns) => controls(ns, ['Go to ChatGPT']).length > 0
      );
    }
    if (
      controls(nodes, ['Go to ChatGPT']).length &&
      controls(nodes, ['Keep setting up']).length
    ) {
      await this.click(
        unique(
          controls(nodes, ['Go to ChatGPT']),
          'intro_confirmation_ambiguous'
        )
      );
      nodes = await this.wait(
        (ns) => controls(ns, [ANNOUNCEMENT_KEEP, ...ALL_MODE_LABELS]).length > 0
      );
    }
    this.phase = 'announcement';
    nodes = await this.dismissAnnouncement(nodes);
    this.phase = 'surface';
    if (surface === 'chatgpt-work') {
      const workAccess = controls(nodes, ['Switch to Work']);
      if (workAccess.length) {
        this.step = 'work-access';
        await this.action(() =>
          this.desktop.clickObservedControl(
            nodes,
            unique(workAccess, 'surface_item_ambiguous')
          )
        );
        nodes = await this.wait(
          (ns) => controls(ns, ALL_MODE_LABELS).length > 0
        );
      }
    }
    nodes = await this.selectSurface(nodes, surface, true);
    if (surface === 'chatgpt-work') {
      // The plan dialog can appear after the mode switch acknowledges selection.
      nodes = await this.wait(
        (ns) =>
          controls(ns, ['Switch to Work']).length > 0 ||
          this.draftable(ns, surface),
        DRAFT_POLLS
      );
      const workAccess = controls(nodes, ['Switch to Work']);
      if (workAccess.length) {
        this.step = 'work-access';
        await this.action(() =>
          this.desktop.clickObservedControl(
            nodes,
            unique(workAccess, 'surface_item_ambiguous')
          )
        );
      }
    }
    this.phase = 'composer';
    this.step = undefined;
    await this.wait((ns) => this.draftable(ns, surface));
    this.step = 'draft-open';
    await this.action(() => this.desktop.openPrompt(''));
    this.step = 'draft-surface';
    // The pre-hand-off UI is already ready, so readiness cannot show that the
    // setup route landed. Wait read-only so it cannot replace the first draft.
    await this.settle(this.setupSettlePolls);
    // Setup has no user prompt to match. A new chat can expose a visible
    // placeholder as Text; ready means controls and surface, not verified
    // emptiness.
    nodes = await this.wait(
      (ns) =>
        (Object.keys(SURFACES) as ChatgptSurface[]).some((candidate) =>
          this.draftable(ns, candidate)
        ) || controls(ns, [ANNOUNCEMENT_KEEP]).length > 0,
      DRAFT_POLLS
    );
    // The announcement can open late, over the draft: the settle has seen it by now.
    nodes = await this.dismissAnnouncement(nodes);
    await this.selectSurface(nodes, surface);
    this.step = 'draft-readback';
    await this.wait((ns) => this.draftable(ns, surface));
    this.step = undefined;
    return this.receipt('ready', surface);
  }

  private async draftMatches(control: N, prompt: string): Promise<boolean> {
    return this.desktop.matchesPrompt
      ? this.desktop.matchesPrompt(control, prompt)
      : matchesPrompt(await this.desktop.text(control), prompt);
  }

  async submit(
    prompt: unknown,
    surface: unknown,
    workLocation?: unknown,
    model?: unknown
  ): Promise<ChatgptReceipt> {
    if (typeof prompt !== 'string' || !prompt.trim())
      throw new DriverFailure('invalid_prompt');
    if (!isSurface(surface)) throw new DriverFailure('invalid_surface');
    if (
      workLocation !== undefined &&
      (workLocation !== 'cloud' || surface !== 'chatgpt-work')
    )
      throw new DriverFailure('invalid_work_location');
    const requestedModel = modelDisplay(model);
    if (requestedModel && surface !== 'chatgpt-work')
      throw new DriverFailure('invalid_model');
    this.desktop.requireHelpers();
    // Setup ran once for the batch. A visible switch in another mode blocks
    // submission. After a previous turn the app stays on that conversation,
    // which has no mode switch. The case deep link opens a new chat; the
    // draft checks below verify the surface and exact prompt before the one
    // send. Nothing is sent here.
    this.phase = 'surface';
    let nodes = await this.snapshot();
    if (
      controls(nodes, ALL_MODE_LABELS).length &&
      !this.selected(nodes, surface)
    )
      throw new DriverFailure('surface_mismatch');
    let initialReady: boolean;
    try {
      initialReady = this.ready(nodes, surface);
    } catch (error) {
      if (!SURFACE_OVERLAP.has(codeOf(error) ?? '')) throw error;
      // The first snapshot can straddle a renderer transition too. Give it
      // the same read-only settle; persistent ambiguity blocks actions.
      nodes = await this.wait((ns) => this.ready(ns, surface), IDLE_POLLS);
      initialReady = true;
    }
    if (!initialReady) {
      // Brief read-only settle only; a conversation view never becomes ready.
      try {
        nodes = await this.wait((ns) => this.ready(ns, surface), IDLE_POLLS);
      } catch (error) {
        const code = codeOf(error) ?? '';
        if (
          code !== 'state_transition_unobserved' &&
          !SURFACE_OVERLAP.has(code)
        )
          throw error;
        nodes = this.lastSnapshot ?? nodes;
      }
      if (
        controls(nodes, ALL_MODE_LABELS).length &&
        !this.selected(nodes, surface)
      )
        throw new DriverFailure('surface_mismatch');
    }
    this.phase = 'composer';
    const baseline = await this.composerDigest(nodes);
    this.step = 'draft-open';
    await this.action(() => this.desktop.openPrompt(prompt));
    this.step = 'draft-surface';
    try {
      nodes = await this.wait(
        async (ns) =>
          this.readyAny(ns) && (await this.draftMatches(composer(ns), prompt)),
        DRAFT_POLLS
      );
    } catch (error) {
      // Same fail-closed outcome; a more specific code when the app never
      // applied the prompt. No reopen, refill, or typing.
      if (
        codeOf(error) === 'state_transition_unobserved' &&
        (await this.promptNotApplied(baseline))
      )
        throw new DriverFailure('draft_prompt_not_applied');
      throw error;
    }
    // A deep link may change mode. One fixed UI selection is allowed, but it
    // must preserve the draft. Never reopen, refill, or fall back on loss.
    await this.selectSurface(nodes, surface);
    this.step = 'draft-readback';
    nodes = await this.wait(
      async (ns) =>
        this.ready(ns, surface) &&
        (await this.draftMatches(composer(ns), prompt)) &&
        controls(ns, ['Send']).length === 1
    );
    if (workLocation === 'cloud')
      nodes = await this.selectCloudLocation(nodes, prompt);
    if (requestedModel)
      nodes = await this.selectModel(nodes, requestedModel, prompt);
    // Exactly one send. No retry, Enter fallback, or resubmission on a missing transcript.
    this.step = 'send';
    await this.action(() =>
      this.desktop.clickObservedControl(
        nodes,
        unique(controls(nodes, ['Send']), 'send_missing_or_ambiguous')
      )
    );
    this.step = undefined;
    return this.receipt('submitted', surface);
  }

  /**
   * Failure-only, read-only evidence from the last complete snapshot. Never
   * serializes nodes, names, URLs, prompt or config values, or error detail.
   */
  async draftState(): Promise<DraftState | undefined> {
    const nodes = this.lastSnapshot;
    if (!nodes) return undefined;
    const roots = editorRoots(nodes);
    const switches = controls(nodes, ALL_MODE_LABELS);
    let observed: DraftState['observedSurface'] = 'unknown';
    if (switches.length > 1) observed = 'ambiguous';
    else if (switches.length === 1)
      observed =
        (Object.keys(MODE_LABELS) as ChatgptSurface[]).find(
          (surface) => MODE_LABELS[surface] === switches[0]!.name
        ) ?? 'unknown';
    const state: DraftState = {
      observedSurface: observed,
      composerRootCount: roots.length,
      sendControlCount: controls(nodes, ['Send'], BUTTONS, false).length,
      textReadable: false,
    };
    if (roots.length !== 1) return state;
    try {
      const text = await this.desktop.text(roots[0]!, INPUT_LIMIT);
      if (typeof text !== 'string') return state;
      const points = [...text];
      if (points.length > INPUT_LIMIT) return state;
      if (hasLoneSurrogate(text)) return state;
      const encoded = Buffer.from(text, 'utf8');
      if (encoded.length > INPUT_LIMIT) return state;
      // Length and counts are Unicode code points; the hash is exact UTF-8 bytes.
      return {
        ...state,
        textReadable: true,
        textLength: points.length,
        textSha256: createHash('sha256').update(encoded).digest('hex'),
        embeddedObjectCount: points.filter((char) => char === '\ufffc').length,
        newlineCount: points.filter((char) => char === '\n').length,
      };
    } catch {
      // Diagnostics must not replace the original failure or expose its text.
      return state;
    }
  }

  async receipt(
    status: ChatgptReceipt['status'],
    surface?: ChatgptSurface
  ): Promise<ChatgptReceipt> {
    const draftState =
      status === 'failed' ? await this.draftState() : undefined;
    return {
      status,
      action_count: this.actions,
      duration_ms: Math.max(0, this.clock.now() - this.started),
      ...(surface ? { surface } : {}),
      ...(status === 'failed' && this.phase ? { phase: this.phase } : {}),
      ...(status === 'failed' && this.step ? { step: this.step } : {}),
      ...(draftState ? { draftState } : {}),
      ...(status === 'failed' && this.modelState
        ? { modelState: this.modelState }
        : {}),
    };
  }
}
