'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, type Doc, formatBytes, type VersionSummary } from '@/lib/api';
import { ACCEPT } from './DocumentsPanel';
import { Button, Modal, Spinner, StatusPill } from './ui';

type Detail = Doc & { versions: VersionSummary[] };

export function DocumentModal({ documentId, onClose, onDeleted, onChanged, onUploadVersion, onAsk }: {
  documentId: string;
  onClose: () => void;
  onDeleted: (id: string) => void;
  onChanged: () => void;
  onUploadVersion: (f: File) => Promise<void>;
  onAsk: (q: string) => void;
}) {
  const [doc, setDoc] = useState<Detail | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const input = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      const r = await api<{ document: Detail }>(`/documents/${documentId}`);
      setDoc(r.document);
      setTitle(r.document.title);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) onClose();
    }
  }, [documentId, onClose]);

  useEffect(() => { void load(); }, [load]);

  const pending = doc?.latest && ['queued', 'processing'].includes(doc.latest.status);
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(load, 2500);
    return () => clearInterval(t);
  }, [pending, load]);

  async function remove() {
    setBusy(true);
    try {
      await api(`/documents/${documentId}`, { method: 'DELETE' });
      onDeleted(documentId);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Delete failed');
      setBusy(false);
    }
  }

  async function rename() {
    if (!doc || !title.trim() || title === doc.title) return;
    await api(`/documents/${documentId}`, { method: 'PATCH', json: { title } });
    onChanged();
    void load();
  }

  const cur = doc?.current;
  const latest = doc?.latest;

  return (
    <Modal open onClose={onClose} title="Document" wide>
      {!doc ? (
        <p className="text-sm text-muted">Loading…</p>
      ) : confirming ? (
        <div className="space-y-4 text-sm">
          <p className="font-medium">Delete “{doc.title}”?</p>
          <ul className="list-disc space-y-1 pl-5 text-muted">
            <li>All {doc.versions.length > 1 ? `${doc.versions.length} versions` : 'versions'} and the original file are deleted.</li>
            <li>Its extracted text and search index are deleted.</li>
            <li>Any chat answer that quoted it is removed from your chat history.</li>
          </ul>
          <p>This can&apos;t be undone.</p>
          {error && <p className="text-danger">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setConfirming(false)} disabled={busy}>Cancel</Button>
            <Button variant="danger" onClick={remove} disabled={busy}>{busy ? 'Deleting…' : 'Delete permanently'}</Button>
          </div>
        </div>
      ) : (
        <div className="space-y-5 text-sm">
          <input
            value={title} onChange={(e) => setTitle(e.target.value)} onBlur={rename}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            className="w-full rounded-md border border-transparent px-1 py-0.5 text-lg font-semibold hover:border-line focus:border-accent focus:outline-none"
            aria-label="Document title"
          />

          {pending && (
            <p className="flex items-center gap-2 rounded-md bg-accent-soft px-3 py-2 text-accent">
              <Spinner /> {cur && latest!.id === cur.id ? 'Re-indexing for the new AI model. This document is left out of answers until it finishes.' : cur ? `Processing version ${latest!.version_no}. This document is left out of answers until it finishes, so nothing comes from the old version.` : 'Processing. It will be searchable in a moment.'}
            </p>
          )}
          {latest?.status === 'failed' && (
            <p className="rounded-md bg-danger-soft px-3 py-2 text-danger">
              {cur ? `Version ${latest.version_no} could not be processed: ` : 'This file could not be processed: '}{latest.error}
              {cur && ` Answers still use version ${cur.version_no}.`}
            </p>
          )}

          {cur?.flags?.map((f) => (
            <p key={f.code} className="rounded-md bg-warn-soft px-3 py-2 text-warn">⚠ {f.message}</p>
          ))}

          {cur?.summary && (
            <section>
              <h3 className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted">What&apos;s in it</h3>
              <p className="leading-relaxed">{cur.summary}</p>
              <p className="mt-1 text-xs text-muted">AI-generated overview. Ask a question to get cited answers.</p>
            </section>
          )}

          {(cur?.suggested_questions?.length ?? 0) > 0 && (
            <section>
              <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-muted">Try asking</h3>
              <div className="flex flex-wrap gap-1.5">
                {cur!.suggested_questions.map((q) => (
                  <button key={q} onClick={() => onAsk(q)} className="rounded-full border border-line px-3 py-1 text-left hover:border-accent hover:text-accent">{q}</button>
                ))}
              </div>
            </section>
          )}

          <section>
            <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-muted">Versions</h3>
            <ul className="divide-y divide-line rounded-lg border border-line">
              {doc.versions.map((v) => (
                <li key={v.id} className="flex items-center gap-3 px-3 py-2">
                  <span className="w-8 font-medium">v{v.versionNo}</span>
                  <span className="min-w-0 flex-1 truncate">{v.filename}</span>
                  <span className="text-xs text-muted">{formatBytes(Number(v.sizeBytes))}{v.pageCount ? ` · ${v.pageCount} pp` : ''}</span>
                  <span className="text-xs text-muted">{new Date(v.createdAt).toLocaleDateString()}</span>
                  {v.id === cur?.id ? <span className="text-[11px] font-medium text-accent">In use</span> : <StatusPill status={v.status} />}
                </li>
              ))}
            </ul>
            <p className="mt-1.5 text-xs text-muted">When a new version is ready, the previous version&apos;s file and text are deleted. Only this history line remains.</p>
          </section>

          <div className="flex flex-wrap justify-between gap-2 border-t border-line pt-4">
            <Button variant="danger-ghost" onClick={() => setConfirming(true)}>Delete document</Button>
            <div className="flex gap-2">
              <Button variant="secondary" onClick={() => input.current?.click()} disabled={!!pending}>Upload new version</Button>
              <input
                ref={input} type="file" accept={ACCEPT} className="hidden"
                onChange={async (e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) { await onUploadVersion(f); void load(); }
                }}
              />
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}
