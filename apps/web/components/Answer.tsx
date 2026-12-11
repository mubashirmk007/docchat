'use client';

import { Fragment } from 'react';
import type { Citation } from '@/lib/api';

type CiteHandler = (n: number) => void;

function inline(text: string, citations: Citation[] | null, onCite: CiteHandler, key: string) {
  // Split on citation markers and **bold**.
  const parts = text.split(/(\[\d{1,2}\]|\*\*[^*]+\*\*)/g);
  return parts.map((p, i) => {
    const k = `${key}-${i}`;
    const m = /^\[(\d{1,2})\]$/.exec(p);
    if (m) {
      const n = Number(m[1]);
      const c = citations?.find((x) => x.n === n);
      if (citations && !c) return null; // finished answer: marker without a verified source
      return (
        <button
          key={k} onClick={() => c && onCite(n)} disabled={!c}
          title={c ? `${c.documentTitle}` : 'Source'}
          className="mx-0.5 inline-flex h-[1.15rem] min-w-[1.15rem] -translate-y-px items-center justify-center rounded bg-accent-soft px-1 align-middle text-[11px] font-semibold text-accent hover:bg-accent hover:text-white disabled:cursor-default"
        >
          {n}
        </button>
      );
    }
    if (p.startsWith('**') && p.endsWith('**')) return <strong key={k}>{p.slice(2, -2)}</strong>;
    return <Fragment key={k}>{p}</Fragment>;
  });
}

/** Minimal, safe renderer for answers: paragraphs, bullet and numbered lists, bold, citations. */
export function AnswerText({ text, citations, onCite, streaming }: {
  text: string; citations: Citation[] | null; onCite: CiteHandler; streaming?: boolean;
}) {
  const blocks: { type: 'p' | 'ul' | 'ol'; lines: string[] }[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    if (!line.trim()) { blocks.push({ type: 'p', lines: [] }); continue; }
    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
    const num = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    const type = bullet ? 'ul' : num ? 'ol' : 'p';
    const content = bullet?.[1] ?? num?.[1] ?? line;
    const last = blocks[blocks.length - 1];
    if (last && last.type === type && (type !== 'p' || last.lines.length)) last.lines.push(content);
    else blocks.push({ type, lines: [content] });
  }
  const visible = blocks.filter((b) => b.lines.length);
  return (
    <div className={`prose-answer leading-relaxed ${streaming ? 'caret' : ''}`}>
      {visible.map((b, i) =>
        b.type === 'p' ? (
          <p key={i}>{b.lines.map((l, j) => <Fragment key={j}>{j > 0 && <br />}{inline(l, citations, onCite, `${i}-${j}`)}</Fragment>)}</p>
        ) : b.type === 'ul' ? (
          <ul key={i}>{b.lines.map((l, j) => <li key={j}>{inline(l, citations, onCite, `${i}-${j}`)}</li>)}</ul>
        ) : (
          <ol key={i}>{b.lines.map((l, j) => <li key={j}>{inline(l, citations, onCite, `${i}-${j}`)}</li>)}</ol>
        ),
      )}
    </div>
  );
}
