import OpenAI from 'openai';
import { config } from '../config.js';
import { type ChatMessage, type LLM, LLMConfigError, type Purpose, TransientLLMError } from './types.js';

/**
 * One client for OpenAI and anything that speaks its API, including Ollama (`/v1`).
 * Provider differences are handled here so the rest of the app doesn't care which runs.
 */

const isOllama = config.LLM_PROVIDER === 'ollama';
const isGemini = config.LLM_PROVIDER === 'gemini';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function wrap(e: unknown): unknown {
  const err = e as { status?: number; message?: string; cause?: { code?: string } };
  const msg = err?.message ?? 'LLM error';
  if (err?.status === 404 && isOllama) {
    return new LLMConfigError(`Ollama model not found. Pull it first: ollama pull ${/model "?([^" ]+)/.exec(msg)?.[1] ?? '<model>'} (${msg})`);
  }
  if (err?.status === 401 || err?.status === 403 || (isGemini && err?.status === 400 && /api key/i.test(msg))) {
    return new LLMConfigError(`The AI provider rejected the API key. Check ${isGemini ? 'GEMINI_API_KEY' : 'OPENAI_API_KEY'}. (${msg})`);
  }
  if (err?.status === undefined && isOllama) {
    return new TransientLLMError(`Cannot reach Ollama at ${config.OLLAMA_BASE_URL}. Is it running? (${msg})`);
  }
  const transient = err?.status === undefined || err.status === 408 || err.status === 409 || err.status === 429 || err.status >= 500;
  return transient ? new TransientLLMError(msg) : e;
}

// Reasoning models reject temperature; everything else gets 0 for repeatable answers.
// Gemini 3 models always reason; keep it light so answers start quickly.
const sampling = (model: string) => ({
  ...(/^(o\d|gpt-5)/.test(model) ? {} : { temperature: 0 }),
  ...(isGemini ? { reasoning_effort: 'low' as const } : {}),
});

/** Models trained so that a prefix of the vector is itself a valid embedding (Matryoshka). */
const isMatryoshka = (model: string) => /^(text-embedding-3|gemini-embedding)/.test(model);

/** Truncate to the configured size and re-normalise, as the model providers document. */
function fitDims(v: number[], model: string): number[] {
  if (v.length === config.EMBEDDING_DIM) return v;
  if (v.length > config.EMBEDDING_DIM && isMatryoshka(model)) {
    const cut = v.slice(0, config.EMBEDDING_DIM);
    const n = Math.hypot(...cut) || 1;
    return cut.map((x) => x / n);
  }
  throw new LLMConfigError(
    `Embedding model "${model}" returns ${v.length} dimensions but EMBEDDING_DIM is ${config.EMBEDDING_DIM}. Set EMBEDDING_DIM=${v.length}.`,
  );
}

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
  let embedExtras = true;
  let chatExtras = true;
  const extras = () => (chatExtras ? sampling(model) : {});
  /** Retries once without optional sampling params if the endpoint rejects them. */
  async function withFallback<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (e) {
      if ((e as { status?: number })?.status === 400 && chatExtras && !/api key/i.test((e as Error).message)) {
        chatExtras = false;
        return call();
      }
      throw e;
    }
  }
  // Ollama: large batches can time out on CPU. Gemini free tier: small batches stay under per-minute token limits.
  const batchSize = isOllama ? 32 : isGemini ? 16 : 96;
  // Gemini counts reasoning tokens against the output limit, so give it headroom.
  const maxTokens = (n: number) => (isOllama ? { max_tokens: n } : isGemini ? { max_tokens: n * 4 } : { max_completion_tokens: n });

  return {
    async embed(texts, kind) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += batchSize) {
        const input = texts.slice(i, i + batchSize).map((t) => withPrefix(embedModel, t, kind).slice(0, 24_000));
        let res: Awaited<ReturnType<typeof client.embeddings.create>>;
        // Free tiers have tight per-minute limits. Waiting out a 429 here keeps a long
        // document's ingestion going instead of failing the whole job.
        for (let attempt = 0; ; attempt++) {
          try {
            res = await client.embeddings.create({
              model: embedModel,
              input,
              ...(embedExtras ? { encoding_format: 'float' as const, ...(isMatryoshka(embedModel) ? { dimensions: config.EMBEDDING_DIM } : {}) } : {}),
            });
            break;
          } catch (e) {
            // Compatible APIs may reject optional parameters. Drop them once and retry;
            // fitDims() still enforces the right vector size.
            if ((e as { status?: number })?.status === 400 && embedExtras) {
              embedExtras = false;
              continue;
            }
            if ((e as { status?: number })?.status === 429 && attempt < 10) {
              await sleep(Math.min(60_000, 10_000 * (attempt + 1)));
              continue;
            }
            throw wrap(e);
          }
        }
        for (const d of res.data.sort((a, b) => a.index - b.index)) out.push(fitDims(d.embedding, embedModel));
      }
      return out;
    },

    async complete(messages: ChatMessage[], opts: { purpose: Purpose; maxTokens?: number; json?: boolean }) {
      try {
        const res = await withFallback(() => client.chat.completions.create({
          model,
          messages,
          ...maxTokens(opts.maxTokens ?? 800),
          ...(opts.json && chatExtras ? { response_format: { type: 'json_object' as const } } : {}),
          ...extras(),
        }));
        return stripThink(res.choices[0]?.message?.content ?? '');
      } catch (e) {
        throw wrap(e);
      }
    },

    async *stream(messages, opts) {
      let stream;
      try {
        stream = await withFallback(() => client.chat.completions.create(
          { model, messages, stream: true, ...maxTokens(opts.maxTokens ?? 1200), ...extras() },
          { signal: opts.signal },
        ));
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
