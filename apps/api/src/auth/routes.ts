import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { sys } from '../db/pool.js';
import { HttpError } from '../lib/errors.js';
import { deleteUserFiles } from '../documents/storage.js';
import { DUMMY_HASH, hashPassword, verifyPassword } from './password.js';
import { createSession, destroySession, requireAuth, userId } from './session.js';
import { config } from '../config.js';

const credentials = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(8, 'Password must be at least 8 characters').max(200),
});

const authLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: config.NODE_ENV === 'test' ? 1000 : 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: { code: 'RATE_LIMITED', message: 'Too many attempts. Try again in a few minutes' } },
});

export const authRouter = Router();

authRouter.post('/signup', authLimiter, async (req, res) => {
  const { email, password } = credentials.parse(req.body);
  const passwordHash = await hashPassword(password);
  const { rows } = await sys<{ id: string }>(
    `INSERT INTO users (email, password_hash) VALUES ($1, $2)
     ON CONFLICT (lower(email)) DO NOTHING RETURNING id`,
    [email, passwordHash],
  );
  if (!rows[0]) throw new HttpError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
  await createSession(res, rows[0].id);
  res.status(201).json({ user: { id: rows[0].id, email } });
});

authRouter.post('/login', authLimiter, async (req, res) => {
  const { email, password } = z.object({ email: z.string().trim().toLowerCase(), password: z.string().max(200) }).parse(req.body);
  const { rows } = await sys<{ id: string; password_hash: string }>('SELECT id, password_hash FROM users WHERE lower(email) = $1', [email]);
  const ok = await verifyPassword(password, rows[0]?.password_hash ?? DUMMY_HASH);
  if (!rows[0] || !ok) throw new HttpError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
  await createSession(res, rows[0].id);
  res.json({ user: { id: rows[0].id, email } });
});

authRouter.post('/logout', async (req, res) => {
  await destroySession(req, res);
  res.status(204).end();
});

authRouter.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

/** Delete the account and everything in it: rows cascade, files are removed from disk. */
authRouter.delete('/me', requireAuth, async (req, res) => {
  const { password } = z.object({ password: z.string() }).parse(req.body ?? {});
  const id = userId(req);
  const { rows } = await sys<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [id]);
  if (!rows[0] || !(await verifyPassword(password, rows[0].password_hash))) {
    throw new HttpError(401, 'INVALID_CREDENTIALS', 'Password is incorrect');
  }
  await sys('DELETE FROM users WHERE id = $1', [id]);
  await deleteUserFiles(id);
  await destroySession(req, res);
  res.status(204).end();
});
