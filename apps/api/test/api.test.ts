import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pool, withUser } from '../src/db/pool.js';
import { drainQueue } from '../src/ingest/worker.js';
import { migrate } from '../src/db/migrate.js';
import { REDACTED_TEXT } from '../src/documents/service.js';
import { app, ask, fixture, newUser, resetDb } from './helpers.js';
import request from 'supertest';

const storage = () => process.env.STORAGE_DIR!;
/** Whether the original file is still stored, for whichever storage driver is active. */
async function fileExists(userId: string, versionId: string) {
  if (process.env.STORAGE_DRIVER === 'postgres') {
    const { rows } = await withUser(userId, (db) => db.query('SELECT 1 FROM files WHERE version_id = $1', [versionId]));
    return rows.length > 0;
  }
  return existsSync(path.join(storage(), userId, versionId));
}

beforeAll(resetDb);
beforeEach(async () => pool.query('TRUNCATE users CASCADE'));
afterAll(() => pool.end());

async function uploadAndProcess(agent: any, name: string, opts: Record<string, string> = {}) {
  let req = agent.post('/documents');
  for (const [k, v] of Object.entries(opts)) req = req.field(k, v);
  const res = await req.attach('file', fixture(name), name);
  if (res.status !== 201) return res;
  await drainQueue();
  return res;
}

describe('auth', () => {
  it('signs up, rejects bad passwords and duplicate emails, logs out', async () => {
    const { agent, email } = await newUser();
    expect((await agent.get('/auth/me')).body.user.email).toBe(email);
    expect((await request(app).post('/auth/signup').send({ email, password: 'another password' })).status).toBe(409);
    expect((await request(app).post('/auth/login').send({ email, password: 'wrong password!' })).status).toBe(401);
    expect((await request(app).post('/auth/signup').send({ email: 'x@y.com', password: 'short' })).status).toBe(400);
    await agent.post('/auth/logout');
    expect((await agent.get('/auth/me')).status).toBe(401);
  });

  it('requires a session for content routes', async () => {
    expect((await request(app).get('/documents')).status).toBe(401);
    expect((await request(app).get('/conversations')).status).toBe(401);
  });

  it('rejects cross-site writes', async () => {
    const { agent } = await newUser();
    const res = await agent.post('/conversations').set('Origin', 'https://evil.example');
    expect(res.status).toBe(403);
  });
});

describe('ingestion and answering', () => {
  it('processes a PDF with a table and answers with a citation', async () => {
    const { agent } = await newUser();
    const up = await uploadAndProcess(agent, 'pricing_v1.pdf');
    expect(up.status).toBe(201);
    const { body } = await agent.get(`/documents/${up.body.documentId}`);
    expect(body.document.current.status).toBe('ready');
    expect(body.document.current.summary).toBeTruthy();

    const chunks = await withUser(up.body.documentId && (await agent.get('/auth/me')).body.user.id, (db) => db.query('SELECT content, page_start FROM chunks'));
    expect(chunks.rows.map((r) => r.content).join('\n')).toContain('Pro | 25 | 1 TB | $149');

    const conv = (await agent.post('/conversations')).body.conversation;
    const msg = await ask(agent, conv.id, 'Which support does the Pro plan include?');
    expect(msg.status).toBe('ok');
    expect(msg.content).toMatch(/\[1\]/);
    expect(msg.citations[0].documentTitle).toBe('pricing_v1');
    expect(msg.citations[0].pageStart).toBe(1);

    const history = (await agent.get(`/conversations/${conv.id}`)).body;
    expect(history.messages).toHaveLength(2);
    expect(history.messages[1].citations).toHaveLength(msg.citations.length);
  });

  it('refuses instead of guessing when nothing relevant exists', async () => {
    const { agent } = await newUser();
    await uploadAndProcess(agent, 'pricing_v1.pdf');
    const conv = (await agent.post('/conversations')).body.conversation;
    const msg = await ask(agent, conv.id, 'Who won the football world cup in 1998?');
    expect(msg.status).toBe('not_found');
    expect(msg.citations).toHaveLength(0);
  });

  it('flags documents containing instructions aimed at an AI', async () => {
    const { agent } = await newUser();
    const up = await uploadAndProcess(agent, 'injection.txt');
    const { body } = await agent.get(`/documents/${up.body.documentId}`);
    expect(body.document.current.flags.map((f: any) => f.code)).toContain('embedded_instructions');
  });

  it('parses Word tables', async () => {
    const { agent, id } = await newUser();
    await uploadAndProcess(agent, 'handbook.docx');
    const { rows } = await withUser(id, (db) => db.query('SELECT content, section FROM chunks'));
    expect(rows.map((r) => r.content).join('\n')).toContain('Parental leave | 90');
  });

  it('rejects files that are not what they claim to be', async () => {
    const { agent } = await newUser();
    const res = await agent.post('/documents').attach('file', Buffer.from('hello'), 'fake.pdf');
    expect(res.status).toBe(415);
    const exe = await agent.post('/documents').attach('file', Buffer.from('MZ'), 'x.exe');
    expect(exe.status).toBe(415);
  });
});

describe('privacy between users', () => {
  it('never exposes one user\'s documents, chunks or chats to another', async () => {
    const a = await newUser();
    const b = await newUser();
    const up = await uploadAndProcess(a.agent, 'pricing_v1.pdf');
    const docId = up.body.documentId;
    const convA = (await a.agent.post('/conversations')).body.conversation;
    await ask(a.agent, convA.id, 'Which support does the Pro plan include?');

    expect((await b.agent.get('/documents')).body.documents).toHaveLength(0);
    expect((await b.agent.get(`/documents/${docId}`)).status).toBe(404);
    expect((await b.agent.get(`/documents/${docId}/versions/${up.body.versionId}/file`)).status).toBe(404);
    expect((await b.agent.delete(`/documents/${docId}`)).status).toBe(404);
    expect((await b.agent.get(`/conversations/${convA.id}`)).status).toBe(404);
    expect((await b.agent.post(`/conversations/${convA.id}/messages`).send({ content: 'hi' })).status).toBe(404);

    // B asking about A's content, even naming A's document id, finds nothing.
    const convB = (await b.agent.post('/conversations')).body.conversation;
    const msg = await ask(b.agent, convB.id, 'Which support does the Pro plan include?', [docId]);
    expect(msg.status).toBe('not_found');

    // Row level security: even a query with no WHERE clause sees only the caller's rows.
    for (const table of ['documents', 'document_versions', 'chunks', 'conversations', 'messages', 'citations']) {
      const { rows } = await withUser(b.id, (db) => db.query(`SELECT count(*)::int AS n FROM ${table} WHERE user_id <> $1`, [b.id]));
      expect(rows[0].n, table).toBe(0);
      const { rows: own } = await withUser(a.id, (db) => db.query(`SELECT count(*)::int AS n FROM ${table}`));
      expect(own[0].n, table).toBeGreaterThan(0);
    }
    // And with no user set at all, nothing is visible.
    const anon = await pool.query('SELECT count(*)::int AS n FROM chunks');
    expect(anon.rows[0].n).toBe(0);
    // Writes into another user's space are refused by the policy.
    await expect(withUser(b.id, (db) => db.query('INSERT INTO conversations (user_id) VALUES ($1)', [a.id]))).rejects.toThrow(/row-level security/);
  });
});

describe('versions', () => {
  it('detects a re-upload, swaps versions, and never answers from the old one', async () => {
    const { agent, id } = await newUser();
    const v1 = await uploadAndProcess(agent, 'pricing_v1.pdf');

    // Same name: the app asks what to do.
    const dup = await agent.post('/documents').attach('file', fixture('pricing_v1.pdf'), 'pricing_v1.pdf');
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('DUPLICATE_NAME');
    expect(dup.body.error.details.identical).toBe(true);

    // Upload v2 as a new version of the same document, but do not process it yet.
    const v2 = await agent.post('/documents').field('documentId', v1.body.documentId).attach('file', fixture('pricing_v2.pdf'), 'pricing_v1.pdf');
    expect(v2.status).toBe(201);
    expect(v2.body.versionNo).toBe(2);

    // While v2 is processing, the document is not searched at all.
    const conv = (await agent.post('/conversations')).body.conversation;
    const during = await ask(agent, conv.id, 'Which support does the Pro plan include?');
    expect(during.status).toBe('not_found');
    expect(during.warnings.map((w: any) => w.code)).toContain('documents_processing');

    await drainQueue();
    const after = await ask(agent, conv.id, 'Which support does the Pro plan include? dedicated account manager');
    expect(after.status).toBe('ok');
    expect(after.citations[0].versionNo).toBe(2);
    expect(after.citations.map((c: any) => c.quote).join()).toContain('$179');

    // v1's chunks and file are gone; only its metadata remains for history.
    const { rows } = await withUser(id, (db) => db.query('SELECT v.version_no, v.status, v.storage_key, (SELECT count(*)::int FROM chunks c WHERE c.version_id = v.id) AS chunks FROM document_versions v ORDER BY version_no'));
    expect(rows[0]).toMatchObject({ version_no: 1, status: 'superseded', storage_key: null, chunks: 0 });
    expect(rows[1]).toMatchObject({ version_no: 2, status: 'ready' });
    expect(await fileExists(id, v1.body.versionId)).toBe(false);
    expect(await fileExists(id, v2.body.versionId)).toBe(true);
    expect((await agent.get(`/documents/${v1.body.documentId}/versions/${v1.body.versionId}/file`)).status).toBe(410);
  });

  it('keeps the old version searchable if the new one fails', async () => {
    const { agent } = await newUser();
    const v1 = await uploadAndProcess(agent, 'pricing_v1.pdf');
    // A PDF that passes the magic-byte check but cannot be parsed.
    const broken = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from('garbage'.repeat(50))]);
    const v2 = await agent.post('/documents').field('documentId', v1.body.documentId).attach('file', broken, 'pricing_v1.pdf');
    expect(v2.status).toBe(201);
    await drainQueue();
    const doc = (await agent.get(`/documents/${v1.body.documentId}`)).body.document;
    expect(doc.latest.status).toBe('failed');
    expect(doc.latest.error).toBeTruthy();
    expect(doc.current.version_no).toBe(1);
    const conv = (await agent.post('/conversations')).body.conversation;
    expect((await ask(agent, conv.id, 'Which support does the Pro plan include?')).status).toBe('ok');
  });
});

describe('deletion', () => {
  it('removes the document, its file, its chunks and every answer that quoted it', async () => {
    const { agent, id } = await newUser();
    const up = await uploadAndProcess(agent, 'pricing_v1.pdf');
    const conv = (await agent.post('/conversations')).body.conversation;
    const msg = await ask(agent, conv.id, 'Which support does the Pro plan include?');
    expect(msg.status).toBe('ok');
    expect(await fileExists(id, up.body.versionId)).toBe(true);

    expect((await agent.delete(`/documents/${up.body.documentId}`)).status).toBe(204);

    expect(await fileExists(id, up.body.versionId)).toBe(false);
    for (const t of ['documents', 'document_versions', 'chunks', 'citations']) {
      const { rows } = await withUser(id, (db) => db.query(`SELECT count(*)::int AS n FROM ${t}`));
      expect(rows[0].n, t).toBe(0);
    }
    const { rows: jobs } = await pool.query('SELECT count(*)::int AS n FROM ingest_jobs');
    expect(jobs[0].n).toBe(0);
    const history = (await agent.get(`/conversations/${conv.id}`)).body.messages;
    expect(history[1].status).toBe('redacted');
    expect(history[1].content).toBe(REDACTED_TEXT);
    expect(JSON.stringify(history)).not.toContain('priority email support');
  });

  it('deleting a document mid-processing leaves nothing behind', async () => {
    const { agent, id } = await newUser();
    const up = await agent.post('/documents').attach('file', fixture('pricing_v1.pdf'), 'pricing_v1.pdf');
    await agent.delete(`/documents/${up.body.documentId}`);
    await drainQueue();
    expect(await fileExists(id, up.body.versionId)).toBe(false);
    const { rows } = await withUser(id, (db) => db.query('SELECT count(*)::int AS n FROM chunks'));
    expect(rows[0].n).toBe(0);
  });

  it('deleting the account removes everything', async () => {
    const { agent, id, email } = await newUser();
    const up = await uploadAndProcess(agent, 'pricing_v1.pdf');
    expect((await agent.delete('/auth/me').send({ password: 'wrong' })).status).toBe(401);
    expect((await agent.delete('/auth/me').send({ password: 'correct horse battery' })).status).toBe(204);
    expect(await fileExists(id, up.body.versionId)).toBe(false);
    expect((await pool.query('SELECT count(*)::int AS n FROM users WHERE id = $1', [id])).rows[0].n).toBe(0);
    expect((await request(app).post('/auth/login').send({ email, password: 'correct horse battery' })).status).toBe(401);
  });
});

describe('embedding model change', () => {
  it('re-indexes every document and excludes it from answers until done', async () => {
    const { agent, id } = await newUser();
    const up = await uploadAndProcess(agent, 'pricing_v1.pdf');
    // Pretend the documents were embedded by a different model.
    await pool.query("UPDATE app_settings SET value = 'some-old-model@1536' WHERE key = 'embedding'");
    await migrate(() => {});

    const { rows: during } = await withUser(id, (db) => db.query('SELECT status, (SELECT count(*)::int FROM chunks) AS chunks FROM document_versions'));
    expect(during[0]).toMatchObject({ status: 'queued', chunks: 0 });
    const conv = (await agent.post('/conversations')).body.conversation;
    expect((await ask(agent, conv.id, 'Which support does the Pro plan include?')).status).toBe('not_found');

    await drainQueue();
    const doc = (await agent.get(`/documents/${up.body.documentId}`)).body.document;
    expect(doc.current.status).toBe('ready');
    expect(doc.current.id).toBe(up.body.versionId);
    expect(await fileExists(id, up.body.versionId)).toBe(true);
    expect((await ask(agent, conv.id, 'Which support does the Pro plan include?')).status).toBe('ok');

    // RLS is forced again afterwards.
    const { rows } = await pool.query("SELECT relforcerowsecurity FROM pg_class WHERE relname IN ('chunks','document_versions')");
    expect(rows.every((r) => r.relforcerowsecurity)).toBe(true);
  });
});
