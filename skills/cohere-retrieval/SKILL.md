---
name: cohere-retrieval
description: >-
  Index local folders into BM25 corpora, run hybrid/reranked search across
  Cohere Cloud or local OpenAI/rerank backends, and check grounded citations
  or translations while respecting the 1,000 calls/month Trial cap.
---

# Cohere Retrieval & Multi-Backend Budget Discipline

The `cohere-tools_cohere` MCP server wraps Cohere v2 REST endpoints (`rerank`, `embed`, `chat`) **and** optional local OpenAI-compatible (`/v1/chat/completions`, `/v1/embeddings`) + rerank (`/v1/rerank` or `/rerank`) backends with a persistent monthly cloud ledger, separate `local_calls` tracking, provider-namespaced SHA-256 embedding caching, and named local BM25 corpora.

## 1. Check Budget & Local Backends First

- Call `cohere_budget_status` (0 calls) before batch work. Cloud soft warning triggers at **800 / 950** calls (or `80%` of `COHERE_MONTHLY_CALL_CAP`). Local timestamps are tracked separately in `last_local_call_at`.
- Call `cohere_backends_status` (0 cloud calls) to probe configured local managers (`llama-swap` + `llama-server`, Unsloth Studio, Ollama, GPUStack, LocalAI, LM Studio, Infinity, vLLM) and inspect live `models` and `model_details` (`loaded`, `quant`, `capabilities`, context lengths).
- For `llama-server --embedding`, launch with `-b 2048 -ub 2048` (or lower `chunk_chars`, e.g. `1200`) to avoid HTTP 400 on the default `-ub 512` limit. Tune `COHERE_LOCAL_TIMEOUT_MS` (default `120000`, range `1000`–`600000`) for slow/CPU-offloaded local models.
- Do **not** set `override_cap: true` unless the user explicitly asks to bypass the cloud cap guard.

## 2. Route Sensitive or Bulk Work to Local Backends

- Local calls (`provider: "local"`) never count against the monthly Cohere Trial cap and work without `COHERE_API_KEY`.
- Recommended split when a local server is reachable:
  - **Bulk embeddings & local open-weight chat (`command-r7b`, `aya-expanse`, or fast non-reasoning multilingual `tiny-aya-global` / `tiny-aya-water` / `tiny-aya-fire` / `tiny-aya-earth`):** `provider: "local"` / `embed_provider: "local"` (0 cloud calls, fully private).
  - **High-precision final rerank:** `rerank_provider: "cohere"` (1 cloud call) — or `rerank_provider: "local"` when keeping everything offline.
- Tool responses for `cohere_embed`, `cohere_embed_search`, `cohere_corpus_index`, and `cohere_corpus_search` report split `cloud_api_calls` and `local_api_calls` alongside `api_calls`.
- When `COHERE_DEFAULT_PROVIDER=auto`, omitting `provider` automatically prefers a configured local endpoint for that capability and falls back to Cohere Cloud otherwise.

## 3. Prefer Local Corpus Indexing & BM25 + Rerank

1. Call `cohere_corpus_index` with `embed: false` (default = **0 API calls**) to build or incrementally update a named corpus with line-aware chunks and automatic exclusion of `.git`, `node_modules`, build dirs, and binary files.
2. Query with:
   - `cohere_corpus_search(mode: "bm25")` (**0 calls**) for lexical discovery or testing `path_prefix`.
   - `cohere_corpus_search(mode: "bm25_rerank")` (**0–1 cloud calls**, default; `0` on zero BM25 hits or local rerank) to pick the top 40 BM25 chunks locally and rerank them to the top 8 (`top_n` default) snippets with `source:start_line-end_line`.
   - `cohere_corpus_search(mode: "hybrid")` (BM25 + cached embeddings + RRF) when lexical queries miss relevant concepts. Combine `embed_provider: "local"` with `rerank: true, rerank_provider: "cohere"` for strong recall at only 1 cloud call.
3. Use `cohere_corpus_manage` (`list`, `info`, `delete`) to inspect cached chunk counts before embedding (0 calls).

## 4. Pre-Filter, Batch & Cache

- For ad-hoc reranking without a corpus, pre-filter locally (`rg`, file search) down to **30–100 short snippets**, then call `cohere_rerank` once.
- Prefer `cohere_embed` (`include_vectors: false` to warm cache) or `cohere_embed_search` over per-item loops; uncached texts batch up to **96 per call**.
- Respect `max_embed_calls` pre-checks on large uncached folders.

## 5. Reserve Cloud `cohere_chat` for High-Value Single Calls

- Use cloud `cohere_chat` (`command-a-03-2025` default) sparingly for grounded citation checks (pass `documents`), multilingual translation, or concise second opinions.
- `strict_grounding` defaults to `true` (XML `<document id="...">` wrapping, clean `key: value` formatting for object docs, strict refusal when unsupported, plain `[id]` citations only). Inspect `citations_mode`, `citations`, `served_model`, `model_mismatch`, `truncated`, and `warnings` (including reasoning-token exhaustion hints). Pass `include_reasoning: true` only when you need reasoning text from a local reasoning model.
- Never run cloud `cohere_chat` inside tight iterative agent loops; use `provider: "local"` (`command-r7b` / `tiny-aya-*` / `aya-expanse`) for high-volume local chat.

## 6. Trial Terms & Privacy Guardrails

- Cohere Trial keys are capped at **1,000 API calls/month** (`20 RPM` Command, `10 RPM` Rerank, `2,000 text inputs/min` Embed) and restricted to **non-commercial evaluation and prototyping**.
- Never send secrets, credentials, or sensitive/regulated proprietary data to a free Trial key; use local backends instead.
- On `HTTP 429`, stop retrying aggressively and inspect `cohere_budget_status` before continuing.
