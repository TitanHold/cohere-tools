# Local Backends & Hybrid Routing

`cohere-tools` (`v1.3.0`) can route `chat`, `embed`, and `rerank` independently between **Cohere Cloud v2** and any external local model manager exposing **OpenAI-compatible** (`/v1/chat/completions`, `/v1/embeddings`) and/or **Cohere-compatible rerank** (`/v1/rerank` or `/rerank`) endpoints.

Local calls are logged separately under `local_calls` in `usage-ledger.json`, never count against your 1,000-call/month Cohere Trial quota, and work even with **no `COHERE_API_KEY`**.

---

## 1. Which Cohere Models Run Locally?

| Category | Model Examples | Runs Locally? | Official Reference |
| :--- | :--- | :---: | :--- |
| **Open-weight Coding / MoE** | `north-mini-code-1.0` (30B total / 3B active, **Apache 2.0**) | **Yes** | [North Mini Code](https://docs.cohere.com/v2/docs/north-mini-code-1.0) |
| **Open-weight Compact RAG** | `command-r7b-12-2024` (~7–8B, 128k context) | **Yes** | [Command R7B](https://docs.cohere.com/v2/docs/command-r7b) |
| **Open-weight Multilingual** | `tiny-aya-global`, `tiny-aya-water`, `tiny-aya-fire`, `tiny-aya-earth` (3.35B, fast non-reasoning multilingual options), `aya-expanse` (8B / 32B) | **Yes** | [Tiny Aya](https://docs.cohere.com/v2/docs/tiny-aya), [Aya Expanse](https://docs.cohere.com/v2/docs/aya-expanse) |
| **Open-weight Enterprise LLMs** | `command-r` (35B), `command-r-plus` (104B), `command-a` (111B) | Yes *(heavy VRAM)* | [Command A](https://docs.cohere.com/v2/docs/command-a), [Command R+](https://docs.cohere.com/v2/docs/command-r-plus) |
| **Cohere Embed (v3/v4/v5)** | `embed-v5.0-pro`, `embed-v4.0`, `embed-english-v3.0` | **No** *(proprietary)* | [Cohere Embed](https://docs.cohere.com/v2/docs/cohere-embed) |
| **Cohere Rerank (v3/v3.5/v4/v5)** | `rerank-v5.0-pro`, `rerank-v4.0-pro`, `rerank-v3.5` | **No** *(proprietary)* | [Cohere Rerank](https://docs.cohere.com/v2/docs/rerank) |

> **Licensing note:** Verify the specific Hugging Face model card license before commercial use. `north-mini-code-1.0` is Apache 2.0; several Cohere Labs research models use non-commercial open-weight terms. For local embeddings and reranking, use open-weight drop-ins such as `bge-m3`, `nomic-embed-text`, `bge-reranker-v2-m3`, or `jina-reranker-v2-base-multilingual`.

---

## 2. Provider Resolution & Compatibility Rules

### Resolution Order (`resolveProvider`)

1. Per-capability parameter on the tool call (`embed_provider`, `rerank_provider`).
2. Tool-level `provider` parameter (`"cohere"`, `"local"`, or `"auto"`).
3. Environment variable `COHERE_DEFAULT_PROVIDER` (default `"cohere"`).
4. If the resolved value is `"auto"`:
   - Uses **`"local"`** if a local base URL (`COHERE_LOCAL_<CAP>_BASE` or `COHERE_LOCAL_API_BASE`) is configured.
   - Otherwise falls back to **`"cohere"`**.

### URL Normalization & Automatic Fallbacks

| Operation | Primary URL | Automatic Fallback | Notes |
| :--- | :--- | :--- | :--- |
| Chat | `POST /v1/chat/completions` | — | Strips duplicate `/v1` if base URL already ends in `/v1`. |
| Embeddings | `POST /v1/embeddings` | `POST /embeddings` *(on HTTP 404)* | Sorts `data[]` by `index` and validates finite non-empty float vectors before caching. |
| Rerank | `POST /v1/rerank` | `POST /rerank` *(on HTTP 404)* | Strips trailing `/v1` before calling root `/rerank` (Infinity compatibility). |
| Model Probe | `GET /v1/models` | `GET /api/tags` → `GET /models` *(on HTTP 404)* | Supports OpenAI, Ollama, and Infinity model discovery; returns `model_details` metadata map alongside `models: string[]` (`loaded`, `quant`, `owned_by`, `native_context_length`, `max_context_length`, `capabilities`, `status`, `size_bytes`). |

### Grounding Documents & Diagnostics on Local Chat (`v1.3.0`)

Cohere’s native `POST /v2/chat` supports structured `documents` and inline citations ([RAG Citations](https://docs.cohere.com/v2/docs/rag-citations)). When routing `cohere_chat` to a local OpenAI-compatible server:

- **`strict_grounding` (default `true`):** Wraps documents in XML `<document id="...">` tags (formatting multi-key object docs cleanly as `key: value`), instructs strict refusal when facts aren't present in the docs, and requests plain `[id]` citations only (no invented URLs).
- **Citation extraction:** Responses return `citations_mode` (`"extracted_inline"` | `"native"` | `"none"`) and extracted local `citations` when grounded.
- **Model fidelity & truncation:** Responses expose `served_model`, `model_mismatch` (`true` when the server falls back to a different model; full `llama-server` `.gguf` paths with a matching basename do not trigger a mismatch), `truncated` (`boolean`), and `warnings` (`string[]`, including reasoning-token exhaustion hints).
- **Reasoning opt-in:** `include_reasoning` (default `false`) includes the `reasoning` string field when returned by local reasoning models.

---

## 3. External Open-Source Model Managers

### Option A: `llama-swap` + `llama-server` (`llama.cpp`) — Recommended Lightweight Stack

[`llama-swap`](https://github.com/mostlygeek/llama-swap) hot-swaps GGUF models inside `llama-server` on demand, covering chat (`command-r7b`, `aya-expanse`, `north-mini-code`), embeddings (`--embedding`), and reranking (`--reranking`) behind one port on Windows, Linux, or macOS:

```bash
COHERE_LOCAL_API_BASE=http://127.0.0.1:8080
COHERE_LOCAL_CHAT_MODEL=command-r7b
COHERE_LOCAL_EMBED_MODEL=bge-m3
COHERE_LOCAL_RERANK_MODEL=bge-reranker-v2-m3
COHERE_DEFAULT_PROVIDER=auto
```

### Option B: Ollama (Chat + Embeddings) + Cloud or Dedicated Rerank

[Ollama](https://github.com/ollama/ollama) provides one-command pulls for `command-r7b`, `aya-expanse`, and `bge-m3`. Because Ollama does not expose native `/v1/rerank`, leave `COHERE_LOCAL_RERANK_BASE` unset (keeping Rerank on Cohere Cloud) or point it at `llama-server` / Infinity:

```bash
ollama pull command-r7b
ollama pull bge-m3

COHERE_LOCAL_CHAT_BASE=http://127.0.0.1:11434
COHERE_LOCAL_EMBED_BASE=http://127.0.0.1:11434
COHERE_LOCAL_CHAT_MODEL=command-r7b
COHERE_LOCAL_EMBED_MODEL=bge-m3
# Optional local reranker (leave unset to use Cohere Cloud Rerank):
# COHERE_LOCAL_RERANK_BASE=http://127.0.0.1:7997
COHERE_DEFAULT_PROVIDER=auto
```

### Option C: GPUStack (Web Dashboard & Multi-GPU Manager)

[GPUStack](https://github.com/gpustack/gpustack) provides a full management UI, playground, and OpenAI + `/v1/rerank` endpoints across NVIDIA, AMD, and Apple Silicon:

```bash
COHERE_LOCAL_API_BASE=http://127.0.0.1:8080
COHERE_LOCAL_API_KEY=<gpustack-api-key>
COHERE_DEFAULT_PROVIDER=auto
```

### Option D: LocalAI (All-in-One Docker/Binary Server)

[LocalAI](https://github.com/mudler/LocalAI) hosts chat, embeddings, and `rerankers` backends behind one API server and model gallery:

```bash
COHERE_LOCAL_API_BASE=http://127.0.0.1:8080
COHERE_DEFAULT_PROVIDER=auto
```

### Option E: LM Studio (Desktop GUI)

Start LM Studio’s Local Server (default `http://127.0.0.1:1234`) for chat + embeddings while keeping Rerank on Cohere Cloud:

```bash
COHERE_LOCAL_CHAT_BASE=http://127.0.0.1:1234
COHERE_LOCAL_EMBED_BASE=http://127.0.0.1:1234
```

### Environment Variables (Local Routing)

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `COHERE_DEFAULT_PROVIDER` | `cohere` | `cohere`, `local`, or `auto` (uses local when matching URL is set, else cloud). |
| `COHERE_LOCAL_API_BASE` | *(unset)* | Shared base URL for local chat, embed, and rerank. |
| `COHERE_LOCAL_CHAT_BASE` | `COHERE_LOCAL_API_BASE` | Override URL for `/v1/chat/completions`. |
| `COHERE_LOCAL_EMBED_BASE` | `COHERE_LOCAL_API_BASE` | Override URL for `/v1/embeddings`. |
| `COHERE_LOCAL_RERANK_BASE` | `COHERE_LOCAL_API_BASE` | Override URL for `/v1/rerank` (`/rerank` fallback on 404). |
| `COHERE_LOCAL_API_KEY` | *(unset)* | Optional Bearer token for auth-protected local servers. |
| `COHERE_LOCAL_CHAT_MODEL` | `command-r7b` | Default local chat model. |
| `COHERE_LOCAL_EMBED_MODEL` | `bge-m3` | Default local embedding model. |
| `COHERE_LOCAL_RERANK_MODEL` | `bge-reranker-v2-m3` | Default local rerank model. |
| `COHERE_LOCAL_TIMEOUT_MS` | `120000` | Request timeout in ms for local chat/embed/rerank (`1000`–`600000`). |

### Option F: Infinity or vLLM (Dedicated High-Throughput Serving)

- [Infinity](https://github.com/michaelfeil/infinity) — Dedicated embedding + rerank server (`/embeddings`, `/rerank`, `/models` — all automatically handled by HTTP 404 fallbacks).
- [vLLM](https://github.com/vllm-project/vllm) — High-concurrency GPU serving for chat, embeddings, and `/v1/rerank`.

```bash
COHERE_LOCAL_RERANK_BASE=http://127.0.0.1:7997
COHERE_LOCAL_RERANK_MODEL=BAAI/bge-reranker-v2-m3
```

### Option G: Unsloth Studio (Desktop / Headless API for Chat + Embeddings)

Unsloth Studio (`unsloth studio --api-only -H 127.0.0.1 -p 8888`) exposes `/v1/models`, `/v1/chat/completions`, and `/v1/embeddings` with on-demand model swapping. Because it does **not** expose `/v1/rerank`, leave `COHERE_LOCAL_RERANK_BASE` unset to keep Rerank on Cohere Cloud. Regional CohereLabs Tiny Aya models (`tiny-aya-global`, `tiny-aya-water`, `tiny-aya-fire`, `tiny-aya-earth`) are fast non-reasoning multilingual options on Unsloth Studio / `llama-server`:

```bash
COHERE_LOCAL_CHAT_BASE=http://127.0.0.1:8888
COHERE_LOCAL_EMBED_BASE=http://127.0.0.1:8888
COHERE_LOCAL_CHAT_MODEL=tiny-aya-global
COHERE_LOCAL_EMBED_MODEL=unsloth/embeddinggemma-2-GGUF
COHERE_LOCAL_TIMEOUT_MS=120000
COHERE_DEFAULT_PROVIDER=auto
```

### Local Troubleshooting & Tuning Tips

- **`llama-server --embedding` HTTP 400 (`input (...) is too large to process`):** `llama-server` defaults to physical batch size `-ub 512`, which rejects `cohere_corpus_index`'s default `chunk_chars: 1600` (~550–600 Markdown tokens). Pass `-b 2048 -ub 2048` when starting `llama-server`, or set a smaller `chunk_chars` (e.g., `1200`).
- **Reasoning models returning empty `text` (`finish_reason: "length"`):** Models with built-in thinking (`gemma-4-*`, `medgemma-2-*`, `Qwen3*` reasoning) consume ~150–300+ reasoning tokens before emitting visible content. In `v1.3.0`, `cohere_chat` returns `truncated: true` with a reasoning-token exhaustion hint in `warnings`. Pass `max_tokens: 512` (or higher), set `include_reasoning: true` to inspect reasoning text, or choose a fast non-reasoning model (`tiny-aya-global`, `tiny-aya-water`, `tiny-aya-fire`, `tiny-aya-earth`).
- **Cold loads & CPU-offloaded MoE models:** Increase `COHERE_LOCAL_TIMEOUT_MS` (default `120000` ms, range `1000`–`600000` ms).

---

## 4. Recommended Hybrid Pattern (Maximum Trial ROI)

1. Verify reachability and discovered model IDs: `cohere_backends_status()`.
2. Index and embed bulk corpora **locally at 0 cloud calls**:
   ```json
   {
     "corpus_name": "docs",
     "root_dir": "/path/to/docs",
     "embed": true,
     "embed_provider": "local"
   }
   ```
3. Run hybrid retrieval with **local embeddings + Cohere Cloud Rerank** (**1 cloud call** total):
   ```json
   {
     "corpus_name": "docs",
     "query": "How are API keys rotated?",
     "mode": "hybrid",
     "embed_provider": "local",
     "rerank": true,
     "rerank_provider": "cohere"
   }
   ```
