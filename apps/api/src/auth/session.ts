import { createHash, randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { config } from '../config.js';
import { sys } from '../db/pool.js';
import { HttpError } from '../lib/errors.js';

export const COOKIE = 'dc_session';

const hash = (t: string) => createHash('sha256').update(t).digest('hex');

export async function createSession(res: Response, userId: string) {
  const token = randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + config.SESSION_TTL_DAYS * 86400_000);
  await sys('INSERT INTO sessions (id, user_id, expires_at) VALUES ($1, $2, $3)', [hash(token), userId, expires]);
  res.cookie(COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.COOKIE_SECURE,
    expires,
    path: '/',
  });
}

export async function destroySession(req: Request, res: Response) {
  const token = req.cookies?.[COOKIE];
  if (token) await sys('DELETE FROM sessions WHERE id = $1', [hash(token)]);
  res.clearCookie(COOKIE, { path: '/' });
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: { id: string; email: string };
    }
  }
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const token = req.cookies?.[COOKIE];
  if (!token || typeof token !== 'string') return next(new HttpError(401, 'UNAUTHENTICATED', 'Please sign in'));
  const { rows } = await sys<{ id: string; email: string }>(
    `SELECT u.id, u.email FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = $1 AND s.expires_at > now()`,
    [hash(token)],
  );
  if (!rows[0]) return next(new HttpError(401, 'UNAUTHENTICATED', 'Your session has expired. Please sign in again'));
  req.user = rows[0];
  next();
}

export const userId = (req: Request) => {
  if (!req.user) throw new HttpError(401, 'UNAUTHENTICATED', 'Please sign in');
  return req.user.id;
};
