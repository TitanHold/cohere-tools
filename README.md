# Cohere Tools (`cohere-tools`)

Trial-safe [Cohere v2 API](https://docs.cohere.com/) integration for Google Antigravity with zero-dependency local folder indexing, named BM25 corpora, and hybrid RRF retrieval. Pairs a Node.js stdio MCP server (`cohere-tools_cohere`) with a progressive-disclosure `cohere-retrieval` skill so you can get high leverage from a Cohere Trial key without burning its monthly call quota.

## Prerequisites

- **Node.js 20+** on `PATH` (uses built-in `node:*` modules and global `fetch`; no `npm install` required).
- A **Cohere Trial API key** from <https://dashboard.cohere.com/api-keys>.

## Installation

### Antigravity CLI

```bash
agy plugin install https://github.com/TitanHold/cohere-tools
```

### Manual Clone

Clone this repository into your global Antigravity plugins directory (`~/.gemini/config/plugins/cohere-tools` on macOS/Linux, or `%USERPROFILE%\.gemini\config\plugins\cohere-tools` on Windows).

### Configure the API Key

Because this plugin declares the `COHERE_API_KEY` variable, Antigravity leaves it **disabled** until you configure the key:

1. Open the **cohere-tools** plugin page in Antigravity (**Plugins** / **Customizations**).
2. Enter your `COHERE_API_KEY`.
3. Enable the plugin.

## Included MCP Tools

| Tool | Endpoint | Purpose |
| :--- | :--- | :--- |
| `cohere_budget_status` | Local only (0 calls) | Inspect current UTC month call usage, remaining cap, warning state, endpoint breakdown, embedding cache stats, saved corpora count, and whether a key is configured. |
| `cohere_corpus_index` | Local default (0 calls; optional `/v2/embed`) | Walk and chunk a local folder into a named corpus under `${PLUGIN_DATA}/corpora/` with line-aware overlap and incremental file reuse. Set `embed: true` to pre-cache embeddings (bounded by `max_embed_calls`). |
| `cohere_corpus_search` | Local BM25 + optional `/v2/embed` / `/v2/rerank` | Query a saved corpus with `bm25`, `bm25_rerank` (default), `hybrid` (BM25 + Embed + RRF), or `semantic` mode, plus optional `path_prefix` filtering. |
| `cohere_corpus_manage` | Local only (0 calls) | `list`, `info` (extension breakdown + cached chunk count), or `delete` saved corpora. |
| `cohere_rerank` | `POST /v2/rerank` | Rerank locally pre-filtered candidate strings or `{ text, id?, source? }` objects using `rerank-v3.5` (default). |
| `cohere_embed` | `POST /v2/embed` | Generate `embed-v4.0` float vectors in batches of up to 96 uncached texts with automatic SHA-256 disk caching. |
| `cohere_embed_search` | `POST /v2/embed` (+ optional `/v2/rerank`) | Cached semantic cosine search over ad-hoc candidate documents, with optional single-call reranking of top candidates. |
| `cohere_chat` | `POST /v2/chat` | Single-shot grounded chat/citation checks, translation, or concise second opinions via `command-a-03-2025` (default). |

## Corpus Search Modes

| Mode | API Calls | Behavior |
| :--- | :--- | :--- |
| `bm25` | **0** | Pure local BM25 ranking over indexed chunks. |
| `bm25_rerank` *(default)* | **0 or 1** | Local BM25 picks top `bm25_candidates` (default `40`), then spends 1 `/v2/rerank` call. If BM25 finds 0 lexical matches, returns immediately with 0 calls and a note suggesting `hybrid` or `semantic`. |
| `hybrid` | Cached embeds + optional **1** rerank | Combines local BM25 with cached `embed-v4.0` cosine scores via Reciprocal Rank Fusion (RRF, `k=60`). Bounded by `max_embed_calls` (default `10`). |
| `semantic` | Cached embeds + optional **1** rerank | Pure dense cosine similarity via cached `embed-v4.0` vectors. Bounded by `max_embed_calls` (default `10`). |

## Local Cache, Corpora & Monthly Budget Guard

Persistent state is written atomically inside `${PLUGIN_DATA}` (or `--data-dir` / fallback `~/.gemini/antigravity/plugin-data/cohere-tools`):

- `usage-ledger.json` — UTC monthly (`YYYY-MM`) call counters per endpoint, `cache_hits`, and `last_call_at`.
- `embed-cache.json` — SHA-256 cache keyed by `model`, `input_type`, and exact text content.
- `corpora/<corpus_name>.json` — Named local corpora with file metadata (`size`, `mtime_ms`, `sha256`), forward-slash relative `source` paths, and 1-based `start_line`/`end_line` chunks.

Environment & per-call guardrails:

- `COHERE_MONTHLY_CALL_CAP` — default `950` (soft warning at `800`, or `80%` for custom caps). Pass `override_cap: true` on a tool call to intentionally bypass the guard.
- `max_embed_calls` — pre-checks uncached batch counts *before* issuing any `/v2/embed` calls on `cohere_corpus_index` (default `25`) and `cohere_corpus_search` (default `10`).
- `COHERE_API_BASE` — default `https://api.cohere.com` (useful for local mock testing).

## Development & Testing

Run the zero-dependency smoke test suite against a built-in mock Cohere v2 HTTP server (uses 0 real API calls):

```bash
node tests/cohere-mcp.test.mjs
```

Validate the plugin manifest and layout:

```bash
agy plugin validate --strict .
```

## Trial Key Reminders

- Cohere Trial keys are capped at **1,000 API calls/month** (`20 RPM` Command, `10 RPM` Rerank, `2,000 text inputs/min` Embed) and intended for **non-commercial evaluation and prototyping only**.
- Review Cohere's current trial-tier data usage terms before sending sensitive, proprietary, or regulated content.

## License

[MIT](LICENSE) — Copyright (c) 2026 Andrew D. Paolucci (TitanHold).
