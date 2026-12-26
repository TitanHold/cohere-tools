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
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : {};
      requests.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body,
      });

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

function createMcpClient({ dataDir, env = {} }) {
  const child = spawn(process.execPath, [SERVER_SCRIPT, "--data-dir", dataDir], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      COHERE_API_KEY: "",
      COHERE_API_BASE: "",
      COHERE_MONTHLY_CALL_CAP: "",
      PLUGIN_DATA: "",
      ...env,
    },
  });

  let nextId = 1;
  const pending = new Map();
  let stderrOutput = "";
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });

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
      throw new Error(`Non-JSON line on stdout: ${line}`);
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) {
        reject(new Error(`RPC error ${msg.error.code}: ${msg.error.message}`));
      } else {
        resolve(msg.result);
      }
    }
  });

  child.on("exit", (code) => {
    for (const [, waiter] of pending) {
      waiter.reject(new Error(`MCP server exited early with code ${code}. stderr=${stderrOutput}`));
    }
    pending.clear();
  });

  function request(method, params) {
    const id = nextId++;
    const payload = { jsonrpc: "2.0", id, method };
    if (params !== undefined) payload.params = params;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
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

  return { request, notify, callTool, close, getStderr: () => stderrOutput };
}

function parseToolJson(result) {
  assert.ok(!result.isError, `Expected success but got tool error: ${JSON.stringify(result)}`);
  assert.ok(Array.isArray(result.content) && result.content[0]?.type === "text");
  return JSON.parse(result.content[0].text);
}

async function run() {
  const mock = await startMockCohereServer();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cohere-mcp-test-"));
  const dataDirMain = path.join(tempRoot, "main");
  const dataDirCap = path.join(tempRoot, "cap");
  const dataDirNoKey = path.join(tempRoot, "nokey");
  const sampleCorpusDir = path.join(tempRoot, "sample-corpus");

  // Populate synthetic corpus directory with code, docs, ignored dirs, and a binary file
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
    ].join("\n"),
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
  fs.writeFileSync(path.join(sampleCorpusDir, ".git", "config.md"), "should be ignored oauth token\n", "utf8");
  fs.writeFileSync(path.join(sampleCorpusDir, "node_modules", "pkg", "index.js"), "ignored oauth token\n", "utf8");
  fs.writeFileSync(path.join(sampleCorpusDir, "src", "binary.txt"), Buffer.from([0x68, 0x65, 0x00, 0x6c, 0x6f]));

  try {
    // 1. Main end-to-end flow
    const client = createMcpClient({
      dataDir: dataDirMain,
      env: {
        COHERE_API_BASE: mock.url,
        COHERE_API_KEY: "test-key-123",
      },
    });

    const init = await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "smoke-test", version: "1.0.0" },
    });
    assert.equal(init.protocolVersion, "2025-03-26");
    assert.equal(init.serverInfo.name, "cohere-tools");
    client.notify("notifications/initialized");

    const ping = await client.request("ping");
    assert.deepEqual(ping, {});

    const toolList = await client.request("tools/list");
    const toolNames = toolList.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      "cohere_budget_status",
      "cohere_chat",
      "cohere_corpus_index",
      "cohere_corpus_manage",
      "cohere_corpus_search",
      "cohere_embed",
      "cohere_embed_search",
      "cohere_rerank",
    ]);

    // Unknown method returns -32601
    await assert.rejects(() => client.request("nonexistent/method"), /RPC error -32601/);

    // Budget status (0 calls)
    const status0 = parseToolJson(await client.callTool("cohere_budget_status"));
    assert.equal(status0.total_calls, 0);
    assert.equal(status0.monthly_cap, 950);
    assert.equal(status0.soft_warning_threshold, 800);
    assert.equal(status0.corpora_count, 0);
    assert.equal(status0.api_key_configured, true);
    assert.equal(mock.requests.length, 0);

    // Rerank with metadata preservation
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
    assert.equal(rerankOut.budget.endpoints.rerank, 1);
    assert.equal(mock.requests[0].auth, "Bearer test-key-123");

    // Embed twice with identical texts -> 2nd call uses cache only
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

    // Embed search with rerank: true (docs already cached -> 1 embed for query + 1 rerank)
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
    assert.equal(searchOut.api_calls, 3); // 1 doc embed (s4 only) + 1 query embed + 1 rerank
    assert.equal(searchOut.results.length, 2);
    assert.equal(searchOut.results[0].id, "s1");

    // Chat with grounding document
    const chatOut = parseToolJson(
      await client.callTool("cohere_chat", {
        prompt: "Verify the auth flow summary.",
        system: "Be concise.",
        documents: [{ id: "spec-1", data: "OAuth refresh happens automatically." }],
      }),
    );
    assert.match(chatOut.text, /command-a-03-2025/);
    assert.match(chatOut.text, /docs=1/);
    assert.equal(chatOut.citations.length, 1);
    assert.equal(chatOut.budget.endpoints.chat, 1);

    const finalStatus = parseToolJson(await client.callTool("cohere_budget_status"));
    assert.equal(finalStatus.endpoints.rerank, 2);
    assert.equal(finalStatus.endpoints.embed, 3);
    assert.equal(finalStatus.endpoints.chat, 1);
    assert.equal(finalStatus.total_calls, 6);
    assert.equal(finalStatus.cache_hits, 6);
    assert.equal(finalStatus.cache.entries, 5); // 3 texts + s4 + query

    // Corpus indexing (embed: false -> 0 API calls)
    const reqBeforeIndex = mock.requests.length;
    const indexRes = parseToolJson(
      await client.callTool("cohere_corpus_index", {
        corpus_name: "demo-repo",
        root_dir: sampleCorpusDir,
        chunk_chars: 500,
        chunk_overlap_chars: 80,
      }),
    );
    assert.equal(indexRes.api_calls, 0);
    assert.equal(indexRes.embedded, false);
    assert.equal(indexRes.files_indexed, 3); // auth-guide.md, cookies.txt, cache.ts
    assert.equal(indexRes.files_reused, 0);
    assert.equal(indexRes.files_skipped_binary, 1); // binary.txt
    assert.equal(mock.requests.length, reqBeforeIndex);

    const statusAfterIndex = parseToolJson(await client.callTool("cohere_budget_status"));
    assert.equal(statusAfterIndex.corpora_count, 1);

    // Corpus manage: path traversal rejected, list & info succeed
    const badNameErr = await client.callTool("cohere_corpus_manage", {
      action: "info",
      corpus_name: "../evil",
    });
    assert.equal(badNameErr.isError, true);
    assert.match(badNameErr.content[0].text, /Invalid 'corpus_name'/);

    const listRes = parseToolJson(await client.callTool("cohere_corpus_manage", { action: "list" }));
    assert.equal(listRes.count, 1);
    assert.equal(listRes.corpora[0].corpus_name, "demo-repo");
    assert.equal(listRes.corpora[0].file_count, 3);

    const infoRes = parseToolJson(
      await client.callTool("cohere_corpus_manage", { action: "info", corpus_name: "demo-repo" }),
    );
    assert.equal(infoRes.extension_counts[".md"], 1);
    assert.equal(infoRes.extension_counts[".ts"], 1);
    assert.equal(infoRes.extension_counts[".txt"], 1);
    assert.equal(infoRes.cached_chunks, 0);
    assert.ok(infoRes.sample_paths.includes("docs/auth-guide.md"));
    assert.ok(infoRes.sample_paths.includes("src/cache.ts"));

    // Corpus search: bm25 (0 API calls) + path_prefix filtering
    const reqBeforeBm25 = mock.requests.length;
    const bm25Out = parseToolJson(
      await client.callTool("cohere_corpus_search", {
        corpus_name: "demo-repo",
        query: "oauth token refresh",
        mode: "bm25",
        path_prefix: "docs/",
      }),
    );
    assert.equal(bm25Out.api_calls, 0);
    assert.equal(bm25Out.reranked, false);
    assert.equal(bm25Out.results.length, 1);
    assert.equal(bm25Out.results[0].source, "docs/auth-guide.md");
    assert.equal(bm25Out.results[0].start_line, 1);
    assert.ok(bm25Out.results[0].end_line >= 8);
    assert.ok(bm25Out.results[0].bm25_score > 0);
    assert.equal(mock.requests.length, reqBeforeBm25);

    // Corpus search: bm25_rerank (1 rerank call)
    const reqBeforeBm25Rerank = mock.requests.length;
    const bm25RerankOut = parseToolJson(
      await client.callTool("cohere_corpus_search", {
        corpus_name: "demo-repo",
        query: "SHA-256 embedding cache",
        mode: "bm25_rerank",
        top_n: 2,
      }),
    );
    assert.equal(bm25RerankOut.api_calls, 1);
    assert.equal(bm25RerankOut.reranked, true);
    assert.equal(bm25RerankOut.results[0].source, "src/cache.ts");
    assert.ok(bm25RerankOut.results[0].bm25_score > 0);
    assert.ok(typeof bm25RerankOut.results[0].relevance_score === "number");
    assert.equal(mock.requests.length, reqBeforeBm25Rerank + 1);

    // Corpus search: bm25_rerank with 0 lexical matches spends 0 API calls
    const reqBeforeZero = mock.requests.length;
    const zeroHitOut = parseToolJson(
      await client.callTool("cohere_corpus_search", {
        corpus_name: "demo-repo",
        query: "quantum entanglement banana",
        mode: "bm25_rerank",
      }),
    );
    assert.equal(zeroHitOut.api_calls, 0);
    assert.equal(zeroHitOut.results.length, 0);
    assert.match(zeroHitOut.note, /hybrid/i);
    assert.equal(mock.requests.length, reqBeforeZero);

    // max_embed_calls: 0 guard blocks uncached corpus embedding BEFORE calling API
    const reqBeforeGuard = mock.requests.length;
    const guardErr = await client.callTool("cohere_corpus_index", {
      corpus_name: "demo-repo",
      root_dir: sampleCorpusDir,
      chunk_chars: 500,
      chunk_overlap_chars: 80,
      embed: true,
      max_embed_calls: 0,
    });
    assert.equal(guardErr.isError, true);
    assert.match(guardErr.content[0].text, /max_embed_calls=0/);
    assert.equal(mock.requests.length, reqBeforeGuard);

    // Corpus index with embed: true batches all 3 chunks in 1 API call
    const embedIdx = parseToolJson(
      await client.callTool("cohere_corpus_index", {
        corpus_name: "demo-repo",
        root_dir: sampleCorpusDir,
        chunk_chars: 500,
        chunk_overlap_chars: 80,
        embed: true,
        max_embed_calls: 5,
      }),
    );
    assert.equal(embedIdx.files_reused, 3);
    assert.equal(embedIdx.files_indexed, 0);
    assert.equal(embedIdx.embedded, true);
    assert.equal(embedIdx.api_calls, 1);
    assert.equal(embedIdx.cache_hits, 0);

    // Immediate re-index with embed: true reuses files AND hits cache (0 API calls)
    const embedIdx2 = parseToolJson(
      await client.callTool("cohere_corpus_index", {
        corpus_name: "demo-repo",
        root_dir: sampleCorpusDir,
        chunk_chars: 500,
        chunk_overlap_chars: 80,
        embed: true,
      }),
    );
    assert.equal(embedIdx2.files_reused, 3);
    assert.equal(embedIdx2.api_calls, 0);
    assert.equal(embedIdx2.cache_hits, 3);

    // Corpus search: hybrid + rerank reuses cached doc embeddings -> 1 query embed + 1 rerank
    const reqBeforeHybrid = mock.requests.length;
    const hybridOut = parseToolJson(
      await client.callTool("cohere_corpus_search", {
        corpus_name: "demo-repo",
        query: "oauth auth bearer token",
        mode: "hybrid",
        rerank: true,
        top_n: 2,
      }),
    );
    assert.equal(hybridOut.reranked, true);
    assert.equal(hybridOut.cache_hits, 3); // all 3 doc chunks cached
    assert.equal(hybridOut.api_calls, 2); // 1 query embed + 1 rerank
    assert.equal(mock.requests.length, reqBeforeHybrid + 2);
    assert.equal(hybridOut.results[0].source, "docs/auth-guide.md");
    assert.ok(typeof hybridOut.results[0].bm25_score === "number");
    assert.ok(typeof hybridOut.results[0].cosine_score === "number");
    assert.ok(typeof hybridOut.results[0].rrf_score === "number");
    assert.ok(typeof hybridOut.results[0].relevance_score === "number");

    // Corpus manage: delete
    const delRes = parseToolJson(
      await client.callTool("cohere_corpus_manage", { action: "delete", corpus_name: "demo-repo" }),
    );
    assert.equal(delRes.deleted, true);
    assert.equal(delRes.remaining_corpora, 0);

    const statusAfterDelete = parseToolJson(await client.callTool("cohere_budget_status"));
    assert.equal(statusAfterDelete.corpora_count, 0);

    await client.close();

    // 2. Cap enforcement test (COHERE_MONTHLY_CALL_CAP=1)
    const capClient = createMcpClient({
      dataDir: dataDirCap,
      env: {
        COHERE_API_BASE: mock.url,
        COHERE_API_KEY: "test-key-cap",
        COHERE_MONTHLY_CALL_CAP: "1",
      },
    });
    await capClient.request("initialize", { protocolVersion: "2025-03-26" });
    capClient.notify("notifications/initialized");

    const firstCapCall = parseToolJson(
      await capClient.callTool("cohere_rerank", { query: "test", documents: ["alpha", "beta"] }),
    );
    assert.equal(firstCapCall.budget.total_calls, 1);
    assert.equal(firstCapCall.budget.cap_reached, true);

    const blockedCall = await capClient.callTool("cohere_rerank", {
      query: "test",
      documents: ["alpha", "beta"],
    });
    assert.equal(blockedCall.isError, true);
    assert.match(blockedCall.content[0].text, /cap guard blocked/i);

    const overrideCall = parseToolJson(
      await capClient.callTool("cohere_rerank", {
        query: "test",
        documents: ["alpha", "beta"],
        override_cap: true,
      }),
    );
    assert.equal(overrideCall.budget.total_calls, 2);
    await capClient.close();

    // 3. Missing API key test
    const noKeyClient = createMcpClient({
      dataDir: dataDirNoKey,
      env: {
        COHERE_API_BASE: mock.url,
        COHERE_API_KEY: "${COHERE_API_KEY}",
      },
    });
    await noKeyClient.request("initialize", { protocolVersion: "2025-03-26" });
    noKeyClient.notify("notifications/initialized");

    const noKeyStatus = parseToolJson(await noKeyClient.callTool("cohere_budget_status"));
    assert.equal(noKeyStatus.api_key_configured, false);

    const noKeyErr = await noKeyClient.callTool("cohere_chat", { prompt: "hello" });
    assert.equal(noKeyErr.isError, true);
    assert.match(noKeyErr.content[0].text, /COHERE_API_KEY is not configured/);
    await noKeyClient.close();

    console.log("ALL SMOKE TESTS PASSED");
    console.log(
      JSON.stringify(
        {
          total_mock_requests: mock.requests.length,
          main_final_status: finalStatus,
          stderr_main_len: client.getStderr().length,
        },
        null,
        2,
      ),
    );
  } finally {
    await mock.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error("SMOKE TEST FAILED:", err);
  process.exit(1);
});
