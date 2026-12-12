import cookieParser from 'cookie-parser';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { config } from './config.js';
import { authRouter } from './auth/routes.js';
import { requireAuth } from './auth/session.js';
import { chatRouter } from './chat/routes.js';
import { pool } from './db/pool.js';
import { documentsRouter } from './documents/routes.js';
import { errorHandler, HttpError } from './lib/errors.js';
import { logger } from './lib/logger.js';

/** Rejects cross-site state-changing requests. Complements SameSite=Lax cookies. */
function originCheck(req: Request, _res: Response, next: NextFunction) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('origin');
  const allowed = config.APP_ORIGIN.split(',').map((o) => o.trim());
  if (origin && !allowed.includes(origin)) return next(new HttpError(403, 'BAD_ORIGIN', 'Request origin not allowed'));
  next();
}

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'same-origin' } }));
  app.use(pinoHttp({ logger, autoLogging: { ignore: (req) => req.url === '/health' }, serializers: { req: (r) => ({ method: r.method, url: r.url }) } }));
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());
  app.use(originCheck);

  app.get('/health', async (_req, res) => {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  });

  // Public, non-sensitive instance info for the UI.
  app.get('/meta', (_req, res) => {
    res.json({ provider: config.LLM_PROVIDER, notice: config.DEMO_NOTICE ?? null });
  });

  app.use('/auth', authRouter);
  app.use('/documents', requireAuth, documentsRouter);
  app.use('/conversations', requireAuth, chatRouter);
  app.use((_req, _res, next) => next(new HttpError(404, 'NOT_FOUND', 'Not found')));
  app.use(errorHandler);
  return app;
}
