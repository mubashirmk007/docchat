import pino from 'pino';
import { config } from '../config.js';

// Never log document text, questions or answers: logs are not covered by user deletion.
export const logger = pino({
  level: config.NODE_ENV === 'test' ? 'silent' : config.LOG_LEVEL,
  redact: ['req.headers.cookie', 'req.headers.authorization', 'res.headers["set-cookie"]'],
});
