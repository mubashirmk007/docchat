'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, type Conversation, type Doc, type OpenSource, uploadFile } from '@/lib/api';
import { ChatView } from './ChatView';
import { DocumentModal } from './DocumentModal';
import { DocumentsPanel, type UploadItem } from './DocumentsPanel';
import { SourcePanel } from './SourcePanel';
import { AccountMenu } from './AccountMenu';
import { Button, Modal } from './ui';

type Dup = { file: File; documentId: string; title: string; identical: boolean };

export function Workspace() {
  const [me, setMe] = useState<{ id: string; email: string } | null>(null);
  const [docs, setDocs] = useState<Doc[]>([]);
  const [docsLoaded, setDocsLoaded] = useState(false);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [source, setSource] = useState<OpenSource | null>(null);
  const [openDocId, setOpenDocId] = useState<string | null>(null);
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const [dups, setDups] = useState<Dup[]>([]);
  const [scope, setScope] = useState<string[]>([]);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    api('/auth/me').then((r) => setMe(r.user)).catch(() => (window.location.href = '/login'));
    api<{ notice: string | null }>('/meta').then((m) => setNotice(m.notice)).catch(() => {});
  }, []);

  const loadDocs = useCallback(async () => {
    const r = await api<{ documents: Doc[] }>('/documents');
    setDocs(r.documents);
    setDocsLoaded(true);
  }, []);
  const loadConversations = useCallback(async () => {
    const r = await api<{ conversations: Conversation[] }>('/conversations');
    setConversations(r.conversations);
  }, []);

  useEffect(() => {
    if (!me) return;
    loadDocs();
    loadConversations();
  }, [me, loadDocs, loadConversations]);

  // Poll while anything is processing.
  const busy = docs.some((d) => d.latest && ['queued', 'processing'].includes(d.latest.status));
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(loadDocs, 2500);
    return () => clearInterval(t);
  }, [busy, loadDocs]);

  // Drop deleted documents from the search scope.
  useEffect(() => {
    setScope((s) => s.filter((id) => docs.some((d) => d.id === id)));
  }, [docs]);

  const upload = useCallback(async (file: File, fields: Record<string, string> = {}) => {
    const key = `${file.name}-${Date.now()}-${Math.random()}`;
    setUploads((u) => [...u, { key, name: file.name, progress: 0 }]);
    try {
      await uploadFile(file, fields, (p) => setUploads((u) => u.map((x) => (x.key === key ? { ...x, progress: p } : x))));
      setUploads((u) => u.filter((x) => x.key !== key));
      await loadDocs();
    } catch (e) {
      const err = e as ApiError;
      if (err.code === 'DUPLICATE_NAME') {
        setUploads((u) => u.filter((x) => x.key !== key));
        setDups((d) => [...d, { file, documentId: err.details.documentId, title: err.details.title, identical: err.details.identical }]);
      } else {
        setUploads((u) => u.map((x) => (x.key === key ? { ...x, error: err.message } : x)));
      }
    }
  }, [loadDocs]);

  const onFiles = useCallback((files: FileList | File[]) => {
    for (const f of Array.from(files)) void upload(f);
  }, [upload]);

  const newChat = useCallback(async () => {
    const r = await api<{ conversation: Conversation }>('/conversations', { method: 'POST' });
    setConversations((c) => [r.conversation, ...c]);
    setActiveId(r.conversation.id);
    setSource(null);
    setSidebarOpen(false);
    return r.conversation.id;
  }, []);

  const deleteConversation = useCallback(async (id: string) => {
    await api(`/conversations/${id}`, { method: 'DELETE' });
    setConversations((c) => c.filter((x) => x.id !== id));
    if (activeId === id) setActiveId(null);
  }, [activeId]);

  const onDocDeleted = useCallback(async (id: string) => {
    setOpenDocId(null);
    if (source?.documentId === id) setSource(null);
    await loadDocs();
    // Answers that quoted it were redacted on the server; force the open chat to reload.
    setReloadKey((k) => k + 1);
  }, [loadDocs, source]);

  const readyDocs = useMemo(() => docs.filter((d) => d.current?.status === 'ready'), [docs]);
  const [pendingQuestion, setPendingQuestion] = useState<string | null>(null);

  const askAbout = useCallback(async (q: string, docId?: string) => {
    setOpenDocId(null);
    if (docId) setScope([docId]);
    if (!activeId) await newChat();
    setPendingQuestion(q);
  }, [activeId, newChat]);

  const dup = dups[0];
  const resolveDup = (choice: 'new_version' | 'separate' | 'cancel') => {
    setDups((d) => d.slice(1));
    if (!dup || choice === 'cancel') return;
    void upload(dup.file, choice === 'new_version' ? { documentId: dup.documentId } : { onDuplicate: 'separate' });
  };

  if (!me) {
    return <div className="flex h-full items-center justify-center text-sm text-muted">Loading…</div>;
  }

  return (
    <div className="flex h-full overflow-hidden">
      {/* Sidebar */}
      <aside className={`${sidebarOpen ? 'flex' : 'hidden'} fixed inset-y-0 left-0 z-40 w-80 flex-col border-r border-line bg-panel md:static md:flex`}>
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <span className="font-semibold tracking-tight">Doc<span className="text-accent">Chat</span></span>
          <AccountMenu email={me.email} />
        </div>

        <div className="border-b border-line p-3">
          <Button className="w-full" onClick={newChat}>+ New chat</Button>
          <nav className="mt-2 max-h-56 space-y-0.5 overflow-y-auto">
            {conversations.length === 0 && <p className="px-2 py-1 text-xs text-muted">No chats yet.</p>}
            {conversations.map((c) => (
              <div key={c.id} className={`group flex items-center rounded-md ${c.id === activeId ? 'bg-accent-soft' : 'hover:bg-paper'}`}>
                <button onClick={() => { setActiveId(c.id); setSource(null); setSidebarOpen(false); }} className="min-w-0 flex-1 truncate px-2 py-1.5 text-left text-sm">
                  {c.title}
                </button>
                <button
                  onClick={() => confirm('Delete this chat?') && deleteConversation(c.id)}
                  className="invisible px-2 text-xs text-muted hover:text-danger group-hover:visible" aria-label={`Delete chat ${c.title}`}
                >✕</button>
              </div>
            ))}
          </nav>
        </div>

        <DocumentsPanel
          docs={docs} uploads={uploads} onFiles={onFiles} onOpen={setOpenDocId}
          onDismissUpload={(k) => setUploads((u) => u.filter((x) => x.key !== k))}
        />
      </aside>
      {sidebarOpen && <div className="fixed inset-0 z-30 bg-ink/20 md:hidden" onClick={() => setSidebarOpen(false)} />}

      {/* Main */}
      <main className="flex min-w-0 flex-1 flex-col">
        {notice && <div role="note" className="border-b border-warn/20 bg-warn-soft px-4 py-2 text-xs text-warn">{notice}</div>}
        <div className="flex items-center gap-2 border-b border-line bg-panel px-3 py-2 md:hidden">
          <button onClick={() => setSidebarOpen(true)} className="rounded px-2 py-1 text-sm hover:bg-paper" aria-label="Open menu">☰</button>
          <span className="font-semibold">Doc<span className="text-accent">Chat</span></span>
        </div>
        <ChatView
          key={`${activeId ?? 'none'}-${reloadKey}`}
          conversationId={activeId}
          docs={docs}
          docsLoaded={docsLoaded}
          readyDocs={readyDocs}
          scope={scope}
          setScope={setScope}
          onCite={setSource}
          onNewChat={newChat}
          onFiles={onFiles}
          onAnswered={loadConversations}
          pendingQuestion={pendingQuestion}
          clearPending={() => setPendingQuestion(null)}
          onAsk={askAbout}
        />
      </main>

      {source && (
        <SourcePanel citation={source} onClose={() => setSource(null)} onOpenDoc={(id) => setOpenDocId(id)} docExists={docs.some((d) => d.id === source.documentId)} />
      )}

      {openDocId && (
        <DocumentModal
          documentId={openDocId}
          onClose={() => setOpenDocId(null)}
          onDeleted={onDocDeleted}
          onChanged={loadDocs}
          onUploadVersion={(file) => upload(file, { documentId: openDocId })}
          onAsk={(q) => askAbout(q, openDocId)}
        />
      )}

      <Modal open={!!dup} onClose={() => resolveDup('cancel')} title="Document already exists">
        {dup && (
          <div className="space-y-4 text-sm">
            {dup.identical ? (
              <p>“{dup.file.name}” is identical to the latest version of <strong>{dup.title}</strong>. There is nothing new to upload.</p>
            ) : (
              <>
                <p>You already have a document named <strong>“{dup.file.name}”</strong>.</p>
                <p className="text-muted">
                  Uploading it as a <strong>new version</strong> replaces the old one: once it finishes processing, answers come only from the new
                  version and the old file is deleted.
                </p>
              </>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="secondary" onClick={() => resolveDup('cancel')}>Cancel</Button>
              {!dup.identical && <Button variant="secondary" onClick={() => resolveDup('separate')}>Keep both</Button>}
              {!dup.identical && <Button onClick={() => resolveDup('new_version')}>Replace with new version</Button>}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
