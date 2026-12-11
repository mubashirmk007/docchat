import { config } from '../config.js';
import { createMock } from './mock.js';
import { createOpenAI } from './openai.js';
import type { LLM } from './types.js';

let instance: LLM | null = null;
export function llm(): LLM {
  instance ??= config.LLM_PROVIDER === 'mock' ? createMock() : createOpenAI();
  return instance;
}
export * from './types.js';
