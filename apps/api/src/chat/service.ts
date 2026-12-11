import { config } from '../config.js';
import { withUser } from '../db/pool.js';
import { logger } from '../lib/logger.js';
import { type ChatMessage, llm } from '../llm/index.js';
import { buildAnswerMessages, buildRewriteMessages, NOT_FOUND, type PromptSource } from './prompts.js';
import { locationLabel, retrieve, type Retrieved } from './retrieve.js';
import { cleanCitations, unverifiedNumbers, type Warning } from './verify.js';

export type CitationOut = {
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

export type AssistantOut = {
  id: string;
  role: 'assistant';
  content: string;
  status: 'ok' | 'not_found' | 'error';
  warnings: Warning[];
  citations: CitationOut[];
  createdAt: string;
};

export type ChatEvents = {
  token: (t: string) => void;
  status: (s: string) => void;
};

const NOT_FOUND_TEXT = "I couldn't find an answer to that in your documents.";

async function pendingNotices(userId: string, documentIds: string[] | null): Promise<Warning[]> {
  return withUser(userId, async (db) => {
    const { rows } = await db.query<{ n: string }>(
      `SELECT count(DISTINCT document_id) AS n FROM document_versions
       WHERE status IN ('queued','processing') AND ($1::uuid[] IS NULL OR document_id = ANY($1::uuid[]))`,
      [documentIds],
    );
    const n = Number(rows[0]?.n ?? 0);
    return n
      ? [{ code: 'documents_processing', message: `${n} document${n > 1 ? 's are' : ' is'} still processing and ${n > 1 ? 'were' : 'was'} not searched.` }]
      : [];
  });
}

export async function answer(
  userId: string,
  conversationId: string,
  question: string,
  documentIds: string[] | null,
  ev: ChatEvents,
  signal: AbortSignal,
): Promise<AssistantOut> {
  // 1. Save the question and load recent history.
  const history = await withUser(userId, async (db) => {
    await db.query('INSERT INTO messages (conversation_id, user_id, role, content) VALUES ($1, $2, $3, $4)', [conversationId, userId, 'user', question]);
    await db.query(
      `UPDATE conversations SET updated_at = now(),
         title = CASE WHEN title = 'New chat' THEN left($2, 80) ELSE title END
       WHERE id = $1`,
      [conversationId, question.replace(/\s+/g, ' ').trim()],
    );
    const { rows } = await db.query<{ role: 'user' | 'assistant'; content: string }>(
      `SELECT role, content FROM (
         SELECT role, content, created_at FROM messages
         WHERE conversation_id = $1 AND status IN ('ok','not_found')
         ORDER BY created_at DESC LIMIT 7) t
       ORDER BY created_at ASC`,
      [conversationId],
    );
    return rows.slice(0, -1); // drop the question we just inserted
  });
  // Strip old citation markers: they point at sources from earlier turns, not this one.
  const historyMsgs: ChatMessage[] = history.map((h) => ({ role: h.role, content: h.content.replace(/\[\d{1,2}\]/g, '').slice(0, 2000) }));

  // 2. Make follow-ups searchable on their own ("what about the Pro plan?").
  let searchQuery = question;
  if (historyMsgs.length) {
    ev.status('Understanding your question');
    try {
      const rewritten = (await llm().complete(buildRewriteMessages(question, historyMsgs), { purpose: 'rewrite', maxTokens: 200 })).trim();
      if (rewritten && rewritten.length < 1000) searchQuery = rewritten;
    } catch (e) {
      logger.warn({ err: (e as Error)?.message }, 'query rewrite failed; using raw question');
    }
  }

  // 3. Retrieve.
  ev.status('Searching your documents');
  const { results, maxSimilarity } = await withUser(userId, (db) => retrieve(db, searchQuery, documentIds));
  const notices = await pendingNotices(userId, documentIds);

  const save = (content: string, status: AssistantOut['status'], warnings: Warning[], used: { n: number; r: Retrieved }[]) =>
    withUser(userId, async (db) => {
      const { rows: [m] } = await db.query<{ id: string; created_at: Date }>(
        `INSERT INTO messages (conversation_id, user_id, role, content, status, warnings)
         VALUES ($1, $2, 'assistant', $3, $4, $5) RETURNING id, created_at`,
        [conversationId, userId, content, status, JSON.stringify(warnings)],
      );
      const citations: CitationOut[] = [];
      for (const { n, r } of used) {
        await db.query(
          `INSERT INTO citations (message_id, user_id, n, document_id, version_id, chunk_id, document_title, version_no, page_start, page_end, section, quote)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [m.id, userId, n, r.documentId, r.versionId, r.chunkId, r.title, r.versionNo, r.pageStart, r.pageEnd, r.section, r.content],
        );
        citations.push({
          n, documentId: r.documentId, versionId: r.versionId, versionNo: r.versionNo, documentTitle: r.title,
          pageStart: r.pageStart, pageEnd: r.pageEnd, section: r.section, quote: r.content, stale: false,
        });
      }
      await db.query('UPDATE conversations SET updated_at = now() WHERE id = $1', [conversationId]);
      return { id: m.id, role: 'assistant' as const, content, status, warnings, citations, createdAt: m.created_at.toISOString() };
    });

  // 4. Nothing relevant: refuse without asking the model, so it has nothing to improvise from.
  if (!results.length || maxSimilarity < config.MIN_SIMILARITY) {
    return save(NOT_FOUND_TEXT, 'not_found', notices, []);
  }

  // 5. Generate, streaming. Hold back the first few characters to catch the NOT_FOUND sentinel.
  ev.status('Writing answer');
  const sources: PromptSource[] = results.map((r, i) => ({
    n: i + 1, title: r.title, versionNo: r.versionNo, location: locationLabel(r), content: r.content,
  }));
  let full = '';
  let released = false;
  for await (const t of llm().stream(buildAnswerMessages(question, sources, historyMsgs), { purpose: 'answer', signal })) {
    full += t;
    if (!released) {
      const head = full.trimStart();
      if (head.length < NOT_FOUND.length && NOT_FOUND.startsWith(head)) continue;
      if (head.startsWith(NOT_FOUND)) continue;
      released = true;
      ev.token(full);
    } else {
      ev.token(t);
    }
  }

  if (!full.trim() || full.trim().startsWith(NOT_FOUND)) {
    return save(NOT_FOUND_TEXT, 'not_found', notices, []);
  }

  // 6. Verify: keep only real citations, then check figures against the cited text.
  const { text, cited } = cleanCitations(full, new Set(sources.map((s) => s.n)));
  const used = cited.map((n) => ({ n, r: results[n - 1] }));
  const warnings: Warning[] = [...notices];
  if (!used.length) {
    warnings.unshift({ code: 'no_citations', message: 'This answer does not cite any of your documents. Treat it as unverified.' });
  } else {
    const missing = unverifiedNumbers(text, used.map((u) => u.r.content).join('\n'));
    if (missing.length) {
      warnings.unshift({
        code: 'unverified_figures',
        message: `These figures were not found in the cited sources: ${missing.slice(0, 6).join(', ')}. Check them before relying on this answer.`,
      });
    }
  }
  return save(text, 'ok', warnings, used);
}
