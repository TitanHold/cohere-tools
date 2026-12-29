# Architecture, Development & Troubleshooting

---

## 1. MCP Server Protocol Internals (`scripts/cohere-mcp.mjs`)

`cohere-mcp.mjs` implements a lightweight, newline-delimited **JSON-RPC 2.0** server over `stdin` / `stdout`:

- **`stdout` purity:** Only JSON-RPC responses are written to `stdout`. Diagnostics go strictly to `stderr`.
- **Graceful shutdown & `EPIPE` safety:** Tracks `inFlight` async tool calls and flushes `process.stdout` via `process.stdout.write("", () => process.exit(0))` so large piped responses are never truncated on `stdin` EOF; handles `stdout` `EPIPE` cleanly.
- **Supported methods:**
  - `initialize` — Negotiates `protocolVersion` against `["2025-06-18", "2025-03-26", "2024-11-05"]` (defaults to `"2025-03-26"`), declares `capabilities: { tools: {} }`, and returns `serverInfo: { name: "cohere-tools", version: "1.3.0" }`.
  - `notifications/initialized` — Notification (no response).
  - `ping` — Returns `{}`.
  - `tools/list` — Returns all 9 tool schemas (`TOOL_DEFINITIONS`, all with `additionalProperties: false`).
  - `tools/call` — Validates known tool names and plain-object `arguments` (`-32602`), then returns tool JSON or `{ isError: true }`.
- **JSON-RPC batch arrays:** Empty `[]` returns `-32600` (`id: null`); non-empty arrays execute concurrently and return an array of non-notification responses.
- **JSON-RPC error codes:** `-32700` (Parse error), `-32600` (Invalid Request), `-32601` (Method not found), `-32602` (Invalid params), `-32603` (Internal error).

---

## 2. Repository & Antigravity Plugin Layout

```text
cohere-tools/
├── plugin.json                        # Antigravity plugin manifest (v1.3.0)
├── mcp_config.json                    # Stdio server definition + COHERE_API_KEY variable
├── package.json                       # Zero-dependency ESM package descriptor
├── assets/logo.svg                    # 128x128 square vector logo
├── scripts/
│   └── cohere-mcp.mjs                 # Zero-dependency MCP server (all 9 tools)
├── skills/
│   └── cohere-retrieval/
│       └── SKILL.md                   # Progressive-disclosure budget discipline runbook
├── docs/
│   └── local-backends.md              # Local manager quick-start guide
├── tests/
│   └── cohere-mcp.test.mjs            # Cross-platform mock-server integration tests
├── .github/workflows/
│   ├── ci.yml                         # GitHub Actions matrix (ubuntu-latest + windows-latest x Node 20, 22, 24)
│   └── codeql.yml                     # SHA-pinned CodeQL analysis (actions, javascript-typescript)
├── .gitattributes                     # Enforce LF line endings
├── .gitignore                         # Ignore .env, caches, ledgers, corpora
├── AGENTS.md                          # Repository governance & contributor rules
├── CHANGELOG.md                       # Release history
├── CONTRIBUTING.md                    # Contributor workflow & CI overview
├── LICENSE                            # MIT License
├── README.md                          # User-facing overview
└── SECURITY.md                        # Vulnerability reporting & security controls
```

---

## 3. Running Tests & Validation

The test suite (`tests/cohere-mcp.test.mjs`) spins up **four in-process HTTP mock servers** on `127.0.0.1:0` (Cohere v2, OpenAI + `/v1/rerank`, Ollama `/api/tags` + Infinity `/rerank` `/embeddings`, and Infinity `/models`), so it runs offline with **0 real API calls**:

```bash
# Run full integration test suite
node tests/cohere-mcp.test.mjs

# Validate plugin manifest, skill frontmatter, and MCP config
# (Note: --strict warns on repo-root AGENTS.md, which intentionally holds contributor rules rather than runtime plugin rules/)
agy plugin validate .
```

GitHub Actions CI (`.github/workflows/ci.yml`) runs manifest/version-parity checks plus `npm test` across a 6-job matrix (`ubuntu-latest` and `windows-latest` × Node `20`, `22`, and `24`) using SHA-pinned actions and `permissions: contents: read`. `.github/workflows/codeql.yml` runs SHA-pinned CodeQL analysis for `actions` and `javascript-typescript`.

### What the Test Suite Verifies

- Protocol handshake (`initialize`, `notifications/initialized`, `ping`, `tools/list` = 9 tools, unknown method `-32601`).
- Cloud `cohere_rerank` (metadata preservation), `cohere_embed` (cache hits), `cohere_embed_search` (hybrid + rerank), and `cohere_chat` (grounded citations).
- Corpus lifecycle (`cohere_corpus_index` with `embed: false` & `embed: true`, binary/excluded-dir skipping, incremental file reuse, `path_prefix`, `bm25`, `bm25_rerank`, zero-match short-circuit, `max_embed_calls: 0` pre-flight block, `hybrid` + `rerank: true`, path-traversal rejection `../evil`, `list`/`info`/`delete`).
- Cap guard (`COHERE_MONTHLY_CALL_CAP=1` block + `override_cap: true`).
- Missing `COHERE_API_KEY` graceful startup and actionable error.
- Local OpenAI + `/v1/rerank` backend (no key, cap=1, `/v1` suffix dedup, cache isolation, separate `local_calls` & `last_local_call_at`), Ollama `/api/tags` + Infinity `/rerank` HTTP 404 fallback, unreachable-port probing, `model_details` probe metadata, hybrid split (`embed_provider: "local"` + `rerank_provider: "cohere"` with `cloud_api_calls`/`local_api_calls`), and `COHERE_DEFAULT_PROVIDER=auto`.
- `v1.3.0` local chat hardening: `strict_grounding` (XML `<document id="...">` wrapping, multi-key `key: value` formatting, validation), `citations_mode` / extracted inline citations, `served_model` / `model_mismatch` (including `llama-server` `.gguf` basename non-mismatch), `truncated` / `warnings` (reasoning-token exhaustion hint), and `include_reasoning`.

---

## 4. Troubleshooting Matrix

For official Cohere HTTP status code explanations, see [Cohere API Errors](https://docs.cohere.com/v2/reference/errors).

| Symptom | Likely Cause | Fix |
| :--- | :--- | :--- |
| `COHERE_API_KEY is not configured` | Key unset or literal `${COHERE_API_KEY}` placeholder passed | Open the **cohere-tools** plugin page in Antigravity, enter your key from [dashboard.cohere.com/api-keys](https://dashboard.cohere.com/api-keys), and enable the plugin (or pass `provider: "local"` if using a local backend). |
| `HTTP 401` / `HTTP 403` | Invalid, revoked, or malformed key | Regenerate key at [dashboard.cohere.com/api-keys](https://dashboard.cohere.com/api-keys) and update the plugin variable. |
| `HTTP 429` | Trial RPM or monthly cap reached | Wait briefly (`20 RPM` Chat, `10 RPM` Rerank) and run `cohere_budget_status` (see [Rate Limits](https://docs.cohere.com/v2/docs/rate-limits)). |
| `Monthly Cohere call cap guard blocked this request` | Local ledger reached `COHERE_MONTHLY_CALL_CAP` (`950`) | Pre-filter locally, use `provider: "local"`, raise `COHERE_MONTHLY_CALL_CAP`, or pass `override_cap: true`. |
| `Embedding guard blocked this request ... exceeding max_embed_calls` | Too many uncached chunks for one run | Narrow `path_prefix` / `extensions`, embed via local backend (`embed_provider: "local"`), use `mode: "bm25_rerank"`, or raise `max_embed_calls`. |
| `bm25_rerank` returns `results: []` with `api_calls: 0` | Zero lexical keyword overlap | Broaden query terms or switch to `mode: "hybrid"` / `"semantic"`. |
| `cohere_backends_status` shows `reachable: false` | Local manager not running or wrong port | Start Unsloth Studio / Ollama / `llama-swap` / GPUStack / LocalAI and verify `COHERE_LOCAL_API_BASE` or per-capability URL. |
| `llama-server --embedding` returns `HTTP 400` (`input (...) is too large`) | Default physical batch `-ub 512` is smaller than 1,600-char Markdown chunks (~550–600 tokens) | Launch `llama-server` with `-b 2048 -ub 2048` or pass a smaller `chunk_chars` (e.g., `1200`). |
| Local backend request times out (`timed out after ...ms`) | Cold model load or slow CPU-offloaded reasoning model | Increase `COHERE_LOCAL_TIMEOUT_MS` (default `120000` ms, range `1000`–`600000` ms). |
| `cohere_chat` returns `truncated: true` or empty `text` with reasoning warning | Local reasoning model spent `max_tokens` on thinking tokens | Raise `max_tokens` (e.g., `512+`), pass `include_reasoning: true` to inspect reasoning text, or use a fast non-reasoning model (`tiny-aya-global`, `tiny-aya-water`, `tiny-aya-fire`, `tiny-aya-earth`). |
| `model_mismatch: true` in `cohere_chat` / `cohere_embed` | Local server fell back to a different `served_model` than requested | Inspect `cohere_backends_status` (`models` / `model_details`) and pass an exact loaded model ID (`llama-server` full `.gguf` paths with matching basenames do not trigger mismatch). |
| New plugin or updated `v1.3.0` tools don't appear in UI | Desktop UI cache or active MCP session hasn't reloaded | Refresh/restart Antigravity or toggle **cohere-tools** off and back on. |
| `agy plugin validate https://github.com/...` fails with Windows MSYS `git-submodule` `0xC0000142` | Transient Git for Windows MSYS fork issue inside `agy`'s clone helper | Clone manually and run `agy plugin validate --strict .` locally (the repo contains no submodules). |
