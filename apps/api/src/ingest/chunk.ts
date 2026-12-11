import type { Line } from './types.js';

export type Chunk = {
  idx: number;
  content: string;
  pageStart: number | null;
  pageEnd: number | null;
  section: string | null;
};

const TARGET = 1400; // characters, roughly 350 tokens
const MAX_LINE = 1800;

/** Long prose lines (e.g. a paragraph extracted as one line) are split at sentence ends. */
function splitLong(l: Line): Line[] {
  if (l.text.length <= MAX_LINE) return [l];
  const parts: Line[] = [];
  let buf = '';
  for (const s of l.text.split(/(?<=[.!?;])\s+/)) {
    if (buf && buf.length + s.length + 1 > TARGET) { parts.push({ ...l, text: buf }); buf = ''; }
    if (s.length > MAX_LINE) {
      for (let i = 0; i < s.length; i += TARGET) parts.push({ ...l, text: s.slice(i, i + TARGET) });
    } else buf = buf ? `${buf} ${s}` : s;
  }
  if (buf) parts.push({ ...l, text: buf });
  return parts;
}

/**
 * Packs lines into chunks without ever splitting a line, so a table row is never cut in
 * half. When a chunk boundary falls inside a table, the table's header row is repeated at
 * the top of the next chunk so every chunk of a table can be read on its own. Prose chunks
 * overlap by their last line to keep context across the boundary.
 */
export function chunkLines(input: Line[]): Chunk[] {
  const lines = input.flatMap(splitLong);
  const chunks: Chunk[] = [];
  let cur: Line[] = [];
  let size = 0;
  let tableHeader: Line | null = null;

  const flush = () => {
    if (!cur.length) return;
    const pages = cur.map((l) => l.page).filter((p): p is number => p != null);
    const sections = [...new Set(cur.map((l) => l.section).filter(Boolean) as string[])];
    chunks.push({
      idx: chunks.length,
      content: cur.map((l) => l.text).join('\n'),
      pageStart: pages.length ? Math.min(...pages) : null,
      pageEnd: pages.length ? Math.max(...pages) : null,
      // Where the passage starts, and where it ends if that is a different section.
      section: sections.length > 1 ? `${sections[0]} → ${sections[sections.length - 1]}`.slice(0, 400) : sections[0] ?? null,
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const prev = lines[i - 1];
    if (l.table && !prev?.table) tableHeader = l;
    if (!l.table) tableHeader = null;

    // Start a new chunk at headings once the current one has some substance.
    const headingBreak = l.heading && size > TARGET * 0.4;
    const pageBreak = prev && l.page !== prev.page && size > TARGET * 0.5;
    if (cur.length && (size + l.text.length > TARGET || headingBreak || pageBreak)) {
      const last = cur[cur.length - 1];
      flush();
      cur = [];
      size = 0;
      if (l.table && tableHeader && tableHeader !== l) {
        cur.push(tableHeader);
        size += tableHeader.text.length;
      } else if (!l.table && !last.table && !l.heading && last.text.length < TARGET / 3) {
        cur.push(last);
        size += last.text.length;
      }
    }
    cur.push(l);
    size += l.text.length + 1;
  }
  flush();
  return chunks;
}
