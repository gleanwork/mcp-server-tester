import { mcpServerLabel, type MCPConfig } from '../../config/mcpConfig.js';
import { checkMcpServers, describeNotReady } from '../mcpReadiness.js';
import { coworkReadinessServer } from './readinessServer.js';

/** One server's exact rules, or `{"*": "ask"}` when it has no grants. */
export type LinuxToolPolicy = Record<string, 'ask' | 'allow'>;

/** An owned worker's variant-local policies. Ask keeps other tools visible. */
export type LinuxReadPolicies = ReadonlyMap<string, LinuxToolPolicy>;

/** What a refresh changed, as `server: tool` names. */
export interface LinuxReadPolicyChanges {
  /** Reads newly allowed without a prompt. */
  readonly allowed: readonly string[];
  /** Grants switched to ask: the name is now a write. */
  readonly asked: readonly string[];
}

/**
 * Why MST couldn't refresh the rules before a trial. When `stopsBatch` is
 * false, nothing changed: only this trial goes unsent. When true, a name is
 * ambiguous or the running app's settings are unverified, so no later trial
 * runs either.
 */
export class LinuxReadPolicyError extends Error {
  constructor(
    message: string,
    readonly stopsBatch: boolean
  ) {
    super(message);
    this.name = 'LinuxReadPolicyError';
  }
}

/** A listed server's tool names, and which of them are writes. */
interface ReadCatalog {
  readonly tools: readonly string[];
  readonly writes: ReadonlySet<string>;
}

type ListingArgs = [
  servers: readonly MCPConfig[],
  env: Record<string, string | undefined>,
  stdio: Parameters<typeof coworkReadinessServer>[2],
  base: Record<string, unknown>,
  namedHelpers: ReadonlyMap<string, string>,
  toolMetadataProxy?: boolean,
];

/** Only a desktop with named grants needs manual-mode defaults and revocation. */
export function hasLinuxReadGrants(policies?: LinuxReadPolicies): boolean {
  return (
    !!policies &&
    [...policies.values()].some((p) => Object.values(p).includes('allow'))
  );
}

/** A launch can treat an annotated read as a write, or dispatch by argument. */
function writeOverrides(server: MCPConfig): Set<string> {
  const names = new Set<string>();
  const args = server.transport === 'stdio' ? (server.args ?? []) : [];
  for (const [i, arg] of args.entries()) {
    const flag = /^(--always-write|--dispatcher)(?:=(.*))?$/.exec(arg);
    if (!flag) continue;
    const value = flag[2] ?? args[i + 1];
    if (value) names.add(value.split('=')[0]!);
  }
  return names;
}

/** List, never call, the tools behind the exact launch Desktop will use. No
 * catalog failure may yield a partial allowlist. The regular batch readiness
 * and upstream write checks are independent of these Desktop permissions. */
export async function linuxReadPolicies(
  ...args: ListingArgs
): Promise<Map<string, LinuxToolPolicy>> {
  const { labels, catalogs } = await listReadCatalogs(...args);
  const policies = new Map<string, LinuxToolPolicy>(
    labels.map((label) => [label, { '*': 'ask' }])
  );
  for (const [label, catalog] of catalogs) {
    const policy = exactPolicy(catalog);
    if (policy) policies.set(label, policy);
  }
  return policies;
}

/**
 * Lists the same servers as setup again and merges what they list now into
 * `current`, which is left unchanged. A listed read is allowed and a listed
 * write asks. A grant a server no longer lists stays in place: the model
 * can't call a tool the server doesn't offer, and the next refresh sees it
 * if it returns. When no grants remain, wildcard ask replaces exact rules.
 * A name that differs from an existing rule only by case is ambiguous and
 * throws, as at setup.
 */
export async function refreshLinuxReadPolicies(
  current: LinuxReadPolicies,
  ...args: ListingArgs
): Promise<{
  policies: Map<string, LinuxToolPolicy>;
  changes: LinuxReadPolicyChanges;
}> {
  const { catalogs } = await listReadCatalogs(...args);
  return mergeLinuxReadPolicies(current, catalogs);
}

/** The merge `refreshLinuxReadPolicies` applies; exported for its tests. */
export function mergeLinuxReadPolicies(
  current: LinuxReadPolicies,
  catalogs: ReadonlyMap<string, ReadCatalog>
): {
  policies: Map<string, LinuxToolPolicy>;
  changes: LinuxReadPolicyChanges;
} {
  const policies = new Map(current);
  const allowed: string[] = [];
  const asked: string[] = [];
  for (const [label, catalog] of catalogs) {
    const before = current.get(label) ?? { '*': 'ask' };
    let after: LinuxToolPolicy;
    if (Object.hasOwn(before, '*')) {
      // No grants yet. Never mix the wildcard with exact grants.
      const exact = exactPolicy(catalog);
      if (!exact) continue;
      after = exact;
    } else {
      after = { ...before };
      const existing = new Map(
        Object.keys(before).map((name) => [name.toLowerCase(), name])
      );
      for (const name of catalog.tools) {
        const known = existing.get(name.toLowerCase());
        if (known !== undefined && known !== name)
          throw new LinuxReadPolicyError(
            `Cannot refresh read permissions for ${label}: ${name} differs from ${known} only by case.`,
            true
          );
        // A new write needs no rule: manual mode asks for any unknown name.
        if (catalog.writes.has(name)) {
          if (known !== undefined) after[name] = 'ask';
        } else after[name] = 'allow';
      }
    }
    after = sortedPolicy(after);
    for (const name of Object.keys(after)) {
      if (after[name] === before[name]) continue;
      if (after[name] === 'allow') allowed.push(`${label}: ${name}`);
      else if (before[name] === 'allow') asked.push(`${label}: ${name}`);
    }
    // Report revocations by name before replacing exact rules with wildcard ask.
    policies.set(
      label,
      Object.values(after).includes('allow') ? after : { '*': 'ask' }
    );
  }
  return { policies, changes: { allowed, asked } };
}

function sortedPolicy(policy: LinuxToolPolicy): LinuxToolPolicy {
  return Object.fromEntries(
    Object.entries(policy).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  );
}

/**
 * A server's exact rules from one listing, or none when it lists no read.
 * A matching wildcard ask can override an exact allow in native Cowork, in
 * either order, so never mix them. Known nonreads still get an explicit ask;
 * a new name has no grant in the owned desktop's manual mode.
 */
function exactPolicy(catalog: ReadCatalog): LinuxToolPolicy | undefined {
  const { tools, writes } = catalog;
  if (!tools.some((name) => !writes.has(name))) return undefined;
  return sortedPolicy(
    Object.fromEntries(
      tools.map((name) => [name, writes.has(name) ? 'ask' : 'allow'])
    )
  );
}

/**
 * Lists every server MST can verify. `labels` are all the servers, listed or
 * not; `catalogs` only the listed ones. Throws `LinuxReadPolicyError`, so a
 * refresh can tell a failed listing (nothing changed) from an ambiguous one.
 */
async function listReadCatalogs(
  servers: readonly MCPConfig[],
  env: Record<string, string | undefined>,
  stdio: Parameters<typeof coworkReadinessServer>[2],
  base: Record<string, unknown>,
  namedHelpers: ReadonlyMap<string, string>,
  toolMetadataProxy = false
): Promise<{ labels: string[]; catalogs: Map<string, ReadCatalog> }> {
  const selected = servers.map((s, i) => ({
    ...s,
    label: mcpServerLabel(s, i),
  }));
  const labels = new Set<string>();
  const imageEntries = Array.isArray(base.managedMcpServers)
    ? (base.managedMcpServers as Array<Record<string, unknown> | null>)
    : [];
  const toList = selected.filter((s) => {
    const label = s.label.toLowerCase();
    if (labels.has(label))
      throw new LinuxReadPolicyError(
        'Ambiguous managed MCP server name; no read permissions installed.',
        true
      );
    labels.add(label);
    const prior = imageEntries.filter(
      (entry): entry is Record<string, unknown> =>
        typeof entry?.name === 'string' &&
        (entry.name.toLowerCase() === label ||
          (s.transport === 'http' && entry.url === s.serverUrl))
    );
    // Never overwrite an image owner's explicit restrictions with exact grants.
    if (prior.some((entry) => entry.toolPolicy !== undefined))
      throw new LinuxReadPolicyError(
        `Cannot replace the image's existing MCP tool policy for ${s.label}; no read permissions installed.`,
        true
      );
    // Only the image knows what identity its own helper supplies. A catalog
    // listed anonymously is not evidence for granting that identity's tools.
    // A metadata variant may rename the underlying tool. Don't infer its
    // write overrides from the alias or touch the model's recording scope.
    return (
      !toolMetadataProxy &&
      !(
        s.transport === 'http' &&
        !namedHelpers.has(s.label) &&
        prior.some((entry) => entry.url === s.serverUrl && entry.headersHelper)
      )
    );
  });
  const listed = await checkMcpServers(toList, (s) =>
    coworkReadinessServer(s, env, stdio)
  );
  const catalogs = new Map<string, ReadCatalog>();
  for (const [i, catalog] of listed.entries()) {
    const { label, tools } = catalog;
    if (catalog.status !== 'connected' || catalog.error || !tools?.length)
      throw new LinuxReadPolicyError(
        `Cannot prepare read permissions: ${describeNotReady(catalog)}.`,
        false
      );
    const writes = new Set([
      ...(catalog.writeTools ?? []),
      ...writeOverrides(toList[i]!),
    ]);
    const seen = new Set<string>();
    for (const name of tools) {
      // A server-supplied wildcard must never become a permission pattern.
      // Also refuse case collisions rather than depend on Desktop's casing.
      if (
        !name.length ||
        name.length > 128 ||
        /[^A-Za-z0-9._-]/.test(name) ||
        Object.hasOwn(Object.prototype, name) ||
        seen.has(name.toLowerCase())
      )
        throw new LinuxReadPolicyError(
          `Cannot prepare read permissions for ${label}: ambiguous or invalid MCP tool name.`,
          true
        );
      seen.add(name.toLowerCase());
    }
    catalogs.set(label, { tools, writes });
  }
  return { labels: selected.map((s) => s.label), catalogs };
}
