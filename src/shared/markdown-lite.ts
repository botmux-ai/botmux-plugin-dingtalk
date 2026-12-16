/**
 * Small, dependency-free Markdown link scanner used by the local-address policy.
 * It intentionally implements only MarkdownIt's link-label/destination/reference
 * helpers consumed there; it is not a general Markdown renderer.
 */
interface LinkState { src: string }

function unescapeAll(value: string): string {
  return value
    .replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1')
    .replace(/&(?:#(\d+)|#x([0-9a-f]+)|amp|lt|gt|quot);/gi,
      (match, decimal: string, hex: string) => {
        if (decimal || hex) {
          const point = Number.parseInt(decimal ?? hex, decimal ? 10 : 16);
          try { return String.fromCodePoint(point); } catch { return match; }
        }
        return { amp: '&', lt: '<', gt: '>', quot: '"' }[match.slice(1, -1).toLowerCase()] ?? match;
      });
}

function normalizeReference(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function parseLinkLabel(state: LinkState, start: number, disableNested: boolean): number {
  if (state.src[start] !== '[') return -1;
  let level = 0;
  for (let pos = start + 1; pos < state.src.length; pos++) {
    const ch = state.src[pos]!;
    if (ch === '\\') { pos++; continue; }
    if (ch === '[' && !disableNested) level++;
    else if (ch === ']') {
      if (level === 0) return pos;
      level--;
    }
  }
  return -1;
}

function parseLinkDestination(input: string, pos: number, max: number): { ok: boolean; str: string; pos: number } {
  if (pos >= max) return { ok: false, str: '', pos };
  if (input[pos] === '<') {
    let out = '';
    for (let at = pos + 1; at < max; at++) {
      const ch = input[at]!;
      if (ch === '\n' || ch === '<') return { ok: false, str: '', pos };
      if (ch === '>') return { ok: true, str: unescapeAll(out), pos: at + 1 };
      if (ch === '\\' && at + 1 < max) out += ch + input[++at]!;
      else out += ch;
    }
    return { ok: false, str: '', pos };
  }
  let level = 0, out = '';
  for (let at = pos; at < max; at++) {
    const code = input.charCodeAt(at), ch = input[at]!;
    if (code <= 0x20 || code === 0x7f) break;
    if (ch === '\\' && at + 1 < max) { out += ch + input[++at]!; continue; }
    if (ch === '(') level++;
    if (ch === ')') {
      if (level === 0) return { ok: true, str: unescapeAll(out), pos: at };
      level--;
    }
    out += ch;
  }
  return level === 0 ? { ok: true, str: unescapeAll(out), pos: max } : { ok: false, str: '', pos };
}

function parseLinkTitle(input: string, pos: number, max: number): { ok: boolean; str: string; pos: number } {
  const opener = input[pos];
  const closer = opener === '(' ? ')' : opener;
  if (opener !== '"' && opener !== "'" && opener !== '(') return { ok: false, str: '', pos };
  let out = '';
  for (let at = pos + 1; at < max; at++) {
    const ch = input[at]!;
    if (ch === closer) return { ok: true, str: unescapeAll(out), pos: at + 1 };
    if (ch === '\\' && at + 1 < max) out += ch + input[++at]!;
    else out += ch;
  }
  return { ok: false, str: '', pos };
}

function references(input: string): Record<string, { href: string }> {
  const found: Record<string, { href: string }> = {};
  for (const line of input.split(/\r?\n/)) {
    const match = /^ {0,3}\[([^\]]+)\]:[ \t]*(?:<([^>\n]+)>|(\S+))/.exec(line);
    if (match) found[normalizeReference(match[1]!)] = { href: unescapeAll(match[2] ?? match[3] ?? '') };
  }
  return found;
}

export default class MarkdownIt {
  validateLink: (value: string) => boolean = () => true;
  readonly core = { ruler: { enableOnly: (_rules: string[]) => undefined } };
  readonly utils = { unescapeAll, normalizeReference };
  readonly helpers = { parseLinkLabel, parseLinkDestination, parseLinkTitle };
  readonly inline = {
    State: class {
      readonly src: string;
      constructor(src: string, _md: MarkdownIt, _env: unknown, _tokens: unknown[]) { this.src = src; }
    },
  };
  constructor(_options: { html: boolean; linkify: boolean }) {}
  parse(input: string, env: { references?: Record<string, { href: string }> }): unknown[] {
    env.references = references(input);
    return [];
  }
}
