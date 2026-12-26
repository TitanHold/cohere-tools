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
              data: [{ id: "command-r7b" }, { id: "bge-m3" }, { id: "bge-reranker-v2-m3" }],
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
              choices: [
                {
                  index: 0,
                  finish_reason: "stop",
                  message: {
                    role: "assistant",
                    content: `Local response model=${body.model} grounded=${sysContent.length > 0} unwrapped=${sysContent.includes("[spec-1] Rotate tokens hourly.")}`,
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
        res.end(JSON.stringify({ models: [{ name: "aya-expanse:8b" }, { name: "command-r7b:latest" }] }));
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
    assert.equal(init.serverInfo.version, "1.2.2");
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
    assert.equal(embed2.cache_hits, 3);
    assert.equal(embed2.vectors, undefined);
    assert.equal(mock.requests.length, reqCountBeforeEmbed2);

    // Embed search empty docs includes rerank_model: null
    const emptySearch = parseToolJson(
      await client.callTool("cohere_embed_search", { query: "abc", documents: [] }),
    );
    assert.equal(emptySearch.rerank_model, null);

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
    assert.equal(searchOut.results.length, 2);
    assert.equal(searchOut.results[0].id, "s1");

    // Chat with grounding document + bad temperature validation
    const badTemp = await client.callTool("cohere_chat", { prompt: "x", temperature: -1 });
    assert.equal(badTemp.isError, true);
    const chatOut = parseToolJson(
      await client.callTool("cohere_chat", {
        prompt: "Verify the auth flow summary.",
        system: "Be concise.",
        documents: [{ id: "spec-1", data: "OAuth refresh happens automatically." }],
      }),
    );
    assert.match(chatOut.text, /command-a-03-2025/);
    assert.equal(chatOut.citations.length, 1);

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
    assert.equal(lEmb.api_calls, 1, "Local provider must NOT reuse cloud cache entry for identical model/text");
    assert.equal(lEmb.cache_hits, 0);
    assert.equal(parseToolJson(await sharedClient.callTool("cohere_budget_status")).cache.entries, 2);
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
    assert.equal(localChat.budget.total_calls, 0);
    assert.equal(localChat.budget.local_calls.chat, 1);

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
    assert.equal(fbStatus.probes[mockInfinityModels.url].reachable, true);
    assert.match(fbStatus.probes[mockInfinityModels.url].endpoint, /\/models$/);
    assert.deepEqual(fbStatus.probes[mockInfinityModels.url].models, ["BAAI/bge-reranker-v2-m3"]);

    const infEmbed = parseToolJson(
      await fbClient.callTool("cohere_embed", {
        provider: "local",
        texts: ["infinity fallback test"],
        include_vectors: false,
      }),
    );
    assert.equal(infEmbed.api_calls, 1);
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
    assert.equal(splitSearch.budget.total_calls, 1);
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

    console.log("ALL v1.2.2 HARDENED SMOKE TESTS PASSED");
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
