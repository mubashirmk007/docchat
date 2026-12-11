import { config } from '../config.js';
import type { Db } from '../db/pool.js';
import { llm } from '../llm/index.js';

export type Retrieved = {
  chunkId: string;
  documentId: string;
  versionId: string;
  versionNo: number;
  title: string;
  content: string;
  pageStart: number | null;
  pageEnd: number | null;
  section: string | null;
  similarity: number;
  score: number;
};

/** OR-query of the question's terms; Postgres drops English stop words itself. */
export function keywordQuery(q: string): string | null {
  const terms = [...new Set((q.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}._-]*/gu) ?? []).map((t) => t.replace(/[._-]+$/, '')))]
    .filter((t) => t.length > 1)
    .slice(0, 30)
    .map((t) => `'${t.replace(/'/g, "''")}'`);
  return terms.length ? terms.join(' | ') : null;
}

export function locationLabel(r: { pageStart: number | null; pageEnd: number | null; section: string | null }) {
  if (r.pageStart) return r.pageEnd && r.pageEnd !== r.pageStart ? `pages ${r.pageStart}-${r.pageEnd}` : `page ${r.pageStart}`;
  return r.section ? `section "${r.section}"` : 'document';
}

/**
 * Hybrid search over the user's searchable chunks: vector similarity catches paraphrases,
 * full-text search catches exact terms (codes, names, figures in tables). Results are fused
 * with reciprocal rank fusion.
 *
 * Only the current, ready version of each document is searchable, and a document is left
 * out entirely while a newer version is still processing, so an answer can never come from
 * a version the user has replaced.
 */
export async function retrieve(db: Db, query: string, documentIds: string[] | null): Promise<{ results: Retrieved[]; maxSimilarity: number }> {
  const [embedding] = await llm().embed([query], 'query');
  const vec = `[${embedding.join(',')}]`;
  const kq = keywordQuery(query);
  const { rows } = await db.query<Retrieved & { vrank: number | null; krank: number | null }>(
    `WITH eligible AS (
       SELECT d.id AS document_id, d.title, v.id AS version_id, v.version_no
       FROM documents d
       JOIN document_versions v ON v.id = d.current_version_id AND v.status = 'ready'
       WHERE ($3::uuid[] IS NULL OR d.id = ANY($3::uuid[]))
         AND NOT EXISTS (
           SELECT 1 FROM document_versions p
           WHERE p.document_id = d.id AND p.status IN ('queued','processing') AND p.version_no > v.version_no)
     ),
     vec AS (
       SELECT c.id, 1 - (c.embedding <=> $1::vector) AS sim,
              row_number() OVER (ORDER BY c.embedding <=> $1::vector) AS rnk
       FROM chunks c JOIN eligible e ON e.version_id = c.version_id
       ORDER BY c.embedding <=> $1::vector LIMIT 40
     ),
     kw AS (
       SELECT c.id, row_number() OVER (ORDER BY ts_rank_cd(c.tsv, q, 1) DESC) AS rnk
       FROM chunks c JOIN eligible e ON e.version_id = c.version_id,
            to_tsquery('english', coalesce($2, '')) q
       WHERE $2 IS NOT NULL AND c.tsv @@ q
       ORDER BY ts_rank_cd(c.tsv, q, 1) DESC LIMIT 40
     ),
     fused AS (
       SELECT coalesce(vec.id, kw.id) AS id, vec.sim, vec.rnk AS vrank, kw.rnk AS krank,
              coalesce(1.0 / (60 + vec.rnk), 0) + coalesce(1.0 / (60 + kw.rnk), 0) AS score
       FROM vec FULL OUTER JOIN kw ON kw.id = vec.id
     )
     SELECT c.id AS "chunkId", c.document_id AS "documentId", c.version_id AS "versionId", e.version_no AS "versionNo",
            e.title, c.content, c.page_start AS "pageStart", c.page_end AS "pageEnd", c.section,
            coalesce(f.sim, 1 - (c.embedding <=> $1::vector)) AS similarity, f.score, f.vrank, f.krank
     FROM fused f JOIN chunks c ON c.id = f.id JOIN eligible e ON e.version_id = c.version_id
     ORDER BY f.score DESC
     LIMIT $4`,
    [vec, kq, documentIds, config.RETRIEVAL_TOP_K],
  );
  const maxSimilarity = rows.reduce((m, r) => Math.max(m, Number(r.similarity)), 0);
  return { results: rows.map((r) => ({ ...r, similarity: Number(r.similarity), score: Number(r.score) })), maxSimilarity };
}
