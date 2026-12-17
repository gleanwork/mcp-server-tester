/**
 * How a Cowork session's stored first prompt relates to the case's prompt.
 *
 * MST submits a prompt unchanged, but Claude stores it without its leading
 * and trailing whitespace: a case whose prompt began with a space was stored
 * one character shorter, so an exact comparison never bound its session (a
 * 1P detached run on 2026-12-16 kept the account for that one case). Every
 * place that tells whether a session is a case's own compares through these.
 */
import { createHash } from 'node:crypto';

/** The form Claude stores a submitted prompt in. */
function storedPromptForm(prompt: string): string {
  return prompt.trim();
}

/** Whether `stored` is how Claude stores `prompt`. */
export function isStoredPrompt(
  stored: string | undefined,
  prompt: string
): boolean {
  return (
    stored !== undefined &&
    storedPromptForm(stored) === storedPromptForm(prompt)
  );
}

/**
 * The SHA-256 (hex) of a prompt's stored form: what a recovery journal
 * records for a task, so its session is found by the prompt Claude kept.
 */
export function storedPromptSha256(prompt: string): string {
  return createHash('sha256').update(storedPromptForm(prompt)).digest('hex');
}
