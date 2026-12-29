# MCP Tools Reference

All 9 tools are exposed by the `cohere-tools_cohere` MCP server (`scripts/cohere-mcp.mjs`, `v1.3.0`). Every tool returns JSON formatted inside a standard MCP `text` content block; tool errors return `isError: true`, while protocol/unknown-tool/non-object-argument errors return JSON-RPC `-32602`.

For official request/response specifications of the underlying Cohere v2 REST endpoints, see:
- [Rerank API (v2)](https://docs.cohere.com/v2/reference/rerank)
- [Embed API (v2)](https://docs.cohere.com/v2/reference/embed)
- [Chat API (v2)](https://docs.cohere.com/v2/reference/chat)
- [RAG Citations](https://docs.cohere.com/v2/docs/rag-citations)
- [Semantic Search with Embeddings](https://docs.cohere.com/v2/docs/semantic-search-embed)

---

## 1. `cohere_budget_status`

Inspects current UTC month cloud call usage, separate local call counts, monthly cap status, embedding cache metrics, saved corpora count, default provider, and local backend configuration. **Makes 0 API calls.**

- **Parameters:** none (`additionalProperties: false`).
- **Response fields:**
  - `month_utc` (`YYYY-MM`), `total_calls`, `monthly_cap`, `remaining_calls`, `soft_warning_threshold`, `warning_active`, `cap_reached`
  - `endpoints`: `{ rerank, embed, chat }` (cloud calls)
  - `local_calls`: `{ total, rerank, embed, chat }` (local calls, never counted toward `monthly_cap`)
  - `cache_hits`, `last_call_at` (last cloud call ISO timestamp), `last_local_call_at` (last local call ISO timestamp)
  - `default_provider`, `local_backends` (`chat`, `embed`, `rerank`, `api_key_configured`, `timeout_ms`)
  - `cache`: `{ entries, size_bytes }`
  - `corpora_count`, `data_dir`, `api_key_configured`

```json
{
  "month_utc": "2026-12",
  "total_calls": 4,
  "monthly_cap": 950,
  "remaining_calls": 946,
  "soft_warning_threshold": 800,
  "warning_active": false,
  "cap_reached": false,
  "endpoints": { "rerank": 2, "embed": 1, "chat": 1 },
  "local_calls": { "total": 0, "rerank": 0, "embed": 0, "chat": 0 },
  "cache_hits": 2,
  "last_call_at": "2026-12-26T05:47:08.104Z",
  "last_local_call_at": null,
  "default_provider": "cohere",
  "local_backends": {
    "chat": { "configured": false, "base_url": null, "default_model": "command-r7b" },
    "embed": { "configured": false, "base_url": null, "default_model": "bge-m3" },
    "rerank": { "configured": false, "base_url": null, "default_model": "bge-reranker-v2-m3" },
    "api_key_configured": false
  },
  "cache": { "entries": 2, "size_bytes": 54052 },
  "corpora_count": 0,
  "data_dir": "/path/to/plugin-data/cohere-tools",
  "api_key_configured": true
}
```

---

## 2. `cohere_backends_status`

Inspects Cohere Cloud and per-capability local backend configuration, and optionally probes each unique configured local base URL at `/v1/models` (falling back to Ollama’s `/api/tags` on HTTP 404). **Makes 0 cloud API calls** and never throws on unreachable local ports.

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `probe` | `boolean` | `true` | Probe configured local URLs to verify reachability and discover model IDs. |
| `timeout_ms` | `integer` | `3000` | Per-endpoint HTTP timeout in ms (clamped `500..15000`). |

Returned `probes[baseUrl]` entries contain `{ reachable, status, endpoint, models, model_details, truncated_count, error? }` (model list capped at 50 entries; `truncated_count` is `0` on failed probes). `model_details` maps each model ID to available server metadata (`loaded`, `quant`, `owned_by`, `native_context_length`, `max_context_length`, `capabilities`, `status`, `size_bytes`). Falls back from `/v1/models` to Ollama `/api/tags`, then root `/models` on HTTP 404.

---

## 3. `cohere_rerank`

Sends candidate documents and a query to either **Cohere `POST /v2/rerank`** ([API Reference](https://docs.cohere.com/v2/reference/rerank)) or a **local `POST /v1/rerank`** (falling back to `/rerank` on HTTP 404). Preserves optional `id` and `source` metadata from input objects.

| Parameter | Type | Required | Default | Description |
| :--- | :--- | :---: | :--- | :--- |
| `query` | `string` | Yes | — | Non-empty search query. |
| `documents` | `array` | Yes | — | Array of strings or `{ text, id?, source? }` objects. |
| `top_n` | `integer` | No | `min(8, docs.length)` | Maximum ranked results to return. |
| `provider` | `enum` | No | `COHERE_DEFAULT_PROVIDER` | `"cohere"`, `"local"`, or `"auto"`. |
| `model` | `string` | No | `rerank-v3.5` / `bge-reranker-v2-m3` | Cloud or local reranker model ID (e.g., `rerank-v5.0-pro`, `rerank-v5.0-fast`, `rerank-v4.0-pro`). |
| `max_tokens_per_doc` | `integer` | No | *(API default)* | Passed through on Cohere Cloud only (see [Rerank Best Practices](https://docs.cohere.com/v2/docs/reranking-best-practices)). |
| `override_cap` | `boolean` | No | `false` | Bypass cloud monthly call cap guard if `true`. |

**Cost:** `1` cloud call (`endpoints.rerank`) or `1` local call (`local_calls.rerank`). Empty `documents` returns immediately with `0` calls.

---

## 4. `cohere_embed`

Generates float embeddings via **Cohere `POST /v2/embed`** ([API Reference](https://docs.cohere.com/v2/reference/embed)) or **local `POST /v1/embeddings`**, backed by the provider-namespaced SHA-256 disk cache (`embed-cache.json`). Uncached unique texts are automatically batched up to **96 texts per API call**.

| Parameter | Type | Required | Default | Description |
| :--- | :--- | :---: | :--- | :--- |
| `texts` | `string[]` | Yes | — | Array of strings to embed. |
| `provider` | `enum` | No | `COHERE_DEFAULT_PROVIDER` | `"cohere"`, `"local"`, or `"auto"`. |
| `model` | `string` | No | `embed-v4.0` / `bge-m3` | Cloud or local model ID (e.g., `embed-v5.0-pro`, `embed-v5.0-fast`, `embed-english-v3.0`). |
| `input_type` | `enum` | No | `"search_document"` | `"search_document"`, `"search_query"`, `"classification"`, or `"clustering"` (required by Cohere v3+; see [Cohere Embed](https://docs.cohere.com/v2/docs/cohere-embed)). |
| `truncate` | `enum` | No | *(API default)* | `"NONE"`, `"START"`, or `"END"` (Cohere Cloud only). |
| `include_vectors` | `boolean` | No | `true` | Set `false` to omit large float arrays when warming the cache. |
| `max_embed_calls` | `integer` | No | *(unset)* | Optional guard limiting uncached embed batch API calls (`0` blocks uncached calls). |
| `override_cap` | `boolean` | No | `false` | Bypass cloud monthly call cap guard if `true`. |

**Cost:** `ceil(unique_uncached_texts / 96)` calls. Repeated identical `(provider, model, input_type, text)` entries cost `0` API calls. Responses include `cloud_api_calls` and `local_api_calls` alongside `api_calls`, plus `served_model` and `model_mismatch` on local calls.

---

## 5. `cohere_embed_search`

High-level ad-hoc semantic retrieval helper: embeds uncached candidate documents (`search_document`) and the query (`search_query`) via cache, ranks locally with cosine similarity, and optionally reranks the top `top_k` candidates. Supports **split providers** (e.g., `embed_provider: "local"` + `rerank_provider: "cohere"`).

| Parameter | Type | Required | Default | Description |
| :--- | :--- | :---: | :--- | :--- |
| `query` | `string` | Yes | — | Semantic search query. |
| `documents` | `array` | Yes | — | Array of strings or `{ text, id?, source? }` objects. |
| `top_k` | `integer` | No | `min(10, docs.length)` | Top cosine-similarity candidates to retain. |
| `provider` | `enum` | No | `COHERE_DEFAULT_PROVIDER` | Default provider for both embed and rerank steps. |
| `embed_provider` | `enum` | No | `provider` | Override provider for embeddings. |
| `rerank_provider` | `enum` | No | `provider` | Override provider for reranking. |
| `embed_model` | `string` | No | Provider default | Embed model ID override. |
| `rerank` | `boolean` | No | `false` | If `true`, rerank the `top_k` candidates. |
| `rerank_top_n` | `integer` | No | `min(5, top_k, docs.length)` | Final results count after reranking. |
| `rerank_model` | `string` | No | Provider default | Rerank model ID override. |
| `max_embed_calls` | `integer` | No | *(unset)* | Optional guard limiting total uncached embed batch calls (`0` blocks uncached calls). |
| `override_cap` | `boolean` | No | `false` | Bypass cloud monthly call cap guard if `true`. |

**Response accounting:** Includes `cloud_api_calls` and `local_api_calls` alongside `api_calls` (reflecting split embed/rerank routing).

---

## 6. `cohere_chat`

Single-shot generation via **Cohere `POST /v2/chat`** ([API Reference](https://docs.cohere.com/v2/reference/chat)) or **local `POST /v1/chat/completions`**. On Cohere Cloud, passing `documents` enables native grounded citations ([RAG Citations](https://docs.cohere.com/v2/docs/rag-citations)); on local OpenAI-compatible servers, `documents` are injected as XML `<document id="...">` blocks (with clean `key: value` formatting for multi-key object docs). For fast non-reasoning multilingual local chat on Unsloth Studio / `llama-server`, regional CohereLabs Tiny Aya models (`tiny-aya-global`, `tiny-aya-water`, `tiny-aya-fire`, `tiny-aya-earth`) are supported.

| Parameter | Type | Required | Default | Description |
| :--- | :--- | :---: | :--- | :--- |
| `prompt` | `string` | Yes | — | User prompt. |
| `system` | `string` | No | — | Optional system prompt. |
| `documents` | `array` | No | — | Grounding docs: strings or `{ id?, data }` objects. Strings are normalized to `{ id: "doc-N", data: { text } }`. |
| `strict_grounding` | `boolean` | No | `true` | Local grounding mode: XML `<document id="...">` wrapping, clean `key: value` formatting for multi-key object docs, strict refusal when facts aren't in docs, and plain `[id]` citations only (no invented URLs). |
| `include_reasoning` | `boolean` | No | `false` | Include the `reasoning` string field when returned by local reasoning models. |
| `provider` | `enum` | No | `COHERE_DEFAULT_PROVIDER` | `"cohere"`, `"local"`, or `"auto"`. |
| `model` | `string` | No | `command-a-03-2025` / `command-r7b` | Cloud or local chat model ID (e.g., `command-a-reasoning-08-2025`, `command-a-translate-08-2025`, `north-mini-code-1.0`, `tiny-aya-global`, `tiny-aya-water`, `tiny-aya-fire`, `tiny-aya-earth`). |
| `temperature` | `number` | No | `0.2` | Sampling temperature. |
| `max_tokens` | `integer` | No | `1024` | Maximum output tokens. |
| `override_cap` | `boolean` | No | `false` | Bypass cloud monthly call cap guard if `true`. |

**Response fields (`v1.3.0`):** Includes `citations_mode` (`"extracted_inline"` | `"native"` | `"none"`), `citations` (extracted inline `[id]` references on local grounded calls or native Cohere citations on cloud), `served_model`, `model_mismatch` (`true` when a local server falls back to a different model; full `llama-server` `.gguf` paths with a matching basename do not mismatch), `truncated` (`boolean`), `warnings` (`string[]`, including mismatch and reasoning-token exhaustion hints), and optional `reasoning` (when `include_reasoning: true` and present).

**Cost:** `1` cloud call (`endpoints.chat`) or `1` local call (`local_calls.chat`).

---

## 7. `cohere_corpus_index`

Walks and chunks a local directory into a named JSON corpus under `DATA_DIR/corpora/<corpus_name>.json` with deterministic sorted traversal, binary detection, line-aware overlapping chunks, and incremental file reuse. Defaults to `embed: false` (**0 API calls**).

| Parameter | Type | Required | Default | Description |
| :--- | :--- | :---: | :--- | :--- |
| `corpus_name` | `string` | Yes | — | Matches `/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/` (no Windows reserved device names like `CON`, `NUL`, `COM1`). |
| `root_dir` | `string` | Yes | — | Local directory to index (checked against `COHERE_ALLOWED_ROOTS` if set). |
| `extensions` | `string[]` | No | 29 text/code exts | Extensions to include (leading dot optional; blank strings filtered). |
| `exclude_dirs` | `string[]` | No | 13 common dirs | Additional directory names to skip (merged with default exclusions). |
| `chunk_chars` | `integer` | No | `1600` | Maximum chars per chunk (clamped `200..8000`; overlap trimmed if needed). |
| `chunk_overlap_chars` | `integer` | No | `200` | Overlap chars (clamped `0..floor(chunk_chars/2)`). |
| `max_files` | `integer` | No | `500` | Max matched files (clamped `1..5000`). |
| `max_file_bytes` | `integer` | No | `524288` | Skip files larger than bytes (clamped `1024..10485760`). |
| `embed` | `boolean` | No | `false` | If `true`, pre-embed all chunks into `embed-cache.json`. |
| `provider` / `embed_provider` | `enum` | No | `COHERE_DEFAULT_PROVIDER` | Provider used when `embed: true`. |
| `embed_model` | `string` | No | Provider default | Embed model ID when `embed: true`. |
| `max_embed_calls` | `integer` | No | `25` | Pre-flight guard: fails *before* sending requests if uncached batches exceed this limit (`0` allowed). |
| `override_cap` | `boolean` | No | `false` | Bypass cloud monthly call cap guard if `true`. |

Responses report `cloud_api_calls` and `local_api_calls` alongside `api_calls`. See [Corpus Indexing & Hybrid Search](Corpus-Indexing-and-Hybrid-Search.md) for chunking and reuse details.

---

## 8. `cohere_corpus_search`

Queries a saved corpus across 4 retrieval modes with optional `path_prefix` filtering and split cloud/local providers.

| Parameter | Type | Required | Default | Description |
| :--- | :--- | :---: | :--- | :--- |
| `corpus_name` | `string` | Yes | — | Saved corpus name. |
| `query` | `string` | Yes | — | Non-empty search query. |
| `mode` | `enum` | No | `"bm25_rerank"` | `"bm25"`, `"bm25_rerank"`, `"hybrid"`, or `"semantic"`. |
| `top_n` | `integer` | No | `8` | Final results to return (clamped `1..100`). |
| `bm25_candidates` | `integer` | No | `40` | Candidate pool size (clamped `1..100`). |
| `rerank` | `boolean` | No | `true` for `bm25_rerank`, `false` otherwise | Whether to run 1 rerank call on the candidate pool (explicit `rerank: true` is honored in `bm25` mode too). |
| `provider` | `enum` | No | `COHERE_DEFAULT_PROVIDER` | Default provider for embed and rerank. |
| `embed_provider` | `enum` | No | `provider` | Override provider for embeddings (`hybrid`/`semantic`). |
| `rerank_provider` | `enum` | No | `provider` | Override provider for reranking. |
| `embed_model` / `rerank_model` | `string` | No | Corpus/provider default | Model ID overrides. |
| `max_embed_calls` | `integer` | No | `10` | Pre-flight embed batch guard (`0` allowed). |
| `path_prefix` | `string` | No | *(none)* | Forward-slash relative prefix filter (leading `./` stripped). |
| `override_cap` | `boolean` | No | `false` | Bypass cloud monthly call cap guard if `true`. |

**Response accounting:** Includes `cloud_api_calls` and `local_api_calls` alongside `api_calls` (reflecting split embed/rerank routing).

---

## 9. `cohere_corpus_manage`

Manages saved local corpora under `DATA_DIR/corpora/`. **Makes 0 API calls.**

| Parameter | Type | Required | Description |
| :--- | :--- | :---: | :--- |
| `action` | `enum` | Yes | `"list"`, `"info"`, or `"delete"`. |
| `corpus_name` | `string` | For `info`/`delete` | Validated against `CORPUS_NAME_RE`. |

- `list` returns `{ count, corpora[], corpora_dir }`.
- `info` returns metadata, `extension_counts`, up to 20 `sample_paths`, `embed_provider`, `embed_model`, and `cached_chunks` (computed against `embed-cache.json`).
- `delete` unlinks `<corpus_name>.json` and returns `{ deleted: true, corpus_name, remaining_corpora }`.
