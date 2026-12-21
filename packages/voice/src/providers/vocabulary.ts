import { z } from 'zod';

/**
 * Words the people on a call (or in voice notes) say that a speech model
 * does not know: product names, tools, people. Given to the model as a hint,
 * they are spelled the way they are written instead of as the nearest common
 * word ("Claude", not "cloud"; "ConPort", not "comfort").
 */
export const VocabularySchema = z.array(z.string().trim().min(1).max(60)).max(200);
export type Vocabulary = z.infer<typeof VocabularySchema>;

/**
 * Whisper reads at most 224 prompt tokens. Prompt text runs about four
 * characters to a token, so the hint is kept under this many characters;
 * words past it are left out (list the most important ones first).
 */
export const WHISPER_PROMPT_MAX_CHARS = 800;

/**
 * The Whisper `prompt` for a vocabulary: the words as a plain comma list,
 * which Whisper treats as preceding text and so copies their spelling.
 * Undefined for an empty vocabulary. Duplicates are dropped; the order given
 * is kept, so when the list is too long, the words at its end are the ones cut.
 */
export function whisperPrompt(vocabulary: readonly string[] | undefined, maxChars: number = WHISPER_PROMPT_MAX_CHARS): string | undefined {
  if (vocabulary === undefined) return undefined;
  const seen = new Set<string>();
  const kept: string[] = [];
  let length = 1; // the closing full stop
  for (const raw of vocabulary) {
    const word = raw.trim();
    const key = word.toLowerCase();
    if (word.length === 0 || seen.has(key)) continue;
    const added = word.length + (kept.length > 0 ? 2 : 0);
    if (length + added > maxChars) break;
    seen.add(key);
    kept.push(word);
    length += added;
  }
  return kept.length === 0 ? undefined : `${kept.join(', ')}.`;
}
