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

    // ollama: local open models, nothing leaves the machine. openai: hosted. mock: offline fake for tests.
    LLM_PROVIDER: z.enum(['ollama', 'openai', 'mock']).default('ollama'),
    OLLAMA_BASE_URL: z.string().default('http://localhost:11434'),
    OPENAI_API_KEY: z.string().optional(),
    OPENAI_BASE_URL: z.string().optional(),
    CHAT_MODEL: z.string().optional(),
    EMBEDDING_MODEL: z.string().optional(),
    // Must match what the embedding model returns. Changing it on a database that already
    // holds documents is refused at startup (old vectors can't be compared with new ones).
    EMBEDDING_DIM: z.coerce.number().int().min(64).max(4096).optional(),

    MAX_UPLOAD_MB: z.coerce.number().default(25),
    MAX_PAGES: z.coerce.number().default(600),
    MAX_DOCS_PER_USER: z.coerce.number().default(100),
    MAX_STORAGE_MB_PER_USER: z.coerce.number().default(500),

    // Retrieval tuning
    RETRIEVAL_TOP_K: z.coerce.number().optional(),
    // Below this cosine similarity we refuse without calling the LLM. Scale depends on the embedding model.
    MIN_SIMILARITY: z.coerce.number().optional(),

    WORKER_CONCURRENCY: z.coerce.number().default(2),
    RUN_WORKER: z
      .string()
      .optional()
      .transform((v) => v !== 'false'),
    LOG_LEVEL: z.string().default('info'),
  })
  .superRefine((c, ctx) => {
    if (c.LLM_PROVIDER === 'openai' && !c.OPENAI_API_KEY) {
      ctx.addIssue({ code: 'custom', message: 'OPENAI_API_KEY is required when LLM_PROVIDER=openai (or use LLM_PROVIDER=ollama)' });
    }
  });

// Sensible defaults per provider. Any of them can be overridden by its env variable.
const DEFAULTS = {
  ollama: { chat: 'qwen2.5:7b', embed: 'nomic-embed-text', dim: 768, topK: 6, minSim: 0.35 },
  openai: { chat: 'gpt-4.1-mini', embed: 'text-embedding-3-small', dim: 1536, topK: 8, minSim: 0.25 },
  mock: { chat: 'mock', embed: 'mock', dim: 1536, topK: 8, minSim: 0.1 },
} as const;

function resolve(c: z.infer<typeof schema>) {
  const d = DEFAULTS[c.LLM_PROVIDER];
  return {
    ...c,
    CHAT_MODEL: c.CHAT_MODEL ?? d.chat,
    EMBEDDING_MODEL: c.EMBEDDING_MODEL ?? d.embed,
    EMBEDDING_DIM: c.EMBEDDING_DIM ?? d.dim,
    RETRIEVAL_TOP_K: c.RETRIEVAL_TOP_K ?? d.topK,
    MIN_SIMILARITY: c.MIN_SIMILARITY ?? d.minSim,
    // Ollama serves an OpenAI-compatible API under /v1 and ignores the key.
    LLM_BASE_URL: c.LLM_PROVIDER === 'ollama' ? `${c.OLLAMA_BASE_URL.replace(/\/+$/, '')}/v1` : c.OPENAI_BASE_URL,
    LLM_API_KEY: c.LLM_PROVIDER === 'ollama' ? 'ollama' : c.OPENAI_API_KEY,
  };
}

export type Config = ReturnType<typeof resolve>;

function load(): Config {
  // Treat empty variables (e.g. `CHAT_MODEL=` from docker compose) as unset.
  const env = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== ''));
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`).join('\n');
    // eslint-disable-next-line no-console
    console.error(`Invalid configuration:\n${msg}`);
    process.exit(1);
  }
  return resolve(parsed.data);
}

export const config = load();
