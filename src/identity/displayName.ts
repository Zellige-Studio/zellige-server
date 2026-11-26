/**
 * Display-name sanitiser (M2.2 Decision Contract rev. 5, §7; DC-NAME, DC-NAME-SCRIPT,
 * DC-NAME-TERMS). Names are cosmetic, never identity, and never logged.
 *
 * 1. **Type and raw length.**
 *    - Absent → treated as the empty string, which ends as `"Player"`.
 *    - Present but not a string, or more than 32 code points → rejected (`INVALID_OPTIONS`).
 * 2. **Normalise.** NFC; trim leading/trailing U+0020; collapse runs of U+0020 into one.
 * 3. **Allow-list.** Each code point must be one of:
 *    - a `Script=Latin` letter in U+0000–017F, except U+0131 (dotless i);
 *    - an ASCII digit;
 *    - U+0020;
 *    - `_`, `-` or `.`.
 * 4. **Normalised length** of 2–16 code points.
 * 5. **Lists.**
 *    - Exact, case-insensitive match against `reserved-names v1`, with no substring matching
 *      and no separator stripping.
 *    - `prohibited-terms v1` is empty.
 *
 * Stages 3–5 fall back to `"Player"` on failure.
 */

export const DISPLAY_NAME_FALLBACK = "Player";
export const DISPLAY_NAME_MAX_RAW_CODE_POINTS = 32;
export const DISPLAY_NAME_MIN_LENGTH = 2;
export const DISPLAY_NAME_MAX_LENGTH = 16;

/** `reserved-names v1` (DC-NAME-TERMS, approved). Stored lower-case. */
export const RESERVED_NAMES_V1: readonly string[] = Object.freeze([
  "player",
  "zellige",
  "admin",
  "system",
  "server",
  "moderator",
  "support",
]);

/** `prohibited-terms v1` (DC-NAME-TERMS, approved): empty. A future version must define its matching rule. */
export const PROHIBITED_TERMS_V1: readonly string[] = Object.freeze([]);

const RESERVED = new Set(RESERVED_NAMES_V1);
const LETTER = /^\p{L}$/u;
const LATIN = /^\p{Script=Latin}$/u;
const DOTLESS_I = 0x0131;
const LATIN_UPPER_BOUND = 0x017f; // end of Latin Extended-A

function isAllowedCodePoint(ch: string): boolean {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return false;
  if (cp === 0x20 || cp === 0x5f /* _ */ || cp === 0x2d /* - */ || cp === 0x2e /* . */) return true;
  if (cp >= 0x30 && cp <= 0x39) return true; // ASCII digits only
  if (cp > LATIN_UPPER_BOUND || cp === DOTLESS_I) return false;
  return LETTER.test(ch) && LATIN.test(ch);
}

export type DisplayNameResult = { readonly ok: true; readonly name: string } | { readonly ok: false };

/**
 * Sanitises the raw `displayName` option. `{ok: false}` means "reject with `INVALID_OPTIONS`"
 * (stage 1). Otherwise `name` is the sanitised name, or `"Player"`.
 *
 * @param present whether the option key was present; absent → `"Player"` (DC-NAME).
 */
export function parseDisplayName(raw: unknown, present: boolean = raw !== undefined): DisplayNameResult {
  // Stage 1
  let input: string;
  if (!present) {
    input = "";
  } else {
    if (typeof raw !== "string") return { ok: false };
    if ([...raw].length > DISPLAY_NAME_MAX_RAW_CODE_POINTS) return { ok: false };
    input = raw;
  }
  // Stage 2
  const normalised = input.normalize("NFC").replace(/^ +| +$/g, "").replace(/ {2,}/g, " ");
  const chars = [...normalised];
  // Stage 3
  if (!chars.every(isAllowedCodePoint)) return { ok: true, name: DISPLAY_NAME_FALLBACK };
  // Stage 4
  if (chars.length < DISPLAY_NAME_MIN_LENGTH || chars.length > DISPLAY_NAME_MAX_LENGTH) {
    return { ok: true, name: DISPLAY_NAME_FALLBACK };
  }
  // Stage 5a: an exact, case-insensitive reserved-name match. 5b: the prohibited list is empty (v1).
  if (RESERVED.has(normalised.toLowerCase())) return { ok: true, name: DISPLAY_NAME_FALLBACK };
  return { ok: true, name: normalised };
}
