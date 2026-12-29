import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SERVER_SCRIPT = fileURLToPath(new URL("../scripts/cohere-mcp.mjs", import.meta.url));

function deterministicVector(text) {
  const lowered = text.toLowerCase();
  const hasAuth = lowered.includes("auth") || lowered.includes("token") || lowered.includes("oauth") ? 1 : 0.05;
  const hasCache = lowered.includes("cache") || lowered.includes("sha-256") || lowered.includes("embed") ? 1 : 0.05;
  const hasRerank = lowered.includes("rerank") || lowered.includes("score") || lowered.includes("rank") ? 1 : 0.05;
  const hasCookie = lowered.includes("cookie") || lowered.includes("recipe") || lowered.includes("bake") ? 1 : 0.05;
  return [hasAuth, hasCache, hasRerank, hasCookie];
}

function startMockCohereServer() {
  const requests = [];
  let behavior = {};
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : {};
      requests.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization || "",
        clientName: req.headers["x-client-name"] || "",
        body,
      });

      const respond = () => {
        if (behavior.overrideOnce) {
          const fn = behavior.overrideOnce;
          behavior.overrideOnce = null;
          fn(req, res, body);
          return;
        }
        if (behavior.failNextEmbedBatch > 0 && req.url === "/v2/embed") {
          behavior.failNextEmbedBatch -= 1;
          if (behavior.failNextEmbedBatch === 0) {
            res.statusCode = 429;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ message: "Simulated mid-batch 429" }));
            return;
          }
        }

        res.setHeader("Content-Type", "application/json");
        if (req.url === "/v2/rerank" && req.method === "POST") {
          const docs = Array.isArray(body.documents) ? body.documents : [];
          const queryWords = String(body.query || "")
            .toLowerCase()
            .split(/\s+/)
            .filter(Boolean);
          const scored = docs
            .map((text, index) => {
              const hay = String(text).toLowerCase();
              let hits = 0;
              for (const w of queryWords) {
                if (hay.includes(w)) hits += 1;
              }
              return {
                index,
                relevance_score: Number((0.1 + hits * 0.25 + (docs.length - index) * 0.001).toFixed(4)),
              };
            })
            .sort((a, b) => b.relevance_score - a.relevance_score)
            .slice(0, body.top_n || docs.length);
          res.end(
            JSON.stringify({
              id: "rr-mock-1",
              results: scored,
              meta: { api_version: { version: "2" }, billed_units: { search_units: 1 } },
            }),
          );
          return;
        }

        if (req.url === "/v2/embed" && req.method === "POST") {
          const texts = Array.isArray(body.texts) ? body.texts : [];
          const vectors = texts.map((t) => deterministicVector(String(t)));
          res.end(
            JSON.stringify({
              id: "em-mock-1",
              embeddings: { float: vectors },
              texts,
              meta: { api_version: { version: "2" }, billed_units: { input_tokens: texts.length * 4 } },
            }),
          );
          return;
        }

        if (req.url === "/v2/chat" && req.method === "POST") {
          const docCount = Array.isArray(body.documents) ? body.documents.length : 0;
          res.end(
            JSON.stringify({
              id: "ch-mock-1",
              finish_reason: "COMPLETE",
              message: {
                role: "assistant",
                content: [
                  {
                    type: "text",
                    text: `Mock Command response for model=${body.model} docs=${docCount}`,
                  },
                ],
                citations:
                  docCount > 0
                    ? [
                        {
                          start: 0,
                          end: 20,
                          text: "Mock Command response",
                          sources: [{ type: "document", id: body.documents[0].id || "doc-0" }],
                        },
                      ]
                    : [],
              },
              usage: {
                billed_units: { input_tokens: 12, output_tokens: 8 },
                tokens: { input_tokens: 12, output_tokens: 8 },
              },
            }),
          );
          return;
        }

        res.statusCode = 404;
        res.end(JSON.stringify({ message: `Unexpected mock route: ${req.method} ${req.url}` }));
      };

      if (behavior.delayMs) {
        const d = behavior.delayMs;
        behavior.delayMs = 0;
        setTimeout(respond, d);
      } else {
        respond();
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        requests,
        setBehavior: (b) => {
          behavior = b || {};
        },
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function startMockLocalServer() {
  const requests = [];
  let behavior = {};
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : {};
      requests.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization || "",
        body,
      });

      const respond = () => {
        if (behavior.overrideOnce) {
          const fn = behavior.overrideOnce;
          behavior.overrideOnce = null;
          fn(req, res, body);
          return;
        }
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/v1/models" && req.method === "GET") {
          res.end(
            JSON.stringify({
              object: "list",
              data: [
                {
                  id: "command-r7b",
                  owned_by: "cohere-local",
                  loaded: true,
                  quant: "Q8_0",
                  native_context_length: 8192,
                  max_context_length: 16384,
                  capabilities: ["chat", "tools"],
                  status: "loaded",
                  size_bytes: 7500000000,
                },
                {
                  id: "bge-m3",
                  owned_by: "baai",
                  loaded: false,
                  capabilities: ["embeddings"],
                },
                {
                  id: "bge-reranker-v2-m3",
                  owned_by: "baai",
                },
              ],
            }),
          );
          return;
        }
        if (req.url === "/v1/chat/completions" && req.method === "POST") {
          const sysContent =
            Array.isArray(body.messages) && body.messages[0]?.role === "system" ? body.messages[0].content : "";
          res.end(
            JSON.stringify({
              id: "local-ch-1",
              model: body.model,
              choices: [
                {
                  index: 0,
                  finish_reason: "stop",
                  message: {
                    role: "assistant",
                    content: `Local response model=${body.model} grounded=${sysContent.length > 0} unwrapped=${sysContent.includes('<document id="spec-1">\nRotate tokens hourly.\n</document>')}`,
                  },
                },
              ],
              usage: { prompt_tokens: 15, completion_tokens: 6, total_tokens: 21 },
            }),
          );
          return;
        }
        if (req.url === "/v1/embeddings" && req.method === "POST") {
          const inputs = Array.isArray(body.input) ? body.input : [];
          // Return in reverse index order to verify index sorting
          const data = inputs
            .map((text, index) => ({
              object: "embedding",
              index,
              embedding: deterministicVector(String(text)),
            }))
            .reverse();
          res.end(
            JSON.stringify({
              object: "list",
              model: body.model,
              data,
              usage: { prompt_tokens: inputs.length * 3, total_tokens: inputs.length * 3 },
            }),
          );
          return;
        }
        if (req.url === "/v1/rerank" && req.method === "POST") {
          const docs = Array.isArray(body.documents) ? body.documents : [];
          const queryWords = String(body.query || "")
            .toLowerCase()
            .split(/\s+/)
            .filter(Boolean);
          const scored = docs
            .map((text, index) => {
              const hay = String(text).toLowerCase();
              let hits = 0;
              for (const w of queryWords) {
                if (hay.includes(w)) hits += 1;
              }
              return { index, relevance_score: Number((0.05 + hits * 0.3).toFixed(4)) };
            })
            // Intentionally return unsorted and unsliced to verify server sorts and slices to top_n
            .reverse();
          res.end(JSON.stringify({ id: "local-rr-1", results: scored }));
          return;
        }

        res.statusCode = 404;
        res.end(JSON.stringify({ message: `Unexpected local route: ${req.method} ${req.url}` }));
      };

      respond();
    });
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        requests,
        setBehavior: (b) => {
          behavior = b || {};
        },
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function startMockFallbackServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : {};
      requests.push({ method: req.method, url: req.url, body });
      res.setHeader("Content-Type", "application/json");

      if (req.url === "/api/tags" && req.method === "GET") {
        res.end(
          JSON.stringify({
            models: [
              {
                name: "aya-expanse:8b",
                size: 5100000000,
                details: { quantization_level: "Q4_K_M", family: "command-r" },
              },
              { name: "command-r7b:latest", size: 4200000000 },
            ],
          }),
        );
        return;
      }
      if (req.url === "/rerank" && req.method === "POST") {
        const docs = Array.isArray(body.documents) ? body.documents : [];
        res.end(
          JSON.stringify({
            id: "inf-rr-1",
            results: docs.map((_, index) => ({ index, relevance_score: Number((0.9 - index * 0.1).toFixed(2)) })),
          }),
        );
        return;
      }
      if (req.url === "/embeddings" && req.method === "POST") {
        const inputs = Array.isArray(body.input) ? body.input : [];
        res.end(
          JSON.stringify({
            object: "list",
            data: inputs.map((text, index) => ({
              index,
              embedding: deterministicVector(String(text)),
            })),
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ message: "Not found" }));
    });
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function startMockInfinityModelsServer() {
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/models" && req.method === "GET") {
      res.end(JSON.stringify({ data: [{ id: "BAAI/bge-reranker-v2-m3" }] }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ message: "Not found" }));
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function createMcpClient({ dataDir, env = {} }) {
  const child = spawn(process.execPath, [SERVER_SCRIPT, "--data-dir", dataDir], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      COHERE_API_KEY: "",
      COHERE_API_BASE: "",
      COHERE_MONTHLY_CALL_CAP: "",
      COHERE_EMBED_CACHE_MAX_ENTRIES: "",
      COHERE_ALLOWED_ROOTS: "",
      COHERE_DEFAULT_PROVIDER: "",
      COHERE_LOCAL_API_BASE: "",
      COHERE_LOCAL_CHAT_BASE: "",
      COHERE_LOCAL_EMBED_BASE: "",
      COHERE_LOCAL_RERANK_BASE: "",
      COHERE_LOCAL_API_KEY: "",
      PLUGIN_DATA: "",
      ...env,
    },
  });

  let nextId = 1;
  const pending = new Map();
  let stderrOutput = "";
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });

  function rejectAll(err) {
    for (const [, waiter] of pending) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    pending.clear();
  }

  child.stderr.on("data", (chunk) => {
    stderrOutput += chunk.toString("utf8");
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      rejectAll(new Error(`Non-JSON line on stdout: ${line}`));
      return;
    }
    if (Array.isArray(msg)) {
      if (pending.has("__batch__")) {
        const waiter = pending.get("__batch__");
        pending.delete("__batch__");
        clearTimeout(waiter.timer);
        waiter.resolve(msg);
      }
      return;
    }
    const key = msg.id === null && pending.has("__null__") ? "__null__" : msg.id;
    if (key !== undefined && pending.has(key)) {
      const waiter = pending.get(key);
      pending.delete(key);
      clearTimeout(waiter.timer);
      if (msg.error) {
        waiter.reject(new Error(`RPC error ${msg.error.code}: ${msg.error.message}`));
      } else {
        waiter.resolve(msg.result);
      }
    }
  });

  child.on("exit", (code) => {
    rejectAll(new Error(`MCP server exited early with code ${code}. stderr=${stderrOutput}`));
  });

  function sendRaw(line, waitKey) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(waitKey);
        reject(new Error(`Timed out waiting for MCP response (${String(waitKey)})`));
      }, 10_000);
      pending.set(waitKey, { resolve, reject, timer });
      child.stdin.write(`${line}\n`);
    });
  }

  function request(method, params) {
    const id = nextId++;
    const payload = { jsonrpc: "2.0", id, method };
    if (params !== undefined) payload.params = params;
    return sendRaw(JSON.stringify(payload), id);
  }

  function notify(method, params) {
    const payload = { jsonrpc: "2.0", method };
    if (params !== undefined) payload.params = params;
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async function callTool(name, args = {}) {
    return request("tools/call", { name, arguments: args });
  }

  async function close() {
    rl.close();
    child.stdin.end();
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", resolve);
    });
  }

  return { request, notify, callTool, sendRaw, close, getStderr: () => stderrOutput };
}

function parseToolJson(result) {
  assert.ok(!result.isError, `Expected success but got tool error: ${JSON.stringify(result)}`);
  assert.ok(Array.isArray(result.content) && result.content[0]?.type === "text");
  return JSON.parse(result.content[0].text);
}

async function run() {
  const mock = await startMockCohereServer();
  const mockLocal = await startMockLocalServer();
  const mockFallback = await startMockFallbackServer();
  const mockInfinityModels = await startMockInfinityModelsServer();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cohere-mcp-test-"));
  const dataDirMain = path.join(tempRoot, "main");
  const dataDirCap = path.join(tempRoot, "cap");
  const dataDirCapZero = path.join(tempRoot, "capzero");
  const dataDirNoKey = path.join(tempRoot, "nokey");
  const dataDirSharedCache = path.join(tempRoot, "sharedcache");
  const dataDirLocal = path.join(tempRoot, "local");
  const dataDirAuto = path.join(tempRoot, "auto");
  const dataDirFallback = path.join(tempRoot, "fallback");
  const dataDirPartial = path.join(tempRoot, "partial");
  const dataDirRace = path.join(tempRoot, "race");
  const dataDirAllowed = path.join(tempRoot, "allowed");
  const sampleCorpusDir = path.join(tempRoot, "sample-corpus");
  const otherCorpusDir = path.join(tempRoot, "other-corpus");

  // Populate synthetic corpus directory with code, docs, unicode/CJK, long line, secret file, ignored dirs, binary file
  fs.mkdirSync(path.join(sampleCorpusDir, "docs"), { recursive: true });
  fs.mkdirSync(path.join(sampleCorpusDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(sampleCorpusDir, ".git"), { recursive: true });
  fs.mkdirSync(path.join(sampleCorpusDir, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(
    path.join(sampleCorpusDir, "docs", "auth-guide.md"),
    [
      "# Authentication Guide",
      "",
      "OAuth token refresh rotates expired bearer credentials automatically.",
      "Always validate signature and issuer claims before accepting a token.",
      "",
      "## Rate Limits",
      "",
      "Respect HTTP 429 retry guidance on Cohere trial keys.",
      "Multilingual café résumé 東京テスト notes.",
    ].join("\r\n") + "\r\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(sampleCorpusDir, "src", "cache.ts"),
    [
      "export function buildCacheKey(model: string, text: string): string {",
      "  // SHA-256 local embedding cache key prevents duplicate embed API calls",
      "  return `${model}:${text.length}`;",
      "}",
      "",
      "export function scoreRank(relevance: number): number {",
      "  // Rerank cross-encoder relevance score normalization",
      "  return Math.max(0, Math.min(1, relevance));",
      "}",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(sampleCorpusDir, "docs", "cookies.txt"),
    "Chocolate chip cookie recipe: bake at 350 degrees for 12 minutes.\n",
    "utf8",
  );
  fs.writeFileSync(path.join(sampleCorpusDir, "docs", "empty.txt"), "   \n\n", "utf8");
  fs.writeFileSync(path.join(sampleCorpusDir, "docs", "credentials.json"), '{"secret":"do-not-index"}\n', "utf8");
  fs.writeFileSync(path.join(sampleCorpusDir, ".git", "config.md"), "should be ignored oauth token\n", "utf8");
  fs.writeFileSync(path.join(sampleCorpusDir, "node_modules", "pkg", "index.js"), "ignored oauth token\n", "utf8");
  fs.writeFileSync(path.join(sampleCorpusDir, "src", "binary.txt"), Buffer.from([0x68, 0x65, 0x00, 0x6c, 0x6f]));
  fs.writeFileSync(path.join(sampleCorpusDir, "docs", "huge.txt"), "x".repeat(4096), "utf8");
  fs.mkdirSync(otherCorpusDir, { recursive: true });
  fs.writeFileSync(path.join(otherCorpusDir, "docs", "other.md").replace(/docs[\\/]/, ""), "other dir\n", "utf8");

  try {
    // 1. Main end-to-end flow + JSON-RPC edge cases
    const client = createMcpClient({
      dataDir: dataDirMain,
      env: {
        COHERE_API_BASE: mock.url,
        COHERE_API_KEY: "test-key-123",
      },
    });

    const init = await client.request("initialize", {
      protocolVersion: "2099-01-01",
      capabilities: {},
      clientInfo: { name: "smoke-test", version: "1.0.0" },
    });
    // Unsupported protocolVersion falls back to negotiated default
    assert.equal(init.protocolVersion, "2025-03-26");
    assert.equal(init.serverInfo.name, "cohere-tools");
    assert.equal(init.serverInfo.version, "1.3.0");
    client.notify("notifications/initialized");

    const ping = await client.request("ping");
    assert.deepEqual(ping, {});

    const toolList = await client.request("tools/list");
    const toolNames = toolList.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      "cohere_backends_status",
      "cohere_budget_status",
      "cohere_chat",
      "cohere_corpus_index",
      "cohere_corpus_manage",
      "cohere_corpus_search",
      "cohere_embed",
      "cohere_embed_search",
      "cohere_rerank",
    ]);
    for (const tool of toolList.tools) {
      assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} should set additionalProperties: false`);
    }

    // JSON-RPC error cases: -32601, -32700, -32600 (primitive, missing-id, empty batch), -32602 (unknown tool, array args)
    await assert.rejects(() => client.request("nonexistent/method"), /RPC error -32601/);
    await assert.rejects(() => client.sendRaw("{not valid json", "__null__"), /RPC error -32700/);
    await assert.rejects(() => client.sendRaw("42", "__null__"), /RPC error -32600/);
    await assert.rejects(() => client.sendRaw('{"jsonrpc":"2.0"}', "__null__"), /RPC error -32600/);
    await assert.rejects(() => client.sendRaw("[]", "__null__"), /RPC error -32600/);
    await assert.rejects(() => client.request("tools/call", { name: "does_not_exist" }), /RPC error -32602/);
    await assert.rejects(
      () => client.request("tools/call", { name: "cohere_budget_status", arguments: ["bad"] }),
      /RPC error -32602/,
    );

    // Valid JSON-RPC batch array
    const batchResp = await client.sendRaw(
      JSON.stringify([
        { jsonrpc: "2.0", id: 901, method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 902, method: "ping" },
      ]),
      "__batch__",
    );
    assert.equal(batchResp.length, 2);
    assert.deepEqual(
      batchResp.map((r) => r.id).sort(),
      [901, 902],
    );

    // Budget status (0 calls)
    const status0 = parseToolJson(await client.callTool("cohere_budget_status"));
    assert.equal(status0.total_calls, 0);
    assert.equal(status0.monthly_cap, 950);
    assert.equal(status0.soft_warning_threshold, 800);
    assert.equal(status0.corpora_count, 0);
    assert.equal(status0.api_key_configured, true);
    assert.equal(status0.last_call_at, null);
    assert.equal(status0.last_local_call_at, null);
    assert.equal(mock.requests.length, 0);

    // Rerank with metadata preservation + verify X-Client-Name header
    const rerankOut = parseToolJson(
      await client.callTool("cohere_rerank", {
        query: "oauth token refresh",
        documents: [
          { id: "d1", source: "notes.md", text: "Chocolate chip cookie baking recipe" },
          { id: "d2", source: "auth.ts", text: "OAuth token refresh flow handles 401 retry" },
          { id: "d3", source: "cache.ts", text: "SHA-256 embedding cache layer" },
        ],
        top_n: 2,
      }),
    );
    assert.equal(rerankOut.results.length, 2);
    assert.equal(rerankOut.results[0].id, "d2");
    assert.equal(rerankOut.results[0].source, "auth.ts");
    assert.equal(mock.requests[0].auth, "Bearer test-key-123");
    assert.equal(mock.requests[0].clientName, "antigravity-cohere-tools");

    // HTTP error paths must NOT increment total_calls
    const callsBeforeErrs = parseToolJson(await client.callTool("cohere_budget_status")).total_calls;
    for (const status of [401, 429, 500]) {
      mock.setBehavior({
        overrideOnce: (_req, res) => {
          res.statusCode = status;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ message: `Simulated ${status}` }));
        },
      });
      const errRes = await client.callTool("cohere_chat", { prompt: "fail test" });
      assert.equal(errRes.isError, true);
      assert.match(errRes.content[0].text, new RegExp(String(status)));
    }
    mock.setBehavior({
      overrideOnce: (_req, res) => {
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html");
        res.end("<html>captive portal</html>");
      },
    });
    const htmlErr = await client.callTool("cohere_chat", { prompt: "html proxy" });
    assert.equal(htmlErr.isError, true);
    assert.match(htmlErr.content[0].text, /non-JSON/i);
    assert.equal(parseToolJson(await client.callTool("cohere_budget_status")).total_calls, callsBeforeErrs);

    // Embed twice with identical texts -> 2nd call uses cache only; compact JSON on disk
    const texts = [
      "OAuth token validation middleware",
      "SHA-256 local embedding cache",
      "Rerank top candidate scores",
    ];
    const embed1 = parseToolJson(
      await client.callTool("cohere_embed", {
        texts,
        input_type: "search_document",
      }),
    );
    assert.equal(embed1.api_calls, 1);
    assert.equal(embed1.cloud_api_calls, 1);
    assert.equal(embed1.local_api_calls, 0);
    assert.equal(embed1.cache_hits, 0);
    assert.equal(embed1.dimension, 4);
    assert.equal(embed1.vectors.length, 3);
    const cacheRaw = fs.readFileSync(path.join(dataDirMain, "embed-cache.json"), "utf8");
    assert.equal(cacheRaw.includes("\n"), false, "embed-cache.json should be compact JSON");

    // Truncate cache key isolation: START vs END must miss cache
    const truncStart = parseToolJson(
      await client.callTool("cohere_embed", {
        texts: [texts[0]],
        input_type: "search_document",
        truncate: "START",
        include_vectors: false,
      }),
    );
    const truncEnd = parseToolJson(
      await client.callTool("cohere_embed", {
        texts: [texts[0]],
        input_type: "search_document",
        truncate: "END",
        include_vectors: false,
      }),
    );
    assert.equal(truncStart.api_calls, 1);
    assert.equal(truncEnd.api_calls, 1);

    const reqCountBeforeEmbed2 = mock.requests.length;
    const embed2 = parseToolJson(
      await client.callTool("cohere_embed", {
        texts,
        input_type: "search_document",
        include_vectors: false,
      }),
    );
    assert.equal(embed2.api_calls, 0);
    assert.equal(embed2.cloud_api_calls, 0);
    assert.equal(embed2.local_api_calls, 0);
    assert.equal(embed2.cache_hits, 3);
    assert.equal(embed2.vectors, undefined);
    assert.equal(mock.requests.length, reqCountBeforeEmbed2);

    // Embed search empty docs includes rerank_model: null
    const emptySearch = parseToolJson(
      await client.callTool("cohere_embed_search", { query: "abc", documents: [] }),
    );
    assert.equal(emptySearch.rerank_model, null);
    assert.equal(emptySearch.api_calls, 0);
    assert.equal(emptySearch.cloud_api_calls, 0);
    assert.equal(emptySearch.local_api_calls, 0);

    // Embed search with rerank: true (docs already cached -> 1 embed for s4 + 1 query + 1 rerank)
    const searchOut = parseToolJson(
      await client.callTool("cohere_embed_search", {
        query: "oauth auth token",
        documents: [
          { id: "s1", text: texts[0] },
          { id: "s2", text: texts[1] },
          { id: "s3", text: texts[2] },
          { id: "s4", text: "Bake cookies at 350 degrees" },
        ],
        top_k: 3,
        rerank: true,
        rerank_top_n: 2,
      }),
    );
    assert.equal(searchOut.reranked, true);
    assert.equal(searchOut.cache_hits, 3);
    assert.equal(searchOut.api_calls, 3);
    assert.equal(searchOut.cloud_api_calls, 3);
    assert.equal(searchOut.local_api_calls, 0);
    assert.equal(searchOut.results.length, 2);
    assert.equal(searchOut.results[0].id, "s1");

    // Chat with grounding document + bad temperature / boolean flag validation
    const badTemp = await client.callTool("cohere_chat", { prompt: "x", temperature: -1 });
    assert.equal(badTemp.isError, true);
    const badStrict = await client.callTool("cohere_chat", { prompt: "x", strict_grounding: "yes" });
    assert.equal(badStrict.isError, true);
    const badInclReas = await client.callTool("cohere_chat", { prompt: "x", include_reasoning: 1 });
    assert.equal(badInclReas.isError, true);
    const chatOut = parseToolJson(
      await client.callTool("cohere_chat", {
        prompt: "Verify the auth flow summary.",
        system: "Be concise.",
        documents: [{ id: "spec-1", data: "OAuth refresh happens automatically." }],
      }),
    );
    assert.match(chatOut.text, /command-a-03-2025/);
    assert.equal(chatOut.citations.length, 1);
    assert.equal(chatOut.citations_mode, "native");
    assert.equal(chatOut.truncated, false);

    // Cloud chat without docs -> citations_mode: "none"
    const chatNoDocs = parseToolJson(
      await client.callTool("cohere_chat", { prompt: "Plain question." }),
    );
    assert.equal(chatNoDocs.citations_mode, "none");
    assert.equal(chatNoDocs.truncated, false);

    // Cloud chat MAX_TOKENS -> truncated: true + warnings
    mock.setBehavior({
      overrideOnce: (_req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            id: "ch-mock-trunc",
            finish_reason: "MAX_TOKENS",
            message: { role: "assistant", content: [{ type: "text", text: "Cut off mid-sent" }] },
            usage: { billed_units: { input_tokens: 5, output_tokens: 10 } },
          }),
        );
      },
    });
    const chatTruncCloud = parseToolJson(
      await client.callTool("cohere_chat", { prompt: "Long answer." }),
    );
    assert.equal(chatTruncCloud.truncated, true);
    assert.ok(Array.isArray(chatTruncCloud.warnings) && chatTruncCloud.warnings.length > 0);
    assert.ok(chatTruncCloud.warnings.some((w) => /truncat|max_tokens/i.test(w)));

    // Corpus indexing (embed: false -> 0 calls), secret file skipped, max_file_bytes skipped, binary skipped, empty file indexed
    const reqBeforeIndex = mock.requests.length;
    const indexRes = parseToolJson(
      await client.callTool("cohere_corpus_index", {
        corpus_name: "demo-repo",
        root_dir: sampleCorpusDir,
        chunk_chars: 250,
        chunk_overlap_chars: 80,
        max_file_bytes: 2048,
      }),
    );
    assert.equal(indexRes.api_calls, 0);
    assert.equal(indexRes.cloud_api_calls, 0);
    assert.equal(indexRes.local_api_calls, 0);
    assert.equal(indexRes.embedded, false);
    assert.equal(indexRes.files_indexed, 4); // auth-guide.md, cookies.txt, empty.txt, cache.ts
    assert.equal(indexRes.files_skipped_binary, 1);
    assert.equal(indexRes.files_skipped_large, 1);
    assert.equal(indexRes.files_skipped_secret, 1);
    assert.equal(indexRes.max_files_reached, false);
    assert.equal(mock.requests.length, reqBeforeIndex);

    // Chunk overlap invariant: no chunk exceeds chunk_chars (250)
    const savedCorpus = JSON.parse(fs.readFileSync(path.join(dataDirMain, "corpora", "demo-repo.json"), "utf8"));
    for (const ch of savedCorpus.chunks) {
      assert.ok(ch.text.length <= 250, `Chunk exceeded chunk_chars: ${ch.text.length}`);
    }

    // Re-index immediately with embed: false -> ALL 4 files (including empty.txt) reused
    const reindexEmpty = parseToolJson(
      await client.callTool("cohere_corpus_index", {
        corpus_name: "demo-repo",
        root_dir: sampleCorpusDir,
        chunk_chars: 250,
        chunk_overlap_chars: 80,
        max_file_bytes: 2048,
      }),
    );
    assert.equal(reindexEmpty.files_reused, 4);
    assert.equal(reindexEmpty.files_indexed, 0);

    // Touch auth-guide.md to bump mtime without changing content -> sha256 reuse
    const authPath = path.join(sampleCorpusDir, "docs", "auth-guide.md");
    const futureTime = new Date(Date.now() + 5000);
    fs.utimesSync(authPath, futureTime, futureTime);
    const reindexMtime = parseToolJson(
      await client.callTool("cohere_corpus_index", {
        corpus_name: "demo-repo",
        root_dir: sampleCorpusDir,
        chunk_chars: 250,
        chunk_overlap_chars: 80,
        max_file_bytes: 2048,
      }),
    );
    assert.equal(reindexMtime.files_reused, 4);
    assert.equal(reindexMtime.files_indexed, 0);

    // Corpus manage: path traversal + Windows reserved names rejected
    for (const bad of ["../evil", "CON", "nul.txt", "COM1"]) {
      const badNameErr = await client.callTool("cohere_corpus_manage", { action: "info", corpus_name: bad });
      assert.equal(badNameErr.isError, true, `Expected rejection for ${bad}`);
    }

    const listRes = parseToolJson(await client.callTool("cohere_corpus_manage", { action: "list" }));
    assert.equal(listRes.count, 1);
    assert.equal(listRes.corpora[0].embed_provider, null);

    // Negative max_embed_calls rejected (fail-closed)
    const negGuard = await client.callTool("cohere_corpus_index", {
      corpus_name: "demo-repo",
      root_dir: sampleCorpusDir,
      embed: true,
      max_embed_calls: -1,
    });
    assert.equal(negGuard.isError, true);

    // Unicode / accented Latin / CJK BM25 search
    const unicodeOut = parseToolJson(
      await client.callTool("cohere_corpus_search", {
        corpus_name: "demo-repo",
        query: "café 東京 résumé",
        mode: "bm25",
      }),
    );
    assert.equal(unicodeOut.api_calls, 0);
    assert.equal(unicodeOut.cloud_api_calls, 0);
    assert.equal(unicodeOut.local_api_calls, 0);
    assert.ok(unicodeOut.results.length >= 1);
    assert.equal(unicodeOut.results[0].source, "docs/auth-guide.md");

    // Leading slash on path_prefix normalized cleanly
    const slashPrefixOut = parseToolJson(
      await client.callTool("cohere_corpus_search", {
        corpus_name: "demo-repo",
        query: "oauth token",
        mode: "bm25",
        path_prefix: "/docs/",
      }),
    );
    assert.equal(slashPrefixOut.results.length, 1);

    // mode: "bm25" honors explicit rerank: true
    const reqBeforeBm25ExplicitRerank = mock.requests.length;
    const bm25ExplicitRerank = parseToolJson(
      await client.callTool("cohere_corpus_search", {
        corpus_name: "demo-repo",
        query: "SHA-256 embedding cache",
        mode: "bm25",
        rerank: true,
        top_n: 2,
      }),
    );
    assert.equal(bm25ExplicitRerank.reranked, true);
    assert.equal(bm25ExplicitRerank.api_calls, 1);
    assert.equal(mock.requests.length, reqBeforeBm25ExplicitRerank + 1);

    // Upfront split max_embed_calls check: docs need 1 + query needs 1 = 2; max_embed_calls: 1 must spend 0 calls
    const reqBeforeUpfront = mock.requests.length;
    const upfrontErr = await client.callTool("cohere_corpus_search", {
      corpus_name: "demo-repo",
      query: "unique upfront query text",
      mode: "semantic",
      max_embed_calls: 1,
    });
    assert.equal(upfrontErr.isError, true);
    assert.match(upfrontErr.content[0].text, /docs \+ query require 2/);
    assert.equal(mock.requests.length, reqBeforeUpfront);

    // mode: "semantic" succeeds with 2 calls (docs + fresh uncached query)
    const semOut = parseToolJson(
      await client.callTool("cohere_corpus_search", {
        corpus_name: "demo-repo",
        query: "unique semantic query text",
        mode: "semantic",
        top_n: 2,
      }),
    );
    assert.equal(semOut.mode, "semantic");
    assert.equal(semOut.reranked, false);
    assert.equal(semOut.api_calls, 2);
    assert.equal(semOut.cloud_api_calls, 2);
    assert.equal(semOut.local_api_calls, 0);
    assert.equal(semOut.results.length, 2);

    // Clean delete
    const delRes = parseToolJson(
      await client.callTool("cohere_corpus_manage", { action: "delete", corpus_name: "demo-repo" }),
    );
    assert.equal(delRes.deleted, true);

    assert.equal(client.getStderr(), "", "Expected clean stderr on main client");
    await client.close();

    // 2. Partial multi-batch (>96) embed failure checkpoints batch 1 vectors on disk
    const partialClient = createMcpClient({
      dataDir: dataDirPartial,
      env: { COHERE_API_BASE: mock.url, COHERE_API_KEY: "test-key-partial" },
    });
    await partialClient.request("initialize", { protocolVersion: "2025-03-26" });
    partialClient.notify("notifications/initialized");

    const bigTexts = Array.from({ length: 120 }, (_, i) => `unique batch item number ${i}`);
    // Add intra-call duplicate to test deduplication
    bigTexts.push(bigTexts[0]);
    mock.setBehavior({ failNextEmbedBatch: 2 });
    const partialErr = await partialClient.callTool("cohere_embed", {
      texts: bigTexts,
      include_vectors: false,
    });
    assert.equal(partialErr.isError, true);
    const partialCache = JSON.parse(fs.readFileSync(path.join(dataDirPartial, "embed-cache.json"), "utf8"));
    assert.equal(Object.keys(partialCache).length, 96, "Batch 1 vectors must be checkpointed even if batch 2 fails");
    await partialClient.close();

    // 3. Concurrent cloud cap reservation & parallel embed cache merging
    const raceClient = createMcpClient({
      dataDir: dataDirRace,
      env: {
        COHERE_API_BASE: mock.url,
        COHERE_API_KEY: "test-key-race",
        COHERE_MONTHLY_CALL_CAP: "1",
      },
    });
    await raceClient.request("initialize", { protocolVersion: "2025-03-26" });
    raceClient.notify("notifications/initialized");
    mock.setBehavior({ delayMs: 80 });
    const [r1, r2] = await Promise.all([
      raceClient.callTool("cohere_rerank", { query: "a", documents: ["alpha", "beta"] }),
      raceClient.callTool("cohere_rerank", { query: "b", documents: ["alpha", "beta"] }),
    ]);
    const okCount = [r1, r2].filter((r) => !r.isError).length;
    const errCount = [r1, r2].filter((r) => r.isError).length;
    assert.equal(okCount, 1, "Only 1 concurrent request should pass cap=1 reservation");
    assert.equal(errCount, 1, "Second concurrent request must be blocked by in-flight reservation");
    // Now override_cap parallel embeds must NOT clobber each other in embed-cache.json
    const [e1, e2] = await Promise.all([
      raceClient.callTool("cohere_embed", { texts: ["parallel-one"], override_cap: true, include_vectors: false }),
      raceClient.callTool("cohere_embed", { texts: ["parallel-two"], override_cap: true, include_vectors: false }),
    ]);
    assert.ok(!e1.isError && !e2.isError);
    const raceCache = JSON.parse(fs.readFileSync(path.join(dataDirRace, "embed-cache.json"), "utf8"));
    assert.equal(Object.keys(raceCache).length, 2, "Parallel embeds must merge instead of overwriting");
    await raceClient.close();

    // 4. Fail-closed COHERE_MONTHLY_CALL_CAP=0
    const capZeroClient = createMcpClient({
      dataDir: dataDirCapZero,
      env: { COHERE_API_BASE: mock.url, COHERE_API_KEY: "test-key", COHERE_MONTHLY_CALL_CAP: "0" },
    });
    await capZeroClient.request("initialize", { protocolVersion: "2025-03-26" });
    capZeroClient.notify("notifications/initialized");
    const blockedZero = await capZeroClient.callTool("cohere_chat", { prompt: "blocked" });
    assert.equal(blockedZero.isError, true);
    assert.match(blockedZero.content[0].text, /cap guard blocked/i);
    await capZeroClient.close();

    // 5. Cross-provider cache isolation in the SAME dataDir with identical (model, input_type, text)
    const sharedClient = createMcpClient({
      dataDir: dataDirSharedCache,
      env: {
        COHERE_API_BASE: mock.url,
        COHERE_API_KEY: "test-key-shared",
        COHERE_LOCAL_API_BASE: mockLocal.url,
      },
    });
    await sharedClient.request("initialize", { protocolVersion: "2025-03-26" });
    sharedClient.notify("notifications/initialized");
    const cEmb = parseToolJson(
      await sharedClient.callTool("cohere_embed", {
        provider: "cohere",
        model: "shared-model",
        texts: ["identical text"],
        include_vectors: false,
      }),
    );
    const lEmb = parseToolJson(
      await sharedClient.callTool("cohere_embed", {
        provider: "local",
        model: "shared-model",
        texts: ["identical text"],
        include_vectors: false,
      }),
    );
    assert.equal(cEmb.api_calls, 1);
    assert.equal(cEmb.cloud_api_calls, 1);
    assert.equal(cEmb.local_api_calls, 0);
    assert.equal(lEmb.api_calls, 1, "Local provider must NOT reuse cloud cache entry for identical model/text");
    assert.equal(lEmb.cloud_api_calls, 0);
    assert.equal(lEmb.local_api_calls, 1);
    assert.equal(lEmb.cache_hits, 0);
    assert.equal(parseToolJson(await sharedClient.callTool("cohere_budget_status")).cache.entries, 2);

    // last_local_call_at must update on local calls without clobbering cloud last_call_at
    const statusAfterCloudThenLocal = parseToolJson(await sharedClient.callTool("cohere_budget_status"));
    assert.ok(statusAfterCloudThenLocal.last_call_at, "last_call_at must be set after cloud call");
    assert.ok(statusAfterCloudThenLocal.last_local_call_at, "last_local_call_at must be set after local call");
    const savedCloudCallAt = statusAfterCloudThenLocal.last_call_at;
    const savedLocalCallAt = statusAfterCloudThenLocal.last_local_call_at;
    await new Promise((r) => setTimeout(r, 25));
    parseToolJson(
      await sharedClient.callTool("cohere_chat", {
        provider: "local",
        model: "command-r7b",
        prompt: "Ping local timestamp check",
      }),
    );
    const statusAfterSecondLocal = parseToolJson(await sharedClient.callTool("cohere_budget_status"));
    assert.equal(statusAfterSecondLocal.last_call_at, savedCloudCallAt, "local call must NOT clobber cloud last_call_at");
    assert.ok(statusAfterSecondLocal.last_local_call_at >= savedLocalCallAt, "last_local_call_at must remain populated/updated");
    await sharedClient.close();

    // 6. Local backend tests (sentinel COHERE_API_KEY="local", cap=0, /v1-suffixed URL, doc unwrap, rerank sort/slice + invalid index)
    const localClient = createMcpClient({
      dataDir: dataDirLocal,
      env: {
        COHERE_API_BASE: mock.url,
        COHERE_API_KEY: "local",
        COHERE_MONTHLY_CALL_CAP: "0",
        COHERE_LOCAL_API_BASE: `${mockLocal.url}/v1`,
        COHERE_LOCAL_API_KEY: "local-secret",
      },
    });
    await localClient.request("initialize", { protocolVersion: "2025-03-26" });
    localClient.notify("notifications/initialized");
    assert.equal(parseToolJson(await localClient.callTool("cohere_budget_status")).api_key_configured, false);
    const defaultBackends = parseToolJson(await localClient.callTool("cohere_backends_status", { probe: false }));
    assert.equal(defaultBackends.local.timeout_ms, 120000, "Default local timeout must be 120000ms");

    const localChat = parseToolJson(
      await localClient.callTool("cohere_chat", {
        provider: "local",
        prompt: "Summarize auth",
        documents: [{ id: "spec-1", data: "Rotate tokens hourly." }],
      }),
    );
    assert.equal(localChat.provider, "local");
    assert.match(localChat.text, /grounded=true unwrapped=true/);
    assert.equal(localChat.citations_mode, "extracted_inline");
    assert.equal(localChat.truncated, false);
    assert.equal(localChat.budget.total_calls, 0);
    assert.equal(localChat.budget.local_calls.chat, 1);
    assert.equal(localChat.budget.last_call_at, null, "local-only call must leave cloud last_call_at null");
    assert.ok(localChat.budget.last_local_call_at, "local call must populate last_local_call_at");

    // v1.3.0: Verify model_details in cohere_backends_status (preserves flat models: string[])
    const localBackendsProbed = parseToolJson(await localClient.callTool("cohere_backends_status", { probe: true }));
    const localProbeKey = `${mockLocal.url}/v1`;
    const localProbe = localBackendsProbed.probes[localProbeKey] || localBackendsProbed.probes[mockLocal.url];
    assert.ok(localProbe && localProbe.reachable, "Expected reachable probe entry for mockLocal");
    assert.deepEqual(localProbe.models, ["command-r7b", "bge-m3", "bge-reranker-v2-m3"]);
    assert.ok(localProbe.model_details && typeof localProbe.model_details === "object", "model_details must be present");
    assert.equal(localProbe.model_details["command-r7b"].loaded, true);
    assert.equal(localProbe.model_details["command-r7b"].quant, "Q8_0");
    assert.equal(localProbe.model_details["command-r7b"].native_context_length, 8192);
    assert.equal(localProbe.model_details["command-r7b"].max_context_length, 16384);
    assert.deepEqual(localProbe.model_details["command-r7b"].capabilities, ["chat", "tools"]);
    assert.equal(localProbe.model_details["command-r7b"].size_bytes, 7500000000);
    assert.equal(localProbe.model_details["command-r7b"].owned_by, "cohere-local");
    assert.equal(localProbe.model_details["bge-m3"].loaded, false);

    // v1.3.0: strict_grounding default (true), multi-key object doc formatting, XML wrapping, ID quote sanitization
    const badLocalStrict = await localClient.callTool("cohere_chat", {
      provider: "local",
      prompt: "test",
      strict_grounding: "false",
    });
    assert.equal(badLocalStrict.isError, true);
    const localReqIdxBefore = mockLocal.requests.length;
    parseToolJson(
      await localClient.callTool("cohere_chat", {
        provider: "local",
        model: "command-r7b",
        prompt: "Check docs",
        documents: [
          { id: "str-1", data: "Plain string body." },
          { id: "txt-1", data: { text: "Single text key body." } },
          { id: "multi-1", data: { title: "Auth Spec", owner: "sec-team", meta: { tier: 1 } } },
          { id: 'q"1', data: "Quoted ID doc." },
        ],
      }),
    );
    const capturedStrictReq = mockLocal.requests[localReqIdxBefore];
    const capturedStrictSys = capturedStrictReq.body.messages[0].content;
    assert.match(capturedStrictSys, /Answer ONLY using the reference documents below/i);
    assert.match(capturedStrictSys, /never invent URLs or Markdown links/i);
    assert.ok(capturedStrictSys.includes('<document id="str-1">\nPlain string body.\n</document>'));
    assert.ok(capturedStrictSys.includes('<document id="txt-1">\nSingle text key body.\n</document>'));
    assert.ok(
      capturedStrictSys.includes(
        '<document id="multi-1">\ntitle: Auth Spec\nowner: sec-team\nmeta: {"tier":1}\n</document>',
      ),
    );
    assert.ok(!capturedStrictSys.includes('<document id="q"1">'), "Unescaped quote must not appear in document id attribute");
    assert.ok(capturedStrictSys.includes("Quoted ID doc."));

    // v1.3.0: strict_grounding: false relaxes instruction
    const localReqIdxNonStrict = mockLocal.requests.length;
    parseToolJson(
      await localClient.callTool("cohere_chat", {
        provider: "local",
        model: "command-r7b",
        prompt: "Check docs",
        strict_grounding: false,
        documents: [{ id: "spec-1", data: "Rotate tokens hourly." }],
      }),
    );
    const capturedNonStrictSys = mockLocal.requests[localReqIdxNonStrict].body.messages[0].content;
    assert.match(capturedNonStrictSys, /Use the reference documents below to ground your response/i);
    assert.ok(!/Answer ONLY using the reference documents below/i.test(capturedNonStrictSys));
    assert.match(capturedNonStrictSys, /never invent URLs or Markdown links/i);

    // v1.3.0: Local chat without docs -> citations_mode: "none"
    const localNoDocs = parseToolJson(
      await localClient.callTool("cohere_chat", {
        provider: "local",
        model: "command-r7b",
        prompt: "No docs here",
      }),
    );
    assert.equal(localNoDocs.citations_mode, "none");
    assert.deepEqual(localNoDocs.citations, []);

    // v1.3.0: extractLocalCitations matches [id], (id), [id: id], and (id: id), ignores unknown/wrong-case IDs and fabricated Markdown/URL links
    mockLocal.setBehavior({
      overrideOnce: (_req, res, body) => {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            id: "local-cite-1",
            model: body.model,
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content:
                    "Rotate tokens hourly [spec-1] and follow policy (multi-1). Also [id: spec-1], [ID: multi-1], and (id: spec-1). Ignore [fake-id], [id: fake-id], [id: SPEC-1], [spec-1](https://evil.example/x), [id: spec-1](https://evil.example/y), and https://example.com/[multi-1]. Repeat [spec-1].",
                },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
          }),
        );
      },
    });
    const localCited = parseToolJson(
      await localClient.callTool("cohere_chat", {
        provider: "local",
        model: "command-r7b",
        prompt: "Cite sources",
        documents: [
          { id: "spec-1", data: "Rotate tokens hourly." },
          { id: "multi-1", data: { policy: "MFA required" } },
        ],
      }),
    );
    assert.equal(localCited.citations_mode, "extracted_inline");
    assert.ok(Array.isArray(localCited.citations) && localCited.citations.length >= 5);
    const citedIds = new Set(localCited.citations.map((c) => c.sources[0].id));
    const citedTexts = new Set(localCited.citations.map((c) => c.text));
    assert.ok(citedIds.has("spec-1"), "Should extract spec-1");
    assert.ok(citedIds.has("multi-1"), "Should extract multi-1");
    assert.ok(citedTexts.has("[spec-1]"), "Should extract [spec-1]");
    assert.ok(citedTexts.has("(multi-1)"), "Should extract (multi-1)");
    assert.ok(citedTexts.has("[id: spec-1]"), "Should extract [id: spec-1]");
    assert.ok(citedTexts.has("[ID: multi-1]"), "Should extract [ID: multi-1]");
    assert.ok(citedTexts.has("(id: spec-1)"), "Should extract (id: spec-1)");
    assert.ok(!citedIds.has("fake-id"), "Must ignore unknown [fake-id] and [id: fake-id]");
    assert.ok(!citedIds.has("SPEC-1"), "Must preserve exact case on document ID");
    // Ensure markdown links were not extracted as citations
    const mdLinkIdx = localCited.text.indexOf("[spec-1](https://evil.example/x)");
    assert.ok(
      !localCited.citations.some((c) => c.start === mdLinkIdx),
      "Must ignore Markdown link [spec-1](https://...)",
    );
    const mdLinkIdIdx = localCited.text.indexOf("[id: spec-1](https://evil.example/y)");
    assert.ok(
      !localCited.citations.some((c) => c.start === mdLinkIdIdx),
      "Must ignore Markdown link [id: spec-1](https://...)",
    );
    const urlIdx = localCited.text.indexOf("https://example.com/[multi-1]");
    assert.ok(
      !localCited.citations.some((c) => c.start >= urlIdx && c.start < urlIdx + "https://example.com/[multi-1]".length),
      "Must ignore ID inside URL",
    );
    for (let i = 1; i < localCited.citations.length; i += 1) {
      assert.ok(localCited.citations[i].start >= localCited.citations[i - 1].start, "Citations must be sorted by start");
    }

    // v1.3.0: served_model & model_mismatch: true + warning when backend returns different model
    mockLocal.setBehavior({
      overrideOnce: (_req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            id: "local-mismatch-1",
            model: "fallback-other-model",
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hi" } }],
          }),
        );
      },
    });
    const chatMismatch = parseToolJson(
      await localClient.callTool("cohere_chat", {
        provider: "local",
        model: "CohereLabs/nonexistent-model-xyz",
        prompt: "hi",
      }),
    );
    assert.equal(chatMismatch.served_model, "fallback-other-model");
    assert.equal(chatMismatch.model_mismatch, true);
    assert.ok(Array.isArray(chatMismatch.warnings) && chatMismatch.warnings.some((w) => /fallback-other-model|mismatch/i.test(w)));

    // v1.3.0: No false model_mismatch when llama-server returns full Windows .gguf path with matching basename
    mockLocal.setBehavior({
      overrideOnce: (_req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            id: "local-gguf-path",
            model: "C:\\models\\tiny-aya-global-q8_0.gguf",
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
          }),
        );
      },
    });
    const chatGgufPath = parseToolJson(
      await localClient.callTool("cohere_chat", {
        provider: "local",
        model: "tiny-aya-global-q8_0.gguf",
        prompt: "hi",
      }),
    );
    assert.equal(chatGgufPath.served_model, "C:\\models\\tiny-aya-global-q8_0.gguf");
    assert.ok(!chatGgufPath.model_mismatch, "Full Windows .gguf path with matching basename must NOT flag model_mismatch");
    assert.ok(!(chatGgufPath.warnings || []).some((w) => /mismatch/i.test(w)));

    // v1.3.0: served_model & model_mismatch on local cohere_embed
    mockLocal.setBehavior({
      overrideOnce: (_req, res, body) => {
        res.setHeader("Content-Type", "application/json");
        const inputs = Array.isArray(body.input) ? body.input : [];
        res.end(
          JSON.stringify({
            object: "list",
            model: "wrong-embed-model",
            data: inputs.map((t, index) => ({ object: "embedding", index, embedding: deterministicVector(String(t)) })),
          }),
        );
      },
    });
    const embedMismatch = parseToolJson(
      await localClient.callTool("cohere_embed", {
        provider: "local",
        model: "expected-embed-model",
        texts: ["mismatch embed text unique"],
        include_vectors: false,
      }),
    );
    assert.equal(embedMismatch.served_model, "wrong-embed-model");
    assert.equal(embedMismatch.model_mismatch, true);
    assert.ok(Array.isArray(embedMismatch.warnings) && embedMismatch.warnings.some((w) => /wrong-embed-model|mismatch/i.test(w)));

    // v1.3.0: Truncation (normal + reasoning-token exhaustion) & include_reasoning (default false vs true)
    mockLocal.setBehavior({
      overrideOnce: (_req, res, body) => {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            id: "local-trunc-normal",
            model: body.model,
            choices: [{ index: 0, finish_reason: "length", message: { role: "assistant", content: "Partial ans" } }],
            usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
          }),
        );
      },
    });
    const localTruncNormal = parseToolJson(
      await localClient.callTool("cohere_chat", {
        provider: "local",
        model: "command-r7b",
        prompt: "Cut me off",
        max_tokens: 20,
      }),
    );
    assert.equal(localTruncNormal.truncated, true);
    assert.ok(Array.isArray(localTruncNormal.warnings) && localTruncNormal.warnings.some((w) => /truncat|max_tokens/i.test(w)));

    // Reasoning-token exhaustion with include_reasoning default (false)
    mockLocal.setBehavior({
      overrideOnce: (_req, res, body) => {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            id: "local-trunc-reason-1",
            model: body.model,
            choices: [
              {
                index: 0,
                finish_reason: "length",
                message: {
                  role: "assistant",
                  content: "",
                  reasoning_content: "Thinking deeply about the prompt...",
                },
              },
            ],
            usage: {
              prompt_tokens: 15,
              completion_tokens: 96,
              total_tokens: 111,
              completion_tokens_details: { reasoning_tokens: 96 },
            },
          }),
        );
      },
    });
    const reasonHidden = parseToolJson(
      await localClient.callTool("cohere_chat", {
        provider: "local",
        model: "command-r7b",
        prompt: "Think too long",
        max_tokens: 96,
      }),
    );
    assert.equal(reasonHidden.truncated, true);
    assert.equal(reasonHidden.text, "");
    assert.equal(reasonHidden.reasoning, undefined, "reasoning must be omitted when include_reasoning defaults to false");
    assert.ok(
      Array.isArray(reasonHidden.warnings) &&
        reasonHidden.warnings.some((w) => /reasoning/i.test(w) && /512|1024/.test(w)),
      "Must warn about reasoning-token exhaustion and suggest 512 or 1024",
    );

    // Reasoning-token exhaustion with include_reasoning: true (using message.reasoning field)
    mockLocal.setBehavior({
      overrideOnce: (_req, res, body) => {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            id: "local-trunc-reason-2",
            model: body.model,
            choices: [
              {
                index: 0,
                finish_reason: "length",
                message: {
                  role: "assistant",
                  content: "",
                  reasoning: "Step 1: analyze...",
                },
              },
            ],
            usage: { prompt_tokens: 15, completion_tokens: 96, total_tokens: 111 },
          }),
        );
      },
    });
    const reasonShown = parseToolJson(
      await localClient.callTool("cohere_chat", {
        provider: "local",
        model: "command-r7b",
        prompt: "Think too long again",
        max_tokens: 96,
        include_reasoning: true,
      }),
    );
    assert.equal(reasonShown.truncated, true);
    assert.equal(reasonShown.reasoning, "Step 1: analyze...");
    assert.ok(Array.isArray(reasonShown.warnings) && reasonShown.warnings.some((w) => /reasoning/i.test(w)));

    const localRerank = parseToolJson(
      await localClient.callTool("cohere_rerank", {
        provider: "local",
        query: "oauth token",
        documents: ["bake cookies", "oauth token refresh", "css grid"],
        top_n: 1,
      }),
    );
    assert.equal(localRerank.results.length, 1, "Must slice unsorted local rerank results to top_n");
    assert.equal(localRerank.results[0].index, 1, "Must sort local rerank results descending");

    // Out-of-bounds rerank index from backend must error cleanly
    mockLocal.setBehavior({
      overrideOnce: (_req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ results: [{ index: 99, relevance_score: 0.9 }] }));
      },
    });
    const oobErr = await localClient.callTool("cohere_rerank", {
      provider: "local",
      query: "x",
      documents: ["only one"],
    });
    assert.equal(oobErr.isError, true);
    assert.match(oobErr.content[0].text, /Invalid rerank result index/);
    assert.equal(localClient.getStderr(), "");
    await localClient.close();

    // 6b. Configurable COHERE_LOCAL_TIMEOUT_MS (custom timeout trigger + validation)
    const timeoutClient = createMcpClient({
      dataDir: path.join(tempRoot, "timeout-ok"),
      env: {
        COHERE_API_BASE: mock.url,
        COHERE_API_KEY: "local",
        COHERE_LOCAL_API_BASE: mockLocal.url,
        COHERE_LOCAL_TIMEOUT_MS: "1000",
      },
    });
    await timeoutClient.request("initialize", { protocolVersion: "2025-03-26" });
    timeoutClient.notify("notifications/initialized");
    const customBackends = parseToolJson(await timeoutClient.callTool("cohere_backends_status", { probe: false }));
    assert.equal(customBackends.local.timeout_ms, 1000);
    mockLocal.setBehavior({
      overrideOnce: (_req, res) => {
        const timer = setTimeout(() => {
          if (!res.destroyed && !res.writableEnded) {
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ id: "slow-1", choices: [{ message: { content: "too late" } }] }));
          }
        }, 1300);
        res.on("close", () => clearTimeout(timer));
      },
    });
    const slowErr = await timeoutClient.callTool("cohere_chat", { provider: "local", prompt: "slow" });
    assert.equal(slowErr.isError, true);
    assert.match(slowErr.content[0].text, /timed out after 1000ms/i);
    assert.equal(timeoutClient.getStderr(), "");
    await timeoutClient.close();

    for (const badTimeout of ["abc", "500"]) {
      const badTimeoutClient = createMcpClient({
        dataDir: path.join(tempRoot, `timeout-bad-${badTimeout}`),
        env: {
          COHERE_API_BASE: mock.url,
          COHERE_API_KEY: "local",
          COHERE_LOCAL_API_BASE: mockLocal.url,
          COHERE_LOCAL_TIMEOUT_MS: badTimeout,
        },
      });
      await badTimeoutClient.request("initialize", { protocolVersion: "2025-03-26" });
      badTimeoutClient.notify("notifications/initialized");
      const badErr = await badTimeoutClient.callTool("cohere_backends_status", { probe: false });
      assert.equal(badErr.isError, true);
      assert.match(badErr.content[0].text, /Invalid COHERE_LOCAL_TIMEOUT_MS/i);
      await badTimeoutClient.close();
    }

    // 7. Fallback server tests: Ollama /api/tags + Infinity /rerank, /embeddings, /models 404 fallbacks
    const fbClient = createMcpClient({
      dataDir: dataDirFallback,
      env: {
        COHERE_API_BASE: mock.url,
        COHERE_LOCAL_CHAT_BASE: mockFallback.url,
        COHERE_LOCAL_EMBED_BASE: mockFallback.url,
        COHERE_LOCAL_RERANK_BASE: mockInfinityModels.url,
      },
    });
    await fbClient.request("initialize", { protocolVersion: "2025-03-26" });
    fbClient.notify("notifications/initialized");
    const fbStatus = parseToolJson(await fbClient.callTool("cohere_backends_status", { timeout_ms: 800 }));
    assert.equal(fbStatus.probes[mockFallback.url].reachable, true);
    assert.match(fbStatus.probes[mockFallback.url].endpoint, /\/api\/tags$/);
    assert.equal(fbStatus.probes[mockFallback.url].model_details["aya-expanse:8b"].size_bytes, 5100000000);
    assert.equal(fbStatus.probes[mockInfinityModels.url].reachable, true);
    assert.match(fbStatus.probes[mockInfinityModels.url].endpoint, /\/models$/);
    assert.deepEqual(fbStatus.probes[mockInfinityModels.url].models, ["BAAI/bge-reranker-v2-m3"]);
    assert.ok(fbStatus.probes[mockInfinityModels.url].model_details && typeof fbStatus.probes[mockInfinityModels.url].model_details === "object");

    const infEmbed = parseToolJson(
      await fbClient.callTool("cohere_embed", {
        provider: "local",
        texts: ["infinity fallback test"],
        include_vectors: false,
      }),
    );
    assert.equal(infEmbed.api_calls, 1);
    assert.equal(infEmbed.cloud_api_calls, 0);
    assert.equal(infEmbed.local_api_calls, 1);
    assert.ok(mockFallback.requests.some((r) => r.url === "/embeddings"));
    assert.equal(fbClient.getStderr(), "");
    await fbClient.close();

    // 8. COHERE_ALLOWED_ROOTS enforcement
    const allowedClient = createMcpClient({
      dataDir: dataDirAllowed,
      env: {
        COHERE_ALLOWED_ROOTS: sampleCorpusDir,
      },
    });
    await allowedClient.request("initialize", { protocolVersion: "2025-03-26" });
    allowedClient.notify("notifications/initialized");
    const blockedRoot = await allowedClient.callTool("cohere_corpus_index", {
      corpus_name: "blocked",
      root_dir: otherCorpusDir,
    });
    assert.equal(blockedRoot.isError, true);
    assert.match(blockedRoot.content[0].text, /COHERE_ALLOWED_ROOTS/);
    await allowedClient.close();

    // 9. Hybrid split + embed: false preserves local embedded: true + COHERE_DEFAULT_PROVIDER=auto
    const autoClient = createMcpClient({
      dataDir: dataDirAuto,
      env: {
        COHERE_API_BASE: mock.url,
        COHERE_API_KEY: "test-key-auto",
        COHERE_DEFAULT_PROVIDER: "auto",
        COHERE_LOCAL_EMBED_BASE: mockLocal.url,
      },
    });
    await autoClient.request("initialize", { protocolVersion: "2025-03-26" });
    autoClient.notify("notifications/initialized");
    const locIdx = parseToolJson(
      await autoClient.callTool("cohere_corpus_index", {
        corpus_name: "hybrid-split",
        root_dir: sampleCorpusDir,
        chunk_chars: 500,
        chunk_overlap_chars: 80,
        embed: true,
        embed_provider: "local",
      }),
    );
    assert.equal(locIdx.embedded, true);
    assert.equal(locIdx.embed_provider, "local");
    assert.ok(locIdx.api_calls > 0);
    assert.equal(locIdx.cloud_api_calls, 0);
    assert.equal(locIdx.local_api_calls, locIdx.api_calls);
    // Re-index with embed: false must preserve embedded: true
    const keepEmb = parseToolJson(
      await autoClient.callTool("cohere_corpus_index", {
        corpus_name: "hybrid-split",
        root_dir: sampleCorpusDir,
        chunk_chars: 500,
        chunk_overlap_chars: 80,
        embed: false,
      }),
    );
    assert.equal(keepEmb.embedded, true);
    assert.equal(keepEmb.embed_provider, "local");
    const splitSearch = parseToolJson(
      await autoClient.callTool("cohere_corpus_search", {
        corpus_name: "hybrid-split",
        query: "oauth bearer token",
        mode: "hybrid",
        rerank: true,
        top_n: 2,
      }),
    );
    assert.equal(splitSearch.embed_provider, "local");
    assert.equal(splitSearch.rerank_provider, "cohere");
    assert.equal(splitSearch.cloud_api_calls, 1);
    assert.ok(splitSearch.local_api_calls >= 1);
    assert.equal(splitSearch.api_calls, splitSearch.cloud_api_calls + splitSearch.local_api_calls);
    assert.equal(splitSearch.budget.total_calls, 1);
    assert.ok(splitSearch.budget.last_call_at, "cloud rerank must set last_call_at");
    assert.ok(splitSearch.budget.last_local_call_at, "local embed must set last_local_call_at");
    assert.equal(autoClient.getStderr(), "");
    await autoClient.close();

    // 10. Cap enforcement + missing key check
    const capClient = createMcpClient({
      dataDir: dataDirCap,
      env: { COHERE_API_BASE: mock.url, COHERE_API_KEY: "test-key-cap", COHERE_MONTHLY_CALL_CAP: "1" },
    });
    await capClient.request("initialize", { protocolVersion: "2025-03-26" });
    capClient.notify("notifications/initialized");
    parseToolJson(await capClient.callTool("cohere_rerank", { query: "test", documents: ["alpha", "beta"] }));
    const blockedCall = await capClient.callTool("cohere_rerank", { query: "test", documents: ["alpha", "beta"] });
    assert.equal(blockedCall.isError, true);
    parseToolJson(
      await capClient.callTool("cohere_rerank", { query: "test", documents: ["alpha", "beta"], override_cap: true }),
    );
    await capClient.close();

    const noKeyClient = createMcpClient({
      dataDir: dataDirNoKey,
      env: { COHERE_API_BASE: mock.url, COHERE_API_KEY: "${COHERE_API_KEY}" },
    });
    await noKeyClient.request("initialize", { protocolVersion: "2025-03-26" });
    noKeyClient.notify("notifications/initialized");
    assert.equal(parseToolJson(await noKeyClient.callTool("cohere_budget_status")).api_key_configured, false);
    const noKeyErr = await noKeyClient.callTool("cohere_chat", { prompt: "hello" });
    assert.equal(noKeyErr.isError, true);
    await noKeyClient.close();

    // 11. Wave 2 hardening regression tests
    // 11a. Invalid local base protocol rejected
    const badProtoClient = createMcpClient({
      dataDir: path.join(tempRoot, "badproto"),
      env: { COHERE_LOCAL_API_BASE: "file:///etc/passwd" },
    });
    await badProtoClient.request("initialize", { protocolVersion: "2025-03-26" });
    badProtoClient.notify("notifications/initialized");
    const badProtoErr = await badProtoClient.callTool("cohere_backends_status", { probe: false });
    assert.equal(badProtoErr.isError, true);
    assert.match(badProtoErr.content[0].text, /Invalid COHERE_LOCAL_API_BASE protocol/i);
    await badProtoClient.close();

    // 11b. API key & Bearer token redaction, 302 redirect blocking, param validation, non-JSON 200 probe
    const hardenClient = createMcpClient({
      dataDir: path.join(tempRoot, "harden"),
      env: {
        COHERE_API_BASE: mock.url,
        COHERE_API_KEY: "super-secret-trial-key",
        COHERE_LOCAL_API_BASE: mockLocal.url,
        COHERE_LOCAL_API_KEY: "local-super-secret",
      },
    });
    await hardenClient.request("initialize", { protocolVersion: "2025-03-26" });
    hardenClient.notify("notifications/initialized");

    mock.setBehavior({
      overrideOnce: (_req, res) => {
        res.statusCode = 500;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            message: "Echo super-secret-trial-key and Bearer other-token-xyz",
          }),
        );
      },
    });
    const redactErr = await hardenClient.callTool("cohere_chat", { prompt: "leak test" });
    assert.equal(redactErr.isError, true);
    assert.ok(!redactErr.content[0].text.includes("super-secret-trial-key"), "COHERE_API_KEY must be redacted");
    assert.ok(!redactErr.content[0].text.includes("other-token-xyz"), "Bearer token must be redacted");
    assert.match(redactErr.content[0].text, /\[REDACTED\]/);

    const reqBeforeRedir = mock.requests.length;
    mock.setBehavior({
      overrideOnce: (_req, res) => {
        res.statusCode = 302;
        res.setHeader("Location", `${mockLocal.url}/should-not-follow`);
        res.end("Found");
      },
    });
    const redirErr = await hardenClient.callTool("cohere_chat", { prompt: "redirect test" });
    assert.equal(redirErr.isError, true);
    assert.match(redirErr.content[0].text, /HTTP 302/);
    assert.equal(mock.requests.length, reqBeforeRedir + 1);
    assert.equal(parseToolJson(await hardenClient.callTool("cohere_budget_status")).total_calls, 0);

    mockLocal.setBehavior({
      overrideOnce: (_req, res) => {
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html");
        res.end("<html>not json</html>");
      },
    });
    const htmlProbe = parseToolJson(await hardenClient.callTool("cohere_backends_status", { probe: true }));
    assert.equal(htmlProbe.probes[mockLocal.url].reachable, false);
    assert.match(htmlProbe.probes[mockLocal.url].error, /non-JSON/i);

    const badMaxTok = await hardenClient.callTool("cohere_rerank", {
      query: "q",
      documents: ["a"],
      max_tokens_per_doc: -5,
    });
    assert.equal(badMaxTok.isError, true);
    const badTopK = await hardenClient.callTool("cohere_embed_search", {
      query: "q",
      documents: ["a"],
      top_k: 0,
    });
    assert.equal(badTopK.isError, true);
    const badRrTopN = await hardenClient.callTool("cohere_embed_search", {
      query: "q",
      documents: ["a"],
      rerank_top_n: -1,
    });
    assert.equal(badRrTopN.isError, true);
    await hardenClient.close();

    // 11c. Multi-step concurrent cloud cap reservation (cap=3, two concurrent 3-call embed_search+rerank)
    const multiRaceDir = path.join(tempRoot, "multirace");
    const multiRaceClient = createMcpClient({
      dataDir: multiRaceDir,
      env: {
        COHERE_API_BASE: mock.url,
        COHERE_API_KEY: "test-key-multirace",
        COHERE_MONTHLY_CALL_CAP: "3",
      },
    });
    await multiRaceClient.request("initialize", { protocolVersion: "2025-03-26" });
    multiRaceClient.notify("notifications/initialized");
    const reqBeforeMultiRace = mock.requests.length;
    mock.setBehavior({ delayMs: 80 });
    const [mr1, mr2] = await Promise.all([
      multiRaceClient.callTool("cohere_embed_search", {
        query: "multi race query alpha",
        documents: ["multi race doc alpha"],
        rerank: true,
      }),
      multiRaceClient.callTool("cohere_embed_search", {
        query: "multi race query beta",
        documents: ["multi race doc beta"],
        rerank: true,
      }),
    ]);
    assert.equal([mr1, mr2].filter((r) => !r.isError).length, 1, "Only 1 multi-step request should pass cap=3");
    assert.equal([mr1, mr2].filter((r) => r.isError).length, 1, "Second multi-step request must be blocked upfront");
    assert.equal(mock.requests.length - reqBeforeMultiRace, 3, "Blocked request must spend 0 partial cloud calls");
    await multiRaceClient.close();

    // 11d. Extra secret filenames (.npmrc, id_ecdsa) skipped + corrupt ledger backup
    const secretCorpusDir = path.join(tempRoot, "secret-corpus");
    fs.mkdirSync(secretCorpusDir, { recursive: true });
    fs.writeFileSync(path.join(secretCorpusDir, "ok.md"), "safe content\n", "utf8");
    fs.writeFileSync(path.join(secretCorpusDir, ".npmrc"), "//registry.npmjs.org/:_authToken=secret\n", "utf8");
    fs.writeFileSync(path.join(secretCorpusDir, "id_ecdsa.txt"), "PRIVATE KEY\n", "utf8");
    const corruptDataDir = path.join(tempRoot, "corrupt-ledger");
    fs.mkdirSync(corruptDataDir, { recursive: true });
    fs.writeFileSync(path.join(corruptDataDir, "usage-ledger.json"), "{broken json", "utf8");
    const secClient = createMcpClient({
      dataDir: corruptDataDir,
      env: { COHERE_API_BASE: mock.url, COHERE_API_KEY: "test-key-sec" },
    });
    await secClient.request("initialize", { protocolVersion: "2025-03-26" });
    secClient.notify("notifications/initialized");
    const secIdx = parseToolJson(
      await secClient.callTool("cohere_corpus_index", {
        corpus_name: "sec-check",
        root_dir: secretCorpusDir,
        extensions: [".md", ".txt", ".npmrc"],
      }),
    );
    assert.equal(secIdx.files_indexed, 1);
    assert.equal(secIdx.files_skipped_secret, 2);
    // Trigger ledger write to verify corrupt backup is created
    parseToolJson(await secClient.callTool("cohere_rerank", { query: "a", documents: ["alpha"] }));
    const corruptFiles = fs.readdirSync(corruptDataDir).filter((f) => f.startsWith("usage-ledger.json.corrupt."));
    assert.equal(corruptFiles.length, 1, "Corrupt usage-ledger.json must be backed up before overwrite");
    await secClient.close();

    // 11e. Local backend HTTP 3xx redirect must be blocked without forwarding Authorization header
    let redirectTargetHit = false;
    const redirectTarget = http.createServer((_req, res) => {
      redirectTargetHit = true;
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: "redirected" } }] }));
    });
    await new Promise((resolve) => redirectTarget.listen(0, "127.0.0.1", resolve));
    const redirectTargetUrl = `http://127.0.0.1:${redirectTarget.address().port}/v1/chat/completions`;
    const redirectClient = createMcpClient({
      dataDir: path.join(tempRoot, "redirect-check"),
      env: {
        COHERE_LOCAL_API_BASE: mockLocal.url,
        COHERE_LOCAL_API_KEY: "local-secret-redirect-test",
        COHERE_DEFAULT_PROVIDER: "local",
      },
    });
    try {
      await redirectClient.request("initialize", { protocolVersion: "2025-03-26" });
      redirectClient.notify("notifications/initialized");
      mockLocal.setBehavior({
        overrideOnce: (_req, res) => {
          res.statusCode = 302;
          res.setHeader("Location", redirectTargetUrl);
          res.end();
        },
      });
      const redirRes = await redirectClient.callTool("cohere_chat", { prompt: "hello" });
      assert.equal(redirRes.isError, true, "Local HTTP 302 redirect must be rejected");
      assert.match(redirRes.content[0].text, /unexpected redirect/i);
      assert.equal(redirectTargetHit, false, "Redirect target must never receive redirected local request");
    } finally {
      await redirectClient.close();
      await new Promise((resolve) => redirectTarget.close(resolve));
    }

    // 11f. Documentation & wiki mirror relative link integrity + BOM check
    const docsRoot = path.resolve(path.dirname(SERVER_SCRIPT), "..");
    const mdFiles = [
      path.join(docsRoot, "README.md"),
      path.join(docsRoot, "docs", "local-backends.md"),
      ...fs.readdirSync(path.join(docsRoot, "docs", "wiki"))
        .filter((f) => f.endsWith(".md"))
        .map((f) => path.join(docsRoot, "docs", "wiki", f)),
    ];
    for (const mdFile of mdFiles) {
      const rawBytes = fs.readFileSync(mdFile);
      assert.equal(
        rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf,
        false,
        `UTF-8 BOM detected in ${mdFile}`,
      );
      const text = rawBytes.toString("utf8").replace(/```[\s\S]*?```/g, "");
      for (const m of text.matchAll(/(?<!!)\[[^\]]+\]\(([^)]+)\)/g)) {
        const target = m[1].trim().split(/\s+/)[0].replace(/^<|>$/g, "").split("#")[0];
        if (!target || /^(https?:|mailto:)/i.test(target)) continue;
        const resolved = path.resolve(path.dirname(mdFile), target);
        assert.equal(fs.existsSync(resolved), true, `Broken relative link '${target}' in ${mdFile}`);
      }
    }

    console.log("ALL v1.3.0 HARDENED SMOKE TESTS PASSED");
    console.log(
      JSON.stringify(
        {
          cloud_requests: mock.requests.length,
          local_requests: mockLocal.requests.length,
          fallback_requests: mockFallback.requests.length,
        },
        null,
        2,
      ),
    );
  } finally {
    await mock.close();
    await mockLocal.close();
    await mockFallback.close();
    await mockInfinityModels.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error("SMOKE TEST FAILED:", err);
  process.exit(1);
});
