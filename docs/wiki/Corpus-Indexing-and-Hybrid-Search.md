# Corpus Indexing & Hybrid Search

`cohere-tools` includes a zero-dependency local folder indexer, incremental chunk store, pure-JavaScript **BM25** ranker, and **Reciprocal Rank Fusion (RRF)** engine so you can search repositories and documentation folders with **0–1 cloud API calls per query**.

Relevant official Cohere guides:
- [Retrieval Augmented Generation (RAG)](https://docs.cohere.com/v2/docs/retrieval-augmented-generation-rag)
- [End-to-End RAG Example (Chat, Embed, Rerank)](https://docs.cohere.com/v2/docs/rag-complete-example)
- [RAG Citations](https://docs.cohere.com/v2/docs/rag-citations)
- [Best Practices for Using Rerank](https://docs.cohere.com/v2/docs/reranking-best-practices)
- [An Overview of Cohere's Rerank Model](https://docs.cohere.com/v2/docs/rerank-overview)

---

## 1. Folder Traversal & Filtering (`cohere_corpus_index`)

- **Deterministic ordering:** Directory entries are sorted alphabetically (`localeCompare`).
- **Symlinks:** Skipped (`entry.isSymbolicLink()`) to prevent traversal loops or escaping `root_dir`.
- **Default excluded directories** (case-insensitive; custom `exclude_dirs` are merged with these defaults): `.git`, `node_modules`, `dist`, `build`, `target`, `.next`, `.venv`, `venv`, `__pycache__`, `.cache`, `coverage`, `.idea`, `.vscode`.
- **Sensitive filenames skipped by default:** `.env`, `.env.*`, `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `credentials.json`, `service-account*.json` (counted in `files_skipped_secret`).
- **Unreadable entries:** Directories/files throwing `EACCES`/`EPERM`/`ENOENT` during walk or read are skipped and counted in `files_skipped_unreadable`.
- **Default indexed extensions (29):** `.md`, `.mdx`, `.txt`, `.rst`, `.ts`, `.tsx`, `.js`, `.mjs`, `.cjs`, `.jsx`, `.py`, `.rs`, `.go`, `.java`, `.cs`, `.c`, `.h`, `.cpp`, `.hpp`, `.json`, `.yaml`, `.yml`, `.toml`, `.sql`, `.sh`, `.ps1`, `.html`, `.css`, `.xml`.
- **Size guard:** Files larger than `max_file_bytes` (default `524,288` bytes / 512 KiB; range `1,024..10,485,760`) are skipped and counted in `files_skipped_large`.
- **File count cap:** Traversal stops after `max_files` matched text files (default `500`; range `1..5,000`).
- **Binary file detection:** Reads the first `4,096` bytes; any `0x00` byte marks the file binary (`files_skipped_binary`).
- **Cross-platform paths:** Stored relative `source` paths are always normalized to forward slashes (`/`) on Windows, macOS, and Linux.

---

## 2. Line-Aware Overlapping Chunker

- Normalizes `\r\n` and `\r` line endings to `\n` before splitting lines.
- Default `chunk_chars`: `1600` (clamped `200..8000`).
- Default `chunk_overlap_chars`: `200` (clamped `0..Math.floor(chunk_chars / 2)`).
- **Single long lines:** Any line longer than `chunk_chars` is sliced into overlapping segments of `chunk_chars` (step `Math.max(1, chunk_chars - chunk_overlap_chars)`) retaining its 1-based line number.
- **Line-boundary overlap:** When flushing a chunk, trailing lines summing to at most `chunk_overlap_chars` carry forward into the next chunk so definitions and headings stay intact across boundaries.
- Every stored chunk records exact **1-based** `start_line`, `end_line`, `source`, `sha256`, and `text`. Empty/whitespace-only chunks are discarded.

---

## 3. Incremental File Reuse

When re-indexing an existing corpus with matching `chunk_chars` and `chunk_overlap_chars`:

1. **Fast stat check:** If `source`, `size`, and `mtime_ms` match the prior index, stored chunks are reused without even reading the file from disk.
2. **Content-hash fallback:** If `size` or `mtime_ms` changed (e.g., after `git checkout` or `touch`), the file is read and hashed (`sha256`); if the content hash matches, prior chunks are reused and only metadata (`size`, `mtime_ms`) is updated.
3. Deleted files are automatically dropped from the rebuilt corpus.
4. Tracked in the tool response via `files_indexed` (newly chunked) vs. `files_reused`.

---

## 4. BM25 & Reciprocal Rank Fusion (RRF)

### Local BM25 Implementation

- Tokenization: Unicode-aware `String(text).normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}_]+/gu)` applied to `${chunk.source} ${chunk.text}` (so file paths, accented Latin, Cyrillic, Arabic, and Greek all match), with unigram + overlapping bigram splitting for CJK runs (Han, Hiragana, Katakana).
- Parameters: `k1 = 1.5`, `b = 0.75`.
- IDF formula (`+1` smoothing, matching Okapi BM25):

$$\text{IDF}(t) = \ln\!\left(1 + \frac{N - \text{df}(t) + 0.5}{\text{df}(t) + 0.5}\right)$$

- Score contribution per matched query term:

$$\text{score}(D, q) = \sum_{t \in q} \text{IDF}(t) \cdot \frac{f(t, D) \cdot (k_1 + 1)}{f(t, D) + k_1 \cdot \left(1 - b + b \cdot \frac{|D|}{\text{avgdl}}\right)}$$

### Reciprocal Rank Fusion (RRF)

In `mode: "hybrid"`, the top `bm25_candidates` (default `40`) lexical matches and top `bm25_candidates` semantic cosine-similarity matches are fused using RRF with `k = 60` (`1`-based ranks):

$$\text{RRF}(d) = \sum_{r \in \{\text{BM25}, \text{Embed}\}} \frac{1}{60 + \text{rank}_r(d)}$$

---

## 5. Retrieval Modes Compared

```mermaid
flowchart TD
    Q["cohere_corpus_search(corpus_name, query, mode)"] --> F["Filter by optional path_prefix"]
    F --> M{"mode?"}
    M -->|"bm25"| B0["Local BM25 Top N (0 API calls)"]
    M -->|"bm25_rerank (default)"| B1["Local BM25 Top bm25_candidates"]
    B1 -->|"0 matches"| Z["Short-circuit: 0 API calls + note suggesting hybrid/semantic"]
    B1 -->|">0 matches"| RR["1 Rerank Call (cloud or local)"]
    M -->|"hybrid"| H["BM25 + Cached Embed (search_document / search_query) -> RRF (k=60)"]
    H --> OPT1{"rerank = true?"}
    OPT1 -->|"yes"| RR
    OPT1 -->|"no"| OUT["Return top_n with scores & line ranges"]
    M -->|"semantic"| S["Cached Embed Cosine Similarity"]
    S --> OPT2{"rerank = true?"}
    OPT2 -->|"yes"| RR
    OPT2 -->|"no"| OUT
    RR --> OUT
```

| Mode | Default `rerank` | Cloud Calls (warm cache) | Output Scores | Best For |
| :--- | :---: | :---: | :--- | :--- |
| `bm25` | `false` | `0` | `bm25_score` | Exact identifiers, error codes, testing `path_prefix` |
| `bm25_rerank` | `true` | `0` or `1` | `bm25_score`, `relevance_score` | **Best default Trial-key ROI** — filters noisy lexical hits down to exact code/doc spans |
| `hybrid` | `false` | `1` query embed (+`1` rerank if opted in) | `bm25_score`, `cosine_score`, `rrf_score`, opt. `relevance_score` | Concept/synonym queries; combine `embed_provider: "local"` + `rerank_provider: "cohere"` |
| `semantic` | `false` | `1` query embed (+`1` rerank if opted in) | `cosine_score`, opt. `relevance_score` | Pure semantic similarity when lexical keywords don't match |

---

## 6. Official Cohere Reranking Best Practices

From [Best Practices for Using Rerank](https://docs.cohere.com/v2/docs/reranking-best-practices) and [Cohere Rerank](https://docs.cohere.com/v2/docs/rerank):

| Official Constraint | Min | Max | Default |
| :--- | :---: | :---: | :---: |
| Number of documents per request | `1` | `10,000` | N/A |
| `max_tokens_per_doc` (`rerank-v5.0`) | `1` | N/A | `4,096` |
| `max_chunks_per_doc` (earlier models) | `1` | N/A | `1` |
| Tokens per query | `1` | `2,048` | N/A |

- **How Rerank counts context:** Query tokens and document tokens share the per-document context window. Oversized documents are automatically chunked and scored as the maximum chunk relevance score:
  - `rerank-v5.0` / `rerank-v4.0` (`32,768` context): **`32,764` usable tokens** per chunk (~48–50 pages).
  - `rerank-v3.5` / `rerank-v3.0` (`4k` context): **`4,093` usable tokens** per chunk.
- **Formatting semi-structured data:** Cohere recommends passing JSON, tables, or structured records as YAML strings for best ranking accuracy.
- **Why pre-filtering matters:** Even though the API accepts up to `10,000` docs, passing 30–100 locally pre-filtered BM25/vector chunks keeps latency low, avoids truncation, and protects Trial RPM (`10 req/min`).
