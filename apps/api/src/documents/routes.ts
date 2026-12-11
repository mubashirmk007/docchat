import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { Router } from 'express';
import { fileTypeFromBuffer } from 'file-type';
import multer from 'multer';
import { z } from 'zod';
import { config } from '../config.js';
import { userId } from '../auth/session.js';
import { sys, withUser } from '../db/pool.js';
import { badRequest, HttpError, notFound } from '../lib/errors.js';
import { notifyWorker } from '../ingest/worker.js';
import { deleteDocument } from './service.js';
import { deleteFile, loadFile, saveFile } from './storage.js';

export const documentsRouter = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.MAX_UPLOAD_MB * 1024 * 1024, files: 1, fields: 5 },
});

const TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
};

/** Trust the bytes, not the extension or the browser's content-type. */
async function detectMime(filename: string, data: Buffer): Promise<string> {
  const ext = path.extname(filename).toLowerCase();
  const expected = TYPES[ext];
  if (!expected) throw new HttpError(415, 'UNSUPPORTED_TYPE', 'Supported files: PDF, Word (.docx), text, Markdown and CSV.');
  const sniffed = await fileTypeFromBuffer(data);
  if (expected === 'application/pdf' && sniffed?.ext !== 'pdf') throw new HttpError(415, 'TYPE_MISMATCH', 'This file is not a valid PDF.');
  if (ext === '.docx' && sniffed?.ext !== 'docx') throw new HttpError(415, 'TYPE_MISMATCH', 'This file is not a valid Word (.docx) document.');
  if (expected.startsWith('text/') && (sniffed || data.subarray(0, 8000).includes(0))) {
    throw new HttpError(415, 'TYPE_MISMATCH', 'This file does not contain plain text.');
  }
  return expected;
}

// Multer reads names as latin1; browsers send UTF-8.
const fixName = (n: string) => Buffer.from(n, 'latin1').toString('utf8').replace(/[\u0000-\u001f/\\]/g, '_').slice(0, 255);
const titleFrom = (filename: string) => filename.replace(/\.[^.]+$/, '').slice(0, 200) || 'Untitled';

const uploadFields = z.object({
  documentId: z.string().uuid().optional(),
  // How to treat a file whose name matches an existing document.
  onDuplicate: z.enum(['ask', 'new_version', 'separate']).default('ask'),
});

documentsRouter.post('/', upload.single('file'), async (req, res) => {
  const uid = userId(req);
  if (!req.file) throw badRequest('Choose a file to upload');
  const { documentId: targetId, onDuplicate } = uploadFields.parse(req.body ?? {});
  const filename = fixName(req.file.originalname);
  const data = req.file.buffer;
  if (!data.length) throw badRequest('This file is empty');
  const mime = await detectMime(filename, data);
  const sha256 = createHash('sha256').update(data).digest('hex');
  const versionId = randomUUID();

  const result = await withUser(uid, async (db) => {
    // Quotas
    const { rows: [q] } = await db.query<{ docs: string; bytes: string }>(
      `SELECT (SELECT count(*) FROM documents) AS docs,
              (SELECT coalesce(sum(size_bytes), 0) FROM document_versions WHERE storage_key IS NOT NULL) AS bytes`,
    );
    if (Number(q.bytes) + data.length > config.MAX_STORAGE_MB_PER_USER * 1024 * 1024) {
      throw new HttpError(413, 'QUOTA', `You've reached your storage limit of ${config.MAX_STORAGE_MB_PER_USER} MB. Delete documents to make room.`);
    }

    let documentId = targetId;
    if (!documentId) {
      const { rows: [same] } = await db.query<{ id: string; title: string; sha256: string | null }>(
        `SELECT d.id, d.title, (SELECT sha256 FROM document_versions v WHERE v.document_id = d.id ORDER BY version_no DESC LIMIT 1) AS sha256
         FROM documents d
         WHERE EXISTS (SELECT 1 FROM document_versions v WHERE v.document_id = d.id AND lower(v.filename) = lower($1))
         ORDER BY d.updated_at DESC LIMIT 1`,
        [filename],
      );
      if (same && onDuplicate === 'ask') {
        throw new HttpError(409, 'DUPLICATE_NAME', `You already have a document named "${filename}".`, {
          documentId: same.id, title: same.title, identical: same.sha256 === sha256,
        });
      }
      if (same && onDuplicate === 'new_version') documentId = same.id;
    }

    if (documentId) {
      const { rows: [latest] } = await db.query<{ version_no: number; sha256: string; status: string }>(
        `SELECT v.version_no, v.sha256, v.status FROM documents d
         JOIN document_versions v ON v.document_id = d.id
         WHERE d.id = $1 ORDER BY v.version_no DESC LIMIT 1 FOR UPDATE OF d`,
        [documentId],
      );
      if (!latest) throw notFound('Document not found');
      if (latest.sha256 === sha256 && latest.status !== 'failed') {
        throw new HttpError(409, 'IDENTICAL', 'This file is identical to the latest version. Nothing to update.');
      }
      await db.query(
        `INSERT INTO document_versions (id, document_id, user_id, version_no, filename, mime, size_bytes, sha256, storage_key, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'queued')`,
        [versionId, documentId, uid, latest.version_no + 1, filename, mime, data.length, sha256, `${uid}/${versionId}`],
      );
      await db.query('UPDATE documents SET updated_at = now() WHERE id = $1', [documentId]);
      return { documentId, versionNo: latest.version_no + 1 };
    }

    if (Number(q.docs) >= config.MAX_DOCS_PER_USER) {
      throw new HttpError(413, 'QUOTA', `You can keep up to ${config.MAX_DOCS_PER_USER} documents. Delete some to upload more.`);
    }
    const { rows: [doc] } = await db.query<{ id: string }>(
      'INSERT INTO documents (user_id, title) VALUES ($1, $2) RETURNING id', [uid, titleFrom(filename)],
    );
    await db.query(
      `INSERT INTO document_versions (id, document_id, user_id, version_no, filename, mime, size_bytes, sha256, storage_key, status)
       VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8, 'queued')`,
      [versionId, doc.id, uid, filename, mime, data.length, sha256, `${uid}/${versionId}`],
    );
    return { documentId: doc.id, versionNo: 1 };
  });

  // File first, then the job: the worker never sees a job without its file.
  try {
    await saveFile(uid, versionId, data);
    await sys('INSERT INTO ingest_jobs (version_id, user_id) VALUES ($1, $2)', [versionId, uid]);
  } catch (e) {
    await withUser(uid, (db) => db.query(`UPDATE document_versions SET status = 'failed', storage_key = NULL, error = 'Upload could not be stored' WHERE id = $1`, [versionId]));
    await deleteFile(`${uid}/${versionId}`).catch(() => {});
    throw e;
  }
  notifyWorker();
  res.status(201).json({ documentId: result.documentId, versionId, versionNo: result.versionNo });
});

const DOC_SELECT = `
  SELECT d.id, d.title, d.created_at AS "createdAt", d.updated_at AS "updatedAt",
    to_jsonb(cv) - 'storage_key' - 'sha256' - 'user_id' AS "current",
    (SELECT to_jsonb(lv) - 'storage_key' - 'sha256' - 'user_id' FROM document_versions lv
      WHERE lv.document_id = d.id ORDER BY lv.version_no DESC LIMIT 1) AS "latest"
  FROM documents d
  LEFT JOIN document_versions cv ON cv.id = d.current_version_id`;

documentsRouter.get('/', async (req, res) => {
  const rows = await withUser(userId(req), async (db) => (await db.query(`${DOC_SELECT} ORDER BY d.updated_at DESC`)).rows);
  res.json({ documents: rows });
});

const idParam = z.string().uuid();

documentsRouter.get('/:id', async (req, res) => {
  const did = idParam.parse(req.params.id);
  const data = await withUser(userId(req), async (db) => {
    const { rows: [doc] } = await db.query(`${DOC_SELECT} WHERE d.id = $1`, [did]);
    if (!doc) return null;
    const { rows: versions } = await db.query(
      `SELECT id, version_no AS "versionNo", filename, size_bytes AS "sizeBytes", status, error, page_count AS "pageCount",
              created_at AS "createdAt", processed_at AS "processedAt", (storage_key IS NOT NULL) AS "hasFile"
       FROM document_versions WHERE document_id = $1 ORDER BY version_no DESC`,
      [did],
    );
    return { document: { ...doc, versions } };
  });
  if (!data) throw notFound('Document not found');
  res.json(data);
});

documentsRouter.patch('/:id', async (req, res) => {
  const did = idParam.parse(req.params.id);
  const { title } = z.object({ title: z.string().trim().min(1).max(200) }).parse(req.body);
  const n = await withUser(userId(req), async (db) => (await db.query('UPDATE documents SET title = $2 WHERE id = $1', [did, title])).rowCount);
  if (!n) throw notFound('Document not found');
  res.status(204).end();
});

/** The original file of a version, for checking a citation in context. */
documentsRouter.get('/:id/versions/:versionId/file', async (req, res) => {
  const did = idParam.parse(req.params.id);
  const vid = idParam.parse(req.params.versionId);
  const v = await withUser(userId(req), async (db) =>
    (await db.query<{ storage_key: string | null; filename: string; mime: string }>(
      'SELECT storage_key, filename, mime FROM document_versions WHERE id = $1 AND document_id = $2', [vid, did],
    )).rows[0],
  );
  if (!v) throw notFound('File not found');
  if (!v.storage_key) throw new HttpError(410, 'GONE', 'This version was replaced or removed, and its file is no longer stored.');
  const data = await loadFile(v.storage_key);
  res.set({
    'Content-Type': v.mime === 'text/markdown' || v.mime === 'text/csv' ? 'text/plain; charset=utf-8' : v.mime,
    'Content-Disposition': `${v.mime === 'application/pdf' || v.mime.startsWith('text/') ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(v.filename)}`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  // Text files are shown inline; sandbox them so nothing in a file can run as our origin.
  if (v.mime.startsWith('text/')) res.set('Content-Security-Policy', "sandbox; default-src 'none'");
  res.send(data);
});

documentsRouter.delete('/:id', async (req, res) => {
  const did = idParam.parse(req.params.id);
  const ok = await deleteDocument(userId(req), did);
  if (!ok) throw notFound('Document not found');
  res.status(204).end();
});
