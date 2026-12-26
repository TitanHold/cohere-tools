# Local Backends Guide (`cohere-tools` v1.3.0)

`cohere-tools` can route `chat`, `embed`, and `rerank` independently between **Cohere Cloud v2** and any local **OpenAI-compatible** (`/v1/chat/completions`, `/v1/embeddings`) + **Cohere-compatible rerank** (`/v1/rerank` or `/rerank`) backend.

Local calls are tracked separately under `local_calls` in `usage-ledger.json`, never count against your 1,000-call/month Cohere Trial quota, and work without `COHERE_API_KEY`.

## Which Cohere Models Run Locally?

- **Open-weight (local via GGUF / Hugging Face):** `north-mini-code-1.0` (30B/3B MoE, Apache 2.0), `command-r7b`, regional CohereLabs Tiny Aya models (`tiny-aya-global`, `tiny-aya-water`, `tiny-aya-fire`, `tiny-aya-earth` — 3.35B, fast non-reasoning multilingual options on Unsloth Studio / `llama-server`), `aya-expanse` (8B / 32B), `aya-23`, `command-r` (35B), `command-r-plus` (104B), and `command-a` (111B). Review each Hugging Face model card's license before commercial use.
- **Proprietary (cloud-only):** Cohere Embed (`embed-v4.0`) and Cohere Rerank (`rerank-v3.5`) weights are not publicly released as open weights. Use open-weight drop-ins locally (`bge-m3`, `nomic-embed-text`, `bge-reranker-v2-m3`, `jina-reranker-v2-base-multilingual`), or combine **local embeddings** with **Cohere Cloud Rerank**.

## Environment Variables

All local variables are optional and can be set in your OS environment or inside the MCP server's `env` block:

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `COHERE_DEFAULT_PROVIDER` | `cohere` | Default backend: `cohere`, `local`, or `auto` (uses `local` when a matching local URL is set, else `cohere`). |
| `COHERE_LOCAL_API_BASE` | *(unset)* | Shared base URL for local chat, embed, and rerank (e.g. `http://127.0.0.1:8080`). Trailing `/v1` is handled cleanly without `/v1/v1` duplication. |
| `COHERE_LOCAL_CHAT_BASE` | `COHERE_LOCAL_API_BASE` | Override URL for `/v1/chat/completions`. |
| `COHERE_LOCAL_EMBED_BASE` | `COHERE_LOCAL_API_BASE` | Override URL for `/v1/embeddings`. |
| `COHERE_LOCAL_RERANK_BASE` | `COHERE_LOCAL_API_BASE` | Override URL for `/v1/rerank` (falls back to `/rerank` on HTTP 404). |
| `COHERE_LOCAL_API_KEY` | *(unset)* | Optional Bearer token sent to local servers that require auth. |
| `COHERE_LOCAL_CHAT_MODEL` | `command-r7b` | Default local chat model. |
| `COHERE_LOCAL_EMBED_MODEL` | `bge-m3` | Default local embedding model. |
| `COHERE_LOCAL_RERANK_MODEL` | `bge-reranker-v2-m3` | Default local rerank model. |
| `COHERE_LOCAL_TIMEOUT_MS` | `120000` | Timeout in ms for local chat, embed, and rerank requests (range `1000`–`600000`). Useful for cold model loads and CPU-offloaded MoE models. |

## External Model Manager Examples

### 1. `llama-swap` + `llama-server` (`llama.cpp`) — Best Lightweight All-in-One

Use `llama-swap` to auto-load/unload GGUF models for chat (`command-r7b` / `aya-expanse`), embeddings (`--embedding`), and reranking (`--reranking`) behind one URL:

```bash
COHERE_LOCAL_API_BASE=http://127.0.0.1:8080
COHERE_LOCAL_CHAT_MODEL=command-r7b
COHERE_LOCAL_EMBED_MODEL=bge-m3
COHERE_LOCAL_RERANK_MODEL=bge-reranker-v2-m3
COHERE_DEFAULT_PROVIDER=auto
```

### 2. Ollama (Chat + Embeddings) + Optional Reranker

Ollama serves `command-r7b`, `aya-expanse`, and `bge-m3` / `nomic-embed-text`, and supports `/v1/chat/completions`, `/v1/embeddings`, `/v1/models`, and `/api/tags`. It does **not** include native `/v1/rerank`, so pair it with Cohere Cloud Rerank (best trial ROI) or a local reranker (`llama-server`, Infinity, or LocalAI):

```bash
ollama pull command-r7b
ollama pull bge-m3

COHERE_LOCAL_CHAT_BASE=http://127.0.0.1:11434
COHERE_LOCAL_EMBED_BASE=http://127.0.0.1:11434
COHERE_LOCAL_CHAT_MODEL=command-r7b
COHERE_LOCAL_EMBED_MODEL=bge-m3
# Leave COHERE_LOCAL_RERANK_BASE unset to keep Rerank on Cohere Cloud:
# or point it at Infinity / llama-server:
# COHERE_LOCAL_RERANK_BASE=http://127.0.0.1:7997
COHERE_DEFAULT_PROVIDER=auto
```

### 3. GPUStack (Full Web Dashboard & Multi-GPU Manager)

GPUStack exposes OpenAI-compatible `/v1/chat/completions`, `/v1/embeddings`, and `/v1/rerank` behind a single cluster URL with an API key:

```bash
COHERE_LOCAL_API_BASE=http://127.0.0.1:8080
COHERE_LOCAL_API_KEY=<gpustack-api-key>
COHERE_DEFAULT_PROVIDER=auto
```

### 4. LocalAI (Single-Container All-in-One)

Configure LocalAI's chat, embeddings, and `rerankers` backends, then point `COHERE_LOCAL_API_BASE` at it:

```bash
COHERE_LOCAL_API_BASE=http://127.0.0.1:8080
COHERE_DEFAULT_PROVIDER=auto
```

### 5. LM Studio (Desktop GUI for Chat + Embeddings)

Start LM Studio's Local Server (default `http://127.0.0.1:1234`), then route chat and embeddings locally while keeping Rerank on Cohere Cloud:

```bash
COHERE_LOCAL_CHAT_BASE=http://127.0.0.1:1234
COHERE_LOCAL_EMBED_BASE=http://127.0.0.1:1234
```

### 6. Infinity or vLLM (Dedicated Embed + Rerank)

Infinity serves `/embeddings`, `/rerank`, and `/models` (all automatically handled by HTTP 404 fallbacks from `/v1/embeddings`, `/v1/rerank`, and `/v1/models`), and vLLM serves `/v1/chat/completions`, `/v1/embeddings`, and `/v1/rerank`:

```bash
COHERE_LOCAL_RERANK_BASE=http://127.0.0.1:7997
COHERE_LOCAL_RERANK_MODEL=BAAI/bge-reranker-v2-m3
```

### 7. Unsloth Studio (Desktop / Headless API for Chat + Embeddings)

Unsloth Studio (`unsloth studio --api-only -H 127.0.0.1 -p 8888`) exposes `/v1/models`, `/v1/chat/completions`, and `/v1/embeddings` with on-demand model swapping. It does **not** expose `/v1/rerank`, so leave `COHERE_LOCAL_RERANK_BASE` unset to keep Rerank on Cohere Cloud. For fast, non-reasoning multilingual chat, prefer the regional CohereLabs Tiny Aya models (`tiny-aya-global`, `tiny-aya-water`, `tiny-aya-fire`, `tiny-aya-earth`):

```bash
COHERE_LOCAL_CHAT_BASE=http://127.0.0.1:8888
COHERE_LOCAL_EMBED_BASE=http://127.0.0.1:8888
COHERE_LOCAL_CHAT_MODEL=tiny-aya-global
COHERE_LOCAL_EMBED_MODEL=unsloth/embeddinggemma-2-GGUF
COHERE_LOCAL_TIMEOUT_MS=120000
COHERE_DEFAULT_PROVIDER=auto
```

### Local Chat Grounding & Model Metadata (`v1.3.0`)

- **`cohere_chat` grounding & diagnostics:** `strict_grounding` defaults to `true`, wrapping `documents` in XML `<document id="...">` tags (clean `key: value` formatting for multi-key object docs), instructing strict refusal when facts are absent, and requesting plain `[id]` citations only (no invented URLs). Responses include `citations_mode` (`"extracted_inline"` | `"native"` | `"none"`), extracted local `citations`, `served_model`, `model_mismatch`, `truncated`, and `warnings`. Pass `include_reasoning: true` (default `false`) to return the `reasoning` string when provided by local reasoning models.
- **`cohere_backends_status` metadata:** Probes return a `model_details` map alongside `models: string[]` containing `loaded`, `quant`, `owned_by`, `native_context_length`, `max_context_length`, `capabilities`, `status`, and `size_bytes` when exposed by the server.

## Troubleshooting & Tuning Tips

- **`llama-server --embedding` HTTP 400 (`input (...) is too large to process`):** `llama-server` defaults to a physical micro-batch size of `-ub 512`, which rejects `cohere_corpus_index`'s default `chunk_chars: 1600` (~550–600 tokens for Markdown). Launch `llama-server` with `-b 2048 -ub 2048` (or pass a smaller `chunk_chars`, e.g. `1200`).
- **Reasoning models returning empty `text` with `finish_reason: "length"`:** Models with built-in reasoning (`gemma-4-*`, `medgemma-2-*`, `Qwen3*` thinking) consume 150–300+ reasoning tokens before emitting visible content. In `v1.3.0`, `cohere_chat` sets `truncated: true` and appends a reasoning-token exhaustion hint to `warnings`. Pass `max_tokens: 512` (or higher), set `include_reasoning: true` to inspect reasoning text, or switch to a fast non-reasoning model such as `tiny-aya-global` / `tiny-aya-water` / `tiny-aya-fire` / `tiny-aya-earth`.
- **`model_mismatch: true` on `cohere_chat` / `cohere_embed`:** Indicates the local server fell back to a different `served_model` than requested (note that `llama-server` full `.gguf` paths with a matching basename do **not** trigger a mismatch). Check `cohere_backends_status` (`models` and `model_details`) for exact available model IDs.
- **Cold loads & CPU-offloaded MoE models timing out:** Increase `COHERE_LOCAL_TIMEOUT_MS` (default `120000` ms, range `1000`–`600000` ms).

## Recommended Hybrid Pattern (Maximum Trial ROI)

1. Run `cohere_backends_status` to confirm your local server is reachable and see discovered model IDs.
2. Index and embed bulk corpora locally at **0 cloud calls**: `cohere_corpus_index(corpus_name: "docs", root_dir: "...", embed: true, embed_provider: "local")`.
3. Search with **local embeddings + Cohere Cloud Rerank** (`cohere_corpus_search(mode: "hybrid", embed_provider: "local", rerank: true, rerank_provider: "cohere")`) to pay only **1 cloud call** for cross-encoder precision while keeping bulk embedding free and private.
