/**
 * How exactly the Linux app must reproduce a prompt (`clientOptions.promptWhitespace`).
 * `exact` (the default) allows only the bounded serializations documented in
 * docs/chatgpt-desktop.md. `lineEdges` also accepts a prompt whose lines differ
 * only in leading or trailing spaces and tabs, or in blank lines: what the
 * Linux editor does to a prompt it parses as Markdown (one with a URL, say).
 * `renderedText` also accepts what the editor shows once it renders a Markdown
 * prompt (lists, headings, code, emphasis, escapes): the same letters and
 * digits in the same order ({@link renderedTextKey}).
 */
export type ChatgptPromptWhitespace = 'exact' | 'lineEdges' | 'renderedText';

/** A trial's prompt whitespace mode; anything else is `exact`. */
export function chatgptPromptWhitespace(config: {
  options?: Record<string, unknown>;
}): ChatgptPromptWhitespace {
  const mode = config.options?.promptWhitespace;
  return mode === 'lineEdges' || mode === 'renderedText' ? mode : 'exact';
}

/**
 * A Markdown prompt's rendered-content key: only its letters and digits
 * (Unicode categories L and N, after NFC), in order. Rendering drops list,
 * heading, code, emphasis and escape syntax and may change spaces, but it keeps
 * every word and number; a lost, added or reordered character still differs.
 * A comparison key, never sent.
 */
export function renderedTextKey(text: string): string {
  return text.normalize('NFC').replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * A prompt's line-edge-insensitive form: each line without its leading and
 * trailing spaces and tabs, and no blank lines. Every other character, and the
 * order of the lines, is kept; it is a comparison key, never sent.
 */
export function lineEdgeText(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/^[ \t]+|[ \t]+$/g, ''))
    .filter((line) => line !== '')
    .join('\n');
}

/**
 * The observed Linux plain-paragraph subset, not a Markdown renderer.
 * One or two input LFs separate paragraphs; contents and spaces stay exact.
 * Rich blocks, indentation, empty paragraphs, and multiline code fail closed.
 */
export function plainPromptParagraphs(prompt: string): string[] | undefined {
  const paragraphs = prompt.split(/\n{1,2}/);
  const unsupported =
    /[\r\t\n\ufffc]|^\s|^(?:#{1,6}(?: |$)|>|[-+*](?: |$)|\d+[.)](?: |$)|`{3}|~{3}|=+\s*$|-+\s*$|[=_-]{3,}\s*$|\|)/u;
  if (
    paragraphs.length < 2 ||
    paragraphs.some(
      (paragraph) =>
        !paragraph ||
        unsupported.test(paragraph) ||
        paragraph.replace(/(?<!`)`([^`\n]+)`(?!`)/g, '$1').includes('`')
    )
  )
    return undefined;
  return paragraphs;
}
