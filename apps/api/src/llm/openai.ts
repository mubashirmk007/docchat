import OpenAI from 'openai';
import { config, EMBEDDING_DIM } from '../config.js';
import { type ChatMessage, type LLM, type Purpose, TransientLLMError } from './types.js';

const isTransient = (e: unknown) => {
  const status = (e as { status?: number })?.status;
  return status === undefined || status === 408 || status === 409 || status === 429 || status >= 500;
};

const wrap = (e: unknown) => (isTransient(e) ? new TransientLLMError((e as Error)?.message ?? 'LLM error') : e);

// Reasoning models reject temperature; keep answers deterministic where we can.
const samplingFor = (model: string) => (/^(o\d|gpt-5)/.test(model) ? {} : { temperature: 0 });

export function createOpenAI(): LLM {
  const client = new OpenAI({ apiKey: config.OPENAI_API_KEY, baseURL: config.OPENAI_BASE_URL, maxRetries: 3, timeout: 120_000 });
  const model = config.CHAT_MODEL;

  return {
    async embed(texts) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += 96) {
        try {
          const res = await client.embeddings.create({
            model: config.EMBEDDING_MODEL,
            input: texts.slice(i, i + 96).map((t) => t.slice(0, 24_000)),
            dimensions: EMBEDDING_DIM,
          });
          for (const d of res.data.sort((a, b) => a.index - b.index)) out.push(d.embedding);
        } catch (e) {
          throw wrap(e);
        }
      }
      return out;
    },

    async complete(messages: ChatMessage[], opts: { purpose: Purpose; maxTokens?: number; json?: boolean }) {
      try {
        const res = await client.chat.completions.create({
          model,
          messages,
          max_completion_tokens: opts.maxTokens ?? 800,
          ...(opts.json ? { response_format: { type: 'json_object' as const } } : {}),
          ...samplingFor(model),
        });
        return res.choices[0]?.message?.content ?? '';
      } catch (e) {
        throw wrap(e);
      }
    },

    async *stream(messages, opts) {
      let stream;
      try {
        stream = await client.chat.completions.create(
          { model, messages, stream: true, max_completion_tokens: opts.maxTokens ?? 1200, ...samplingFor(model) },
          { signal: opts.signal },
        );
      } catch (e) {
        throw wrap(e);
      }
      for await (const part of stream) {
        const t = part.choices[0]?.delta?.content;
        if (t) yield t;
      }
    },
  };
}
