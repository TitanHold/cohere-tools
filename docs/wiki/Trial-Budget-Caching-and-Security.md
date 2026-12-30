# Trial Budget, Caching & Security

This page documents `cohere-tools` persistence formats, quota enforcement guards, cache-key isolation, atomic write durability, and security/privacy best practices for Cohere Trial keys.

Official references:
- [Cohere API Keys and Rate Limits](https://docs.cohere.com/v2/docs/rate-limits)
- [Cohere API Errors](https://docs.cohere.com/v2/reference/errors)
- [Cohere API Keys Dashboard](https://dashboard.cohere.com/api-keys)

---

## 1. Persistent Data Files (`DATA_DIR`)

All state is stored inside `DATA_DIR` (`--data-dir` → `PLUGIN_DATA` → `~/.gemini/antigravity/plugin-data/cohere-tools`) with `0o700` dir / `0o600` file permissions (POSIX), serialized via in-process async mutexes plus cross-process `.lock` files (`wx` exclusive create with 15s stale-lock recovery), and written atomically via `<file>.<pid>.<seq>.tmp` with bounded Windows `EPERM`/`EACCES`/`EBUSY` retry/backoff on `fs.renameSync`.

### `usage-ledger.json`

Keyed by UTC month (`YYYY-MM`). Automatically migrates older `v1.0`/`v1.1` ledgers lacking `local_calls` or `last_local_call_at`:

```json
{
  "2026-12": {
    "total_calls": 4,
    "endpoints": {
      "rerank": 2,
      "embed": 1,
      "chat": 1
    },
    "local_calls": {
      "total": 12,
      "rerank": 3,
      "embed": 7,
      "chat": 2
    },
    "cache_hits": 25,
    "last_call_at": "2026-12-26T05:47:08.104Z",
    "last_local_call_at": "2026-12-26T06:02:11.419Z"
  }
}
```

- `total_calls`, `endpoints`, and `last_call_at` track **Cohere Cloud calls only** (checked against `COHERE_MONTHLY_CALL_CAP`).
- `local_calls` and `last_local_call_at` track local backend calls only (never blocked by the cloud cap, and never clobber `last_call_at`).
- `cohere_embed`, `cohere_embed_search`, `cohere_corpus_index`, and `cohere_corpus_search` report split `cloud_api_calls` and `local_api_calls` alongside `api_calls`.
- HTTP `4xx`/`5xx` and network errors do not increment the successful-call counter.

### `embed-cache.json`

Flat **compact** JSON map (bounded by `COHERE_EMBED_CACHE_MAX_ENTRIES`, default `25000`) from SHA-256 hex digest to finite float vector array, checkpointed after every batch:

- **Cloud key:** `sha256(model + "\0" + input_type + "\0" + text)` *(plus `"\0trunc=" + truncate` when `truncate` is set)*
- **Local key:** `sha256("local\0" + model + "\0" + input_type + "\0" + text)` *(plus `"\0trunc=" + truncate` when `truncate` is set)*

Prefixing local keys with `local\0` guarantees that a local vector (e.g., `bge-m3` 1024-dim) never collides with a Cohere Cloud vector (e.g., `embed-v4.0` 1536-dim), even if two models happen to share a name.

### `corpora/<corpus_name>.json`

```json
{
  "corpus_name": "my-docs",
  "root_dir": "/abs/path/to/docs",
  "indexed_at": "2026-12-26T05:47:02.409Z",
  "chunk_chars": 1600,
  "chunk_overlap_chars": 200,
  "embedded": true,
  "embed_provider": "local",
  "embed_model": "bge-m3",
  "files": [
    {
      "source": "docs/guide.md",
      "size": 2048,
      "mtime_ms": 1766728000000,
      "sha256": "...",
      "chunk_count": 2
    }
  ],
  "chunks": [
    {
      "source": "docs/guide.md",
      "start_line": 1,
      "end_line": 42,
      "sha256": "...",
      "text": "..."
    }
  ]
}
```

---

## 2. Guardrails Preventing Runaway Quota Spend

1. **Monthly Cloud Cap (`COHERE_MONTHLY_CALL_CAP`):**
   - Defaults to **`950`** (leaving a 50-call cushion under Cohere’s 1,000-call/month Trial cap).
   - Soft warning (`warning_active: true`) triggers at **`800`** (or `Math.floor(cap * 0.8)` for custom caps).
   - Pre-checks `total_calls + callsNeeded > monthly_cap` **before** sending HTTP requests.
   - Override intentionally with `override_cap: true` on a single tool call or by raising `COHERE_MONTHLY_CALL_CAP`.
2. **Batch Embed Guard (`max_embed_calls`):**
   - Checked *before* the first `/v2/embed` or `/v1/embeddings` call is sent.
   - Defaults: `25` on `cohere_corpus_index`, `10` on `cohere_corpus_search`.
   - Passing `max_embed_calls: 0` strictly forbids any uncached embedding API calls while still allowing 100% cache hits.
3. **Zero-Match BM25 Short-Circuit:**
   - In `cohere_corpus_search(mode: "bm25_rerank")`, if local BM25 finds 0 lexical matches, the tool returns immediately with `api_calls: 0` and a helpful note instead of wasting a rerank call on empty input.
4. **Auto-Batching & Deduplication:**
   - Identical texts within a single `cohere_embed` call are deduplicated before API submission, and uncached unique texts are grouped up to **96 texts per API call**.

---

## 3. Security & Privacy Hardening

- **Path traversal & Windows reserved-name prevention:** Corpus names must match `/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/` and cannot match Windows DOS device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`).
- **Root directory allowlist:** Set `COHERE_ALLOWED_ROOTS` (`path.delimiter`-separated) to restrict `cohere_corpus_index` to approved directory trees (validated with `fs.realpathSync`).
- **Symlink & secret-file exclusion:** `walkIndexFiles` skips symbolic links inside `root_dir` and skips sensitive filenames (`.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*.kdbx`, `id_rsa*`, `id_ed25519*`, `id_ecdsa*`, `id_dsa*`, `.netrc`, `.npmrc`, `.pypirc`, `.htpasswd`, `credentials.json`, `service-account*.json`). Note that `root_dir` itself is resolved via `path.resolve` / `fs.realpathSync`.
- **Key hygiene & URL validation:** `COHERE_API_KEY` and `COHERE_LOCAL_API_KEY` (plus `Bearer` tokens and credential-like URL query params) are redacted from tool outputs, error messages, and logs. `cohere_budget_status` and `cohere_backends_status` expose only boolean `api_key_configured`. Both `COHERE_API_BASE` and local backend base URLs require `http:` or `https:` protocols, and both Cohere Cloud and local backend requests use `redirect: "manual"` (rejecting unexpected HTTP `3xx` redirects).
- **Request timeouts:** Cohere Cloud calls enforce `AbortSignal.timeout(30_000)`, local inference calls enforce `COHERE_LOCAL_TIMEOUT_MS` (default `120_000` ms, range `1_000..600_000` ms), and `cohere_backends_status` probes default to `3_000` ms (range `500..15_000` ms).
- **Atomic lock ownership & corrupt-ledger recovery:** Cross-process `.lock` files include a random ownership token verified before unlink so stale-lock takeover cannot delete another process's active lock. Unreadable `usage-ledger.json` files are backed up to `usage-ledger.json.corrupt.<timestamp>` before overwrite, and unpersisted cloud calls remain counted in-memory for the current process if disk writes fail.
- **No dynamic code execution:** Zero external dependencies and zero `eval` / shell spawning inside `cohere-mcp.mjs`.

---

## 4. Cohere Trial Terms & Sensitive Data

- Trial keys are capped at **1,000 API calls/month** and intended for **non-commercial evaluation and prototyping** ([Rate Limits](https://docs.cohere.com/v2/docs/rate-limits)).
- Do **not** send credentials, secrets, regulated healthcare/financial records, or confidential proprietary source code to a free Trial key; review Cohere’s current data-usage terms on the dashboard first.
- Use `provider: "local"` (with Ollama, `llama-swap` + `llama-server`, GPUStack, or LocalAI) or pure local `mode: "bm25"` for private/sensitive repositories.
