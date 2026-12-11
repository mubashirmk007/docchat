import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'postgres://docchat:docchat@localhost:5432/docchat_test';
process.env.LLM_PROVIDER = 'mock';
process.env.STORAGE_DIR = mkdtempSync(path.join(tmpdir(), 'docchat-test-'));
process.env.MIN_SIMILARITY = '0.1';
process.env.RUN_WORKER = 'false';
