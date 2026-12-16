/** Dependency-free HTTP span extraction with balanced trailing punctuation. */
export interface HttpUrlSpan { start: number; end: number; originalUrl: string }
export const INLINE_LABEL_SCAN_WORK_BUDGET = 8_002_000;

const URL_SCHEME_RE = /https?:\/\//giu;
const HARD_URL_TERMINATOR_RE = /[\s\u0000-\u001f\u007f<>"'`，。、；：！？【】《》〈〉「」『』“”‘’]/u;
const TRAILING_EXTERNAL_PUNCTUATION_RE = /[.,;!。，、；：！？）】》〉」』”’]/u;
const CLOSING_TO_OPENING = new Map([[')', '('], [']', '['], ['}', '{']]);
const BRACKET_CHARS = new Set(['(', ')', '[', ']', '{', '}']);

function trimExternalUrlSuffix(candidate: string): string {
  const counts: Record<string, number> = {};
  for (const char of candidate) if (BRACKET_CHARS.has(char)) counts[char] = (counts[char] ?? 0) + 1;
  let end = candidate.length;
  while (end > 0) {
    const last = candidate[end - 1]!, opening = CLOSING_TO_OPENING.get(last);
    if (opening) {
      if ((counts[last] ?? 0) > (counts[opening] ?? 0)) {
        counts[last] = (counts[last] ?? 0) - 1; end--; continue;
      }
      break;
    }
    if (TRAILING_EXTERNAL_PUNCTUATION_RE.test(last)) { end--; continue; }
    break;
  }
  return candidate.slice(0, end);
}

function isValidHttpUrl(originalUrl: string): boolean {
  const authority = /^https?:\/\/([^/?#]*)/iu.exec(originalUrl)?.[1];
  if (!authority) return false;
  try {
    const parsed = new URL(originalUrl);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && !!parsed.hostname && !parsed.username && !parsed.password;
  } catch { return false; }
}

export function extractHttpUrlSpans(text: string): HttpUrlSpan[] {
  if (/^https?:\/\//iu.test(text) && !HARD_URL_TERMINATOR_RE.test(text) && isValidHttpUrl(text)) {
    return [{ start: 0, end: text.length, originalUrl: text }];
  }
  const spans: HttpUrlSpan[] = [];
  URL_SCHEME_RE.lastIndex = 0;
  for (let match = URL_SCHEME_RE.exec(text); match; match = URL_SCHEME_RE.exec(text)) {
    const start = match.index;
    let end = URL_SCHEME_RE.lastIndex;
    while (end < text.length && !HARD_URL_TERMINATOR_RE.test(text[end]!)) end++;
    const originalUrl = trimExternalUrlSuffix(text.slice(start, end));
    if (originalUrl && isValidHttpUrl(originalUrl)) spans.push({ start, end: start + originalUrl.length, originalUrl });
    URL_SCHEME_RE.lastIndex = Math.max(end, URL_SCHEME_RE.lastIndex);
  }
  return spans;
}
