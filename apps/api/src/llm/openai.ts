import OpenAI from 'openai';
import { config } from '../config.js';
import { type ChatMessage, type LLM, LLMConfigError, type Purpose, TransientLLMError } from './types.js';

/**
 * One client for OpenAI and anything that speaks its API, including Ollama (`/v1`).
 * Provider differences are handled here so the rest of the app doesn't care which runs.
 */

const isOllama = config.LLM_PROVIDER === 'ollama';

function wrap(e: unknown): unknown {
  const err = e as { status?: number; message?: string; cause?: { code?: string } };
  const msg = err?.message ?? 'LLM error';
  if (err?.status === 404 && isOllama) {
    return new LLMConfigError(`Ollama model not found. Pull it first: ollama pull ${/model "?([^" ]+)/.exec(msg)?.[1] ?? '<model>'} (${msg})`);
  }
  if (err?.status === undefined && isOllama) {
    return new TransientLLMError(`Cannot reach Ollama at ${config.OLLAMA_BASE_URL}. Is it running? (${msg})`);
  }
  const transient = err?.status === undefined || err.status === 408 || err.status === 409 || err.status === 429 || err.status >= 500;
  return transient ? new TransientLLMError(msg) : e;
}

// Reasoning models reject temperature; everything else gets 0 for repeatable answers.
const sampling = (model: string) => (/^(o\d|gpt-5)/.test(model) ? {} : { temperature: 0 });

/** Retrieval-tuned embedding models expect a task prefix; without it quality drops noticeably. */
function withPrefix(model: string, text: string, kind: 'query' | 'document') {
  const m = model.toLowerCase();
  if (m.includes('nomic-embed')) return `${kind === 'query' ? 'search_query' : 'search_document'}: ${text}`;
  if (m.includes('mxbai-embed') && kind === 'query') return `Represent this sentence for searching relevant passages: ${text}`;
  if ((m.includes('snowflake-arctic-embed') || m.includes('bge-')) && kind === 'query') return `Represent this sentence for searching relevant passages: ${text}`;
  return text;
}

/** Removes <think>…</think> blocks that some local reasoning models put in the answer text. */
export function createThinkFilter() {
  let inThink = false;
  let pending = '';
  const push = (chunk: string): string => {
    pending += chunk;
    let out = '';
    for (;;) {
      if (inThink) {
        const end = pending.indexOf('</think>');
        if (end === -1) { pending = pending.slice(-7); return out; }
        pending = pending.slice(end + 8);
        inThink = false;
        continue;
      }
      const start = pending.indexOf('<think>');
      if (start !== -1) {
        out += pending.slice(0, start);
        pending = pending.slice(start + 7);
        inThink = true;
        continue;
      }
      // Hold back a tail that could be the start of "<think>".
      const lt = pending.lastIndexOf('<');
      const hold = lt !== -1 && '<think>'.startsWith(pending.slice(lt)) ? lt : pending.length;
      out += pending.slice(0, hold);
      pending = pending.slice(hold);
      return out;
    }
  };
  const flush = () => {
    const rest = inThink ? '' : pending;
    pending = '';
    return rest;
  };
  return { push, flush };
}

export const stripThink = (s: string) => s.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/<think>[\s\S]*$/, '').trim();

export function createOpenAICompatible(): LLM {
  const client = new OpenAI({
    apiKey: config.LLM_API_KEY,
    baseURL: config.LLM_BASE_URL,
    maxRetries: 3,
    timeout: isOllama ? 600_000 : 120_000, // local models on CPU can be slow
  });
  const model = config.CHAT_MODEL;
  const embedModel = config.EMBEDDING_MODEL;
  // Ollama batches fine, but very large batches can time out on CPU.
  const batchSize = isOllama ? 32 : 96;
  const maxTokens = (n: number) => (isOllama ? { max_tokens: n } : { max_completion_tokens: n });

  return {
    async embed(texts, kind) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += batchSize) {
        let res;
        try {
          res = await client.embeddings.create({
            model: embedModel,
            encoding_format: 'float',
            input: texts.slice(i, i + batchSize).map((t) => withPrefix(embedModel, t, kind).slice(0, 24_000)),
            // Only OpenAI's v3 models can be asked for a size; others return their native size.
            ...(/^text-embedding-3/.test(embedModel) ? { dimensions: config.EMBEDDING_DIM } : {}),
          });
        } catch (e) {
          throw wrap(e);
        }
        for (const d of res.data.sort((a, b) => a.index - b.index)) {
          if (d.embedding.length !== config.EMBEDDING_DIM) {
            throw new LLMConfigError(
              `Embedding model "${embedModel}" returns ${d.embedding.length} dimensions but EMBEDDING_DIM is ${config.EMBEDDING_DIM}. Set EMBEDDING_DIM=${d.embedding.length}.`,
            );
          }
          out.push(d.embedding);
        }
      }
      return out;
    },

    async complete(messages: ChatMessage[], opts: { purpose: Purpose; maxTokens?: number; json?: boolean }) {
      try {
        const res = await client.chat.completions.create({
          model,
          messages,
          ...maxTokens(opts.maxTokens ?? 800),
          ...(opts.json ? { response_format: { type: 'json_object' as const } } : {}),
          ...sampling(model),
        });
        return stripThink(res.choices[0]?.message?.content ?? '');
      } catch (e) {
        throw wrap(e);
      }
    },

    async *stream(messages, opts) {
      let stream;
      try {
        stream = await client.chat.completions.create(
          { model, messages, stream: true, ...maxTokens(opts.maxTokens ?? 1200), ...sampling(model) },
          { signal: opts.signal },
        );
      } catch (e) {
        throw wrap(e);
      }
      const filter = createThinkFilter();
      for await (const part of stream) {
        const t = part.choices[0]?.delta?.content;
        if (t) {
          const clean = filter.push(t);
          if (clean) yield clean;
        }
      }
      const rest = filter.flush();
      if (rest) yield rest;
    },
  };
}

/** Startup check so a missing model is a clear log line, not a mysterious failed upload. */
export async function checkOllamaModels(log: { info: (m: string) => void; warn: (m: string) => void }) {
  if (!isOllama) return;
  const base = config.OLLAMA_BASE_URL.replace(/\/+$/, '');
  try {
    const res = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(5000) });
    const { models } = (await res.json()) as { models: { name: string }[] };
    const have = new Set(models.flatMap((m) => [m.name, m.name.replace(/:latest$/, '')]));
    for (const m of [config.CHAT_MODEL, config.EMBEDDING_MODEL]) {
      if (have.has(m) || have.has(`${m}:latest`)) log.info(`ollama model ready: ${m}`);
      else log.warn(`ollama model "${m}" is not pulled. Run: ollama pull ${m}`);
    }
  } catch {
    log.warn(`cannot reach Ollama at ${base}. Start it with "ollama serve" (see README).`);
  }
}
