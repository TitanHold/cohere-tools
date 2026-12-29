# cohere-tools — Workspace Instructions (`AGENTS.md`)

Trial-safe [Cohere v2 API](https://docs.cohere.com/) and local OpenAI/rerank integration for Google Antigravity, providing a zero-dependency Node.js stdio MCP server (`cohere-tools_cohere`) and the `cohere-retrieval` skill.

## Mandatory Invariants

0. **Git SHA-256 Object Format:**
   - This repository uses **Git SHA-256** (`hash_algorithm: sha256`, `64`-character commit IDs; requires **Git 2.41+**).
   - Never hardcode 40-character SHA-1 commit regexes for repository commits in scripts, tests, or docs.
   - GitHub Actions workflows MUST pin `actions/checkout` v7+ (`3d3c42e5aac5ba805825da76410c181273ba90b1`) and all external actions to full 40-character SHAs.

1. **Zero External Runtime Dependencies:**
   - Use built-in `node:*` modules and global `fetch` only (Node.js 20+ ESM). Do not add `dependencies` or `devDependencies` to `package.json` without explicit owner approval.

2. **Manifest & Version Parity:**
   - Keep `package.json` (`version`), `plugin.json` (`version`), and `scripts/cohere-mcp.mjs` (`SERVER_VERSION`) strictly equal. CI fails on mismatch.

3. **Trial Budget, Privacy & Local Routing Guardrails:**
   - Cohere Trial keys are capped at **1,000 calls/month** and restricted to non-commercial evaluation. Never send secrets, credentials, proprietary source code, or regulated data to Cohere Cloud endpoints; route sensitive or bulk work to `provider: "local"`.
   - Never set `override_cap: true` unless the user explicitly asks to bypass `COHERE_MONTHLY_CALL_CAP`.
   - Respect `COHERE_ALLOWED_ROOTS` during `cohere_corpus_index` and preserve secret-file skipping and atomic writes for `usage-ledger.json`, `embed-cache.json`, and `corpora/*.json`.
   - Never print, log, or commit `COHERE_API_KEY` or `COHERE_LOCAL_API_KEY`.

4. **Formatting & Attribution:**
   - Write all text files as **BOM-free UTF-8 with LF (`\n`) line endings** (enforced by `.gitattributes`).
   - Do not describe Andrew D. Paolucci using the legally protected title (`"engineer"` or compound variants) anywhere in docs, metadata, or commit messages.

## Verification Before Commit

```bash
node tests/cohere-mcp.test.mjs
agy plugin validate .
```

*(Note: `agy plugin validate --strict .` warns that repo-root `AGENTS.md` is not loaded by the plugin loader; keep it at the root for contributor governance rather than moving it into `rules/`, which would inject contributor instructions into plugin users' sessions.)*
