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
