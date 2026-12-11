import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { type Line, type Parsed, PermanentIngestError } from './types.js';

type Item = { str: string; x: number; y: number; w: number; size: number };
type Row = { y: number; size: number; items: Item[] };

/**
 * Extracts text from a PDF while keeping table structure.
 *
 * pdf.js returns positioned text fragments, not lines. We rebuild lines from y positions and
 * use horizontal gaps to tell word spacing from column spacing: a wide gap becomes " | ", so a
 * table row stays one line with its cells in order ("Plan | Seats | Price"). Two-column page
 * layouts are detected and read column by column instead of being merged into fake tables.
 */
export async function parsePdf(data: Buffer, maxPages: number): Promise<Parsed> {
  const task = getDocument({
    data: new Uint8Array(data),
    useSystemFonts: false,
    disableFontFace: true,
    verbosity: 0,
  });
  let doc;
  try {
    doc = await task.promise;
  } catch (e) {
    const msg = (e as Error)?.name === 'PasswordException'
      ? 'This PDF is password protected. Remove the password and upload it again.'
      : 'This file could not be read as a PDF. It may be damaged.';
    throw new PermanentIngestError(msg);
  }

  if (doc.numPages > maxPages) {
    await task.destroy();
    throw new PermanentIngestError(`This PDF has ${doc.numPages} pages. The limit is ${maxPages}.`);
  }

  const numPages = doc.numPages;
  const lines: Line[] = [];
  const emptyPages: number[] = [];
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const viewport = page.getViewport({ scale: 1 });
      const content = await page.getTextContent();
      const items: Item[] = [];
      for (const it of content.items as any[]) {
        if (typeof it.str !== 'string' || !it.str.trim()) continue;
        const [a, b, , d, e, f] = it.transform as number[];
        const size = Math.max(Math.hypot(a, b), Math.abs(d), 1);
        items.push({ str: it.str, x: e, y: f, w: it.width ?? 0, size });
      }
      page.cleanup();
      const pageLines = layoutPage(items, viewport.width);
      if (!pageLines.length) emptyPages.push(p);
      for (const l of pageLines) lines.push({ ...l, page: p, section: null });
    }
  } finally {
    await task.destroy();
  }
  return { lines, pageCount: numPages, emptyPages };
}

function groupRows(items: Item[]): Row[] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const rows: Row[] = [];
  for (const it of sorted) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(row.y - it.y) <= Math.max(row.size, it.size) * 0.45) {
      row.items.push(it);
      row.size = Math.max(row.size, it.size);
    } else {
      rows.push({ y: it.y, size: it.size, items: [it] });
    }
  }
  for (const r of rows) r.items.sort((a, b) => a.x - b.x);
  return rows;
}

type Cell = { text: string; x0: number; x1: number };

/**
 * Splits a row into cells. A gap wider than ~0.9em is a column break. `columns` holds
 * x positions of cells seen in neighbouring table rows; an item starting at one of those
 * positions also starts a new cell, which catches tight tables where gaps are small.
 */
function cells(row: Row, columns: number[] = []): Cell[] {
  const out: Cell[] = [];
  let cur: Cell | null = null;
  const tol = Math.max(2, row.size * 0.3);
  for (const it of row.items) {
    if (!cur) {
      cur = { text: it.str, x0: it.x, x1: it.x + it.w };
      continue;
    }
    const gap = it.x - cur.x1;
    const aligned = gap > row.size * 0.2 && columns.some((c) => Math.abs(c - it.x) <= tol);
    if (gap > row.size * 0.9 || aligned) {
      out.push(cur);
      cur = { text: it.str, x0: it.x, x1: it.x + it.w };
    } else {
      const needsSpace = gap > row.size * 0.12 && !cur.text.endsWith(' ') && !it.str.startsWith(' ');
      cur.text += (needsSpace ? ' ' : '') + it.str;
      cur.x1 = Math.max(cur.x1, it.x + it.w);
    }
  }
  if (cur) out.push(cur);
  return out.map((c) => ({ ...c, text: c.text.replace(/\s+/g, ' ').trim() })).filter((c) => c.text);
}

/** Re-splits runs of table rows using the column starts shared by the run. */
function alignTables(rows: Row[], rowCells: Cell[][]): Cell[][] {
  const out = [...rowCells];
  let i = 0;
  while (i < out.length) {
    if (out[i].length < 2) { i++; continue; }
    let j = i;
    while (j + 1 < out.length && out[j + 1].length >= 2) j++;
    if (j > i) {
      const starts = out.slice(i, j + 1).flatMap((c) => c.slice(1).map((x) => x.x0));
      // Keep x positions that recur in at least two rows of the run.
      const cols = starts.filter((x, k) => starts.some((y, m) => m !== k && Math.abs(x - y) <= 2.5));
      for (let k = i; k <= j; k++) out[k] = cells(rows[k], cols);
    }
    i = j + 1;
  }
  return out;
}

function layoutPage(items: Item[], pageWidth: number): Omit<Line, 'page' | 'section'>[] {
  if (!items.length) return [];
  const rows = groupRows(items);
  const rowCells = alignTables(rows, rows.map((r) => cells(r)));

  // Two-column layout: most multi-cell rows have exactly two cells split near the page middle.
  const mid = pageWidth / 2;
  const multi = rowCells.filter((c) => c.length > 1);
  const twoColRows = multi.filter(
    (c) => c.length === 2 && c[0].x1 < mid + pageWidth * 0.08 && c[1].x0 > mid - pageWidth * 0.08 && c[1].x0 > pageWidth * 0.4,
  );
  const isTwoColumn = rowCells.length >= 12 && multi.length / rowCells.length > 0.5 && twoColRows.length / multi.length > 0.8;

  if (isTwoColumn) {
    const left: string[] = [];
    const right: string[] = [];
    for (const c of rowCells) {
      for (const cell of c) (cell.x0 < mid - pageWidth * 0.05 ? left : right).push(cell.text);
    }
    return [...left, ...right].map((text) => ({ text }));
  }

  return rowCells.map((c) =>
    c.length > 1 ? { text: c.map((x) => x.text).join(' | '), table: true } : { text: c[0]?.text ?? '' },
  ).filter((l) => l.text);
}
