import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../config.js';
import { userId } from '../auth/session.js';
import { withUser } from '../db/pool.js';
import { notFound } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { answer } from './service.js';
import { LLMConfigError, TransientLLMError } from '../llm/index.js';

export const chatRouter = Router();

const id = z.string().uuid();

chatRouter.get('/', async (req, res) => {
  const rows = await withUser(userId(req), async (db) =>
    (await db.query(`SELECT id, title, created_at AS "createdAt", updated_at AS "updatedAt" FROM conversations ORDER BY updated_at DESC LIMIT 200`)).rows,
  );
  res.json({ conversations: rows });
});

chatRouter.post('/', async (req, res) => {
  const uid = userId(req);
  const row = await withUser(uid, async (db) =>
    (await db.query(`INSERT INTO conversations (user_id) VALUES ($1) RETURNING id, title, created_at AS "createdAt", updated_at AS "updatedAt"`, [uid])).rows[0],
  );
  res.status(201).json({ conversation: row });
});

chatRouter.get('/:id', async (req, res) => {
  const cid = id.parse(req.params.id);
  const data = await withUser(userId(req), async (db) => {
    const { rows: [conv] } = await db.query(`SELECT id, title, created_at AS "createdAt", updated_at AS "updatedAt" FROM conversations WHERE id = $1`, [cid]);
    if (!conv) return null;
    const { rows: messages } = await db.query(
      `SELECT id, role, content, status, warnings, created_at AS "createdAt" FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC`,
      [cid],
    );
    const { rows: cites } = await db.query(
      `SELECT c.message_id, c.n, c.document_id AS "documentId", c.version_id AS "versionId", c.version_no AS "versionNo",
              c.document_title AS "documentTitle", c.page_start AS "pageStart", c.page_end AS "pageEnd", c.section, c.quote,
              (c.chunk_id IS NULL) AS stale
       FROM citations c JOIN messages m ON m.id = c.message_id
       WHERE m.conversation_id = $1 ORDER BY c.n`,
      [cid],
    );
    const byMsg = new Map<string, unknown[]>();
    for (const { message_id, ...c } of cites) byMsg.set(message_id, [...(byMsg.get(message_id) ?? []), c]);
    return { conversation: conv, messages: messages.map((m) => ({ ...m, citations: byMsg.get(m.id) ?? [] })) };
  });
  if (!data) throw notFound('Conversation not found');
  res.json(data);
});

chatRouter.patch('/:id', async (req, res) => {
  const cid = id.parse(req.params.id);
  const { title } = z.object({ title: z.string().trim().min(1).max(120) }).parse(req.body);
  const n = await withUser(userId(req), async (db) => (await db.query('UPDATE conversations SET title = $2 WHERE id = $1', [cid, title])).rowCount);
  if (!n) throw notFound('Conversation not found');
  res.status(204).end();
});

chatRouter.delete('/:id', async (req, res) => {
  const cid = id.parse(req.params.id);
  const n = await withUser(userId(req), async (db) => (await db.query('DELETE FROM conversations WHERE id = $1', [cid])).rowCount);
  if (!n) throw notFound('Conversation not found');
  res.status(204).end();
});

const askLimiter = rateLimit({
  windowMs: 60_000,
  limit: config.NODE_ENV === 'test' ? 1000 : 20,
  keyGenerator: (req) => req.user?.id ?? 'anon',
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: { code: 'RATE_LIMITED', message: 'You are asking questions too quickly. Wait a moment and try again.' } },
});

const askBody = z.object({
  content: z.string().trim().min(1, 'Ask a question').max(4000),
  documentIds: z.array(z.string().uuid()).max(200).optional().nullable(),
});

/** Ask a question. Streams Server-Sent Events: status, token, then done (or error). */
chatRouter.post('/:id/messages', askLimiter, async (req, res) => {
  const uid = userId(req);
  const cid = id.parse(req.params.id);
  const { content, documentIds } = askBody.parse(req.body);
  const exists = await withUser(uid, async (db) => (await db.query('SELECT 1 FROM conversations WHERE id = $1', [cid])).rowCount);
  if (!exists) throw notFound('Conversation not found');

  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const ping = setInterval(() => res.write(': ping\n\n'), 15_000);

  try {
    const message = await answer(uid, cid, content, documentIds?.length ? documentIds : null, {
      token: (t) => send('token', { t }),
      status: (s) => send('status', { s }),
    }, abort.signal);
    send('done', { message });
  } catch (err) {
    if (!abort.signal.aborted) {
      logger.error({ err: (err as Error)?.message }, 'answer failed');
      const message = err instanceof LLMConfigError || err instanceof TransientLLMError
        ? `The AI model isn't available: ${(err as Error).message}`
        : 'Something went wrong while answering. Please try again.';
      send('error', { message });
    }
  } finally {
    clearInterval(ping);
    res.end();
  }
});
