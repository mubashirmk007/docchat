import { config } from '../config.js';
import { sys, withUser } from '../db/pool.js';
import { deleteFile, listStored, loadFile } from '../documents/storage.js';
import { logger } from '../lib/logger.js';
import { llm, LLMConfigError, TransientLLMError } from '../llm/index.js';
import { chunkLines } from './chunk.js';
import { parseCsv, parseDocx, parseMarkdownOrText } from './parse-other.js';
import { parsePdf } from './parse-pdf.js';
import { type Parsed, PermanentIngestError } from './types.js';
import { buildSummaryMessages, parseSummary } from '../chat/prompts.js';

const MAX_ATTEMPTS = 4;
const STALE_LOCK_MIN = 15;

type Job = { version_id: string; user_id: string; attempts: number };
type VersionRow = { id: string; document_id: string; storage_key: string | null; mime: string; filename: string; version_no: number; title: string };

export async function parseFile(data: Buffer, mime: string): Promise<Parsed> {
  switch (mime) {
    case 'application/pdf': return parsePdf(data, config.MAX_PAGES);
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': return parseDocx(data);
    case 'text/markdown': return parseMarkdownOrText(data, true);
    case 'text/csv': return parseCsv(data);
    case 'text/plain': return parseMarkdownOrText(data, false);
    default: throw new PermanentIngestError(`Unsupported file type: ${mime}`);
  }
}

// Phrases typical of text written to steer an AI rather than inform a reader.
const INSTRUCTION_PATTERNS = [
  /ignore (all |any )?(the )?(previous|prior|above) (instructions|prompts?)/i,
  /disregard (all |any )?(the )?(previous|prior|above)/i,
  /you are (now )?(chatgpt|an? (ai|assistant|language model))/i,
  /system prompt/i,
  /(do not|don't) (tell|inform|reveal to) the user/i,
  /\b(assistant|ai|llm)s? (must|should) (always |never )?(answer|respond|say|reply)/i,
];

export function detectFlags(parsed: Parsed): { code: string; message: string }[] {
  const flags: { code: string; message: string }[] = [];
  const text = parsed.lines.map((l) => l.text).join('\n');
  if (INSTRUCTION_PATTERNS.some((r) => r.test(text))) {
    flags.push({
      code: 'embedded_instructions',
      message: 'This document contains text that reads like instructions to an AI. It is treated as content only, but check answers drawn from it.',
    });
  }
  if (parsed.emptyPages.length) {
    const pages = parsed.emptyPages.length > 8
      ? `${parsed.emptyPages.length} pages`
      : `page${parsed.emptyPages.length > 1 ? 's' : ''} ${parsed.emptyPages.join(', ')}`;
    flags.push({
      code: 'unreadable_pages',
      message: `No text could be extracted from ${pages} (probably scanned images). Questions about ${parsed.emptyPages.length > 1 ? 'those pages' : 'that page'} can't be answered.`,
    });
  }
  return flags;
}

async function processJob(job: Job) {
  const version = await withUser(job.user_id, async (db) => {
    const { rows } = await db.query<VersionRow>(
      `UPDATE document_versions v SET status = 'processing'
       FROM documents d WHERE v.id = $1 AND d.id = v.document_id AND v.status IN ('queued','processing')
       RETURNING v.id, v.document_id, v.storage_key, v.mime, v.filename, v.version_no, d.title`,
      [job.version_id],
    );
    return rows[0];
  });
  if (!version || !version.storage_key) {
    await sys('DELETE FROM ingest_jobs WHERE version_id = $1', [job.version_id]);
    return;
  }

  const data = await loadFile(version.storage_key);
  const parsed = await parseFile(data, version.mime);
  const chunks = chunkLines(parsed.lines);
  const textChars = chunks.reduce((n, c) => n + c.content.length, 0);
  if (textChars < 20) {
    throw new PermanentIngestError(
      version.mime === 'application/pdf'
        ? 'No text could be extracted. This looks like a scanned PDF; scanned documents are not supported yet.'
        : 'This file has no readable text.',
    );
  }
  const flags = detectFlags(parsed);

  // Embed with a short location header so retrieval knows which document a chunk belongs to.
  const embeddings = await llm().embed(
    chunks.map((c) => `${version.title}${c.section ? ` / ${c.section}` : ''}${c.pageStart ? ` (page ${c.pageStart})` : ''}\n${c.content}`),
    'document',
  );

  let summary: string | null = null;
  let questions: string[] = [];
  try {
    const raw = await llm().complete(buildSummaryMessages(version.title, chunks.map((c) => c.content).join('\n').slice(0, 14_000)), {
      purpose: 'summary', json: true, maxTokens: 500,
    });
    ({ summary, questions } = parseSummary(raw));
  } catch (e) {
    if (e instanceof TransientLLMError || e instanceof LLMConfigError) throw e;
    logger.warn({ versionId: version.id }, 'summary generation failed');
  }

  const oldFiles: (string | null)[] = [];
  const committed = await withUser(job.user_id, async (db) => {
    // The version may have been deleted while we were working.
    const { rows: still } = await db.query(`SELECT 1 FROM document_versions WHERE id = $1 FOR UPDATE`, [version.id]);
    if (!still[0]) return false;
    await db.query('DELETE FROM chunks WHERE version_id = $1', [version.id]);

    for (let i = 0; i < chunks.length; i += 200) {
      const batch = chunks.slice(i, i + 200);
      const params: unknown[] = [];
      const values = batch.map((c, k) => {
        params.push(version.id, version.document_id, job.user_id, c.idx, c.content, c.pageStart, c.pageEnd, c.section, `[${embeddings[i + k].join(',')}]`);
        const o = k * 9;
        return `($${o + 1},$${o + 2},$${o + 3},$${o + 4},$${o + 5},$${o + 6},$${o + 7},$${o + 8},$${o + 9}::vector)`;
      });
      await db.query(
        `INSERT INTO chunks (version_id, document_id, user_id, idx, content, page_start, page_end, section, embedding) VALUES ${values.join(',')}`,
        params,
      );
    }

    // Lock the document row so two versions finishing together swap in order.
    const { rows: [doc] } = await db.query<{ current_version_id: string | null; current_no: number | null }>(
      `SELECT d.current_version_id, cv.version_no AS current_no FROM documents d
       LEFT JOIN document_versions cv ON cv.id = d.current_version_id
       WHERE d.id = $1 FOR UPDATE OF d`,
      [version.document_id],
    );
    // >= so re-indexing the current version (after an embedding model change) keeps it current.
    const isNewest = doc.current_no == null || version.version_no >= doc.current_no;

    await db.query(
      `UPDATE document_versions SET status = $2, page_count = $3, chunk_count = $4, summary = $5,
         suggested_questions = $6, flags = $7, error = NULL, processed_at = now()
       WHERE id = $1`,
      [version.id, isNewest ? 'ready' : 'superseded', parsed.pageCount, chunks.length, summary, JSON.stringify(questions), JSON.stringify(flags)],
    );

    // Older versions lose their chunks and file the moment a newer one is ready, so they can
    // never be retrieved again. Only metadata stays, for the version history.
    const { rows: retired } = await db.query<{ id: string; storage_key: string | null }>(
      `SELECT id, storage_key FROM document_versions
       WHERE document_id = $1 AND id <> $2 AND status IN ('ready','superseded') AND version_no < $3`,
      [version.document_id, version.id, isNewest ? version.version_no : -1],
    );
    await db.query(`UPDATE document_versions SET status = 'superseded', storage_key = NULL WHERE id = ANY($1)`, [retired.map((r) => r.id)]);
    if (retired.length) {
      await db.query('DELETE FROM chunks WHERE version_id = ANY($1)', [retired.map((r) => r.id)]);
    }
    if (isNewest) {
      await db.query('UPDATE documents SET current_version_id = $2, updated_at = now() WHERE id = $1', [version.document_id, version.id]);
    } else {
      await db.query('DELETE FROM chunks WHERE version_id = $1', [version.id]);
      await db.query('UPDATE document_versions SET storage_key = NULL WHERE id = $1', [version.id]);
      oldFiles.push(version.storage_key);
    }
    oldFiles.push(...retired.map((r) => r.storage_key));
    return true;
  });

  await sys('DELETE FROM ingest_jobs WHERE version_id = $1', [job.version_id]);
  if (!committed) await deleteFile(version.storage_key);
  for (const f of oldFiles) await deleteFile(f).catch(() => {});
}

async function failJob(job: Job, err: unknown) {
  const transient = !(err instanceof PermanentIngestError) && !(err instanceof LLMConfigError) && job.attempts < MAX_ATTEMPTS;
  if (transient) {
    const delay = 30 * 2 ** (job.attempts - 1);
    await sys(`UPDATE ingest_jobs SET locked_at = NULL, run_after = now() + make_interval(secs => $2) WHERE version_id = $1`, [job.version_id, delay]);
    logger.warn({ versionId: job.version_id, attempts: job.attempts, err: (err as Error)?.message }, 'ingest failed, will retry');
    return;
  }
  const message = err instanceof PermanentIngestError
    ? err.message
    : err instanceof LLMConfigError
      ? `The AI model is not set up correctly: ${err.message}`
      : err instanceof TransientLLMError
        ? `The AI model could not be reached after several attempts. ${err.message}`
        : 'Processing failed after several attempts. Please try uploading again.';
  logger.error({ versionId: job.version_id, err: (err as Error)?.message }, 'ingest failed permanently');
  const key = await withUser(job.user_id, async (db) => {
    const { rows } = await db.query<{ storage_key: string | null }>('SELECT storage_key FROM document_versions WHERE id = $1', [job.version_id]);
    await db.query(
      `UPDATE document_versions SET status = 'failed', error = $2, storage_key = NULL, processed_at = now() WHERE id = $1`,
      [job.version_id, message],
    );
    await db.query('DELETE FROM chunks WHERE version_id = $1', [job.version_id]);
    return rows[0]?.storage_key;
  });
  await sys('DELETE FROM ingest_jobs WHERE version_id = $1', [job.version_id]);
  // A failed upload is not kept: we never hold a file we are not using.
  await deleteFile(key).catch(() => {});
}

async function claim(): Promise<Job | null> {
  const { rows } = await sys<Job>(
    `UPDATE ingest_jobs SET locked_at = now(), attempts = attempts + 1
     WHERE version_id = (
       SELECT version_id FROM ingest_jobs
       WHERE run_after <= now() AND (locked_at IS NULL OR locked_at < now() - make_interval(mins => $1))
       ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
     RETURNING version_id, user_id, attempts`,
    [STALE_LOCK_MIN],
  );
  return rows[0] ?? null;
}

/** Process queued jobs until none are left. Exposed for tests. */
export async function drainQueue() {
  for (let job = await claim(); job; job = await claim()) {
    try {
      await processJob(job);
    } catch (err) {
      await failJob(job, err);
    }
  }
}

/** Removes stored files with no matching version row (e.g. after a crash mid-delete). */
export async function sweepOrphanFiles() {
  const stored = await listStored();
  const byUser = new Map<string, string[]>();
  for (const s of stored) byUser.set(s.userId, [...(byUser.get(s.userId) ?? []), s.versionId]);
  for (const [userId, versionIds] of byUser) {
    const live = await withUser(userId, async (db) =>
      new Set((await db.query<{ id: string }>('SELECT id FROM document_versions WHERE id = ANY($1) AND storage_key IS NOT NULL', [versionIds])).rows.map((r) => r.id)),
    );
    for (const v of versionIds) if (!live.has(v)) await deleteFile(`${userId}/${v}`);
  }
}

let stopping = false;
const sleepers = new Set<() => void>();
export const notifyWorker = () => { for (const w of [...sleepers]) w(); };

export function startWorker() {
  stopping = false;
  sweepOrphanFiles().catch((e) => logger.warn({ err: e?.message }, 'orphan sweep failed'));
  const loops = Array.from({ length: config.WORKER_CONCURRENCY }, async () => {
    while (!stopping) {
      try {
        await drainQueue();
      } catch (e) {
        logger.error({ err: (e as Error)?.message }, 'worker loop error');
      }
      await new Promise<void>((r) => {
        const done = () => { clearTimeout(t); sleepers.delete(done); r(); };
        const t = setTimeout(done, 2000);
        sleepers.add(done);
      });
    }
  });
  return async () => {
    stopping = true;
    notifyWorker();
    await Promise.allSettled(loops);
  };
}
