# Cohere Models & Rate Limits

This page consolidates official Cohere v2 model specifications, API key tiers, and rate limits cited directly from Cohere’s documentation, alongside how to override `cohere-tools` default model IDs.

> Always verify current limits and model availability against [Cohere Rate Limits](https://docs.cohere.com/v2/docs/rate-limits) and [Cohere Models Overview](https://docs.cohere.com/v2/docs/models).

---

## 1. API Key Types & Monthly Trial Cap

Per [Different Types of API Keys and Rate Limits](https://docs.cohere.com/v2/docs/rate-limits):

- **Trial keys** — Free keys from the [API Keys Dashboard](https://dashboard.cohere.com/api-keys), limited in per-minute rate and capped at **1,000 API calls per month**.
- **Production keys** — Paid keys with higher throughput.
  - *Official caveat:* Production keys still behave like Trial keys (20 req/min, 1,000 calls/month) on newer Chat model variants such as Command A Reasoning unless enabled via `sales@cohere.com`.
- **Evaluation keys** — Free keys granted by Cohere (`sales@cohere.com`) carrying production rate limits.

### Chat API Rate Limits (Per Model)

Source: [https://docs.cohere.com/v2/docs/rate-limits](https://docs.cohere.com/v2/docs/rate-limits)

| Model | Trial Limit | Production / Evaluation Limit |
| :--- | :--- | :--- |
| Command A+ | `20 req / min` | Contact `sales@cohere.com` |
| Command A Reasoning | `20 req / min` | Contact `sales@cohere.com` |
| Command A Translate | `20 req / min` | Contact `sales@cohere.com` |
| Command A Vision | `20 req / min` | Contact `sales@cohere.com` |
| Command A | `20 req / min` | `500 req / min` |
| Command R+ | `20 req / min` | `500 req / min` |
| Command R | `20 req / min` | `500 req / min` |
| Command R7B | `20 req / min` | `500 req / min` |
| North Mini Code | `20 req / min` | `500 req / min` |

### Other API Endpoint Rate Limits

Source: [https://docs.cohere.com/v2/docs/rate-limits](https://docs.cohere.com/v2/docs/rate-limits)

| Endpoint | Trial Limit | Production / Evaluation Limit |
| :--- | :--- | :--- |
| [Audio Transcriptions](https://docs.cohere.com/v2/reference/create-audio-transcription) | `20 req / min`, `1,000 req / month` | Contact `sales@cohere.com` |
| [Embed](https://docs.cohere.com/v2/reference/embed) (text) | `2,000 inputs / min` | `2,000 inputs / min` |
| [Embed](https://docs.cohere.com/v2/reference/embed) (images) | `5 inputs / min` | `400 inputs / min` |
| [EmbedJob](https://docs.cohere.com/v2/reference/create-embed-job) | `5 req / min` | `50 req / min` |
| [Rerank](https://docs.cohere.com/v2/reference/rerank) | `10 req / min` | `1,000 req / min` |
| [Tokenize](https://docs.cohere.com/v2/reference/tokenize) | `100 req / min` | `2,000 req / min` |
| [Parse](https://docs.cohere.com/v2/reference/parse) | `500 req / min` | `500 req / min` |
| Default (unlisted endpoints) | `500 req / min` | `500 req / min` |

---

## 2. Generative Model Families (Chat API)

### Command Family

Sources: [Models Overview](https://docs.cohere.com/v2/docs/models), [Command A](https://docs.cohere.com/v2/docs/command-a), [Command A+](https://docs.cohere.com/v2/docs/command-a-plus), [Command A Reasoning](https://docs.cohere.com/v2/docs/command-a-reasoning), [Command A Translate](https://docs.cohere.com/v2/docs/command-a-translate), [Command A Vision](https://docs.cohere.com/v2/docs/command-a-vision), [Command R7B](https://docs.cohere.com/v2/docs/command-r7b), [Command R+](https://docs.cohere.com/v2/docs/command-r-plus), [Command R](https://docs.cohere.com/v2/docs/command-r).

| Official Model ID | Architecture / Size | Modality | Context | Max Output | Notes |
| :--- | :--- | :--- | :---: | :---: | :--- |
| `command-a-plus-05-2026` | MoE (218B total / 25B active) | Text, Images | `128k` | `64k` | Combines vision, agentic, reasoning, and translation |
| `command-a-03-2025` *(default in `cohere-tools`)* | Dense 111B | Text | `256k` | `8k` | Flagship RAG, tool use, agents, 23 languages |
| `command-a-reasoning-08-2025` | Dense 111B | Text | `256k` | `32k` | Explicit thinking/reasoning mode across 23 languages |
| `command-a-translate-08-2025` | Dense 111B | Text | `8k` | `8k` | Specialized translation across 23 languages |
| `command-r7b-12-2024` | ~7–8B | Text | `128k` | `4k` | Smallest/fastest R-family model; great for local RAG & tool use |

### North Family (Open Coding & Translation)

Sources: [North Mini Code](https://docs.cohere.com/v2/docs/north-mini-code-1.0), [North Small Translate](https://docs.cohere.com/v2/docs/north-small-translate-1.0).

| Model | Architecture / Size | License / Fit |
| :--- | :--- | :--- |
| `north-mini-code-1.0` | MoE (30B total / 3B active) | **Apache 2.0** — trained for agentic coding & terminal harnesses; suitable for local deployment |
| `north-small-translate-1.0` | MoE (218B total / 25B active) | Purpose-built machine translation across 50+ languages |

### Aya Family (Multilingual & On-Device)

Sources: [Aya Overview](https://docs.cohere.com/v2/docs/aya), [Aya Expanse](https://docs.cohere.com/v2/docs/aya-expanse), [Aya Vision](https://docs.cohere.com/v2/docs/aya-vision), [Tiny Aya](https://docs.cohere.com/v2/docs/tiny-aya).

| Model ID | Parameters | Languages | Context / Max Out | Notes |
| :--- | :---: | :---: | :---: | :--- |
| `tiny-aya-base` | 3.35B | 70 | `8k` / `8k` | Pretrained multilingual foundation model |
| `tiny-aya-global` | 3.35B | 70 | `8k` / `8k` | Balanced instruction-tuned variant for on-device use |
| `tiny-aya-earth` | 3.35B | 70 | `8k` / `8k` | Optimized for West Asian & African languages |
| `tiny-aya-fire` | 3.35B | 70 | `8k` / `8k` | Optimized for South Asian languages |
| `tiny-aya-water` | 3.35B | 70 | `8k` / `8k` | Optimized for European & Asia-Pacific languages |

---

## 3. Embed Models (`/v2/embed`)

Source: [Cohere's Embed Models (Details and Application)](https://docs.cohere.com/v2/docs/cohere-embed).

| Model ID | Modality | Dimensions | Context | Endpoints |
| :--- | :--- | :--- | :---: | :--- |
| `embed-v5.0-pro` | Text, Images, Mixed (PDFs) | `256, 512, 768, 1024, 1536, 2048` *(default)* | `128k` | Embed |
| `embed-v5.0-fast` | Text, Images, Mixed (PDFs) | `256, 512, 768, 1024, 1536, 2048` *(default)* | `128k` | Embed |
| `embed-v4.0` *(default in `cohere-tools`)* | Text, Images, Mixed (PDFs) | `256, 512, 1024, 1536` *(default)* | `128k` | Embed |
| `embed-english-v3.0` | Text, Images | `1024` | `512` | Embed, Embed Jobs |
| `embed-english-light-v3.0` | Text, Images | `384` | `512` | Embed, Embed Jobs |
| `embed-multilingual-v3.0` | Text, Images | `1024` | `512` | Embed, Embed Jobs |
| `embed-multilingual-light-v3.0` | Text, Images | `384` | `512` | Embed, Embed Jobs |

### Mandatory `input_type` Values (v3+)

Per [Embed API (v2)](https://docs.cohere.com/v2/reference/embed) and [Semantic Search with Embeddings](https://docs.cohere.com/v2/docs/semantic-search-embed):
- `search_document` — Static corpus chunks being indexed.
- `search_query` — Live user query strings at search time.
- `classification` — Text classification features.
- `clustering` — Clustering / grouping tasks.
- `image` — Image inputs (not yet exposed by `cohere-tools`).

Never mix `search_document` and `search_query` — asymmetric retrieval quality depends on matching the right `input_type` to each side. `cohere-tools` automatically tags corpus/document embeddings as `search_document` and search queries as `search_query`.

---

## 4. Rerank Models (`/v2/rerank`)

Sources: [Cohere Rerank](https://docs.cohere.com/v2/docs/rerank), [Reranking Best Practices](https://docs.cohere.com/v2/docs/reranking-best-practices).

| Model ID | Context (Query + Doc) | Approx. Size | Key Features |
| :--- | :---: | :---: | :--- |
| `rerank-v5.0-pro` | `32k` (`32,768`) | ~2B | Highest quality, 100+ languages, **Context Focus** (`relevant_spans`), calibrated `[0, 1]` scores |
| `rerank-v5.0-fast` | `32k` (`32,768`) | ~500M | Low-latency / high-throughput, 100+ languages, **Context Focus** |
| `rerank-v4.0-pro` | `32k` (`32,768`) | Proprietary | Complex multilingual & semi-structured ranking (`32,764` usable tokens/chunk) |
| `rerank-v4.0-fast` | `32k` (`32,768`) | Proprietary | Fast multilingual ranking |
| `rerank-v3.5` *(default in `cohere-tools`)* | `4k` | Proprietary | Broad English + multilingual + JSON/semi-structured (`4,093` usable tokens/chunk) |
| `rerank-english-v3.0` | `4k` | Proprietary | English-only v3 |
| `rerank-multilingual-v3.0` | `4k` | Proprietary | Multilingual v3 |

*(Note: `cohere-tools` currently passes standard `{ model, query, documents, top_n, max_tokens_per_doc? }` fields and does not yet forward `relevant_spans`.)*

---

## 5. OpenAI Compatibility API & v1 → v2 Migration

- **Compatibility API:** Cohere offers an OpenAI-SDK-compatible endpoint (`https://api.cohere.ai/compatibility/v1`) documented at [Using Cohere models via the OpenAI SDK](https://docs.cohere.com/v2/docs/compatibility-api). Note that specialized Cohere features like **Rerank** and native **grounded citations** are best accessed via Cohere’s native v2 API — which is what `cohere-tools` calls directly.
- **v1 → v2 Migration:** Per [Migrating From API v1 to API v2](https://docs.cohere.com/v2/docs/migrating-v1-to-v2), key v2 changes include:
  - `model` is required on requests.
  - `embedding_types` (e.g., `["float"]`) is required on `/v2/embed`.
  - Chat history and `preamble` are unified into the `messages` array (`system`, `user`, `assistant`, `tool`).

---

## 6. Overriding Default Models in `cohere-tools`

You can override the defaults per call without editing code:

```json
{
  "query": "How does dm-verity verify rootfs integrity?",
  "documents": ["..."],
  "model": "rerank-v5.0-fast"
}
```

```json
{
  "texts": ["Chunk A", "Chunk B"],
  "model": "embed-v5.0-fast",
  "include_vectors": false
}
```

```json
{
  "prompt": "Translate this release note into French and Spanish.",
  "model": "tiny-aya-global"
}
```
