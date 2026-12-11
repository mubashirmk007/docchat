import { readFileSync } from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { migrate } from '../src/db/migrate.js';
import { pool } from '../src/db/pool.js';

export const app = createApp();
export const fixture = (name: string) => readFileSync(path.join(import.meta.dirname, 'fixtures', name));

export async function resetDb() {
  await migrate(() => {});
  await pool.query('TRUNCATE users CASCADE');
}

let n = 0;
export async function newUser() {
  const agent = request.agent(app);
  const email = `user${Date.now()}${n++}@example.com`;
  const res = await agent.post('/auth/signup').send({ email, password: 'correct horse battery' });
  if (res.status !== 201) throw new Error(`signup failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { agent, id: res.body.user.id as string, email };
}

/** Parses an SSE response body into its events. */
export function sse(text: string) {
  return text.split('\n\n').filter((b) => b.startsWith('event:')).map((b) => {
    const [e, d] = b.split('\n');
    return { event: e.slice(7), data: JSON.parse(d.slice(6)) };
  });
}

export async function ask(agent: ReturnType<typeof request.agent>, conversationId: string, content: string, documentIds?: string[]) {
  const res = await agent.post(`/conversations/${conversationId}/messages`).send({ content, documentIds }).buffer(true).parse((r, cb) => {
    let d = '';
    r.on('data', (c: Buffer) => (d += c.toString()));
    r.on('end', () => cb(null, d));
  });
  const events = sse(res.body as string);
  const done = events.find((e) => e.event === 'done');
  if (!done) throw new Error(`no done event: ${res.body}`);
  return done.data.message;
}
