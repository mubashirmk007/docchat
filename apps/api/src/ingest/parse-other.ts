import mammoth from 'mammoth';
import { parse, type HTMLElement } from 'node-html-parser';
import { type Line, type Parsed, PermanentIngestError } from './types.js';

const clean = (s: string) => s.replace(/\u0000/g, '').replace(/[ \t ]+/g, ' ').trim();

export async function parseDocx(data: Buffer): Promise<Parsed> {
  let html: string;
  try {
    ({ value: html } = await mammoth.convertToHtml({ buffer: data }));
  } catch {
    throw new PermanentIngestError('This file could not be read as a Word document. It may be damaged.');
  }
  return parseHtmlBlocks(html);
}

/** Walks mammoth's HTML: headings set the current section, tables become " | " rows. */
export function parseHtmlBlocks(html: string): Parsed {
  const root = parse(html);
  const lines: Line[] = [];
  let section: string | null = null;

  const visit = (el: HTMLElement) => {
    const tag = el.tagName?.toLowerCase();
    if (!tag) {
      for (const c of el.childNodes) if ((c as HTMLElement).tagName !== undefined) visit(c as HTMLElement);
      return;
    }
    if (/^h[1-6]$/.test(tag)) {
      const t = clean(el.text);
      if (t) {
        section = t.slice(0, 200);
        lines.push({ text: t, page: null, section, heading: true });
      }
      return;
    }
    if (tag === 'table') {
      for (const tr of el.querySelectorAll('tr')) {
        const cells = tr.querySelectorAll('td, th').map((c) => clean(c.text).replace(/\|/g, '/'));
        if (cells.some(Boolean)) lines.push({ text: cells.join(' | '), page: null, section, table: true });
      }
      return;
    }
    if (tag === 'ul' || tag === 'ol') {
      for (const li of el.childNodes) if ((li as HTMLElement).tagName) visit(li as HTMLElement);
      return;
    }
    if (tag === 'li') {
      const own = el.childNodes.filter((c) => !['ul', 'ol'].includes((c as HTMLElement).tagName?.toLowerCase() ?? ''));
      const t = clean(own.map((c) => c.text).join(' '));
      if (t) lines.push({ text: `• ${t}`, page: null, section });
      for (const c of el.childNodes) {
        const ct = (c as HTMLElement).tagName?.toLowerCase();
        if (ct === 'ul' || ct === 'ol') visit(c as HTMLElement);
      }
      return;
    }
    const t = clean(el.text);
    if (t) lines.push({ text: t, page: null, section });
  };

  for (const c of root.childNodes) if ((c as HTMLElement).tagName) visit(c as HTMLElement);
  return { lines, pageCount: null, emptyPages: [] };
}

function decodeText(data: Buffer): string {
  if (data.includes(0)) throw new PermanentIngestError('This file looks like binary data, not text.');
  const text = new TextDecoder('utf-8', { fatal: false }).decode(data).replace(/^﻿/, '');
  return text;
}

export function parseMarkdownOrText(data: Buffer, markdown: boolean): Parsed {
  const lines: Line[] = [];
  let section: string | null = null;
  for (const raw of decodeText(data).split(/\r?\n/)) {
    const t = clean(raw);
    if (!t) continue;
    if (markdown) {
      const h = /^#{1,6}\s+(.*)$/.exec(t);
      if (h) {
        section = h[1].slice(0, 200);
        lines.push({ text: h[1], page: null, section, heading: true });
        continue;
      }
      if (/^\|.*\|$/.test(t)) {
        if (/^\|[\s:|-]+\|$/.test(t)) continue; // separator row
        const cells = t.slice(1, -1).split('|').map((c) => c.trim());
        lines.push({ text: cells.join(' | '), page: null, section, table: true });
        continue;
      }
    }
    lines.push({ text: t, page: null, section });
  }
  return { lines, pageCount: null, emptyPages: [] };
}

/** RFC 4180-ish CSV parser: quoted fields, escaped quotes, newlines inside quotes. */
export function parseCsv(data: Buffer): Parsed {
  const text = decodeText(data);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') q = false;
      else field += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const lines: Line[] = rows
    .map((r) => r.map((c) => clean(c).replace(/\|/g, '/')))
    .filter((r) => r.some(Boolean))
    .map((r) => ({ text: r.join(' | '), page: null, section: null, table: true }));
  return { lines, pageCount: null, emptyPages: [] };
}
