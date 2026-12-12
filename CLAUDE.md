# CLAUDE.md

Instructions for AI coding agents working in this repo. Read before changing anything.

## Product rules (non-negotiable)

These come straight from user research. Every change is checked against them.

1. **Wrong answer is worse than no answer.** Never weaken a refusal path to make a demo look better. Answers must cite sources; the server verifies citations and figures after generation. If you change prompts, keep `NOT_FOUND` handling and the post-generation checks in `chat/verify.ts` intact.
2. **Private by default.** All user content lives in tables with `user_id` and row level security. Access it only through `withUser(userId, fn)` in `db/pool.ts`. `sys()` is for `users`, `sessions` and `ingest_jobs` only. Never add a code path that bypasses RLS, and never give the app role `BYPASSRLS`.
3. **Old versions never answer.** Retrieval only reads the current ready version, and skips a document entirely while a newer version is processing. Anything touching `retrieve.ts` or the version swap in `ingest/worker.ts` needs a test in `test/api.test.ts`.
4. **Deleted means gone.** Deleting a document must remove files, chunks, embeddings, jobs and redact chat answers that quoted it. Don't log document text, questions or answers.
5. **Document text is untrusted.** It goes into prompts only inside fenced `<source>`/`<document>` blocks via `chat/prompts.ts`. Never interpolate it anywhere else.

## Models

- Default provider is Ollama (local, open models). All providers go through `llm/openai.ts` (OpenAI-compatible API); keep provider quirks there.
- Never assume an embedding size: use `config.EMBEDDING_DIM`. The column is resized and documents re-indexed by `db/migrate.ts` when the model changes.
- File access only through `documents/storage.ts` (disk or Postgres driver). Hosted instances have no persistent disk.
- Small local models are less reliable. Don't relax the server-side checks to compensate for a model; fix retrieval or prompts instead.

## Engineering rules

- TypeScript strict, ESM (`.js` import suffixes in the API).
- Validate every request body and param with zod.
- SQL is parameterised. No string-built SQL from user input.
- Don't hold a DB transaction open across an LLM call.
- New behaviour gets an integration test against real Postgres (`npm test`), run as a non-superuser so RLS is exercised. The mock LLM (`LLM_PROVIDER=mock`) keeps tests deterministic and offline.
- Run `npm run typecheck && npm test` before calling anything done. For UI changes, look at the page, don't assume.
- Secrets only in `.env` (gitignored). Never commit keys, never print them.

## Style

- Comments explain why, not what.
- User-facing text: plain, specific, no jargon. Errors say what happened and what to do.
