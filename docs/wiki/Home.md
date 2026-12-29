# cohere-tools Wiki

Welcome to the documentation wiki for **[TitanHold/cohere-tools](https://github.com/TitanHold/cohere-tools)** (`v1.3.0`) — a zero-dependency Node.js stdio [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server and Google Antigravity plugin for **trial-safe Cohere v2 API usage**, **local BM25 corpus indexing**, **provider-namespaced SHA-256 embedding caching**, and **hybrid routing across Cohere Cloud and local OpenAI/rerank managers**.

---

## Why `cohere-tools` Exists

Cohere’s free **Trial API keys** are capped at **1,000 API calls per month** across endpoints, with per-minute limits of **20 req/min** (Chat), **10 req/min** (Rerank), and **2,000 inputs/min** (text Embed) — see [Cohere API Keys and Rate Limits](https://docs.cohere.com/v2/docs/rate-limits). Wiring a Trial key directly into an iterative coding-agent loop exhausts that quota quickly.

`cohere-tools` keeps your main Antigravity model (e.g., Gemini) handling reasoning and code edits while offloading high-leverage retrieval and grounding tasks to Cohere v2 — or to local open-weight models (`command-r7b`, `aya-expanse`, `bge-m3`, `bge-reranker-v2-m3`) at **0 cloud calls**:

- **Local-first BM25 corpus indexing (0 API calls):** Walk and chunk folders into named corpora with incremental file reuse (`size`, `mtime_ms`, `sha256`), binary sniffing, and exact 1-based line ranges.
- **High-ROI Rerank:** Locally narrow 30–100 candidate snippets, then spend **1 API call** on Cohere’s cross-encoder ([Rerank v2 API](https://docs.cohere.com/v2/reference/rerank)) to promote exact matches and shrink main-model context.
- **Provider-namespaced SHA-256 embed cache:** Batch up to **96 uncached texts** per `/v2/embed` or `/v1/embeddings` call and cache float vectors on disk so unchanged text is never re-embedded.
- **Dual-ledger quota guard:** Track monthly UTC cloud calls separately from `local_calls` with a default **950-call cap** (`800` soft warning) and per-run `max_embed_calls` pre-checks.
- **Zero external runtime dependencies:** Pure Node.js 20+ built-ins (`node:fs`, `node:path`, `node:os`, `node:crypto`, `node:readline`, global `fetch`).

> **Note — Cohere’s Hosted Docs MCP Server:** Cohere also publishes a separate hosted MCP server strictly for querying Cohere’s own documentation (`https://docs.cohere.com/_mcp/server`, referenced in Cohere’s doc headers). `cohere-tools` is complementary: it exposes Cohere’s **inference APIs** (`chat`, `embed`, `rerank`) plus local corpus search and quota guards to your coding agent.

---

## System Architecture

```mermaid
flowchart TD
    AGY["Antigravity Agent (Skill: cohere-retrieval)"] -->|"JSON-RPC 2.0 (stdio)"| MCP["scripts/cohere-mcp.mjs (v1.3.0, Node 20+ zero-dep)"]
    MCP --> LEDGER["usage-ledger.json (UTC monthly cloud + local counters & timestamps)"]
    MCP --> CACHE["embed-cache.json (compact SHA-256 cloud & local NUL namespaces)"]
    MCP --> CORP["corpora/*.json (BM25 + RRF + line-aware chunks)"]
    MCP -->|"provider = cohere"| CLOUD["Cohere Cloud v2 (https://api.cohere.com/v2/*)"]
    MCP -->|"provider = local"| LOCAL["Local Manager (llama-swap, Unsloth Studio, Ollama, GPUStack, LocalAI, LM Studio, Infinity, vLLM)"]
    CLOUD --> C1["/v2/rerank (rerank-v3.5 default)"]
    CLOUD --> C2["/v2/embed (embed-v4.0 default)"]
    CLOUD --> C3["/v2/chat (command-a-03-2025 default)"]
    LOCAL --> L1["/v1/rerank or /rerank (bge-reranker-v2-m3)"]
    LOCAL --> L2["/v1/embeddings (bge-m3)"]
    LOCAL --> L3["/v1/chat/completions (command-r7b / aya-expanse)"]
    LOCAL --> L4["/v1/models or Ollama /api/tags (probe)"]
```

---

## At a Glance: All 9 MCP Tools

| Tool | Cloud Calls | Default Model(s) | Purpose |
| :--- | :---: | :--- | :--- |
| `cohere_budget_status` | `0` | — | Monthly cloud ledger, `local_calls`, `last_call_at` / `last_local_call_at`, remaining cap, cache stats, corpora count, backend summary |
| `cohere_backends_status` | `0` | — | Probe configured local `/v1/models` (or Ollama `/api/tags`) and report live `models` and `model_details` |
| `cohere_corpus_index` | `0` *(default)* | `embed-v4.0` / `bge-m3` | Index a local folder into a named corpus (`embed: false` default); split `cloud_api_calls` / `local_api_calls` |
| `cohere_corpus_search` | `0`–`1` *(varies)* | `rerank-v3.5` / `embed-v4.0` | Search saved corpora via `bm25`, `bm25_rerank`, `hybrid`, or `semantic`; split `cloud_api_calls` / `local_api_calls` |
| `cohere_corpus_manage` | `0` | — | `list`, `info` (extension counts + cached chunks), or `delete` saved corpora |
| `cohere_rerank` | `1` *(or `0` local)* | `rerank-v3.5` / `bge-reranker-v2-m3` | Rerank pre-filtered candidates preserving `{ id, source, text }` |
| `cohere_embed` | `0`–`N` *(batched/96)* | `embed-v4.0` / `bge-m3` | Generate SHA-256 cached float embeddings; `served_model`/`model_mismatch` + split call counts |
| `cohere_embed_search` | Cached + opt. `1` rerank | `embed-v4.0` + `rerank-v3.5` | Cosine-similarity search over ad-hoc candidates, split `embed_provider`/`rerank_provider` & call counts |
| `cohere_chat` | `1` *(or `0` local)* | `command-a-03-2025` / `command-r7b` | Single-shot grounded chat (`strict_grounding`, `citations_mode`, `include_reasoning`, `served_model`, `truncated`/`warnings`), translation, or second opinions |

---

## Wiki Table of Contents

1. **[Installation & Setup](Installation-and-Setup.md)** — Antigravity CLI install, manual clone, key setup, environment variables, standalone MCP config, validation.
2. **[MCP Tools Reference](MCP-Tools-Reference.md)** — Exact schemas, defaults, clamping ranges, request/response examples, and official Cohere v2 endpoint mappings for all 9 tools.
3. **[Cohere Models & Rate Limits](Cohere-Models-and-Rate-Limits.md)** — Official Trial/Prod/Eval key tiers, complete rate-limit tables, Command/North/Aya/Embed/Rerank model matrices, Compatibility API, and v1→v2 migration notes.
4. **[Corpus Indexing & Hybrid Search](Corpus-Indexing-and-Hybrid-Search.md)** — File walking, binary sniffing, line-aware chunking, incremental reuse, BM25 math, RRF fusion, all 4 modes, and Cohere reranking best practices.
5. **[Local Backends & Hybrid Routing](Local-Backends-and-Hybrid-Routing.md)** — Open-weight vs. proprietary Cohere models, provider resolution (`cohere`/`local`/`auto`), URL normalization, and configs for `llama-swap` + `llama-server`, Unsloth Studio, Ollama, GPUStack, LocalAI, LM Studio, Infinity, and vLLM.
6. **[Trial Budget, Caching & Security](Trial-Budget-Caching-and-Security.md)** — Storage schemas (`usage-ledger.json`, `embed-cache.json`, `corpora/*.json`), atomic writes, path-traversal guards, key hygiene, and Trial terms.
7. **[Architecture, Development & Troubleshooting](Architecture-Development-and-Troubleshooting.md)** — JSON-RPC 2.0 internals, progressive-disclosure skill anatomy, mock-server tests, CI matrix, and HTTP/setup troubleshooting matrix.
8. **[Official Cohere Docs Index](Official-Cohere-Documentation-Index.md)** — Verified links to official Cohere docs, SDK repos, Antigravity plugin docs, and open-source local model managers.
