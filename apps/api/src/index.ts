import { config } from './config.js';
import { createApp } from './app.js';
import { migrate } from './db/migrate.js';
import { pool } from './db/pool.js';
import { startWorker } from './ingest/worker.js';
import { logger } from './lib/logger.js';
import { checkOllamaModels } from './llm/openai.js';

async function main() {
  await migrate((m) => logger.info(m));
  await checkOllamaModels({ info: (m) => logger.info(m), warn: (m) => logger.warn(m) });
  const server = createApp().listen(config.PORT, () => logger.info(`api listening on :${config.PORT} (llm: ${config.LLM_PROVIDER}, chat: ${config.CHAT_MODEL}, embeddings: ${config.EMBEDDING_MODEL} @ ${config.EMBEDDING_DIM}d)`));
  server.requestTimeout = 0; // answers stream for a while
  const stopWorker = config.RUN_WORKER ? startWorker() : async () => {};

  const shutdown = async (sig: string) => {
    logger.info(`${sig} received, shutting down`);
    server.close();
    await stopWorker();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((e) => {
  logger.fatal({ err: e }, 'failed to start');
  process.exit(1);
});
