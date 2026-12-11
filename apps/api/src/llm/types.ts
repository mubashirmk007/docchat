export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

export type Purpose = 'answer' | 'rewrite' | 'summary';

export interface LLM {
  embed(texts: string[]): Promise<number[][]>;
  complete(messages: ChatMessage[], opts: { purpose: Purpose; maxTokens?: number; json?: boolean }): Promise<string>;
  stream(messages: ChatMessage[], opts: { purpose: Purpose; maxTokens?: number; signal?: AbortSignal }): AsyncIterable<string>;
}

/** Errors worth retrying (rate limits, timeouts, 5xx). */
export class TransientLLMError extends Error {}
