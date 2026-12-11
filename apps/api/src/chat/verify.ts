export type Warning = { code: string; message: string };

const MARKER = /\[(\d{1,2}(?:\s*,\s*\d{1,2})*)\]/g;

/**
 * Normalises citation markers ("[1, 3]" -> "[1][3]"), drops markers that point at sources
 * the model was not given, and returns the source numbers actually cited.
 */
export function cleanCitations(text: string, valid: Set<number>): { text: string; cited: number[] } {
  const cited = new Set<number>();
  const out = text.replace(MARKER, (_m, list: string) => {
    const ns = list.split(',').map((x) => Number(x.trim())).filter((n) => valid.has(n));
    ns.forEach((n) => cited.add(n));
    return ns.map((n) => `[${n}]`).join('');
  });
  return { text: out.replace(/[ \t]+([.,;:])/g, '$1').trim(), cited: [...cited].sort((a, b) => a - b) };
}

const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
const norm = (s: string) => s.toLowerCase().replace(/(\d),(?=\d{3}\b)/g, '$1');

/**
 * Deterministic check that every figure in the answer appears in the sources it cites. Models
 * are most likely to slip on numbers, and a wrong number is the costliest kind of wrong answer.
 */
export function unverifiedNumbers(answer: string, citedText: string): string[] {
  const haystack = norm(citedText);
  const body = answer.replace(MARKER, ' ').replace(/^\s*\d+[.)]\s/gm, ' ');
  const found = new Set<string>();
  for (const m of body.matchAll(/(?<![\p{L}\d])\d[\d,]*(?:\.\d+)?/gu)) {
    const raw = m[0].replace(/[.,]+$/, '');
    const n = norm(raw);
    const esc = n.replace(/[.]/g, '\\.');
    if (new RegExp(`(?<![\\d.])${esc}(?![\\d]|\\.\\d)`).test(haystack)) continue;
    const asInt = Number(n);
    if (Number.isInteger(asInt) && asInt <= 12 && new RegExp(`\\b${WORDS[asInt]}\\b`).test(haystack)) continue;
    found.add(raw);
  }
  return [...found];
}
