import { createHash } from 'node:crypto';
import { config } from '../config.js';
import type { LLM } from './types.js';

/**
 * Deterministic offline provider for tests and keyless local runs. Embeddings are a hashed
 * bag of words (so lexical overlap gives real similarity) and answers quote the best
 * matching sentence from the provided sources with a citation.
 */
const words = (s: string) => (s.toLowerCase().match(/[a-z0-9$]{2,}/g) ?? []).filter((w) => !STOP.has(w));
const STOP = new Set('the a an and or of to in on for is are was were what how which who does do with by from at as be this that it its can may per'.split(' '));

function embedOne(text: string): number[] {
  const dim = config.EMBEDDING_DIM;
  const v = new Array(dim).fill(0);
  for (const w of words(text)) {
    const h = createHash('md5').update(w).digest();
    v[h.readUInt32LE(0) % dim] += 1;
  }
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
}

export function createMock(): LLM {
  return {
    async embed(texts) {
      return texts.map(embedOne);
    },
    async complete(messages, opts) {
      const last = messages[messages.length - 1]?.content ?? '';
      if (opts.purpose === 'rewrite') return /Follow-up question:\s*([\s\S]*)$/.exec(last)?.[1]?.trim() ?? last;
      if (opts.purpose === 'summary') {
        const first = /<document[^>]*>\s*([^\n]+)/.exec(last)?.[1] ?? 'Document';
        return JSON.stringify({ summary: `Mock summary. Starts with: ${first.slice(0, 120)}`, questions: ['What is this document about?'] });
      }
      return '';
    },
    async *stream(messages) {
      const last = messages[messages.length - 1]?.content ?? '';
      const question = /<question>([\s\S]*?)<\/question>/.exec(last)?.[1] ?? '';
      const qw = new Set(words(question));
      let best = { score: 0, n: 0, text: '' };
      for (const m of last.matchAll(/<source id="(\d+)"[^>]*>([\s\S]*?)<\/source>/g)) {
        for (const line of m[2].split(/\n|(?<=\.)\s+/)) {
          const score = words(line).filter((w) => qw.has(w)).length;
          if (score > best.score) best = { score, n: Number(m[1]), text: line.trim() };
        }
      }
      const out = best.score >= 2 ? `According to the document: ${best.text} [${best.n}]` : 'NOT_FOUND';
      for (const piece of out.match(/.{1,12}/gs) ?? []) yield piece;
    },
  };
}
