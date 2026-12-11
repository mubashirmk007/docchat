export type Flag = { code: string; message: string };

export type Version = {
  id: string;
  version_no: number;
  filename: string;
  mime: string;
  size_bytes: number;
  status: 'queued' | 'processing' | 'ready' | 'failed' | 'superseded';
  error: string | null;
  page_count: number | null;
  chunk_count: number | null;
  summary: string | null;
  suggested_questions: string[];
  flags: Flag[];
  created_at: string;
  processed_at: string | null;
};

export type Doc = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  current: Version | null;
  latest: Version | null;
};

export type VersionSummary = {
  id: string;
  versionNo: number;
  filename: string;
  sizeBytes: number;
  status: Version['status'];
  error: string | null;
  pageCount: number | null;
  createdAt: string;
  processedAt: string | null;
  hasFile: boolean;
};

export type Citation = {
  n: number;
  documentId: string;
  versionId: string;
  versionNo: number;
  documentTitle: string;
  pageStart: number | null;
  pageEnd: number | null;
  section: string | null;
  quote: string;
  stale: boolean;
};

/** A citation as opened from an answer, with the answer text that cited it. */
export type OpenSource = Citation & { claim: string };

export type Warning = { code: string; message: string };

export type Message = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  status: 'ok' | 'not_found' | 'redacted' | 'error';
  warnings: Warning[];
  citations: Citation[];
  createdAt: string;
};

export type Conversation = { id: string; title: string; createdAt: string; updatedAt: string };

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: any) {
    super(message);
  }
}

async function parseError(res: Response): Promise<ApiError> {
  let body: any = null;
  try {
    body = await res.json();
  } catch {}
  return new ApiError(res.status, body?.error?.code ?? 'ERROR', body?.error?.message ?? `Request failed (${res.status})`, body?.error?.details);
}

export async function api<T = any>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, ...rest } = init;
  const res = await fetch(`/api${path}`, {
    credentials: 'same-origin',
    ...rest,
    headers: { ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...rest.headers },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
  });
  if (res.status === 401 && typeof window !== 'undefined' && !path.startsWith('/auth/')) {
    window.location.href = '/login';
  }
  if (!res.ok) throw await parseError(res);
  if (res.status === 204) return undefined as T;
  return res.json();
}

/** Upload with progress. XHR because fetch has no upload progress events. */
export function uploadFile(
  file: File,
  fields: Record<string, string>,
  onProgress: (pct: number) => void,
): Promise<{ documentId: string; versionId: string; versionNo: number }> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    form.append('file', file);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/documents');
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(Math.round((e.loaded / e.total) * 100));
    xhr.onload = () => {
      let body: any = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(body);
      else reject(new ApiError(xhr.status, body?.error?.code ?? 'ERROR', body?.error?.message ?? `Upload failed (${xhr.status})`, body?.error?.details));
    };
    xhr.onerror = () => reject(new ApiError(0, 'NETWORK', 'Network error during upload'));
    xhr.send(form);
  });
}

/** Ask a question; the answer arrives as Server-Sent Events over a POST response. */
export async function askStream(
  conversationId: string,
  content: string,
  documentIds: string[] | null,
  handlers: { status: (s: string) => void; token: (t: string) => void },
  signal?: AbortSignal,
): Promise<Message> {
  const res = await fetch(`/api/conversations/${conversationId}/messages`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, documentIds }),
    signal,
  });
  if (!res.ok || !res.body) throw await parseError(res);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let event = 'message';
      let data = '';
      for (const line of block.split('\n')) {
        if (line.startsWith('event: ')) event = line.slice(7);
        else if (line.startsWith('data: ')) data += line.slice(6);
      }
      if (!data) continue;
      const payload = JSON.parse(data);
      if (event === 'status') handlers.status(payload.s);
      else if (event === 'token') handlers.token(payload.t);
      else if (event === 'done') return payload.message as Message;
      else if (event === 'error') throw new ApiError(500, 'ANSWER_FAILED', payload.message);
    }
  }
  throw new ApiError(0, 'STREAM_ENDED', 'The connection closed before the answer finished.');
}

export const fileUrl = (c: { documentId: string; versionId: string; pageStart: number | null }) =>
  `/api/documents/${c.documentId}/versions/${c.versionId}/file${c.pageStart ? `#page=${c.pageStart}` : ''}`;

export const locationText = (c: { pageStart: number | null; pageEnd: number | null; section: string | null }) =>
  c.pageStart
    ? c.pageEnd && c.pageEnd !== c.pageStart ? `pages ${c.pageStart}–${c.pageEnd}` : `page ${c.pageStart}`
    : c.section ? `“${c.section}”` : 'whole document';

export const formatBytes = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
