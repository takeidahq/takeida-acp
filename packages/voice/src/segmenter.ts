/**
 * Splits text an agent wants to say into sentence-sized pieces so TTS can start
 * on the first one immediately (spec §6.5). Also usable incrementally: `push`
 * returns sentences completed so far, `flush` returns the remainder.
 */
export class SentenceSegmenter {
  private buffer = '';

  constructor(private readonly maxChars = 220) {}

  push(text: string): string[] {
    this.buffer += text;
    const out: string[] = [];
    for (;;) {
      const cut = this.findCut(this.buffer);
      if (cut < 0) break;
      const sentence = this.buffer.slice(0, cut).trim();
      this.buffer = this.buffer.slice(cut);
      if (sentence.length > 0) out.push(sentence);
    }
    return out;
  }

  flush(): string[] {
    const rest = this.buffer.trim();
    this.buffer = '';
    return rest.length > 0 ? [rest] : [];
  }

  private findCut(text: string): number {
    // Sentence end: . ! ? … (optionally followed by quotes/brackets) then whitespace.
    // A single capital letter before the dot ("J. Smith") or a number ("3.5") is not an end.
    const re = /([.!?…]+["')\]]*)(\s+)/g;
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const before = text.slice(0, m.index);
      if (/(^|\s)[A-Z]$/.test(before) || /\b(e\.g|i\.e|etc|vs|Mr|Mrs|Ms|Dr)$/i.test(before)) continue;
      return m.index + (m[1]?.length ?? 0) + (m[2]?.length ?? 0);
    }
    if (text.length > this.maxChars) {
      // Overlong run-on: break at the last comma or space before the limit.
      const window = text.slice(0, this.maxChars);
      const at = Math.max(window.lastIndexOf(', '), window.lastIndexOf('; '));
      return at > 40 ? at + 2 : window.lastIndexOf(' ') + 1 || this.maxChars;
    }
    return -1;
  }
}

/** Convenience: split a complete text into sentences. */
export function splitSentences(text: string, maxChars?: number): string[] {
  const s = new SentenceSegmenter(maxChars);
  return [...s.push(text.endsWith(' ') ? text : `${text} `), ...s.flush()];
}

export interface SpeechSplitOptions {
  /**
   * Cut the first sentence at its first clause ("Sure, …", "Okay — …") when it
   * is long, so the first audio of a reply is generated sooner.
   */
  readonly firstClause?: boolean;
}

/** Shortest first sentence worth cutting, and where in it the clause break may fall. */
const FIRST_CLAUSE_MIN_SENTENCE = 40;
const FIRST_CLAUSE_MIN = 4;
const FIRST_CLAUSE_MAX = 60;
const FIRST_CLAUSE_MIN_REST = 15;
/** An opener cut off on its own must be at least this many words: a lone "Sure," synthesizes badly. */
const FIRST_CLAUSE_MIN_WORDS = 3;
/**
 * Pieces shorter than this ("Okay.", "Yes.", "Got it.") are joined onto the
 * next one. Diffusion TTS models handle one-word inputs poorly (noisy,
 * garbled audio), and a joined piece also keeps natural prose rhythm.
 */
const MIN_PIECE_CHARS = 16;

/** Sentences for TTS: tiny pieces joined to their neighbours, the first optionally cut at its first clause. */
export function splitForSpeech(text: string, opts: SpeechSplitOptions = {}): string[] {
  const sentences = joinShortPieces(splitSentences(text));
  const first = sentences[0];
  if (opts.firstClause !== true || first === undefined || first.length < FIRST_CLAUSE_MIN_SENTENCE) return sentences;
  // The first clause break that leaves a real opener (three words or more) and a real rest.
  const breaks = /(,|;|:| —| –)\s/g;
  const window = first.slice(FIRST_CLAUSE_MIN, FIRST_CLAUSE_MAX);
  for (let match = breaks.exec(window); match !== null; match = breaks.exec(window)) {
    const cut = FIRST_CLAUSE_MIN + match.index + match[0].length;
    const head = first.slice(0, cut).trim();
    const rest = first.slice(cut).trim();
    if (rest.length < FIRST_CLAUSE_MIN_REST) break;
    if (head.split(/\s+/).length >= FIRST_CLAUSE_MIN_WORDS) return [head, rest, ...sentences.slice(1)];
  }
  return sentences;
}

/** Joins each too-short piece onto the following one (the last one onto the previous). */
function joinShortPieces(pieces: readonly string[]): string[] {
  const out: string[] = [];
  let carry = '';
  for (const piece of pieces) {
    const joined = carry.length > 0 ? `${carry} ${piece}` : piece;
    if (joined.length < MIN_PIECE_CHARS) {
      carry = joined;
      continue;
    }
    out.push(joined);
    carry = '';
  }
  if (carry.length > 0) {
    if (out.length > 0) out[out.length - 1] = `${out[out.length - 1]} ${carry}`;
    else out.push(carry);
  }
  return out;
}
