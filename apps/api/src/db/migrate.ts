import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { pool, type Db } from './pool.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

export async function migrate(log: (m: string) => void = console.log) {
  const client = await pool.connect();
  try {
    // Serialise concurrent migrators (e.g. two API replicas starting at once).
    await client.query('SELECT pg_advisory_lock(727274)');
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Set((await client.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
    for (const f of files) {
      if (done.has(f)) continue;
      const sql = await readFile(path.join(dir, f), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
        await client.query('COMMIT');
        log(`migration applied: ${f}`);
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
    }
    await ensureEmbeddingSetup(client, log);
    const { rows: [role] } = await client.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    );
    if (role?.rolsuper || role?.rolbypassrls) {
      log('WARNING: the database role is a superuser or has BYPASSRLS, so row level security is NOT enforced. Connect as a normal role (see docker/db-init.sh).');
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(727274)').catch(() => {});
    client.release();
  }
}

/**
 * Keeps the vector column in step with the configured embedding model. Vectors from two
 * different models can't be compared, so when the model or its size changes, every
 * document is re-embedded from its stored file in the background. Until that finishes
 * the documents are excluded from answers, like any document that is processing.
 */
async function ensureEmbeddingSetup(client: Db, log: (m: string) => void) {
  const signature = `${config.EMBEDDING_MODEL}@${config.EMBEDDING_DIM}`;
  await client.query('CREATE TABLE IF NOT EXISTS app_settings (key text PRIMARY KEY, value text NOT NULL)');
  const stored = (await client.query<{ value: string }>("SELECT value FROM app_settings WHERE key = 'embedding'")).rows[0]?.value;
  const { rows: [col] } = await client.query<{ dim: number }>(
    "SELECT atttypmod AS dim FROM pg_attribute WHERE attrelid = 'chunks'::regclass AND attname = 'embedding'",
  );
  if (stored === signature && col.dim === config.EMBEDDING_DIM) return;

  await client.query('BEGIN');
  try {
    // Maintenance across all users: lift FORCE for this transaction only (the table owner
    // then bypasses RLS). The ROLLBACK/COMMIT below restores it either way.
    await client.query('ALTER TABLE chunks NO FORCE ROW LEVEL SECURITY');
    await client.query('ALTER TABLE document_versions NO FORCE ROW LEVEL SECURITY');

    const hadChunks = (await client.query('SELECT 1 FROM chunks LIMIT 1')).rowCount! > 0;
    await client.query('DELETE FROM chunks');
    if (col.dim !== config.EMBEDDING_DIM) {
      await client.query('DROP INDEX IF EXISTS chunks_embedding_idx');
      await client.query(`ALTER TABLE chunks ALTER COLUMN embedding TYPE vector(${Number(config.EMBEDDING_DIM)})`);
      // pgvector's HNSW index supports up to 2000 dimensions; above that, exact search is used.
      if (config.EMBEDDING_DIM <= 2000) {
        await client.query('CREATE INDEX chunks_embedding_idx ON chunks USING hnsw (embedding vector_cosine_ops)');
      }
    }
    const { rows: requeued } = await client.query<{ id: string; user_id: string }>(
      `UPDATE document_versions SET status = 'queued' WHERE status IN ('ready','queued','processing') AND storage_key IS NOT NULL RETURNING id, user_id`,
    );
    for (const r of requeued) {
      await client.query(
        `INSERT INTO ingest_jobs (version_id, user_id) VALUES ($1, $2)
         ON CONFLICT (version_id) DO UPDATE SET attempts = 0, locked_at = NULL, run_after = now()`,
        [r.id, r.user_id],
      );
    }
    await client.query(
      "INSERT INTO app_settings (key, value) VALUES ('embedding', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
      [signature],
    );
    await client.query('ALTER TABLE chunks FORCE ROW LEVEL SECURITY');
    await client.query('ALTER TABLE document_versions FORCE ROW LEVEL SECURITY');
    await client.query('COMMIT');
    if (stored || hadChunks) log(`embedding model changed (${stored ?? 'unknown'} -> ${signature}); re-indexing ${requeued.length} document version(s)`);
    else log(`embedding model set: ${signature}`);
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  migrate()
    .then(() => pool.end())
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
