'use client';

import { useRef, useState } from 'react';
import type { Doc } from '@/lib/api';
import { Spinner, StatusPill } from './ui';

export type UploadItem = { key: string; name: string; progress: number; error?: string };

export const ACCEPT = '.pdf,.docx,.txt,.md,.markdown,.csv';

export function DocumentsPanel({ docs, uploads, onFiles, onOpen, onDismissUpload }: {
  docs: Doc[];
  uploads: UploadItem[];
  onFiles: (f: FileList | File[]) => void;
  onOpen: (id: string) => void;
  onDismissUpload: (key: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [drag, setDrag] = useState(false);

  return (
    <section
      className={`flex min-h-0 flex-1 flex-col ${drag ? 'bg-accent-soft' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
      onDragLeave={() => setDrag(false)}
      onDrop={(e) => { e.preventDefault(); setDrag(false); onFiles(e.dataTransfer.files); }}
    >
      <div className="flex items-center justify-between px-4 pb-1 pt-3">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-muted">Documents</h2>
        <button onClick={() => input.current?.click()} className="text-sm font-medium text-accent hover:underline">Upload</button>
        <input
          ref={input} type="file" multiple accept={ACCEPT} className="hidden"
          onChange={(e) => { if (e.target.files) onFiles(e.target.files); e.target.value = ''; }}
        />
      </div>

      <ul className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-3">
        {uploads.map((u) => (
          <li key={u.key} className="rounded-md px-2 py-2 text-sm">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate">{u.name}</span>
              {u.error ? (
                <button onClick={() => onDismissUpload(u.key)} className="text-xs text-muted hover:text-ink">Dismiss</button>
              ) : (
                <span className="text-xs text-muted">{u.progress}%</span>
              )}
            </div>
            {u.error ? (
              <p className="mt-1 text-xs text-danger">{u.error}</p>
            ) : (
              <div className="mt-1 h-1 overflow-hidden rounded bg-line"><div className="h-full bg-accent transition-all" style={{ width: `${u.progress}%` }} /></div>
            )}
          </li>
        ))}

        {docs.map((d) => {
          const latest = d.latest;
          const pending = latest && ['queued', 'processing'].includes(latest.status);
          const failedUpdate = latest?.status === 'failed' && d.current;
          const flagged = (d.current?.flags?.length ?? 0) > 0;
          return (
            <li key={d.id}>
              <button onClick={() => onOpen(d.id)} className="w-full rounded-md px-2 py-2 text-left hover:bg-paper">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm font-medium">{d.title}</span>
                  {flagged && <span title="Has warnings" className="text-warn">⚠</span>}
                  {pending ? <Spinner className="text-accent" /> : latest && latest.status !== 'ready' && <StatusPill status={latest.status} />}
                </div>
                <div className="mt-0.5 truncate text-xs text-muted">
                  {pending && d.current && latest!.id === d.current.id
                    ? 'Re-indexing for the new AI model… not searchable until done'
                    : pending && d.current
                    ? `Updating to v${latest!.version_no}… not searchable until done`
                    : pending
                      ? 'Processing…'
                      : failedUpdate
                        ? `v${latest!.version_no} failed, still using v${d.current!.version_no}`
                        : latest?.status === 'failed'
                          ? latest.error
                          : `v${d.current?.version_no ?? 1}${d.current?.page_count ? ` · ${d.current.page_count} pages` : ''}`}
                </div>
              </button>
            </li>
          );
        })}

        {!docs.length && !uploads.length && (
          <li>
            <button
              onClick={() => input.current?.click()}
              className="mt-2 w-full rounded-lg border border-dashed border-line px-3 py-6 text-center text-sm text-muted hover:border-accent hover:text-accent"
            >
              Drop files here or click to upload<br />
              <span className="text-xs">PDF, Word, text, Markdown, CSV</span>
            </button>
          </li>
        )}
      </ul>
    </section>
  );
}
