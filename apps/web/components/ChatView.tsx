'use client';

import { useEffect, useRef, useState } from 'react';
import { api, ApiError, askStream, type Doc, locationText, type Message, type OpenSource } from '@/lib/api';
import { AnswerText } from './Answer';
import { ACCEPT } from './DocumentsPanel';
import { Button, Spinner } from './ui';

type Props = {
  conversationId: string | null;
  docs: Doc[];
  docsLoaded: boolean;
  readyDocs: Doc[];
  scope: string[];
  setScope: (s: string[]) => void;
  onCite: (c: OpenSource) => void;
  onNewChat: () => Promise<string>;
  onFiles: (f: FileList | File[]) => void;
  onAnswered: () => void;
  pendingQuestion: string | null;
  clearPending: () => void;
  onAsk: (q: string, docId?: string) => void;
};

type Live = { question: string; status: string; text: string } | null;

export function ChatView(p: Props) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [loading, setLoading] = useState(false);
  const [live, setLive] = useState<Live>(null);
  const [input, setInput] = useState('');
  const [error, setError] = useState<{ message: string; question: string } | null>(null);
  const abort = useRef<AbortController | null>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);

  // Bumped whenever a question is sent, so a history load that started earlier can't
  // land afterwards and show the new question twice.
  const loadSeq = useRef(0);

  useEffect(() => {
    if (!p.conversationId) return;
    setLoading(true);
    const seq = ++loadSeq.current;
    api<{ messages: Message[] }>(`/conversations/${p.conversationId}`)
      .then((r) => { if (seq === loadSeq.current) setMessages(r.messages); })
      .finally(() => setLoading(false));
    return () => abort.current?.abort();
  }, [p.conversationId]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages, live?.text, live?.status]);

  useEffect(() => {
    if (p.pendingQuestion && p.conversationId && !live) {
      const q = p.pendingQuestion;
      p.clearPending();
      void send(q);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.pendingQuestion, p.conversationId]);

  async function send(question: string) {
    const q = question.trim();
    if (!q || live) return;
    const cid = p.conversationId;
    if (!cid) {
      // Creating a chat remounts this view; hand the question over to the new one.
      p.onAsk(q);
      return;
    }
    setInput('');
    setError(null);
    loadSeq.current++;
    setLive({ question: q, status: 'Searching your documents', text: '' });
    abort.current = new AbortController();
    try {
      const msg = await askStream(cid, q, p.scope.length ? p.scope : null, {
        status: (s) => setLive((l) => (l ? { ...l, status: s } : l)),
        token: (t) => setLive((l) => (l ? { ...l, text: l.text + t } : l)),
      }, abort.current.signal);
      // The server is the source of truth for the history; fall back to appending locally.
      try {
        const r = await api<{ messages: Message[] }>(`/conversations/${cid}`);
        setMessages(r.messages);
      } catch {
        const userMsg: Message = { id: `u-${msg.id}`, role: 'user', content: q, status: 'ok', warnings: [], citations: [], createdAt: msg.createdAt };
        setMessages((m) => [...m, userMsg, msg]);
      }
      p.onAnswered();
    } catch (e) {
      if ((e as Error).name === 'AbortError') return;
      setError({ message: e instanceof ApiError ? e.message : 'Something went wrong.', question: q });
    } finally {
      setLive(null);
      textarea.current?.focus();
    }
  }

  const suggestions = p.readyDocs.flatMap((d) => (d.current?.suggested_questions ?? []).slice(0, 2).map((q) => ({ q, doc: d }))).slice(0, 4);
  const empty = !messages.length && !live && !loading;

  if (p.docsLoaded && !p.docs.length) {
    return <Welcome onFiles={p.onFiles} />;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl space-y-6 px-4 py-8">
          {loading && <p className="text-sm text-muted">Loading…</p>}

          {empty && (
            <div className="py-10">
              <h1 className="text-xl font-semibold">Ask about your documents</h1>
              <p className="mt-1 text-sm text-muted">
                Answers use only what your documents say, and every claim links to the passage it came from. If the answer isn&apos;t there, you&apos;ll be told.
              </p>
              {suggestions.length > 0 && (
                <div className="mt-6 grid gap-2 sm:grid-cols-2">
                  {suggestions.map(({ q, doc }) => (
                    <button
                      key={`${doc.id}-${q}`} onClick={() => p.onAsk(q)}
                      className="rounded-lg border border-line bg-panel px-3 py-2.5 text-left text-sm hover:border-accent"
                    >
                      {q}
                      <span className="mt-1 block truncate text-xs text-muted">{doc.title}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {messages.map((m) => (m.role === 'user' ? <UserBubble key={m.id} text={m.content} /> : <AssistantMessage key={m.id} m={m} onCite={p.onCite} />))}

          {live && (
            <>
              <UserBubble text={live.question} />
              <div className="rounded-xl border border-line bg-panel px-4 py-3">
                {live.text ? (
                  <AnswerText text={live.text} citations={null} onCite={() => {}} streaming />
                ) : (
                  <span className="inline-flex items-center gap-2 text-sm text-muted"><Spinner /> {live.status}…</span>
                )}
              </div>
            </>
          )}

          {error && (
            <div className="rounded-xl border border-danger/30 bg-danger-soft px-4 py-3 text-sm text-danger">
              {error.message}{' '}
              <button className="font-medium underline" onClick={() => send(error.question)}>Try again</button>
            </div>
          )}
          <div ref={bottom} />
        </div>
      </div>

      <div className="border-t border-line bg-panel">
        <div className="mx-auto max-w-3xl px-4 py-3">
          <ScopePicker readyDocs={p.readyDocs} scope={p.scope} setScope={p.setScope} />
          <form
            onSubmit={(e) => { e.preventDefault(); void send(input); }}
            className="mt-2 flex items-end gap-2 rounded-xl border border-line bg-paper p-2 focus-within:border-accent"
          >
            <textarea
              ref={textarea} rows={1} value={input} maxLength={4000}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(input); } }}
              placeholder={p.readyDocs.length ? 'Ask a question about your documents…' : 'Waiting for documents to finish processing…'}
              className="max-h-40 min-h-[2.25rem] flex-1 resize-none bg-transparent px-2 py-1.5 outline-none [field-sizing:content]"
            />
            {live ? (
              <Button type="button" variant="secondary" onClick={() => abort.current?.abort()}>Stop</Button>
            ) : (
              <Button type="submit" disabled={!input.trim() || !p.readyDocs.length}>Ask</Button>
            )}
          </form>
        </div>
      </div>
    </div>
  );
}

function UserBubble({ text }: { text: string }) {
  return (
    <div className="flex justify-end">
      <div className="max-w-[85%] whitespace-pre-wrap rounded-xl bg-ink px-4 py-2.5 text-sm text-white">{text}</div>
    </div>
  );
}

/** The sentences of an answer that cite source n, used to highlight the supporting lines. */
function claimFor(text: string, n: number) {
  const parts: string[] = [];
  for (const s of text.split(/(?<=[.!?\n])\s+/)) {
    // A marker placed after the full stop belongs to the sentence before it.
    if (/^(\[\d+\])+$/.test(s.trim()) && parts.length) parts[parts.length - 1] += ` ${s}`;
    else parts.push(s);
  }
  return parts.filter((s) => s.includes(`[${n}]`)).join(' ');
}

function AssistantMessage({ m, onCite }: { m: Message; onCite: (c: OpenSource) => void }) {
  if (m.status === 'redacted') {
    return <div className="rounded-xl border border-dashed border-line px-4 py-3 text-sm italic text-muted">{m.content}</div>;
  }
  if (m.status === 'not_found') {
    return (
      <div className="rounded-xl border border-line bg-panel px-4 py-3 text-sm">
        <p className="font-medium">{m.content}</p>
        <p className="mt-1 text-muted">Nothing in the searched documents answers this, so no answer was guessed. Try different wording, or check the right document is uploaded and ready.</p>
        <Warnings warnings={m.warnings} />
      </div>
    );
  }
  const byN = (n: number) => m.citations.find((c) => c.n === n);
  return (
    <div className="rounded-xl border border-line bg-panel px-4 py-3 text-[15px]">
      <AnswerText text={m.content} citations={m.citations} onCite={(n) => { const c = byN(n); if (c) onCite({ ...c, claim: claimFor(m.content, n) }); }} />
      <Warnings warnings={m.warnings} />
      {m.citations.length > 0 && (
        <div className="mt-3 border-t border-line pt-2">
          <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted">Sources</div>
          <div className="flex flex-wrap gap-1.5">
            {m.citations.map((c) => (
              <button
                key={c.n} onClick={() => onCite({ ...c, claim: claimFor(m.content, c.n) })}
                className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-line px-2 py-1 text-xs hover:border-accent"
              >
                <span className="font-semibold text-accent">{c.n}</span>
                <span className="truncate">{c.documentTitle}</span>
                <span className="text-muted">· {locationText(c)}</span>
                {c.stale && <span className="text-warn">· outdated</span>}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function Warnings({ warnings }: { warnings: Message['warnings'] }) {
  if (!warnings?.length) return null;
  return (
    <div className="mt-3 space-y-1.5">
      {warnings.map((w) => (
        <p key={w.code} className="rounded-md bg-warn-soft px-3 py-2 text-xs text-warn">⚠ {w.message}</p>
      ))}
    </div>
  );
}

function ScopePicker({ readyDocs, scope, setScope }: { readyDocs: Doc[]; scope: string[]; setScope: (s: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const label = scope.length === 0
    ? `All documents (${readyDocs.length})`
    : scope.length === 1
      ? readyDocs.find((d) => d.id === scope[0])?.title ?? '1 document'
      : `${scope.length} documents`;
  return (
    <div className="relative text-xs">
      <button onClick={() => setOpen((o) => !o)} className="rounded-md px-1.5 py-1 text-muted hover:bg-paper hover:text-ink">
        Searching: <span className="font-medium text-ink">{label}</span> ▾
      </button>
      {scope.length > 0 && <button onClick={() => setScope([])} className="ml-1 text-accent hover:underline">Search all</button>}
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div className="absolute bottom-8 left-0 z-20 max-h-72 w-80 overflow-y-auto rounded-lg border border-line bg-panel p-2 shadow-lg">
            <p className="px-2 pb-1 text-muted">Limit answers to these documents:</p>
            {readyDocs.map((d) => (
              <label key={d.id} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-paper">
                <input
                  type="checkbox" checked={scope.includes(d.id)} className="accent-[var(--color-accent)]"
                  onChange={(e) => setScope(e.target.checked ? [...scope, d.id] : scope.filter((x) => x !== d.id))}
                />
                <span className="truncate text-sm">{d.title}</span>
              </label>
            ))}
            {!readyDocs.length && <p className="px-2 py-1 text-muted">No documents are ready yet.</p>}
          </div>
        </>
      )}
    </div>
  );
}

function Welcome({ onFiles }: { onFiles: (f: FileList | File[]) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [drag, setDrag] = useState(false);
  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <div
        onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => { e.preventDefault(); setDrag(false); onFiles(e.dataTransfer.files); }}
        className={`w-full max-w-xl rounded-2xl border-2 border-dashed p-10 text-center ${drag ? 'border-accent bg-accent-soft' : 'border-line bg-panel'}`}
      >
        <h1 className="text-2xl font-semibold">Upload your first document</h1>
        <p className="mx-auto mt-2 max-w-md text-sm text-muted">
          Contracts, policies, manuals, reports. PDFs with tables are fine. Your files are private to your account, and deleting one removes it and everything taken from it.
        </p>
        <Button className="mt-6 px-5 py-2" onClick={() => input.current?.click()}>Choose files</Button>
        <p className="mt-3 text-xs text-muted">or drag and drop · PDF, Word (.docx), text, Markdown, CSV</p>
        <input ref={input} type="file" multiple accept={ACCEPT} className="hidden" onChange={(e) => { if (e.target.files) onFiles(e.target.files); e.target.value = ''; }} />
      </div>
    </div>
  );
}
