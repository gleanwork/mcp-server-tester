/**
 * Keeps the Linux Cowork drivers independent of the Claude Desktop release:
 * Claude's labels live in `claudeDesktopUi.ts`, and no driver names or reads a
 * Desktop version. See that module's rules.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as vocabulary from './claudeDesktopUi.js';

const here = dirname(fileURLToPath(import.meta.url));
const VOCABULARY = 'claudeDesktopUi.ts';

/** The non-test TypeScript sources of the Cowork and desktop UI drivers. */
function sources(): { path: string; text: string }[] {
  return [here, join(here, '..', 'desktopUi')].flatMap((dir) =>
    readdirSync(dir)
      .filter(
        (name) =>
          name.endsWith('.ts') &&
          !name.endsWith('.test.ts') &&
          name !== VOCABULARY
      )
      .map((name) => ({
        path: relative(here, join(dir, name)),
        text: readFileSync(join(dir, name), 'utf8'),
      }))
  );
}

function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

/** Every label string the vocabulary exports. */
const LABELS = Object.values(vocabulary).flatMap((value) =>
  typeof value === 'string'
    ? [value]
    : Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string')
      : []
);

describe('Claude Desktop UI vocabulary', () => {
  it('exports the labels the drivers match on', () => {
    expect(LABELS).toEqual(
      expect.arrayContaining(['Start task', 'Send message', 'New session'])
    );
  });

  it('is the only place a driver spells a Claude label', () => {
    const found = sources().flatMap(({ path, text }) =>
      LABELS.filter((label) =>
        ["'", '"', '`'].some((quote) =>
          code(text).includes(`${quote}${label}${quote}`)
        )
      ).map((label) => `${path}: ${label}`)
    );
    expect(found).toEqual([]);
  });

  it('is the only place a driver matches a release-specific wording', () => {
    const wording = [
      /inference \)\?gateway/,
      /\|Minimize\|/,
      /asked you a question/,
    ];
    const found = sources().flatMap(({ path, text }) =>
      wording
        .filter((pattern) => pattern.test(code(text)))
        .map((pattern) => `${path}: ${pattern}`)
    );
    expect(found).toEqual([]);
  });

  it('never names a Claude Desktop package version', () => {
    const version = /\b\d{1,2}\.\d{4,5}\.\d+\b/;
    const found = sources()
      .filter(({ text }) => version.test(text))
      .map(({ path }) => path);
    expect(found).toEqual([]);
  });

  it('never reads or compares the Desktop version where it matches the UI', () => {
    const found = sources()
      .filter(({ text }) =>
        text.includes(`./${VOCABULARY.replace('.ts', '.js')}`)
      )
      .filter(({ text }) => /\bversion\b/i.test(code(text)))
      .map(({ path }) => path);
    expect(found).toEqual([]);
  });
});
