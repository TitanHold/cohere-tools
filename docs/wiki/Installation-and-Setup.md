# Installation & Setup

`cohere-tools` ships as a standard Google Antigravity plugin (`plugin.json` + `mcp_config.json` + `scripts/cohere-mcp.mjs` + `skills/cohere-retrieval/SKILL.md`) with **zero external npm dependencies**.

For official Cohere account and API key onboarding, see [Working with Cohere's API and SDK](https://docs.cohere.com/v2/reference/about) and the [Cohere API Keys Dashboard](https://dashboard.cohere.com/api-keys). For Antigravity plugin structure rules, see [Build Plugins](https://antigravity.google/docs/build-plugins).

---

## Prerequisites

- **Node.js 20 or newer** on `PATH` (uses built-in `node:fs`, `node:path`, `node:os`, `node:crypto`, `node:readline`, and global `fetch`).
- **A Cohere API key** (Trial, Production, or Evaluation) from <https://dashboard.cohere.com/api-keys> — *optional if you exclusively target local OpenAI/rerank backends*.

---

## Option 1: Install via Antigravity CLI

```bash
agy plugin install https://github.com/TitanHold/cohere-tools
```

Because `mcp_config.json` declares a user-prompted `COHERE_API_KEY` variable, Antigravity leaves the plugin **disabled** until you enter the key and enable it.

## Option 2: Manual Global Plugin Install

Clone directly into your global Antigravity plugins directory:

**macOS / Linux:**
```bash
git clone https://github.com/TitanHold/cohere-tools.git ~/.gemini/config/plugins/cohere-tools
```

**Windows (PowerShell 5.1):**
```powershell
git clone https://github.com/TitanHold/cohere-tools.git "$env:USERPROFILE\.gemini\config\plugins\cohere-tools"
```

## Activating in Antigravity

1. Open the **cohere-tools** plugin page in Antigravity (**Plugins** / **Customizations**).
   - If the desktop UI cache hasn't picked up a freshly cloned directory yet, refresh or restart the Antigravity app.
2. Enter your `COHERE_API_KEY` (from <https://dashboard.cohere.com/api-keys>) — or enter the sentinel `local` (`none` / `disabled` also treated as unconfigured) if you only use local backends.
3. Toggle the plugin **on**.
4. Verify in chat by running `cohere_budget_status` (0 API calls) — confirm `api_key_configured: true`.

---

## Option 3: Standalone MCP Client Config (Cursor, Claude Desktop, Custom)

You can run `scripts/cohere-mcp.mjs` with any stdio MCP client:

```json
{
  "mcpServers": {
    "cohere-tools": {
      "command": "node",
      "args": [
        "/path/to/cohere-tools/scripts/cohere-mcp.mjs",
        "--data-dir",
        "/path/to/persistent-data-dir"
      ],
      "env": {
        "COHERE_API_KEY": "your-cohere-api-key",
        "COHERE_MONTHLY_CALL_CAP": "950"
      }
    }
  }
}
```

> **Tip:** To run 100% offline without a Cohere Cloud key, omit `COHERE_API_KEY` and set `COHERE_DEFAULT_PROVIDER=local` plus `COHERE_LOCAL_API_BASE` (see [Local Backends & Hybrid Routing](Local-Backends-and-Hybrid-Routing.md)).

---

## Data Directory Resolution Order

The server resolves its persistent writable directory (`DATA_DIR`) in this exact order:

1. `--data-dir <path>` or `--data-dir=<path>` CLI flag (ignoring an unexpanded literal `${PLUGIN_DATA}`).
2. `PLUGIN_DATA` environment variable (automatically set by Antigravity for plugin MCP servers; ignores literal `${PLUGIN_DATA}`).
3. Fallback: `~/.gemini/antigravity/plugin-data/cohere-tools`.

Files stored inside `DATA_DIR`:
- `usage-ledger.json`
- `embed-cache.json`
- `corpora/<corpus_name>.json`

---

## Complete Environment Variable Reference

| Variable | Scope | Default | Behavior |
| :--- | :--- | :--- | :--- |
| `COHERE_API_KEY` | Cloud | *(unset)* | Bearer token for Cohere v2 REST calls. Empty or literal `${COHERE_API_KEY}` is treated as unconfigured; server still boots cleanly. |
| `COHERE_API_BASE` | Cloud | `https://api.cohere.com` | Base URL for `/v2/chat`, `/v2/embed`, and `/v2/rerank`. Trailing slashes are stripped. Useful for mock servers or proxies. |
| `COHERE_MONTHLY_CALL_CAP` | Cloud Guard | `950` | Non-negative integer hard cap on monthly UTC **cloud** calls (`0` blocks all cloud calls; invalid values fail closed; soft warning at `800` when cap is `950`, else `Math.floor(cap * 0.8)`). Does **not** affect local calls. |
| `COHERE_EMBED_CACHE_MAX_ENTRIES` | Cache | `25000` | Maximum cached embedding vectors in compact `embed-cache.json` (`0` = unlimited; FIFO eviction of oldest entries). |
| `COHERE_ALLOWED_ROOTS` | Security | *(unset)* | Optional `path.delimiter`-separated allowlist of root directories permitted in `cohere_corpus_index` (resolved via `fs.realpathSync`). |
| `COHERE_DEFAULT_PROVIDER` | Routing | `cohere` | Default provider when a tool call omits `provider`: `cohere`, `local`, or `auto` (`auto` chooses `local` if a local URL is set for that capability, else `cohere`). |
| `COHERE_LOCAL_API_BASE` | Local | *(unset)* | Shared base URL for local chat, embed, and rerank endpoints (e.g., `http://127.0.0.1:8080`). |
| `COHERE_LOCAL_CHAT_BASE` | Local | `COHERE_LOCAL_API_BASE` | Per-capability override for `/v1/chat/completions`. |
| `COHERE_LOCAL_EMBED_BASE` | Local | `COHERE_LOCAL_API_BASE` | Per-capability override for `/v1/embeddings`. |
| `COHERE_LOCAL_RERANK_BASE` | Local | `COHERE_LOCAL_API_BASE` | Per-capability override for `/v1/rerank` (with automatic HTTP 404 fallback to `/rerank`). |
| `COHERE_LOCAL_API_KEY` | Local | *(unset)* | Optional Bearer token sent to local servers (e.g., GPUStack or authenticated reverse proxies). |
| `COHERE_LOCAL_CHAT_MODEL` | Local | `command-r7b` | Default model ID for local chat requests. |
| `COHERE_LOCAL_EMBED_MODEL` | Local | `bge-m3` | Default model ID for local embedding requests. |
| `COHERE_LOCAL_RERANK_MODEL` | Local | `bge-reranker-v2-m3` | Default model ID for local rerank requests. |
| `COHERE_LOCAL_TIMEOUT_MS` | Local | `120000` | Timeout in ms for local chat, embed, and rerank requests (range `1000`–`600000`). Useful for cold model loads and CPU-offloaded MoE models. |
| `PLUGIN_DATA` | Storage | *(auto by Antigravity)* | Persistent writable directory fallback if `--data-dir` is omitted. |

> **Important (Antigravity `mcp_config.json`):** Never duplicate `PLUGIN_ROOT` or `PLUGIN_DATA` inside `"env"`, and keep `variables` scoped inside `mcpServers.cohere.variables` (not at the root of `mcp_config.json`).

---

## Local Validation & Smoke Test

```bash
# Run built-in mock-server test suite (0 real API calls)
node tests/cohere-mcp.test.mjs

# Validate plugin manifest, skill frontmatter, and MCP config
# (Note: --strict warns on repo-root AGENTS.md, which intentionally holds contributor rules rather than runtime plugin rules/)
agy plugin validate .
```
