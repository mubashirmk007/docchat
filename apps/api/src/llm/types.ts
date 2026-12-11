export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

export type Purpose = 'answer' | 'rewrite' | 'summary';

export interface LLM {
  /** `query` for search questions, `document` for stored passages (some models embed them differently). */
  embed(texts: string[], kind: 'query' | 'document'): Promise<number[][]>;
  complete(messages: ChatMessage[], opts: { purpose: Purpose; maxTokens?: number; json?: boolean }): Promise<string>;
  stream(messages: ChatMessage[], opts: { purpose: Purpose; maxTokens?: number; signal?: AbortSignal }): AsyncIterable<string>;
}

/** Errors worth retrying (rate limits, timeouts, 5xx). */
export class TransientLLMError extends Error {}

/** Misconfiguration that retrying won't fix (wrong model, wrong dimensions). */
export class LLMConfigError extends Error {}
