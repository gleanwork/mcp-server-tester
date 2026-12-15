import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The claude-agent runtime runs the Claude Code the Agent SDK bundles. Claude
// Sonnet 5.5 through an LLM gateway refuses older ones: "Claude Code 2.1.141
// does not support this model; version 2.1.280 or newer is required". 0.2.x
// stops at Claude Code 2.1.141, so the peer range must admit 0.3.

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

/** The installed SDK's package.json; the package exports none. */
function installedSdk(): { version: string; claudeCodeVersion: string } {
  let dir = dirname(
    fileURLToPath(import.meta.resolve('@anthropic-ai/claude-agent-sdk'))
  );
  while (!existsSync(join(dir, 'package.json'))) dir = dirname(dir);
  const pkg = readJson(join(dir, 'package.json'));
  expect(pkg.name).toBe('@anthropic-ai/claude-agent-sdk');
  return pkg as { version: string; claudeCodeVersion: string };
}

const parse = (version: string) => version.split('.').map(Number);

function atLeast(version: string, minimum: string): boolean {
  const [a, b] = [parse(version), parse(minimum)];
  for (let i = 0; i < 3; i++)
    if (a[i] !== b[i]) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
}

/** `^x.y.z` alternatives joined by `||`, as this package's ranges are. */
function satisfies(version: string, range: string): boolean {
  return range.split('||').some((part) => {
    const caret = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(part.trim());
    if (!caret) throw new Error(`Unexpected range: ${part}`);
    const [major, minor, patch] = caret.slice(1).map(Number);
    const [vMajor, vMinor, vPatch] = parse(version);
    if (vMajor !== major) return false;
    // A 0.x caret range keeps the minor version.
    if (major === 0 && vMinor !== minor) return false;
    return atLeast(
      `${vMajor}.${vMinor}.${vPatch}`,
      `${major}.${minor}.${patch}`
    );
  });
}

describe('the Claude Agent SDK', () => {
  const pkg = readJson(join(root, 'package.json')) as {
    peerDependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  const peer = pkg.peerDependencies['@anthropic-ai/claude-agent-sdk'];
  if (peer === undefined)
    throw new Error('No peer range for @anthropic-ai/claude-agent-sdk');

  it('admits a release whose Claude Code runs current models', () => {
    const sdk = installedSdk();
    // What MST is tested with is a release users can install beside it.
    expect(satisfies(sdk.version, peer)).toBe(true);
    expect(atLeast(sdk.claudeCodeVersion, '2.1.280')).toBe(true);
  });

  it('keeps the 0.2 releases MST already supports', () => {
    expect(satisfies('0.2.71', peer)).toBe(true);
    expect(satisfies('0.3.334', peer)).toBe(true);
    expect(satisfies('0.4.0', peer)).toBe(false);
  });
});
