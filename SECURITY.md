# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `1.3.x` | :white_check_mark: |
| `< 1.3.0` | :x: |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues, discussions, or pull requests.

1. **Primary Channel — GitHub Private Vulnerability Reporting:**  
   Open the **Security** tab on [`TitanHold/cohere-tools`](https://github.com/TitanHold/cohere-tools/security/advisories/new) and select **Report a vulnerability** to submit a private advisory directly to maintainers.
2. **Secondary Channel — Email:**  
   If Private Vulnerability Reporting is unavailable, email **security@titanhold.ca** with:
   - Affected repository name, commit SHA (64-character SHA-256) or release version
   - Clear description of the issue and potential impact
   - Minimal steps or proof-of-concept to reproduce
   - Any suggested remediation or patches
3. **Direct Messaging:**  
   Message **+1 (437) 332-1211** via **Telegram ([TitanHoldCA](https://t.me/TitanHoldCA))** or **Signal**.

## Scope & Response Expectations

- We aim to acknowledge vulnerability reports within **72 hours** and provide an initial assessment once reproduced.
- Please allow reasonable time for investigation and remediation before public disclosure.
- Security fixes ship alongside automated smoke tests and SHA-256 provenance metadata.

## Built-In Security & Privacy Controls

- **Zero third-party npm dependencies:** Built solely on Node.js 20+ built-ins (`node:*`) and global `fetch`.
- **Corpus path containment & secret skipping:** `COHERE_ALLOWED_ROOTS` restricts `cohere_corpus_index` roots, and common secret/credential filenames are automatically skipped during indexing.
- **Provider-namespaced cache & monthly cap guards:** Local and cloud embeddings are namespaced separately in `embed-cache.json`; `usage-ledger.json` tracks cloud and local calls independently and enforces `COHERE_MONTHLY_CALL_CAP` before dispatching cloud calls.
- **Atomic disk persistence:** State files (`usage-ledger.json`, `embed-cache.json`, `corpora/*.json`) are written atomically under `${PLUGIN_DATA}`.
- **Local-first privacy option:** Sensitive or proprietary corpora can run entirely offline against local OpenAI-compatible/rerank backends (`provider: "local"`).
