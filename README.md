# DocChat

Sign up, upload your documents, ask questions in plain language. Every answer cites the exact passage it came from, and when the documents don't contain the answer, the app says so instead of guessing.

Stack: Next.js 16 + Tailwind 4 (web), Express 5 + TypeScript (API), Postgres 16 + pgvector (data, vectors, full-text search, queue). Open models through [Ollama](https://ollama.com) by default (`qwen2.5:7b` for answers, `nomic-embed-text` for search), so documents never leave the machine. OpenAI is a config switch away.

**Demo video (2 min, plays in the browser):** https://cdn.jsdelivr.net/gh/mubashirmk007/docchat@5741beb/docs/demo.mp4

**Live demo:** https://docchat-6i8k.onrender.com (free tier: the first visit after 15 idle minutes takes about a minute to wake up). Sign up with any email; accounts are isolated from each other.

## Run it

```bash
cp .env.example .env
docker compose up --build     # then open http://localhost:3000
```

That starts Postgres, Ollama, the API and the web app. **The first start downloads the models (about 5 GB) and takes a while**; later starts are instant. No API key, no account anywhere.

Only the web container is published. The API, database and Ollama are reachable only inside the compose network.

**Faster on a Mac:** Docker can't use the Apple GPU, so models in Docker run on CPU. Install Ollama natively instead, then in `.env` set `COMPOSE_PROFILES=` (empty) and `OLLAMA_BASE_URL=http://host.docker.internal:11434`:

```bash
ollama pull qwen2.5:7b && ollama pull nomic-embed-text
OLLAMA_CONTEXT_LENGTH=8192 ollama serve      # or set it in the Ollama app's settings
```

**Other options**, all in `.env`: `LLM_PROVIDER=openai` with `OPENAI_API_KEY`, or `LLM_PROVIDER=mock` for deterministic fake answers with no model at all (enough to try uploads, versions, deletion and the UI). Any other Ollama models work too; set `CHAT_MODEL`, `EMBEDDING_MODEL` and `EMBEDDING_DIM`. Switching the embedding model re-indexes every document automatically in the background.

### Local development (app runs on your machine)

Needs Node 20+, Docker, and Ollama installed natively (models pulled as above).

```bash
docker compose -f docker-compose.dev.yml up -d   # Postgres + pgvector on 127.0.0.1:5432
npm install
cp apps/api/.env.example apps/api/.env
npm run dev                                      # api :4000, web :3000
```

The API logs at startup whether Ollama is reachable and the models are pulled.

Tests run against a real Postgres as a non-superuser role, because row level security is part of what they prove:

```bash
createdb docchat_test -O docchat && psql -d docchat_test -c 'create extension vector; create extension pgcrypto'
DATABASE_URL=postgres://docchat:docchat@localhost:5432/docchat_test npm test
```

## Deploy (Render, free)

The repo includes a Render Blueprint (`render.yaml`) and a single-container `Dockerfile` (API and web in one service).

1. Get a free Gemini API key at https://aistudio.google.com/apikey (Google account, no card).
2. Push this repo to GitHub.
3. On https://render.com: **New > Blueprint**, pick the repo, paste the Gemini key when asked, **Apply**.
4. Wait for the first build (a few minutes). Open the `docchat` service URL.

What the hosted setup changes, and why:

- **Models:** Gemini free tier (`gemini-3.5-flash-lite`, `gemini-embedding-001` at 768 dimensions) because free hosts can't run Ollama. A banner tells users the demo uses Gemini's free tier, which may use submitted text to improve Google's products, so they shouldn't upload confidential files.
- **Files in Postgres** (`STORAGE_DRIVER=postgres`): free instances lose their filesystem on every restart. Files live in a `files` table under the same row level security, and cascade with their document.
- **Limits:** 10 MB uploads (512 MB of memory), one ingestion at a time, and waiting out Gemini's per-minute limits instead of failing long documents.
- **Free tier caveats:** the service sleeps after 15 idle minutes, and the free database expires 30 days after creation. Upgrading either is a plan change in the dashboard, no code change.
- Cookies are `Secure` and the CSRF origin is the Render URL automatically (`RENDER_EXTERNAL_URL`). The database accepts connections only from Render services.

## How it works

```
Browser ──► Next.js (/api/* proxied) ──► Express API ──► Postgres (pgvector, tsvector, RLS)
                                             │  ▲
                                   upload    ▼  │  worker loop (same process, SKIP LOCKED queue)
                                       /data/uploads ──► parse ► chunk ► embed ► summarise
```

**Ingestion.** Uploads are checked by magic bytes (not extension), stored on a volume, and queued. A worker claims jobs with `FOR UPDATE SKIP LOCKED`, retries transient failures with backoff, and recovers jobs left locked by a crash.

- **PDFs with tables.** pdf.js gives positioned text fragments, not lines. The parser rebuilds lines from y-positions and detects column breaks from horizontal gaps plus column alignment across neighbouring rows, so a table row becomes `Pro | 25 | 1 TB | $149` with cells in order. Two-column page layouts are detected and read column by column instead of being merged into fake tables.
- **Word, Markdown, CSV, text.** Word tables become the same `|` rows; headings become section labels used in citations.
- **Chunking** never splits a line, so a table row is never cut in half, and when a chunk boundary lands inside a table the header row is repeated at the top of the next chunk. Without that, "row 214 of a price list" is a row of numbers with no meaning.
- **Per document**, an AI summary and suggested questions ("what's in this file I didn't write?"), plus warnings: pages with no extractable text (scanned), and text that reads like instructions to an AI.

**Retrieval.** Hybrid: pgvector cosine similarity (paraphrases) plus Postgres full-text search (exact codes, names, figures), fused with reciprocal rank fusion. Follow-up questions are rewritten into standalone queries first. Users can limit a question to chosen documents.

**Answering.** The model gets numbered `<source>` blocks and strict rules: use only the sources, cite every factual sentence, copy figures exactly, say when sources conflict, reply `NOT_FOUND` if the answer isn't there, and treat source text as untrusted. Then the server checks the output instead of trusting it:

1. If retrieval is weak (best similarity below `MIN_SIMILARITY`), the model is never called. Nothing to improvise from.
2. `NOT_FOUND` is caught at the start of the stream, before any text reaches the user.
3. Citation markers pointing at sources the model wasn't given are dropped.
4. Every number in the answer is checked against the text of the sources it cites. Figures that aren't there produce a visible warning.
5. An answer with no valid citation is marked unverified.

In the UI each citation opens the exact passage, with the lines that support the claim highlighted, and a link to the original file at that page.

## Decisions and trade-offs

**"A wrong answer is worse than no answer."** Refusal is the default path, not an afterthought: a retrieval threshold before the model, a sentinel the model must use, and deterministic checks after it. The cost is some false "not found" answers on vaguely worded questions. I chose that side of the trade deliberately; the not-found message tells the user what to try.

**"Nobody else should ever see my documents."** Every content table carries `user_id` and is protected by Postgres row level security (`FORCE`d, so it applies to the table owner too). The app connects as a role with no superuser and no `BYPASSRLS`, and each request runs in a transaction with `app.user_id` set. A forgotten `WHERE` clause returns nothing rather than someone else's data. The ingestion queue holds only ids, so the worker never needs to bypass RLS. Tests assert that another user's rows are invisible even to unfiltered queries, and that cross-user writes are rejected.

**"I can't have answers from the old version."** Same filename prompts "replace with new version / keep both" (identical files are rejected). While the new version is processing, the whole document is excluded from search and the user is told so, rather than answering from the version they just replaced. When the new version is ready, the old version's chunks and file are deleted in the same transaction that swaps it in; only a history line remains. If the new version fails to process, the old one stays in use and the failure is shown.

**"When I delete something, I expect it to be gone."** Deleting a document removes its versions, chunks, embeddings, file and queued job, and redacts every chat answer that quoted it, including the stored quotes. Account deletion removes everything. Failed uploads don't keep their file. A startup sweeper removes any file whose row is gone (e.g. a crash between commit and unlink). Logs never contain document text, questions or answers, since logs aren't covered by deletion.

**"Half my documents were written by other people."** Document text is treated as untrusted input: fenced in the prompt so it can't close our tags, with explicit instructions not to follow it, and documents containing AI-directed instructions are flagged in the UI. The summary and suggested questions help the user see what's in a file before trusting answers from it.

**Postgres for everything.** Vectors, full-text, queue and data in one database means one transaction can swap a version or delete a document atomically. At per-user scale (thousands of chunks) exact vector search inside the user's rows is fast; an HNSW index is there for growth.

**Open local models by default.** "My documents are private" is answered all the way down: with Ollama, document text, questions and answers never leave the machine, and there's no per-question cost. The trade is answer quality: a 7B model follows the citation and refusal rules less reliably than a large hosted model. The server-side checks (refusal before the model, citation and figure verification) matter more with a small model, which is why they're in code and not only in the prompt. Retrieval-tuned embedding models get their task prefixes (`search_query:` / `search_document:` for nomic), and `<think>` blocks from reasoning models are stripped from the stream before anything reaches the user. Provider choice is one env variable; the rest of the app doesn't know which runs.

**Embedding model changes re-index, not break.** Vectors from different models can't be compared. The vector column is sized from config at startup, and if the model changes with documents already stored, every document is re-embedded from its file in the background and left out of answers until it's done.

**In-process worker.** Simpler to run (one container). The queue lives in Postgres and the API can already run with `RUN_WORKER=false`, so splitting the worker into its own process is a small entrypoint change, not a redesign.

**Sessions, not JWTs.** Opaque random token in an httpOnly SameSite=Lax cookie, stored hashed. Revocable on logout and account deletion. Plus an Origin check on state-changing requests and rate limits on auth and questions.

## What I chose not to build, and why

- **OCR for scanned PDFs.** Real OCR (and OCR of tables) is a project of its own, and bad OCR produces confidently wrong numbers, which is the failure users fear most. Scanned files fail with a clear message, and partly scanned ones list the unreadable pages.
- **Answering across many documents at once** ("compare all 40 contracts"). Top-k retrieval can't promise completeness, so the app would silently miss documents. This needs a map-reduce style feature with explicit coverage, not a chat box.
- **Email verification, password reset, SSO.** Needed before a public launch; not needed to evaluate the product. Account and session design leave room for them.
- **Sharing and teams.** Contradicts the v1 promise that nobody else sees your documents. RLS policies would extend to it cleanly.
- **Reranker model.** Hybrid search plus the guard rails gave good precision on my tests; a reranker is the next step if evaluation shows misses.
- **Object storage / encryption at rest per user.** A volume is fine for one node; S3 with server-side encryption is the move for production hosting.
- **Viewing old versions.** Keeping them would contradict "answers never come from the old one" and "deleted means gone". History shows they existed, nothing more.

## Biggest risks

1. **Plausible but wrong answers still happen.** The checks catch wrong figures and invented citations, not a correct quote applied to the wrong question (e.g. citing the 2023 rate for a 2024 question). Mitigation in place: every claim is one click from its evidence. Next: an evaluation set from real user documents, tracked on every change.
2. **Table extraction is heuristic.** Merged cells, rotated tables and tables split across pages can come out garbled, and garbled tables produce wrong numbers. The figure check helps; a layout model is the real fix.
3. **Small local models answer less carefully.** With the default 7B model, expect more missed citations (flagged as unverified) and occasional answers that should have been refusals. Bigger models (`qwen2.5:14b`, `llama3.1:70b`) or `LLM_PROVIDER=openai` trade privacy or hardware for quality. `MIN_SIMILARITY` defaults are a starting point per embedding model and need tuning on real documents. If you switch to a hosted provider, document text goes to a third party; the hosted demo says so in a banner.
4. **Prompt injection is mitigated, not solved.** A crafted document can still try to steer answers within its own content. It can't reach other users' data (RLS) and the user is warned, but no prompt is a guarantee.
5. **Retrieval misses.** If the right passage isn't in the top results, the honest outcome is "not found" even though the answer exists. Users may read that as "the document doesn't say".
6. **Capacity.** A local model handles one answer at a time per GPU; many simultaneous users queue up and answers slow down. Rate limits and quotas exist. A hosted deployment needs a GPU server or a hosted model, and per-user spend caps with OpenAI.

## Configuration

| Variable | Default | |
|---|---|---|
| `LLM_PROVIDER` | `ollama` | `ollama`, `gemini`, `openai` or `mock` |
| `OLLAMA_BASE_URL` | `http://localhost:11434` | Compose sets `http://ollama:11434` |
| `CHAT_MODEL` | `qwen2.5:7b` / `gemini-3.5-flash-lite` / `gpt-4.1-mini` | Per provider |
| `EMBEDDING_MODEL` | `nomic-embed-text` / `gemini-embedding-001` / `text-embedding-3-small` | Per provider. Changing it re-indexes |
| `EMBEDDING_DIM` | `768` / `768` / `1536` | Matryoshka models (Gemini, OpenAI v3) are truncated to this size; others must match |
| `OPENAI_API_KEY`, `OPENAI_BASE_URL` | | For `LLM_PROVIDER=openai` |
| `GEMINI_API_KEY` | | For `LLM_PROVIDER=gemini` |
| `STORAGE_DRIVER` | `disk` | `postgres` for hosts without a persistent disk |
| `DEMO_NOTICE` | | Banner text shown to all users |
| `MIN_SIMILARITY` | `0.35` / `0.25` | Below this, refuse without calling the model |
| `RETRIEVAL_TOP_K` | `6` / `8` | Passages given to the model |
| `MAX_UPLOAD_MB` / `MAX_PAGES` | `25` / `600` | Per file |
| `MAX_DOCS_PER_USER` / `MAX_STORAGE_MB_PER_USER` | `100` / `500` | Quotas |
| `APP_ORIGIN`, `COOKIE_SECURE` | `http://localhost:3000`, `false` | Set both for HTTPS deployments |

## Repo layout

```
apps/api/src/
  auth/        signup, login, sessions, account deletion
  documents/   upload, versions, delete (with redaction), file storage
  ingest/      PDF/Word/text/CSV parsing, chunking, worker queue
  chat/        retrieval, prompts, answer verification, SSE endpoint
  db/          pool with per-user RLS transactions, SQL migrations
apps/api/test/ integration tests (isolation, versions, deletion) and unit tests
apps/web/      Next.js app
docker/        Postgres init (creates the non-superuser app role)
```

## AI setup

See [`CLAUDE.md`](CLAUDE.md) for the rules the AI worked under and [`docs/AI_NOTES.md`](docs/AI_NOTES.md) for where it was wrong and how that was caught.
