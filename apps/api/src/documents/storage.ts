import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { withUser } from '../db/pool.js';

/**
 * Original uploaded files. Two drivers:
 * - disk: a directory (Docker volume). Default for self-hosting.
 * - postgres: a bytea table with RLS. For hosts whose filesystem is wiped on restart.
 * Keys are `${userId}/${versionId}` either way.
 */

const UUID = /^[0-9a-f-]{36}$/i;
const usePg = config.STORAGE_DRIVER === 'postgres';
const root = path.resolve(config.STORAGE_DIR);

function parseKey(key: string) {
  const [userId, versionId] = key.split('/');
  if (!userId || !versionId || !UUID.test(userId) || !UUID.test(versionId)) throw new Error('invalid storage key');
  return { userId, versionId };
}
const diskPath = (key: string) => {
  const { userId, versionId } = parseKey(key);
  return path.join(root, userId, versionId);
};

export async function saveFile(userId: string, versionId: string, data: Buffer): Promise<string> {
  const key = `${userId}/${versionId}`;
  if (usePg) {
    await withUser(userId, (db) => db.query('INSERT INTO files (version_id, user_id, data) VALUES ($1, $2, $3)', [versionId, userId, data]));
    return key;
  }
  const p = diskPath(key);
  await mkdir(path.dirname(p), { recursive: true, mode: 0o700 });
  await writeFile(p, data, { mode: 0o600 });
  return key;
}

export async function loadFile(key: string): Promise<Buffer> {
  if (usePg) {
    const { userId, versionId } = parseKey(key);
    const row = await withUser(userId, async (db) => (await db.query<{ data: Buffer }>('SELECT data FROM files WHERE version_id = $1', [versionId])).rows[0]);
    if (!row) throw Object.assign(new Error('file not found'), { code: 'ENOENT' });
    return row.data;
  }
  return readFile(diskPath(key));
}

export async function deleteFile(key: string | null | undefined) {
  if (!key) return;
  if (usePg) {
    const { userId, versionId } = parseKey(key);
    await withUser(userId, (db) => db.query('DELETE FROM files WHERE version_id = $1', [versionId]));
    return;
  }
  await rm(diskPath(key), { force: true });
}

export async function deleteUserFiles(userId: string) {
  if (!UUID.test(userId) || usePg) return; // postgres: rows cascade with the user
  await rm(path.join(root, userId), { recursive: true, force: true });
}

/** Lists every stored file for the orphan sweeper. Postgres files can't be orphaned (FK cascade). */
export async function listStored(): Promise<{ userId: string; versionId: string }[]> {
  const out: { userId: string; versionId: string }[] = [];
  if (usePg) return out;
  let users: string[] = [];
  try {
    users = await readdir(root);
  } catch {
    return out;
  }
  for (const u of users.filter((x) => UUID.test(x))) {
    for (const v of (await readdir(path.join(root, u)).catch(() => [] as string[])).filter((x) => UUID.test(x))) {
      out.push({ userId: u, versionId: v });
    }
  }
  return out;
}
