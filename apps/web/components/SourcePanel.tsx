'use client';

import { fileUrl, locationText, type OpenSource } from '@/lib/api';

const STOP = new Set('the and for with that this from are was were have has not but any all its into per than then they them their what when which who will would shall should could about also only each other such more most may can our your'.split(' '));
const terms = (s: string) => new Set((s.toLowerCase().match(/[\p{L}\p{N}$%.,-]+/gu) ?? [])
  .map((w) => w.replace(/^[.,-]+|[.,-]+$/g, ''))
  .filter((w) => (/\d/.test(w) || w.length > 3) && !STOP.has(w)));

/** Lines of the passage that share key terms (especially figures) with the sentence that cited it. */
function supportingLines(quote: string, claim: string): Set<number> {
  const want = terms(claim.replace(/\[\d+\]/g, ''));
  const scored = quote.split('\n').map((line, i) => {
    const have = terms(line);
    let score = 0;
    for (const w of have) if (want.has(w)) score += /\d/.test(w) ? 3 : 1;
    return { i, score };
  });
  const best = Math.max(0, ...scored.map((s) => s.score));
  if (best < 2) return new Set();
  return new Set(scored.filter((s) => s.score >= Math.max(2, best * 0.5)).map((s) => s.i));
}

/** Shows the exact passage an answer cited, so the user can check it. */
export function SourcePanel({ citation: c, onClose, onOpenDoc, docExists }: {
  citation: OpenSource; onClose: () => void; onOpenDoc: (id: string) => void; docExists: boolean;
}) {
  const hl = supportingLines(c.quote, c.claim);
  return (
    <aside className="fixed inset-y-0 right-0 z-40 flex w-full max-w-md flex-col border-l border-line bg-panel shadow-xl lg:static lg:shadow-none">
      <div className="flex items-start justify-between gap-3 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-muted">Source {c.n}</div>
          <h2 className="truncate font-semibold">{c.documentTitle}</h2>
          <p className="text-xs text-muted">Version {c.versionNo} · {locationText(c)}</p>
        </div>
        <button onClick={onClose} className="rounded p-1 text-muted hover:bg-paper hover:text-ink" aria-label="Close source">✕</button>
      </div>
      {c.stale && (
        <p className="mx-4 mt-3 rounded-md bg-warn-soft px-3 py-2 text-xs text-warn">
          This document has been replaced or re-indexed since this answer was given. Ask again to get an answer from its current version.
        </p>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {c.claim && (
          <blockquote className="mb-3 border-l-2 border-accent pl-3 text-sm text-muted">{c.claim.replace(/\s*\[\d+\]/g, '')}</blockquote>
        )}
        <p className="mb-2 text-xs text-muted">
          The passage the answer was based on, exactly as extracted{hl.size ? '. Lines that match the claim are highlighted' : ''}. Table cells are separated by “|”.
        </p>
        <div className="rounded-lg border border-line bg-paper p-3 font-mono text-[12.5px] leading-relaxed">
          {c.quote.split('\n').map((line, i) => (
            <div key={i} className={`whitespace-pre-wrap break-words ${hl.has(i) ? '-mx-1 rounded bg-accent-soft px-1 text-ink' : ''}`}>{line || ' '}</div>
          ))}
        </div>
      </div>
      {docExists && (
        <div className="flex flex-wrap gap-2 border-t border-line p-3">
          {!c.stale && (
            <a href={fileUrl(c)} target="_blank" rel="noopener" className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-white hover:brightness-110">
              Open original{c.pageStart ? ` at page ${c.pageStart}` : ''}
            </a>
          )}
          <button onClick={() => onOpenDoc(c.documentId)} className="rounded-md border border-line px-3 py-1.5 text-sm hover:bg-paper">Document details</button>
        </div>
      )}
    </aside>
  );
}
