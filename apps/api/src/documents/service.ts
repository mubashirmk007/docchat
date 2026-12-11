import { withUser } from '../db/pool.js';
import { deleteFile } from './storage.js';

export const REDACTED_TEXT = 'This answer was removed because a document it was based on has been deleted.';

/**
 * Deletes a document so that nothing derived from it survives: versions, chunks and
 * embeddings (cascade), the stored files, the ingestion job, and every chat answer that
 * quoted it. Those answers are redacted in place rather than deleted so the conversation
 * still reads coherently.
 */
export async function deleteDocument(userId: string, documentId: string): Promise<boolean> {
  const keys = await withUser(userId, async (db) => {
    const { rows: [doc] } = await db.query('SELECT id FROM documents WHERE id = $1 FOR UPDATE', [documentId]);
    if (!doc) return null;
    const { rows: files } = await db.query<{ storage_key: string | null }>(
      'SELECT storage_key FROM document_versions WHERE document_id = $1', [documentId],
    );
    await db.query(
      `UPDATE messages SET content = $2, status = 'redacted', warnings = '[]'::jsonb
       WHERE id IN (SELECT message_id FROM citations WHERE document_id = $1)`,
      [documentId, REDACTED_TEXT],
    );
    // A redacted answer keeps no quotes from any document.
    await db.query(
      `DELETE FROM citations WHERE message_id IN (SELECT message_id FROM citations WHERE document_id = $1)`,
      [documentId],
    );
    await db.query('DELETE FROM documents WHERE id = $1', [documentId]);
    return files.map((f) => f.storage_key);
  });
  if (!keys) return false;
  // After commit. If this fails the startup sweeper removes the orphaned files.
  for (const k of keys) await deleteFile(k).catch(() => {});
  return true;
}
