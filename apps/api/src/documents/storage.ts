import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';

const root = path.resolve(config.STORAGE_DIR);
const UUID = /^[0-9a-f-]{36}$/i;

function resolveKey(key: string) {
  const [u, v] = key.split('/');
  if (!u || !v || !UUID.test(u) || !UUID.test(v)) throw new Error('invalid storage key');
  return path.join(root, u, v);
}

export async function saveFile(userId: string, versionId: string, data: Buffer): Promise<string> {
  const key = `${userId}/${versionId}`;
  const p = resolveKey(key);
  await mkdir(path.dirname(p), { recursive: true, mode: 0o700 });
  await writeFile(p, data, { mode: 0o600 });
  return key;
}

export const loadFile = (key: string) => readFile(resolveKey(key));

export async function deleteFile(key: string | null | undefined) {
  if (!key) return;
  await rm(resolveKey(key), { force: true });
}

export async function deleteUserFiles(userId: string) {
  if (!UUID.test(userId)) return;
  await rm(path.join(root, userId), { recursive: true, force: true });
}

/** Lists every stored file as { userId, versionId } for the orphan sweeper. */
export async function listStored(): Promise<{ userId: string; versionId: string }[]> {
  const out: { userId: string; versionId: string }[] = [];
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
