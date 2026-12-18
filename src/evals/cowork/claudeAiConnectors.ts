import { z } from 'zod';
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { describeError } from '../../utils/describeError.js';
import { surfacedTools } from '../claudeCodeEvents.js';
import { CoworkSetupMismatchError } from './interaction.js';
import { storedPromptSha256 } from './storedPrompt.js';

const ToolPolicySchema = z.enum(['allow', 'ask', 'block', 'inherit']);
export const CloudConnectorsSchema = z
  .object({
    default: z.enum(['block', 'inherit']).default('block'),
    servers: z
      .record(
        z.string(),
        z
          .object({
            policy: z
              .enum(['read-only', 'allow-all', 'ask', 'block', 'inherit'])
              .default('read-only'),
            tools: z.record(z.string(), ToolPolicySchema).default({}),
          })
          .strict()
      )
      .default({}),
    failOnApproval: z.boolean().default(true),
    /**
     * How the session check treats a connector catalog that differs from the
     * one the run prepared against. `fail` (the default) fails the trial;
     * `record` records listed-only and unloaded tools and fails only on what
     * the policy can't vouch for (see `verifyCloudConnectorEvents`).
     */
    catalogDrift: z.enum(['fail', 'record']).default('fail'),
  })
  .strict();
export type CloudConnectorConfig = z.input<typeof CloudConnectorsSchema>;
type CatalogDriftMode = z.output<typeof CloudConnectorsSchema>['catalogDrift'];
export type PermissionPatch = Record<string, boolean | null>;
export const CloudPermissionStateSchema = z.object({
  accountId: z.string().min(1),
  organizationId: z.string().min(1),
  permissions: z.record(z.string(), z.boolean()),
});
export type CloudPermissionState = z.infer<typeof CloudPermissionStateSchema>;
export const CloudConnectorSnapshotSchema = CloudPermissionStateSchema.extend({
  servers: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      nativeName: z.string().min(1),
      url: z.string().optional(),
      connectionState: z.string().nullable(),
      toolDiscoveryError: z.string().optional(),
      tools: z.array(
        z.object({
          name: z.string().min(1),
          enabledKey: z.string().min(1),
          approvalKey: z.string().min(1),
          readOnly: z.boolean().optional(),
          maxPermission: z.string().nullable().optional(),
          defaultPermission: z.string().nullable().optional(),
        })
      ),
    })
  ),
});
export type CloudConnectorSnapshot = z.infer<
  typeof CloudConnectorSnapshotSchema
>;
export interface CloudConnectorPlan {
  accountId: string;
  organizationId: string;
  patch: PermissionPatch;
  allowedTools: string[];
  blockedTools: string[];
  managedServers: string[];
  /**
   * Blocked connected servers claude.ai wouldn't list tools for: the plan
   * turns off every key the account has for them, but can't prove those are
   * all their tools. Any of their tools in a session fails the trial.
   */
  uninventoriedServers: string[];
  serverDisplayNames: Record<string, string>;
  failOnApproval: boolean;
  catalogDrift: CatalogDriftMode;
}

/** Resolve names once; every permission is set with the server's actual keys. */
export function planCloudConnectors(
  snapshot: CloudConnectorSnapshot,
  input: CloudConnectorConfig
): CloudConnectorPlan {
  const config = CloudConnectorsSchema.parse(input);
  const selections = new Map<
    string,
    z.output<typeof CloudConnectorsSchema>['servers'][string]
  >();
  for (const [selector, settings] of Object.entries(config.servers)) {
    const matches = snapshot.servers.filter(
      (s) => s.id === selector || s.name === selector
    );
    if (matches.length !== 1)
      throw new Error(
        `Connector ${selector} is unknown or ambiguous; use its exact ID.`
      );
    const server = matches[0]!;
    if (selections.has(server.id))
      throw new Error(`Connector ${server.name} was selected twice.`);
    if (
      !['block', 'inherit'].includes(settings.policy) &&
      server.connectionState !== 'connected'
    )
      throw new Error(
        `Connector ${server.name} is not connected; complete its sign-in first.`
      );
    if (
      !['block', 'inherit'].includes(settings.policy) &&
      server.toolDiscoveryError
    )
      throw new Error(
        `Cannot configure ${server.name}: ${server.toolDiscoveryError}`
      );
    for (const tool of Object.keys(settings.tools)) {
      if (!server.tools.some((t) => t.name === tool))
        throw new Error(`Unknown tool ${server.name}/${tool}.`);
    }
    selections.set(server.id, settings);
  }
  const patch: PermissionPatch = {};
  const allowedTools: string[] = [];
  const blockedTools: string[] = [];
  const managedServers: string[] = [];
  const uninventoriedServers: string[] = [];
  const nativeNames = new Set<string>();
  for (const server of snapshot.servers) {
    if (server.connectionState === 'connected') {
      if (nativeNames.has(server.nativeName))
        throw new Error(
          `Ambiguous native connector name ${server.nativeName}.`
        );
      nativeNames.add(server.nativeName);
    }
    const selected = selections.get(server.id);
    const policy = selected?.policy ?? config.default;
    // claude.ai lists a connector's tools apart from how a session loads
    // them, so a failed listing doesn't prove a session gets none. Block every
    // key the account has for the server (below), and let verification fail
    // a trial whose session exposes any of its tools.
    if (
      policy === 'block' &&
      server.connectionState === 'connected' &&
      server.toolDiscoveryError !== undefined
    )
      uninventoriedServers.push(server.nativeName);
    if (policy !== 'inherit') managedServers.push(server.nativeName);
    // Also block stale keys for excluded servers, including old tool versions.
    if (policy === 'block') {
      for (const key of Object.keys(snapshot.permissions)) {
        if (key.startsWith(`${server.id}:`)) patch[key] = false;
      }
    }
    for (const tool of server.tools) {
      if (
        !tool.enabledKey.startsWith(`${server.id}:`) ||
        !tool.approvalKey.startsWith(`${server.id}:`) ||
        tool.enabledKey === tool.approvalKey
      )
        throw new Error(
          `Invalid permission keys for ${server.name}/${tool.name}.`
        );
      const mode =
        selected?.tools[tool.name] ??
        (policy === 'read-only'
          ? tool.readOnly === true
            ? 'allow'
            : 'block'
          : policy === 'allow-all'
            ? 'allow'
            : policy);
      if (mode === 'inherit') continue;
      if (mode !== 'block' && server.connectionState !== 'connected')
        throw new Error(`Connector ${server.name} is not connected.`);
      if (mode !== 'block' && tool.maxPermission != null) {
        const max = tool.maxPermission;
        const permitted =
          mode === 'ask'
            ? ['ask', 'allow', 'always_allow'].includes(max)
            : ['allow', 'always_allow'].includes(max);
        if (!permitted)
          throw new Error(
            `Organization policy prevents ${mode} for ${server.name}/${tool.name}.`
          );
      }
      if (mode === 'ask' && config.failOnApproval)
        throw new Error('An ask policy requires failOnApproval: false.');
      patch[tool.enabledKey] = mode !== 'block';
      patch[tool.approvalKey] = mode === 'allow';
      // A tool's approval key names one version of it (a hash suffix). A
      // session can run another version than the inventory lists, and asks
      // for approval when that version's key isn't set: give every version
      // of the same tool already in the settings the same decision.
      const versions = `${server.id}:${tool.name}-`;
      for (const key of Object.keys(snapshot.permissions)) {
        if (
          key.startsWith(versions) &&
          /^[0-9a-f]{32}$/.test(key.slice(versions.length))
        )
          patch[key] = mode === 'allow';
      }
      const native = `mcp__${server.nativeName}__${tool.name}`;
      if (mode === 'block') blockedTools.push(native);
      else allowedTools.push(native);
    }
  }
  return {
    accountId: snapshot.accountId,
    organizationId: snapshot.organizationId,
    patch,
    allowedTools: allowedTools.sort(),
    blockedTools: blockedTools.sort(),
    managedServers,
    uninventoriedServers,
    serverDisplayNames: Object.fromEntries(
      snapshot.servers.map((server) => [server.nativeName, server.name])
    ),
    failOnApproval: config.failOnApproval,
    catalogDrift: config.catalogDrift,
  };
}

/** One submitted cloud task. An unbound task cannot be proved complete. */
export interface CloudConnectorTask {
  startedAt: string;
  sessionId?: string;
}

/** Use only when the adapter proves rejection BEFORE permission PATCH dispatch. */
export class CloudPermissionWriteNotSentError extends Error {
  override name = 'CloudPermissionWriteNotSentError';
}

export interface CloudConnectorIO {
  inspect(): Promise<CloudConnectorSnapshot>;
  read(): Promise<CloudPermissionState>;
  patch(
    identity: Pick<CloudPermissionState, 'accountId' | 'organizationId'>,
    patch: PermissionPatch,
    expected: PermissionPatch
  ): Promise<void>;
  /** Provider evidence must prove this exact bound task is no longer running. */
  assertTaskComplete?(task: CloudConnectorTask): Promise<void>;
  /**
   * Ends this bound task when it has no terminal result (skipping a question
   * that holds it, then stopping it), without approving or answering.
   * Completion is still proved separately by `assertTaskComplete`.
   */
  settleTask?(task: CloudConnectorTask): Promise<void>;
  /**
   * The cloud sessions whose first prompt claude.ai shows at or after
   * `sinceMs`: the candidates for a task begun then but never bound.
   */
  findTaskSessions?(
    sinceMs: number
  ): Promise<Array<{ sessionId: string; initialMessage: string }>>;
}

/** How long after a task began a submit would have shown its session. */
export const UNBOUND_TASK_GRACE_MS = 60_000;

const PermissionPatchSchema = z.record(z.string(), z.boolean().nullable());
const CloudSessionIdSchema = z.string().regex(/^cse_[0-9A-Za-z_]+$/);
const PendingTaskSchema = z
  .object({
    startedAt: z.string().datetime(),
    sessionId: CloudSessionIdSchema.optional(),
    /** Identifies the task's session if its binding is lost. */
    promptSha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  })
  .strict();
type PendingTask = z.infer<typeof PendingTaskSchema>;
/** A named task's ID: who began it, such as one shard of a round. */
const TaskIdSchema = z.string().regex(/^[0-9A-Za-z_.:-]{1,100}$/);
/**
 * v2 retains immutable restoration facts alongside unresolved writes/tasks.
 * One task at a time is `pendingTask`. Tasks begun at once on one
 * configuration, each under its own ID, are `tasks` (ADR 0019), and the
 * sessions of those proved complete are `settledSessions`, so recovering
 * one never mistakes another's session for an unknown one. A journal with
 * neither is the one-task journal earlier builds write and read.
 */
const JournalSchema = z
  .object({
    version: z.literal(2),
    accountId: z.string().min(1),
    organizationId: z.string().min(1),
    original: PermissionPatchSchema,
    applied: PermissionPatchSchema,
    pendingWrite: z
      .object({
        purpose: z.enum(['configure', 'restore']),
        patch: PermissionPatchSchema,
        expected: PermissionPatchSchema,
      })
      .strict()
      .optional(),
    pendingTask: PendingTaskSchema.optional(),
    tasks: z.record(TaskIdSchema, PendingTaskSchema).optional(),
    settledSessions: z.array(CloudSessionIdSchema).optional(),
  })
  .strict();
type Journal = z.infer<typeof JournalSchema>;

/** The ID of the one task `pendingTask` holds. */
const ONLY_TASK = '';

/** Every pending task, by ID: `pendingTask` under `ONLY_TASK`. */
function pendingTasks(journal: Journal): Array<[string, PendingTask]> {
  return [
    ...(journal.pendingTask
      ? [[ONLY_TASK, journal.pendingTask] as [string, PendingTask]]
      : []),
    ...Object.entries(journal.tasks ?? {}),
  ];
}

function pendingTaskOf(journal: Journal, id: string): PendingTask | undefined {
  return id === ONLY_TASK ? journal.pendingTask : journal.tasks?.[id];
}

/** `journal` with task `id` set to `task`, or removed. */
function withPendingTask(
  journal: Journal,
  id: string,
  task: PendingTask | undefined
): Journal {
  const next = { ...journal };
  if (id === ONLY_TASK) {
    if (task) next.pendingTask = task;
    else delete next.pendingTask;
    return next;
  }
  const tasks = { ...journal.tasks };
  if (task) tasks[id] = task;
  else {
    delete tasks[id];
    // A named task's session stays known to the ones still running.
    const sessionId = journal.tasks?.[id]?.sessionId;
    if (sessionId)
      next.settledSessions = [
        ...new Set([...(journal.settledSessions ?? []), sessionId]),
      ];
  }
  if (Object.keys(tasks).length) next.tasks = tasks;
  else delete next.tasks;
  return next;
}

async function syncJournalDirectory(path: string): Promise<void> {
  const directory = await open(dirname(path), 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

/** Publish complete, synced, owner-only replacements; never truncate the journal. */
async function writeJournal(
  path: string,
  journal: Journal,
  create = false
): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(journal));
      await file.sync();
    } finally {
      await file.close();
    }
    // Exclusive publication prevents even an unexpected existing journal from
    // becoming a fresh baseline. Later replacements are atomic under the lease.
    if (create) await link(temporary, path);
    else await rename(temporary, path);
    await syncJournalDirectory(path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readJournal(path: string): Promise<Journal | undefined> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const value: unknown = JSON.parse(text);
  if (
    value !== null &&
    typeof value === 'object' &&
    'version' in value &&
    value.version === 1
  )
    throw new Error(
      `Connector journal version 1 cannot prove permission write outcomes or task completion. Journal retained at ${path}; manual resolution is required: establish provider-side write quiescence and task completion, then restore the recorded original permissions with account support. Do not delete the journal or start another run before resolution.`
    );
  return JournalSchema.parse(value);
}

function assertNoPendingWrite(journal: Journal, path: string): void {
  if (journal.pendingWrite)
    throw new Error(
      `The ${journal.pendingWrite.purpose} permission write outcome is unknown. Journal retained at ${path}; automatic rollback, recovery and new configuration are refused even when a read matches the original permissions. Manual resolution is required: establish provider-side write quiescence and restore the recorded original permissions with account support. Do not delete the journal or start another run before resolution.`
    );
}

async function requireJournal(path: string): Promise<Journal> {
  const journal = await readJournal(path);
  if (!journal)
    throw new Error(
      `Connector recovery journal is missing at ${path}; refusing task changes.`
    );
  assertNoPendingWrite(journal, path);
  return journal;
}

/** A persisted marker survives every uncertain outcome, including failed reads. */
async function writePermissions(
  io: CloudConnectorIO,
  path: string,
  journal: Journal,
  purpose: 'configure' | 'restore',
  patch: PermissionPatch,
  expected: PermissionPatch
): Promise<void> {
  assertNoPendingWrite(journal, path);
  await writeJournal(path, {
    ...journal,
    pendingWrite: { purpose, patch, expected },
  });
  function unresolved(error: unknown): Error {
    return new Error(
      `The ${purpose} permission write failed (${describeError(error)}); its outcome is unknown. Journal retained at ${path}; automatic rollback and recovery are refused. Manual resolution requires provider-side write quiescence before restoring the recorded original permissions.`,
      { cause: error }
    );
  }
  try {
    await io.patch(journal, patch, expected);
  } catch (error) {
    if (error instanceof CloudPermissionWriteNotSentError) {
      try {
        await writeJournal(path, journal);
      } catch (journalError) {
        throw new AggregateError(
          [error, journalError],
          `Permission write was not sent (${describeError(error)}), but recording that outcome failed (${describeError(journalError)}); journal retained at ${path}.`
        );
      }
      throw error;
    }
    throw unresolved(error);
  }
  try {
    await verifyPatch(io, journal, patch);
    await writeJournal(path, journal);
  } catch (error) {
    throw unresolved(error);
  }
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * The hashes a journal can hold for the task whose session has this stored
 * first prompt: that of the form Claude stores, which this build records, and
 * the exact text's, which earlier builds recorded.
 */
function promptHashes(initialMessage: string): string[] {
  return [
    ...new Set([storedPromptSha256(initialMessage), sha256(initialMessage)]),
  ];
}

/**
 * A task begun but never bound: its submit failed, or the worker lost its
 * receipt. claude.ai says which. No session started since, once a submit would
 * have shown, means nothing was sent: release it. One whose prompt is the
 * task's is the task: bind it, so completion is proved as for any task.
 * Anything else can't be told apart, and the journal stays: so does one whose
 * prompt is also another unbound task's. Beside tasks begun at once, a session
 * that is another task's (bound, settled, or with an unbound one's prompt) is
 * accounted for, not unknown.
 */
async function resolveUnboundTask(
  io: CloudConnectorIO,
  path: string,
  journal: Journal,
  id: string
): Promise<Journal> {
  const task = pendingTaskOf(journal, id)!;
  if (!io.findTaskSessions)
    throw new Error(
      `The pending cloud task is unbound and this source can't list its sessions; completion cannot be proved. Journal retained at ${path}.`
    );
  const startedAt = Date.parse(task.startedAt);
  const wait = startedAt + UNBOUND_TASK_GRACE_MS - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  const others = pendingTasks(journal).filter(([other]) => other !== id);
  const accounted = new Set([
    ...(journal.settledSessions ?? []),
    ...others.flatMap(([, other]) =>
      other.sessionId ? [other.sessionId] : []
    ),
  ]);
  const otherPrompts = new Set(
    others.flatMap(([, other]) =>
      !other.sessionId && other.promptSha256 ? [other.promptSha256] : []
    )
  );
  const sessions = (await io.findTaskSessions(startedAt)).filter(
    (session) => !accounted.has(session.sessionId)
  );
  const mine = sessions.filter(
    (session) =>
      task.promptSha256 !== undefined &&
      promptHashes(session.initialMessage).includes(task.promptSha256)
  );
  // A task whose prompt isn't known could be any of them.
  const unknown = sessions.filter(
    (session) =>
      !mine.includes(session) &&
      (task.promptSha256 === undefined ||
        !promptHashes(session.initialMessage).some((hash) =>
          otherPrompts.has(hash)
        ))
  );
  // Another unbound task with the same prompt can own the session: settling
  // would end a task still running.
  const shared =
    task.promptSha256 !== undefined && otherPrompts.has(task.promptSha256);
  if (mine.length > 1 || unknown.length > 0 || (shared && mine.length))
    throw new Error(
      `The pending cloud task is unbound and ${sessions.length} session(s) started since it began (${sessions.map((s) => s.sessionId).join(', ')}); cannot tell whether one is the task. Journal retained at ${path}.`
    );
  sameIdentity(await io.read(), journal);
  const [only] = mine;
  const resolved = withPendingTask(
    journal,
    id,
    only ? { ...task, sessionId: only.sessionId } : undefined
  );
  await writeJournal(path, resolved);
  return resolved;
}

/**
 * Proves pending tasks complete and clears them: task `id`, or every one
 * when `id` is undefined.
 */
async function completePendingTask(
  io: CloudConnectorIO,
  path: string,
  journal: Journal,
  /** End a task left running before proving completion (recovery only). */
  settle = false,
  id?: string
): Promise<Journal> {
  assertNoPendingWrite(journal, path);
  const ids =
    id === undefined
      ? pendingTasks(journal).map(([each]) => each)
      : pendingTaskOf(journal, id)
        ? [id]
        : [];
  for (const each of ids)
    journal = await completeOneTask(io, path, journal, settle, each);
  return journal;
}

async function completeOneTask(
  io: CloudConnectorIO,
  path: string,
  journal: Journal,
  settle: boolean,
  id: string
): Promise<Journal> {
  sameIdentity(await io.read(), journal);
  if (!pendingTaskOf(journal, id)!.sessionId) {
    journal = await resolveUnboundTask(io, path, journal, id);
    if (!pendingTaskOf(journal, id)) return journal;
  }
  const task = pendingTaskOf(journal, id)!;
  if (!io.assertTaskComplete)
    throw new Error(
      `Cloud task completion proof is unavailable. Journal retained at ${path}; manual resolution is required to establish completion before restoring permissions.`
    );
  try {
    await io.assertTaskComplete({ ...task });
  } catch (error) {
    // A task left running (often held by a question) is ended, then its
    // completion is proved again; restoration never relies on settling alone.
    if (!settle || !io.settleTask) throw error;
    try {
      await io.settleTask({ ...task });
    } catch (settleError) {
      throw new Error(
        `${describeError(error)} Ending the task from claude.ai failed: ${describeError(settleError)}`,
        { cause: error }
      );
    }
    await io.assertTaskComplete({ ...task });
  }
  sameIdentity(await io.read(), journal);
  const completed = withPendingTask(journal, id, undefined);
  await writeJournal(path, completed);
  return completed;
}
function valueAt(state: CloudPermissionState, key: string): boolean | null {
  return Object.hasOwn(state.permissions, key) ? state.permissions[key]! : null;
}
function sameIdentity(
  state: CloudPermissionState,
  identity: Pick<CloudPermissionState, 'accountId' | 'organizationId'>
): void {
  if (
    state.accountId !== identity.accountId ||
    state.organizationId !== identity.organizationId
  )
    throw new Error(
      'Claude account or organization changed; refusing a permission write.'
    );
}
async function verifyPatch(
  io: CloudConnectorIO,
  identity: Pick<CloudPermissionState, 'accountId' | 'organizationId'>,
  patch: PermissionPatch
): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const current = await io.read();
    sameIdentity(current, identity);
    if (
      Object.entries(patch).every(
        ([key, value]) => valueAt(current, key) === value
      )
    )
      return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    'Claude did not persist the requested connector permissions.'
  );
}

/**
 * Restore only our own values, after exact task-completion proof. Unknown
 * writes and legacy journals require manual resolution, never compensating
 * writes or a matching read. The caller holds the desktop/account lease.
 */
export async function recoverCloudConnectorSettings(
  io: CloudConnectorIO,
  journalPath: string
): Promise<boolean> {
  const saved = await readJournal(journalPath);
  if (!saved) return false;
  assertNoPendingWrite(saved, journalPath);
  // Recovery runs after the case is over: a task still running (often held
  // by a question) is ended first, so one stuck task cannot block recovery.
  const journal = await completePendingTask(io, journalPath, saved, true);
  const current = await io.read();
  sameIdentity(current, journal);
  const patch: PermissionPatch = {};
  const expected: PermissionPatch = {};
  const conflicts: string[] = [];
  for (const [key, original] of Object.entries(journal.original)) {
    const live = valueAt(current, key);
    if (live === original) continue;
    if (live !== journal.applied[key]) {
      conflicts.push(key);
      continue;
    }
    patch[key] = original;
    expected[key] = live;
  }
  if (Object.keys(patch).length)
    await writePermissions(
      io,
      journalPath,
      journal,
      'restore',
      patch,
      expected
    );
  if (conflicts.length)
    throw new Error(
      `Connector restore found ${conflicts.length} concurrent edits. Recovery journal retained at ${journalPath}.`
    );
  await verifyPatch(io, journal, journal.original);
  await rm(journalPath);
  await syncJournalDirectory(journalPath);
  return true;
}

/** The caller holds the desktop/account lease throughout this transaction. */
export async function configureCloudConnectors(
  io: CloudConnectorIO,
  config:
    | CloudConnectorConfig
    | ((snapshot: CloudConnectorSnapshot) => CloudConnectorConfig),
  journalPath: string
) {
  await recoverCloudConnectorSettings(io, journalPath);
  const snapshot = await io.inspect();
  const plan = planCloudConnectors(
    snapshot,
    typeof config === 'function' ? config(snapshot) : config
  );
  const applied: PermissionPatch = {};
  const original: PermissionPatch = {};
  for (const [key, value] of Object.entries(plan.patch)) {
    const before = valueAt(snapshot, key);
    if (before === value) continue;
    applied[key] = value;
    original[key] = before;
  }
  const journal: Journal = {
    version: 2,
    accountId: snapshot.accountId,
    organizationId: snapshot.organizationId,
    original,
    applied,
  };
  await mkdir(dirname(journalPath), { recursive: true, mode: 0o700 });
  await writeJournal(journalPath, journal, true);
  try {
    if (Object.keys(applied).length)
      await writePermissions(
        io,
        journalPath,
        journal,
        'configure',
        applied,
        original
      );
    await verifyPatch(io, snapshot, plan.patch);
  } catch (error) {
    try {
      await recoverCloudConnectorSettings(io, journalPath);
    } catch (restoreError) {
      throw new AggregateError(
        [error, restoreError],
        `Configuration failed (${describeError(error)}) and rollback failed (${describeError(restoreError)}); inspect ${journalPath}.`
      );
    }
    throw error;
  }
  // The desktop lease excludes other runs. Serialize this session's async
  // mirror/task callbacks with restoration so no stale update loses task state.
  let changes = Promise.resolve();
  function exclusive<T>(change: () => Promise<T>): Promise<T> {
    const result = changes.then(change);
    changes = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }
  return {
    plan,
    async verify() {
      await verifyPatch(io, snapshot, plan.patch);
    },
    async restore() {
      await exclusive(async () => {
        await recoverCloudConnectorSettings(io, journalPath);
      });
    },
    /**
     * Durably record possible submission BEFORE invoking the UI. Without
     * `id`, the one task at a time. With one, a task beside the others begun
     * with an ID (ADR 0019): one per shard of a round.
     */
    async beginTask(prompt?: string, id: string = ONLY_TASK): Promise<void> {
      await exclusive(async () => {
        if (id !== ONLY_TASK && !TaskIdSchema.safeParse(id).success)
          throw new Error('Invalid task ID.');
        const current = await requireJournal(journalPath);
        if (
          pendingTaskOf(current, id) ||
          (id === ONLY_TASK
            ? pendingTasks(current).length > 0
            : current.pendingTask)
        )
          throw new Error(
            `A pending task already owns connector permissions; journal retained at ${journalPath}. Confirm its completion before submitting another task.`
          );
        sameIdentity(await io.read(), current);
        await writeJournal(
          journalPath,
          withPendingTask(current, id, {
            startedAt: new Date().toISOString(),
            ...(prompt === undefined
              ? {}
              : { promptSha256: storedPromptSha256(prompt) }),
          })
        );
      });
    },
    /** Bind exactly once; an unbound or substituted session cannot prove completion. */
    async bindTask(sessionId: string, id: string = ONLY_TASK): Promise<void> {
      await exclusive(async () => {
        if (!CloudSessionIdSchema.safeParse(sessionId).success)
          throw new Error(
            'Invalid cloud session identity; expected an exact cse_ session ID.'
          );
        const current = await requireJournal(journalPath);
        const task = pendingTaskOf(current, id);
        if (!task)
          throw new Error(
            'There is no pending task to bind; begin the task before submission.'
          );
        if (task.sessionId !== undefined)
          throw new Error(
            'The pending task is already bound; refusing to rebind its session identity.'
          );
        if (
          current.settledSessions?.includes(sessionId) ||
          pendingTasks(current).some(
            ([, other]) => other.sessionId === sessionId
          )
        )
          throw new Error(
            "The session is another task's; refusing to bind it to this one."
          );
        sameIdentity(await io.read(), current);
        await writeJournal(
          journalPath,
          withPendingTask(current, id, { ...task, sessionId })
        );
      });
    },
    /**
     * Clear ownership only after the adapter proves the exact task completed:
     * task `id`, or without one every pending task.
     */
    async confirmTaskComplete(id?: string): Promise<void> {
      await exclusive(async () => {
        await completePendingTask(
          io,
          journalPath,
          await requireJournal(journalPath),
          false,
          id
        );
      });
    },
    /**
     * After a case is over: end its task if it is still running, from the
     * provider (claude.ai) rather than the desktop, then prove completion.
     */
    async settleTask(id?: string): Promise<void> {
      await exclusive(async () => {
        await completePendingTask(
          io,
          journalPath,
          await requireJournal(journalPath),
          true,
          id
        );
      });
    },
  };
}

function records(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return (value as unknown[]).filter(
    (item): item is Record<string, unknown> =>
      item !== null && typeof item === 'object' && !Array.isArray(item)
  );
}

function record(value: unknown): Record<string, unknown> | undefined {
  return records([value])[0];
}

/**
 * What the `mcp_set_servers` among `events` that Claude acknowledged without
 * errors bound, together: each server's tools it doesn't deny (for servers a
 * call lists tools for, as the latest call lists them), and the servers a call
 * removed and none bound again.
 */
function lateBoundServers(
  events: readonly { payload?: Record<string, unknown> }[]
): { tools: Map<string, string[]>; removed: string[] } | undefined {
  let bound: ReturnType<typeof lateBoundServers>;
  // Each request awaiting its response, by ID: calls can overlap. One
  // without an ID can't be matched to its response, so it binds nothing.
  const pending = new Map<string, Record<string, unknown>>();
  for (const { payload } of events) {
    const request = record(payload?.request);
    const servers = record(request?.servers);
    if (
      payload?.type === 'control_request' &&
      request?.subtype === 'mcp_set_servers' &&
      servers &&
      typeof payload.request_id === 'string'
    )
      pending.set(payload.request_id, servers);
    const response = record(payload?.response);
    const result = record(response?.response);
    const id = response?.request_id;
    const sent = typeof id === 'string' ? pending.get(id) : undefined;
    if (payload?.type !== 'control_response' || !response || !sent) continue;
    pending.delete(id as string);
    if (
      response.subtype === 'success' &&
      result &&
      Object.keys(record(result.errors) ?? {}).length === 0
    ) {
      const tools = new Map<string, string[]>();
      for (const [server, value] of Object.entries(sent)) {
        const listed = records(record(value)?.tools);
        if (!listed.length) continue;
        tools.set(
          server,
          listed
            .filter(
              (tool) =>
                typeof tool.name === 'string' &&
                tool.permission_policy !== 'always_deny'
            )
            .map((tool) => tool.name as string)
        );
      }
      const removed = Array.isArray(result.removed)
        ? result.removed.filter(
            (name): name is string => typeof name === 'string'
          )
        : [];
      bound ??= { tools: new Map(), removed: [] };
      for (const server of removed) {
        bound.tools.delete(server);
        if (!bound.removed.includes(server)) bound.removed.push(server);
      }
      for (const [server, names] of tools) {
        bound.tools.set(server, names);
        bound.removed = bound.removed.filter((name) => name !== server);
      }
    }
  }
  return bound;
}

/**
 * MCP servers Claude itself adds to every cloud session, never account
 * connectors: no connector setting covers their tools, and some always ask
 * (claude-code-remote's add_repo). Any other MCP server's prompt counts
 * against the policy.
 */
const CLAUDE_SESSION_SERVERS = [
  'claude-code-remote',
  'claude-artifacts',
  'claude_ai',
  'Claude_Docs',
  'visualize',
  'widgets',
] as const;

/** Validate actual exposure, not the model's claim about its own tools. */
export function verifyCloudConnectorEvents(
  plan: CloudConnectorPlan,
  events: readonly { payload?: Record<string, unknown> }[]
) {
  let initAt = -1;
  events.forEach((e, index) => {
    if (e.payload?.type === 'system' && e.payload.subtype === 'init')
      initAt = index;
  });
  const init = events[initAt]?.payload;
  if (!init || !Array.isArray(init.tools))
    throw new Error('Cloud session has no tool inventory to verify.');
  const observed = new Set(
    init.tools.filter((tool): tool is string => typeof tool === 'string')
  );
  let pendingServers = records(init.mcp_servers)
    .filter(
      (server): server is { name: string; status: 'pending' } =>
        server?.status === 'pending' && typeof server.name === 'string'
    )
    .map((server) => server.name);
  // Claude can bind the account's connectors after init. Init then lists the
  // servers the session started with; the session runs with the bound ones.
  const bound = lateBoundServers(events.slice(initAt + 1));
  if (bound) {
    const replaced = [...bound.tools.keys(), ...bound.removed];
    for (const tool of [...observed])
      if (replaced.some((server) => tool.startsWith(`mcp__${server}__`)))
        observed.delete(tool);
    for (const [server, tools] of bound.tools)
      for (const tool of tools) observed.add(`mcp__${server}__${tool}`);
    // Init can name a pending server by its display name.
    pendingServers = pendingServers.filter(
      (server) =>
        !replaced.some(
          (name) => name === server || plan.serverDisplayNames[name] === server
        )
    );
  }
  const searchIds = new Set<string>();
  const invoked = new Set<string>();
  for (const event of events) {
    const payload = event.payload;
    const content = (payload?.message as { content?: unknown } | undefined)
      ?.content;
    for (const block of records(content)) {
      if (
        payload?.type === 'assistant' &&
        block.type === 'tool_use' &&
        typeof block.name === 'string'
      ) {
        observed.add(block.name);
        invoked.add(block.name);
        if (block.name === 'ToolSearch' && typeof block.id === 'string')
          searchIds.add(block.id);
      }
      if (
        payload?.type === 'user' &&
        block.type === 'tool_result' &&
        typeof block.tool_use_id === 'string' &&
        searchIds.has(block.tool_use_id)
      ) {
        // Only a matched ToolSearch result is catalog evidence; ordinary MCP
        // results can mention tool names without exposing those tools.
        const output =
          typeof block.content === 'string'
            ? block.content
            : JSON.stringify(block.content);
        for (const tool of surfacedTools(output)) {
          observed.add(
            tool.server === undefined
              ? tool.name
              : `mcp__${tool.server}__${tool.name}`
          );
        }
      }
    }
  }
  const tools = [...observed];
  const allowed = new Set(plan.allowedTools);
  const blocked = new Set(plan.blockedTools);
  const record = plan.catalogDrift === 'record';
  const serverOf = (tool: string) =>
    plan.managedServers.find((server) => tool.startsWith(`mcp__${server}__`));
  // A managed server's tool with no rule in the plan: the catalog changed
  // after preparation. Recording it is safe only while the agent never called
  // it; a blocked tool, or a called unplanned one, always fails.
  const unplanned = (tool: string) =>
    serverOf(tool) !== undefined && !allowed.has(tool) && !blocked.has(tool);
  const unlisted = record
    ? tools.filter((tool) => unplanned(tool) && !invoked.has(tool)).sort()
    : [];
  const unexpected = tools.filter(
    (tool) =>
      blocked.has(tool) ||
      (serverOf(tool) !== undefined &&
        !allowed.has(tool) &&
        !unlisted.includes(tool))
  );
  const unobservedAllowedTools = plan.allowedTools.filter(
    (tool) => !observed.has(tool)
  );
  // Init can name a pending server by its display or canonical native name.
  // Resolve only catalogued aliases; tool permissions stay canonical.
  const pendingNativeNames = Object.entries(plan.serverDisplayNames)
    .filter(
      ([nativeName, displayName]) =>
        pendingServers.includes(nativeName) ||
        pendingServers.includes(displayName)
    )
    .map(([nativeName]) => nativeName);
  // Cowork can leave init's MCP servers pending even after ToolSearch loads them.
  // Do not claim that this partial snapshot proves the full exposed inventory.
  const loadedMissing = unobservedAllowedTools.filter(
    (tool) =>
      !pendingNativeNames.some((server) => tool.startsWith(`mcp__${server}__`))
  );
  // In record mode, an allowed tool that a server's catalog listed but the
  // session never loaded is drift when that server loaded other allowed
  // tools. A server with none of its allowed tools loaded still fails.
  const loadedServers = new Set(
    plan.allowedTools
      .filter((tool) => observed.has(tool))
      .map(serverOf)
      .filter((server): server is string => server !== undefined)
  );
  const unloaded = record
    ? loadedMissing.filter((tool) => loadedServers.has(serverOf(tool) ?? ''))
    : [];
  const missing = loadedMissing.filter((tool) => !unloaded.includes(tool));
  // The connector policy covers its managed connectors' tools only; Claude's
  // built-in tools (a web fetch's URL prompt, say, or claude-code-remote's
  // add_repo) are outside its scope. Record their prompts as client behavior
  // rather than as a policy failure; HITL declines them. A request that names
  // no tool counts against the policy.
  const requests = events
    .filter(
      (e) =>
        e.payload?.type === 'control_request' &&
        (e.payload.request as { subtype?: unknown } | undefined)?.subtype ===
          'can_use_tool'
    )
    .map((e) => (e.payload!.request as { tool_name?: unknown }).tool_name);
  const builtinApprovalRequests = requests
    .filter(
      (name): name is string =>
        typeof name === 'string' &&
        (!name.startsWith('mcp__') ||
          CLAUDE_SESSION_SERVERS.some((server) =>
            name.startsWith(`mcp__${server}__`)
          ))
    )
    .sort();
  const approvals = requests.length - builtinApprovalRequests.length;
  // A blocked server MST couldn't list tools for: none of its tools may reach
  // the session, recorded drift included. The plan can't tell a changed
  // catalog from a missed block here, so this fails the trial, not setup.
  const leaked = tools
    .filter((tool) =>
      plan.uninventoriedServers.some((server) =>
        tool.startsWith(`mcp__${server}__`)
      )
    )
    .sort();
  if (leaked.length)
    throw new Error(
      `Cloud session exposed ${leaked.length} tools of a blocked connector whose tool inventory was unavailable: ${leaked.join(', ')}.`
    );
  if (unexpected.length || missing.length)
    throw new CoworkSetupMismatchError(
      `Cloud connector configuration mismatch: ${unexpected.length} unexpected tools, ${missing.length} missing tools. Unexpected: ${unexpected.join(', ') || 'none'}. Missing: ${missing.join(', ') || 'none'}. The connector catalog may have changed since preparation.`
    );
  if (plan.failOnApproval && approvals)
    throw new Error(
      `Cloud requested ${approvals} tool approvals despite the always-allow policy.`
    );
  return {
    allowedTools: plan.allowedTools,
    blockedTools: plan.blockedTools,
    observedToolCount: tools.length,
    observedAllowedTools: plan.allowedTools.filter((tool) =>
      observed.has(tool)
    ),
    unobservedAllowedTools,
    pendingServers,
    catalogComplete: pendingServers.length === 0,
    catalogDrift: { unlisted, unloaded },
    approvalRequests: approvals,
    builtinApprovalRequests,
    uninventoriedServers: plan.uninventoriedServers,
  };
}
