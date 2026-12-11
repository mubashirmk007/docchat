import { existsSync } from 'node:fs';
import { z } from 'zod';

// Local dev convenience: read apps/api/.env if present. Real environment variables win.
if (process.env.NODE_ENV !== 'test' && existsSync('.env')) process.loadEnvFile('.env');

const bool = z
  .string()
  .optional()
  .transform((v) => v === 'true' || v === '1');

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().default(4000),
    DATABASE_URL: z.string().min(1),
    STORAGE_DIR: z.string().default('./data/uploads'),
    // Public origin of the web app. Used for the CSRF origin check.
    APP_ORIGIN: z.string().default('http://localhost:3000'),
    COOKIE_SECURE: bool,
    SESSION_TTL_DAYS: z.coerce.number().default(14),

    LLM_PROVIDER: z.enum(['openai', 'mock']).default('openai'),
    OPENAI_API_KEY: z.string().optional(),
    OPENAI_BASE_URL: z.string().optional(),
    CHAT_MODEL: z.string().default('gpt-4.1-mini'),
    EMBEDDING_MODEL: z.string().default('text-embedding-3-small'),

    MAX_UPLOAD_MB: z.coerce.number().default(25),
    MAX_PAGES: z.coerce.number().default(600),
    MAX_DOCS_PER_USER: z.coerce.number().default(100),
    MAX_STORAGE_MB_PER_USER: z.coerce.number().default(500),

    // Retrieval tuning
    RETRIEVAL_TOP_K: z.coerce.number().default(8),
    // Below this cosine similarity, and with no keyword hit, we refuse without calling the LLM.
    MIN_SIMILARITY: z.coerce.number().default(0.25),

    WORKER_CONCURRENCY: z.coerce.number().default(2),
    RUN_WORKER: z
      .string()
      .optional()
      .transform((v) => v !== 'false'),
    LOG_LEVEL: z.string().default('info'),
  })
  .superRefine((c, ctx) => {
    if (c.LLM_PROVIDER === 'openai' && !c.OPENAI_API_KEY) {
      ctx.addIssue({ code: 'custom', message: 'OPENAI_API_KEY is required when LLM_PROVIDER=openai (or set LLM_PROVIDER=mock for offline dev)' });
    }
  });

export type Config = z.infer<typeof schema>;

function load(): Config {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`).join('\n');
    // eslint-disable-next-line no-console
    console.error(`Invalid configuration:\n${msg}`);
    process.exit(1);
  }
  return parsed.data;
}

export const config = load();

export const EMBEDDING_DIM = 1536;
