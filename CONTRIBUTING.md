# Contributing to `cohere-tools`

Human-facing counterpart to [AGENTS.md](AGENTS.md). All contributors — human and AI — follow the same conventions.

## Repository Notes

- **Git SHA-256 object format:** Uses `64`-character commit IDs (`hash_algorithm: sha256`; requires Git 2.41+).
- **Encoding & line endings:** BOM-free UTF-8 and LF (`\n`) line endings on all text files (enforced by `.gitattributes`).
- **License:** MIT — see [LICENSE](LICENSE).
- **Dependencies:** Zero external runtime or dev npm dependencies (`node:*` built-ins and global `fetch` on Node.js 20+).

## Mandatory Checks Before Pushing

```bash
node tests/cohere-mcp.test.mjs
agy plugin validate .
```

*(Note: `agy plugin validate --strict .` warns on repo-root `AGENTS.md` because contributor instructions are intentionally kept out of runtime plugin `rules/`.)*

Also ensure `package.json` (`version`), `plugin.json` (`version`), and `scripts/cohere-mcp.mjs` (`SERVER_VERSION`) stay identical whenever bumping versions.

## CI Enforcement

- **`.github/workflows/ci.yml`:** Runs manifest/version parity checks and the zero-API-call mock MCP smoke test suite across Ubuntu and Windows on Node.js 20, 22, and 24.
- **`.github/workflows/codeql.yml`:** Runs pinned CodeQL analysis for `actions` and `javascript-typescript`.
