# Changelog

All notable changes to `cohere-tools` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- Migrated repository object format from SHA-1 to **Git SHA-256** (`64`-character commit IDs) for `TitanHold` organization-wide parity.
- Expanded CI matrix in `.github/workflows/ci.yml` to include Node.js `24` alongside `20` and `22`.
- Clarified `agy plugin validate .` vs `--strict` warning for repo-root `AGENTS.md` in `README.md`, `AGENTS.md`, and `CONTRIBUTING.md`.

### Security & Hardening
- Validated local backend base URLs (`http:`/`https:` only) and warned on cleartext non-loopback HTTP when `COHERE_LOCAL_API_KEY` is configured.
- Redacted API keys, `Bearer` tokens, and credential-like URL query parameters in error messages and `redactUrl`.
- Set `redirect: "manual"` on Cohere Cloud POST requests so credential-bearing requests never silently follow redirects.
- Hardened multi-step monthly cloud cap enforcement with upfront atomic in-flight reservations (`createCloudReservation`) across `embedWithCache`, `cohere_embed_search`, and `cohere_corpus_search`, in-memory tracking of `unpersistedCloudCalls` if ledger writes fail, and corrupt-ledger backup before overwrite.
- Hardened cross-process lockfile ownership checks (`withFileLock`), exact `isPathInsideRoot` boundary matching, prototype-safe cache lookups, extended secret filename exclusions (`.p12`, `.pfx`, `.jks`, `.keystore`, `.kdbx`, `id_ecdsa*`, `id_dsa*`, `.netrc`, `.npmrc`, `.pypirc`, `.htpasswd`), non-JSON HTTP 200 probe rejection, and parameter validation for `max_tokens_per_doc`, `top_k`, and `rerank_top_n`.

### Added
- Added SHA-pinned `.github/workflows/codeql.yml` (`actions`, `javascript-typescript`).
- Added repository governance documentation: `AGENTS.md`, `SECURITY.md`, `CONTRIBUTING.md`, and `CHANGELOG.md`.

## [1.3.0] - 2026-12-26

### Added
- Strict grounding mode (`strict_grounding` default `true`) with XML `<document id="...">` wrapping and extracted inline `[id]` citations for local chat.
- `served_model` and `model_mismatch` diagnostics, `truncated` flags, and reasoning-token exhaustion warnings (plus optional `include_reasoning: true`).
- Split `cloud_api_calls` and `local_api_calls` reporting alongside `api_calls` across embed/search/index responses.
- Extended `cohere_backends_status` probe responses with `model_details` metadata (`loaded`, `quant`, `owned_by`, context lengths, capabilities).

## [1.2.2] - 2026-12-26

### Added
- Configurable `COHERE_LOCAL_TIMEOUT_MS` (default `120000`, range `1000`–`600000`) for slow/CPU-offloaded local models.
- Added Unsloth Studio and `llama-server` tuning tips in `docs/local-backends.md`.

## [1.2.1] - 2026-12-26

### Fixed
- Hardened concurrency locks, Unicode/CJK BM25 tokenization, Windows I/O handling, and Infinity `/embeddings` / `/rerank` / `/models` HTTP 404 fallbacks.
- Expanded CI matrix across Ubuntu/Windows and Node.js 20/22; fixed YAML block scalar in manifest/version parity check.
- Shortened `cohere-retrieval` skill description to reduce context budget footprint.

## [1.2.0] - 2026-12-26

### Added
- Local OpenAI-compatible (`/v1/chat/completions`, `/v1/embeddings`) and rerank (`/v1/rerank` / `/rerank`) backend routing with `COHERE_DEFAULT_PROVIDER=auto`.
- Added `cohere_backends_status` probe tool and separate `local_calls` tracking in `usage-ledger.json`.

## [1.1.0] - 2026-12-26

### Added
- Initial release of the `cohere-tools` Antigravity plugin and zero-dependency Cohere v2 MCP server (`cohere_budget_status`, `cohere_corpus_index`, `cohere_corpus_search`, `cohere_corpus_manage`, `cohere_rerank`, `cohere_embed`, `cohere_embed_search`, `cohere_chat`).
