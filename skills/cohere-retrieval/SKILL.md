---
name: cohere-retrieval
description: >-
  Use Cohere trial-safe MCP tools (cohere_budget_status, cohere_corpus_index,
  cohere_corpus_search, cohere_corpus_manage, cohere_rerank, cohere_embed,
  cohere_embed_search, cohere_chat) to index local folders into BM25 corpora,
  run hybrid/reranked search, or perform grounded citation checks, translation,
  and concise second opinions without exhausting a Cohere Trial key's 1,000
  calls/month quota.
---

# Cohere Retrieval & Trial Budget Discipline

The `cohere-tools_cohere` MCP server wraps Cohere v2 REST endpoints (`rerank`, `embed`, `chat`) with a persistent monthly call ledger, a local SHA-256 embedding cache, and zero-dependency named local corpora. Follow these rules so a **1,000 calls/month** Trial key stays productive all month.

## 1. Check Budget Before Batch Work

Before running multi-call embedding or reranking batches, call `cohere_budget_status` (0 API calls).
- Soft warning activates at **800 / 950** calls (or `80%` of `COHERE_MONTHLY_CALL_CAP`).
- Do **not** set `override_cap: true` unless the user explicitly asks to bypass the guard.

## 2. Prefer Local Corpus Indexing & BM25 + Rerank

For recurring search over a repo or docs folder:
1. Call `cohere_corpus_index` with `embed: false` (default = **0 API calls**) to build/incrementally update a named corpus with line-aware chunks and automatic exclusion of `.git`, `node_modules`, build dirs, and binary files.
2. Start queries with:
   - `cohere_corpus_search(mode: "bm25")` (**0 API calls**) for quick lexical discovery or verifying filters (`path_prefix`).
   - `cohere_corpus_search(mode: "bm25_rerank")` (**1 API call**, default) to locally pick the top 40 BM25 chunks and rerank them to the top 5–10 exact snippets with `source:start_line-end_line`.
   - `cohere_corpus_search(mode: "hybrid")` (BM25 + cached Embed v4 + RRF) only when lexical queries miss relevant synonyms/concepts. Set `max_embed_calls` conservatively; pre-embedding via `cohere_corpus_index(embed: true)` caches chunks once.
3. Use `cohere_corpus_manage` (`list`, `info`, `delete`) to inspect cached chunk counts before deciding whether to embed a corpus (0 API calls).

## 3. Pre-Filter Locally for Ad-Hoc Reranking

- Never send an entire repo or doc folder to Cohere.
- For one-off searches without a corpus, narrow candidates with local search (`rg`, file filtering) down to **30–100 short candidate snippets**.
- Call `cohere_rerank` **once** with `{ text, id?, source? }` objects and `top_n: 5–10`.

## 4. Batch & Cache Embeddings

- Prefer `cohere_embed` (`include_vectors: false` when only warming the cache) or `cohere_embed_search` over per-item loops.
- Identical `(model, input_type, text)` entries hit `embed-cache.json` automatically (0 API calls).
- Uncached texts are batched up to **96 texts per API call** automatically.
- Respect `max_embed_calls` pre-checks; never silently bypass them on large uncached folders.

## 5. Reserve `cohere_chat` for High-Value Single Calls

- Use `cohere_chat` (`command-a-03-2025` default) sparingly for **grounded citation checks** (pass source snippets in `documents`), **multilingual translation**, or concise **second-opinion** reviews of short specs/diffs.
- Never run `cohere_chat` inside iterative coding or agentic retry loops.

## 6. Trial Terms & Privacy Guardrails

- Cohere Trial keys are capped at **1,000 API calls/month** (`20 RPM` Command, `10 RPM` Rerank, `2,000 text inputs/min` Embed) and restricted to **non-commercial evaluation and prototyping**.
- Never send secrets, credentials, or sensitive/regulated proprietary data through a free Trial key; verify Cohere's current trial data-usage terms first.
- On `HTTP 429`, stop retrying aggressively and inspect `cohere_budget_status` before continuing.
