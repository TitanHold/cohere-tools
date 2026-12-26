#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import readline from "node:readline";

const SERVER_NAME = "cohere-tools";
const SERVER_VERSION = "1.1.0";
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const DEFAULT_API_BASE = "https://api.cohere.com";
const DEFAULT_MONTHLY_CAP = 950;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_EMBED_BATCH_SIZE = 96;
const RRF_K = 60;
const CORPUS_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const DEFAULT_INDEX_EXTENSIONS = [
  ".md",
  ".mdx",
  ".txt",
  ".rst",
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".cs",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".sql",
  ".sh",
  ".ps1",
  ".html",
  ".css",
  ".xml",
];
const DEFAULT_EXCLUDE_DIRS = [
  ".git",
  "node_modules",
  "dist",
  "build",
  "target",
  ".next",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  "coverage",
  ".idea",
  ".vscode",
];

function parseDataDir(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--data-dir" && argv[i + 1]) {
      const candidate = argv[i + 1].trim();
      if (candidate && candidate !== "${PLUGIN_DATA}") {
        return path.resolve(candidate);
      }
      i += 1;
    } else if (argv[i].startsWith("--data-dir=")) {
      const candidate = argv[i].slice("--data-dir=".length).trim();
      if (candidate && candidate !== "${PLUGIN_DATA}") {
        return path.resolve(candidate);
      }
    }
  }
  const envDir = process.env.PLUGIN_DATA?.trim();
  if (envDir && envDir !== "${PLUGIN_DATA}") {
    return path.resolve(envDir);
  }
  return path.join(os.homedir(), ".gemini", "antigravity", "plugin-data", SERVER_NAME);
}

function getApiBase() {
  const raw = (process.env.COHERE_API_BASE || DEFAULT_API_BASE).trim();
  return raw.replace(/\/+$/, "");
}

function getApiKey() {
  const raw = (process.env.COHERE_API_KEY || "").trim();
  if (!raw || raw === "${COHERE_API_KEY}") {
    return "";
  }
  return raw;
}

function getMonthlyCap() {
  const raw = Number.parseInt(process.env.COHERE_MONTHLY_CALL_CAP || "", 10);
  if (Number.isFinite(raw) && raw > 0) {
    return raw;
  }
  return DEFAULT_MONTHLY_CAP;
}

function getSoftWarningThreshold(cap) {
  return cap === DEFAULT_MONTHLY_CAP ? 800 : Math.floor(cap * 0.8);
}

function currentMonthKey(date = new Date()) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

const DATA_DIR = parseDataDir(process.argv.slice(2));
const LEDGER_PATH = path.join(DATA_DIR, "usage-ledger.json");
const EMBED_CACHE_PATH = path.join(DATA_DIR, "embed-cache.json");
const CORPORA_DIR = path.join(DATA_DIR, "corpora");

let writeSeq = 0;

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readJsonFile(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) {
      return fallback;
    }
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    process.stderr.write(`[cohere-tools] Failed to read ${filePath}: ${err.message}\n`);
    return fallback;
  }
}

function writeJsonAtomic(filePath, value) {
  ensureDataDir();
  writeSeq += 1;
  const tmpPath = `${filePath}.${process.pid}.${writeSeq}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(value, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
}

function getMonthBucket(ledger, monthKey) {
  if (!ledger[monthKey] || typeof ledger[monthKey] !== "object") {
    ledger[monthKey] = {
      total_calls: 0,
      endpoints: {
        rerank: 0,
        embed: 0,
        chat: 0,
      },
      cache_hits: 0,
      last_call_at: null,
    };
  }
  const bucket = ledger[monthKey];
  if (!bucket.endpoints || typeof bucket.endpoints !== "object") {
    bucket.endpoints = { rerank: 0, embed: 0, chat: 0 };
  }
  bucket.total_calls = Number(bucket.total_calls || 0);
  bucket.endpoints.rerank = Number(bucket.endpoints.rerank || 0);
  bucket.endpoints.embed = Number(bucket.endpoints.embed || 0);
  bucket.endpoints.chat = Number(bucket.endpoints.chat || 0);
  bucket.cache_hits = Number(bucket.cache_hits || 0);
  return bucket;
}

function loadLedger() {
  const data = readJsonFile(LEDGER_PATH, {});
  return data && typeof data === "object" && !Array.isArray(data) ? data : {};
}

function loadEmbedCache() {
  const data = readJsonFile(EMBED_CACHE_PATH, {});
  return data && typeof data === "object" && !Array.isArray(data) ? data : {};
}

function cacheKey(model, inputType, text) {
  return crypto.createHash("sha256").update(`${model}\0${inputType}\0${text}`, "utf8").digest("hex");
}

function recordUsage({ endpoint = null, apiCalls = 0, cacheHits = 0 }) {
  const ledger = loadLedger();
  const monthKey = currentMonthKey();
  const bucket = getMonthBucket(ledger, monthKey);
  if (apiCalls > 0) {
    bucket.total_calls += apiCalls;
    if (endpoint && Object.prototype.hasOwnProperty.call(bucket.endpoints, endpoint)) {
      bucket.endpoints[endpoint] += apiCalls;
    }
    bucket.last_call_at = new Date().toISOString();
  }
  if (cacheHits > 0) {
    bucket.cache_hits += cacheHits;
  }
  writeJsonAtomic(LEDGER_PATH, ledger);
  return buildBudgetSummary(ledger);
}

function getCacheStats() {
  const cache = loadEmbedCache();
  const entryCount = Object.keys(cache).length;
  let sizeBytes = 0;
  try {
    if (fs.existsSync(EMBED_CACHE_PATH)) {
      sizeBytes = fs.statSync(EMBED_CACHE_PATH).size;
    }
  } catch {
    sizeBytes = 0;
  }
  return { entries: entryCount, size_bytes: sizeBytes };
}

function buildBudgetSummary(ledger = loadLedger()) {
  const monthKey = currentMonthKey();
  const bucket = getMonthBucket(ledger, monthKey);
  const cap = getMonthlyCap();
  const warningThreshold = getSoftWarningThreshold(cap);
  const remaining = Math.max(0, cap - bucket.total_calls);
  return {
    month_utc: monthKey,
    total_calls: bucket.total_calls,
    monthly_cap: cap,
    remaining_calls: remaining,
    soft_warning_threshold: warningThreshold,
    warning_active: bucket.total_calls >= warningThreshold,
    cap_reached: bucket.total_calls >= cap,
    endpoints: { ...bucket.endpoints },
    cache_hits: bucket.cache_hits,
    last_call_at: bucket.last_call_at,
  };
}

function ensureApiKeyOrThrow() {
  const apiKey = getApiKey();
  if (!apiKey) {
    throw new Error(
      "COHERE_API_KEY is not configured. Open the cohere-tools plugin page in Antigravity (Plugins / Customizations), enter your Cohere Trial API key from https://dashboard.cohere.com/api-keys, and enable the plugin.",
    );
  }
  return apiKey;
}

function ensureCapAvailableOrThrow(callsNeeded, overrideCap) {
  const summary = buildBudgetSummary();
  if (!overrideCap && summary.total_calls + callsNeeded > summary.monthly_cap) {
    throw new Error(
      `Monthly Cohere call cap guard blocked this request (${summary.total_calls}/${summary.monthly_cap} calls used in ${summary.month_utc}, requested ${callsNeeded}). Pre-filter locally, rely on cached embeddings, raise COHERE_MONTHLY_CALL_CAP, or pass override_cap: true to bypass.`,
    );
  }
  return summary;
}

async function coherePost(endpointPath, endpointTag, body, { overrideCap = false } = {}) {
  const apiKey = ensureApiKeyOrThrow();
  ensureCapAvailableOrThrow(1, overrideCap);

  const url = `${getApiBase()}${endpointPath}`;
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "X-Client-Name": "antigravity-cohere-tools",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    if (err?.name === "TimeoutError" || err?.name === "AbortError") {
      throw new Error(`Cohere API request to ${endpointPath} timed out after ${REQUEST_TIMEOUT_MS / 1000}s.`);
    }
    throw new Error(`Network error calling Cohere API (${endpointPath}): ${err.message}`);
  }

  const rawText = await response.text();
  let parsed = null;
  if (rawText) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const apiMsg = parsed?.message || rawText.slice(0, 400) || response.statusText;
    if (response.status === 401 || response.status === 403) {
      throw new Error(
        `Cohere authentication failed (HTTP ${response.status}): ${apiMsg}. Verify COHERE_API_KEY on the cohere-tools plugin page (https://dashboard.cohere.com/api-keys).`,
      );
    }
    if (response.status === 429) {
      throw new Error(
        `Cohere rate limit or quota reached (HTTP 429): ${apiMsg}. Trial keys allow 20 RPM (Command), 10 RPM (Rerank), 2,000 text inputs/min (Embed), and 1,000 calls/month total. Wait briefly and retry, or check cohere_budget_status.`,
      );
    }
    throw new Error(`Cohere API error (HTTP ${response.status}) on ${endpointPath}: ${apiMsg}`);
  }

  const budget = recordUsage({ endpoint: endpointTag, apiCalls: 1 });
  return { data: parsed || {}, budget };
}

function normalizeDocuments(documents) {
  if (!Array.isArray(documents)) {
    throw new Error("'documents' must be an array of strings or { text, id?, source? } objects.");
  }
  return documents.map((doc, idx) => {
    if (typeof doc === "string") {
      return { index: idx, text: doc, id: undefined, source: undefined };
    }
    if (doc && typeof doc === "object" && typeof doc.text === "string") {
      return {
        index: idx,
        text: doc.text,
        id: doc.id,
        source: doc.source,
      };
    }
    throw new Error(`Document at index ${idx} must be a string or an object with a string 'text' property.`);
  });
}

function normalizeChatDocuments(documents) {
  if (documents === undefined) {
    return undefined;
  }
  if (!Array.isArray(documents)) {
    throw new Error("'documents' must be an array of strings or { id?, data } objects.");
  }
  return documents.map((doc, idx) => {
    if (typeof doc === "string") {
      return { id: `doc-${idx}`, data: { text: doc } };
    }
    if (doc && typeof doc === "object" && doc.data !== undefined) {
      const normalized = { data: typeof doc.data === "string" ? { text: doc.data } : doc.data };
      if (doc.id !== undefined) {
        normalized.id = String(doc.id);
      }
      return normalized;
    }
    throw new Error(`Chat document at index ${idx} must be a string or an object with a 'data' property.`);
  });
}

function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i]);
    const y = Number(b[i]);
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) {
    return 0;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function clampInt(value, defaultVal, minVal, maxVal) {
  if (!Number.isInteger(value)) {
    return defaultVal;
  }
  return Math.max(minVal, Math.min(maxVal, value));
}

function toForwardSlashes(p) {
  return p.split(path.sep).join("/");
}

function sha256Text(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function validateCorpusName(name) {
  if (typeof name !== "string" || !CORPUS_NAME_RE.test(name)) {
    throw new Error(
      "Invalid 'corpus_name'. Use 1-64 characters matching /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/ (no slashes or path traversal).",
    );
  }
  return name;
}

function corpusFilePath(name) {
  return path.join(CORPORA_DIR, `${validateCorpusName(name)}.json`);
}

function listCorpusFiles() {
  try {
    if (!fs.existsSync(CORPORA_DIR)) {
      return [];
    }
    return fs
      .readdirSync(CORPORA_DIR)
      .filter((entry) => entry.endsWith(".json"))
      .sort();
  } catch {
    return [];
  }
}

function loadCorpus(name) {
  const filePath = corpusFilePath(name);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Corpus '${name}' not found. Run cohere_corpus_index first or check cohere_corpus_manage(action: "list").`);
  }
  const corpus = readJsonFile(filePath, null);
  if (!corpus || typeof corpus !== "object" || !Array.isArray(corpus.chunks)) {
    throw new Error(`Corpus '${name}' at ${filePath} is corrupted or unreadable.`);
  }
  return corpus;
}

function isBinaryFile(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(4096);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    for (let i = 0; i < bytesRead; i += 1) {
      if (buf[i] === 0x00) {
        return true;
      }
    }
    return false;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

function chunkTextByLines(source, rawText, chunkChars, chunkOverlapChars) {
  const normalized = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const segments = [];
  const step = Math.max(1, chunkChars - chunkOverlapChars);

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i];
    if (line.length <= chunkChars) {
      segments.push({ lineNo, text: line });
    } else {
      for (let pos = 0; pos < line.length; pos += step) {
        segments.push({ lineNo, text: line.slice(pos, pos + chunkChars) });
        if (pos + chunkChars >= line.length) {
          break;
        }
      }
    }
  }

  const chunks = [];
  let buf = [];
  let bufLen = 0;

  function flushChunk() {
    if (buf.length === 0) return;
    const text = buf.map((item) => item.text).join("\n");
    if (text.trim().length > 0) {
      chunks.push({
        source,
        start_line: buf[0].lineNo,
        end_line: buf[buf.length - 1].lineNo,
        sha256: sha256Text(text),
        text,
      });
    }
  }

  for (const seg of segments) {
    const addLen = buf.length === 0 ? seg.text.length : seg.text.length + 1;
    if (buf.length > 0 && bufLen + addLen > chunkChars) {
      flushChunk();
      if (chunkOverlapChars > 0) {
        const overlap = [];
        let overlapLen = 0;
        for (let j = buf.length - 1; j >= 0; j -= 1) {
          const item = buf[j];
          const needed = overlap.length === 0 ? item.text.length : item.text.length + 1;
          if (overlapLen + needed > chunkOverlapChars) {
            break;
          }
          overlap.unshift(item);
          overlapLen += needed;
        }
        buf = overlap;
        bufLen = overlapLen;
      } else {
        buf = [];
        bufLen = 0;
      }
    }
    const nextAddLen = buf.length === 0 ? seg.text.length : seg.text.length + 1;
    buf.push(seg);
    bufLen += nextAddLen;
  }

  flushChunk();
  return chunks;
}

function walkIndexFiles(rootDir, { extensionsSet, excludeSet, maxFiles, maxFileBytes }) {
  const files = [];
  let filesScanned = 0;
  let filesSkippedBinary = 0;
  let filesSkippedLarge = 0;

  function visit(currentDir) {
    if (files.length >= maxFiles) {
      return;
    }
    const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= maxFiles) {
        return;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (excludeSet.has(entry.name.toLowerCase())) {
          continue;
        }
        visit(fullPath);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!extensionsSet.has(ext)) {
          continue;
        }
        filesScanned += 1;
        let stat;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          continue;
        }
        if (stat.size > maxFileBytes) {
          filesSkippedLarge += 1;
          continue;
        }
        if (isBinaryFile(fullPath)) {
          filesSkippedBinary += 1;
          continue;
        }
        const relSource = toForwardSlashes(path.relative(rootDir, fullPath));
        files.push({ fullPath, relSource, size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
  }

  visit(rootDir);
  return { files, filesScanned, filesSkippedBinary, filesSkippedLarge };
}

function tokenizeForBm25(text) {
  return String(text || "").toLowerCase().match(/[a-z0-9_]+/g) || [];
}

function computeBm25Scores(chunks, query) {
  const n = chunks.length;
  if (n === 0) return [];
  const queryTerms = Array.from(new Set(tokenizeForBm25(query)));
  if (queryTerms.length === 0) return new Array(n).fill(0);

  const queryTermSet = new Set(queryTerms);
  const docLens = new Array(n);
  const docTfs = new Array(n);
  const df = new Map();
  let totalLen = 0;

  for (let i = 0; i < n; i += 1) {
    const tokens = tokenizeForBm25(`${chunks[i].source} ${chunks[i].text}`);
    docLens[i] = tokens.length;
    totalLen += tokens.length;
    const tf = new Map();
    const seen = new Set();
    for (const tok of tokens) {
      if (!queryTermSet.has(tok)) continue;
      tf.set(tok, (tf.get(tok) || 0) + 1);
      if (!seen.has(tok)) {
        seen.add(tok);
        df.set(tok, (df.get(tok) || 0) + 1);
      }
    }
    docTfs[i] = tf;
  }

  const avgdl = totalLen / n || 1;
  const k1 = 1.5;
  const b = 0.75;
  const scores = new Array(n).fill(0);

  for (let i = 0; i < n; i += 1) {
    const tf = docTfs[i];
    if (tf.size === 0) continue;
    let score = 0;
    const lenNorm = k1 * (1 - b + b * (docLens[i] / avgdl));
    for (const term of queryTerms) {
      const f = tf.get(term);
      if (!f) continue;
      const docFreq = df.get(term) || 0;
      const idf = Math.log(1 + (n - docFreq + 0.5) / (docFreq + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + lenNorm));
    }
    scores[i] = score;
  }
  return scores;
}

function computeRrfScores(bm25Indices, semIndices, k = RRF_K) {
  const fused = new Map();
  for (let i = 0; i < bm25Indices.length; i += 1) {
    const idx = bm25Indices[i];
    fused.set(idx, (fused.get(idx) || 0) + 1 / (k + i + 1));
  }
  for (let i = 0; i < semIndices.length; i += 1) {
    const idx = semIndices[i];
    fused.set(idx, (fused.get(idx) || 0) + 1 / (k + i + 1));
  }
  return fused;
}

async function embedWithCache({ model, inputType, texts, truncate, overrideCap, maxEmbedCalls }) {
  if (!Array.isArray(texts)) {
    throw new Error("'texts' must be an array of strings.");
  }
  if (texts.length === 0) {
    return {
      model,
      input_type: inputType,
      total: 0,
      cache_hits: 0,
      api_calls: 0,
      vectors: [],
      budget: buildBudgetSummary(),
    };
  }

  const cache = loadEmbedCache();
  const vectors = new Array(texts.length);
  const missingByKey = new Map();
  let cacheHits = 0;

  for (let i = 0; i < texts.length; i += 1) {
    const text = texts[i];
    if (typeof text !== "string") {
      throw new Error(`Text at index ${i} must be a string.`);
    }
    const key = cacheKey(model, inputType, text);
    if (Array.isArray(cache[key])) {
      vectors[i] = cache[key];
      cacheHits += 1;
    } else if (missingByKey.has(key)) {
      missingByKey.get(key).indices.push(i);
    } else {
      missingByKey.set(key, { text, indices: [i] });
    }
  }

  const missingEntries = Array.from(missingByKey.entries());
  const batchesNeeded = Math.ceil(missingEntries.length / MAX_EMBED_BATCH_SIZE);
  let apiCalls = 0;
  let budget = buildBudgetSummary();

  if (batchesNeeded > 0) {
    if (maxEmbedCalls !== undefined && batchesNeeded > maxEmbedCalls) {
      throw new Error(
        `Embedding guard blocked this request: ${missingEntries.length} uncached texts require ${batchesNeeded} API call(s), exceeding max_embed_calls=${maxEmbedCalls}. Increase max_embed_calls, narrow the corpus/path_prefix, or use mode: 'bm25' / 'bm25_rerank'.`,
      );
    }
    ensureCapAvailableOrThrow(batchesNeeded, overrideCap);
    for (let offset = 0; offset < missingEntries.length; offset += MAX_EMBED_BATCH_SIZE) {
      const batch = missingEntries.slice(offset, offset + MAX_EMBED_BATCH_SIZE);
      const body = {
        model,
        input_type: inputType,
        embedding_types: ["float"],
        texts: batch.map(([, entry]) => entry.text),
      };
      if (truncate) {
        body.truncate = truncate;
      }
      const resp = await coherePost("/v2/embed", "embed", body, { overrideCap });
      apiCalls += 1;
      budget = resp.budget;
      const floatVectors = resp.data?.embeddings?.float;
      if (!Array.isArray(floatVectors) || floatVectors.length !== batch.length) {
        throw new Error(
          `Unexpected /v2/embed response shape: expected ${batch.length} float vectors, got ${Array.isArray(floatVectors) ? floatVectors.length : typeof floatVectors}.`,
        );
      }
      for (let j = 0; j < batch.length; j += 1) {
        const [key, entry] = batch[j];
        const vec = floatVectors[j];
        cache[key] = vec;
        for (const targetIdx of entry.indices) {
          vectors[targetIdx] = vec;
        }
      }
    }
    writeJsonAtomic(EMBED_CACHE_PATH, cache);
  }

  if (cacheHits > 0) {
    budget = recordUsage({ cacheHits });
  }

  return {
    model,
    input_type: inputType,
    total: texts.length,
    cache_hits: cacheHits,
    api_calls: apiCalls,
    vectors,
    budget,
  };
}

async function handleRerank(args) {
  const query = args.query;
  if (typeof query !== "string" || !query.trim()) {
    throw new Error("'query' must be a non-empty string.");
  }
  const docs = normalizeDocuments(args.documents);
  if (docs.length === 0) {
    return {
      model: args.model || "rerank-v3.5",
      results: [],
      meta: { billed_units: null },
      budget: buildBudgetSummary(),
    };
  }
  const model = typeof args.model === "string" && args.model.trim() ? args.model.trim() : "rerank-v3.5";
  const topN = Number.isInteger(args.top_n) && args.top_n > 0 ? Math.min(args.top_n, docs.length) : Math.min(8, docs.length);
  const overrideCap = Boolean(args.override_cap);

  const body = {
    model,
    query,
    documents: docs.map((d) => d.text),
    top_n: topN,
  };
  if (Number.isInteger(args.max_tokens_per_doc) && args.max_tokens_per_doc > 0) {
    body.max_tokens_per_doc = args.max_tokens_per_doc;
  }

  const { data, budget } = await coherePost("/v2/rerank", "rerank", body, { overrideCap });
  const results = Array.isArray(data.results)
    ? data.results.map((item) => {
        const src = docs[item.index] || { index: item.index, text: item.document?.text ?? "" };
        const mapped = {
          index: item.index,
          relevance_score: item.relevance_score,
          text: src.text,
        };
        if (src.id !== undefined) mapped.id = src.id;
        if (src.source !== undefined) mapped.source = src.source;
        return mapped;
      })
    : [];

  return {
    model,
    results,
    meta: data.meta || null,
    budget,
  };
}

async function handleEmbed(args) {
  const model = typeof args.model === "string" && args.model.trim() ? args.model.trim() : "embed-v4.0";
  const inputType = typeof args.input_type === "string" && args.input_type.trim() ? args.input_type.trim() : "search_document";
  const includeVectors = args.include_vectors !== false;
  const overrideCap = Boolean(args.override_cap);
  const truncate = typeof args.truncate === "string" && args.truncate.trim() ? args.truncate.trim() : undefined;

  const result = await embedWithCache({
    model,
    inputType,
    texts: args.texts,
    truncate,
    overrideCap,
  });

  const payload = {
    model: result.model,
    input_type: result.input_type,
    total: result.total,
    cache_hits: result.cache_hits,
    api_calls: result.api_calls,
    dimension: result.vectors[0]?.length ?? 0,
    budget: result.budget,
  };
  if (includeVectors) {
    payload.vectors = result.vectors;
  }
  return payload;
}

async function handleEmbedSearch(args) {
  const query = args.query;
  if (typeof query !== "string" || !query.trim()) {
    throw new Error("'query' must be a non-empty string.");
  }
  const docs = normalizeDocuments(args.documents);
  if (docs.length === 0) {
    return {
      embed_model: args.embed_model || "embed-v4.0",
      reranked: false,
      cache_hits: 0,
      api_calls: 0,
      results: [],
      budget: buildBudgetSummary(),
    };
  }
  const embedModel = typeof args.embed_model === "string" && args.embed_model.trim() ? args.embed_model.trim() : "embed-v4.0";
  const topK = Number.isInteger(args.top_k) && args.top_k > 0 ? Math.min(args.top_k, docs.length) : Math.min(10, docs.length);
  const doRerank = Boolean(args.rerank);
  const rerankModel = typeof args.rerank_model === "string" && args.rerank_model.trim() ? args.rerank_model.trim() : "rerank-v3.5";
  const overrideCap = Boolean(args.override_cap);

  const docEmbed = await embedWithCache({
    model: embedModel,
    inputType: "search_document",
    texts: docs.map((d) => d.text),
    overrideCap,
  });
  const queryEmbed = await embedWithCache({
    model: embedModel,
    inputType: "search_query",
    texts: [query],
    overrideCap,
  });

  const queryVec = queryEmbed.vectors[0];
  const scored = docs
    .map((doc, idx) => {
      const entry = {
        index: doc.index,
        cosine_score: Number(cosineSimilarity(queryVec, docEmbed.vectors[idx]).toFixed(6)),
        text: doc.text,
      };
      if (doc.id !== undefined) entry.id = doc.id;
      if (doc.source !== undefined) entry.source = doc.source;
      return entry;
    })
    .sort((a, b) => b.cosine_score - a.cosine_score)
    .slice(0, topK);

  let totalApiCalls = docEmbed.api_calls + queryEmbed.api_calls;
  const totalCacheHits = docEmbed.cache_hits + queryEmbed.cache_hits;
  let budget = queryEmbed.budget;
  let finalResults = scored;
  let reranked = false;

  if (doRerank && scored.length > 0) {
    const rerankTopN =
      Number.isInteger(args.rerank_top_n) && args.rerank_top_n > 0
        ? Math.min(args.rerank_top_n, scored.length)
        : Math.min(5, scored.length);
    const rr = await handleRerank({
      model: rerankModel,
      query,
      documents: scored.map((item) => ({
        text: item.text,
        id: item.id,
        source: item.source,
      })),
      top_n: rerankTopN,
      override_cap: overrideCap,
    });
    totalApiCalls += 1;
    budget = rr.budget;
    reranked = true;
    finalResults = rr.results.map((item) => {
      const orig = scored[item.index];
      const merged = {
        index: orig ? orig.index : item.index,
        relevance_score: item.relevance_score,
        cosine_score: orig ? orig.cosine_score : undefined,
        text: item.text,
      };
      if (item.id !== undefined) merged.id = item.id;
      if (item.source !== undefined) merged.source = item.source;
      return merged;
    });
  }

  return {
    embed_model: embedModel,
    rerank_model: reranked ? rerankModel : null,
    reranked,
    cache_hits: totalCacheHits,
    api_calls: totalApiCalls,
    results: finalResults,
    budget,
  };
}

async function handleChat(args) {
  const prompt = args.prompt;
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("'prompt' must be a non-empty string.");
  }
  const model = typeof args.model === "string" && args.model.trim() ? args.model.trim() : "command-a-03-2025";
  const temperature = typeof args.temperature === "number" ? args.temperature : 0.2;
  const maxTokens = Number.isInteger(args.max_tokens) && args.max_tokens > 0 ? args.max_tokens : 1024;
  const overrideCap = Boolean(args.override_cap);

  const messages = [];
  if (typeof args.system === "string" && args.system.trim()) {
    messages.push({ role: "system", content: args.system });
  }
  messages.push({ role: "user", content: prompt });

  const body = {
    model,
    messages,
    temperature,
    max_tokens: maxTokens,
  };
  const chatDocs = normalizeChatDocuments(args.documents);
  if (chatDocs && chatDocs.length > 0) {
    body.documents = chatDocs;
  }

  const { data, budget } = await coherePost("/v2/chat", "chat", body, { overrideCap });
  const contentBlocks = Array.isArray(data.message?.content) ? data.message.content : [];
  const text = contentBlocks
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");

  return {
    model,
    text,
    citations: Array.isArray(data.message?.citations) ? data.message.citations : [],
    finish_reason: data.finish_reason || null,
    usage: data.usage || null,
    budget,
  };
}

async function handleCorpusIndex(args) {
  const corpusName = validateCorpusName(args.corpus_name);
  if (typeof args.root_dir !== "string" || !args.root_dir.trim()) {
    throw new Error("'root_dir' must be a non-empty directory path.");
  }
  const rootDir = path.resolve(args.root_dir.trim());
  if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
    throw new Error(`Directory not found or not a directory: ${rootDir}`);
  }

  const extList =
    Array.isArray(args.extensions) && args.extensions.length > 0
      ? args.extensions.map((e) => {
          const s = String(e).trim().toLowerCase();
          return s.startsWith(".") ? s : `.${s}`;
        })
      : DEFAULT_INDEX_EXTENSIONS;
  const excludeList =
    Array.isArray(args.exclude_dirs) && args.exclude_dirs.length > 0
      ? args.exclude_dirs.map((d) => String(d).trim().toLowerCase()).filter(Boolean)
      : DEFAULT_EXCLUDE_DIRS.map((d) => d.toLowerCase());

  const chunkChars = clampInt(args.chunk_chars, 1600, 200, 8000);
  const maxOverlap = Math.floor(chunkChars / 2);
  const chunkOverlapChars = clampInt(args.chunk_overlap_chars, Math.min(200, maxOverlap), 0, maxOverlap);
  const maxFiles = clampInt(args.max_files, 500, 1, 5000);
  const maxFileBytes = clampInt(args.max_file_bytes, 524_288, 1024, 10_485_760);
  const shouldEmbed = Boolean(args.embed);
  const embedModel = typeof args.embed_model === "string" && args.embed_model.trim() ? args.embed_model.trim() : "embed-v4.0";
  const maxEmbedCalls =
    Number.isInteger(args.max_embed_calls) && args.max_embed_calls >= 0 ? args.max_embed_calls : 25;
  const overrideCap = Boolean(args.override_cap);

  const filePath = corpusFilePath(corpusName);
  const existing = fs.existsSync(filePath) ? readJsonFile(filePath, null) : null;
  const canReuseChunks =
    existing &&
    existing.chunk_chars === chunkChars &&
    existing.chunk_overlap_chars === chunkOverlapChars &&
    Array.isArray(existing.files) &&
    Array.isArray(existing.chunks);

  const prevFilesBySource = new Map();
  const prevChunksBySource = new Map();
  if (canReuseChunks) {
    for (const meta of existing.files) {
      if (meta && typeof meta.source === "string") {
        prevFilesBySource.set(meta.source, meta);
      }
    }
    for (const chunk of existing.chunks) {
      if (chunk && typeof chunk.source === "string") {
        if (!prevChunksBySource.has(chunk.source)) {
          prevChunksBySource.set(chunk.source, []);
        }
        prevChunksBySource.get(chunk.source).push(chunk);
      }
    }
  }

  const walkResult = walkIndexFiles(rootDir, {
    extensionsSet: new Set(extList),
    excludeSet: new Set(excludeList),
    maxFiles,
    maxFileBytes,
  });

  const indexedFiles = [];
  const allChunks = [];
  let filesReused = 0;
  let filesNewlyIndexed = 0;

  for (const fileInfo of walkResult.files) {
    const prev = prevFilesBySource.get(fileInfo.relSource);
    const prevChunks = prevChunksBySource.get(fileInfo.relSource);
    if (prev && prevChunks && prev.size === fileInfo.size && prev.mtime_ms === fileInfo.mtimeMs) {
      filesReused += 1;
      indexedFiles.push(prev);
      for (const ch of prevChunks) {
        allChunks.push(ch);
      }
      continue;
    }

    const content = fs.readFileSync(fileInfo.fullPath, "utf8");
    const fileSha = sha256Text(content);
    if (prev && prevChunks && prev.sha256 === fileSha) {
      filesReused += 1;
      const updatedMeta = { ...prev, size: fileInfo.size, mtime_ms: fileInfo.mtimeMs };
      indexedFiles.push(updatedMeta);
      for (const ch of prevChunks) {
        allChunks.push(ch);
      }
      continue;
    }

    const chunks = chunkTextByLines(fileInfo.relSource, content, chunkChars, chunkOverlapChars);
    filesNewlyIndexed += 1;
    indexedFiles.push({
      source: fileInfo.relSource,
      size: fileInfo.size,
      mtime_ms: fileInfo.mtimeMs,
      sha256: fileSha,
      chunk_count: chunks.length,
    });
    for (const ch of chunks) {
      allChunks.push(ch);
    }
  }

  const indexedAt = new Date().toISOString();
  const corpusRecord = {
    corpus_name: corpusName,
    root_dir: rootDir,
    indexed_at: indexedAt,
    chunk_chars: chunkChars,
    chunk_overlap_chars: chunkOverlapChars,
    embedded: Boolean(canReuseChunks && existing.embedded && existing.embed_model === embedModel && filesNewlyIndexed === 0),
    embed_model: shouldEmbed ? embedModel : existing?.embed_model || null,
    files: indexedFiles,
    chunks: allChunks,
  };

  fs.mkdirSync(CORPORA_DIR, { recursive: true });
  writeJsonAtomic(filePath, corpusRecord);

  let cacheHits = 0;
  let apiCalls = 0;
  let budget = buildBudgetSummary();

  if (shouldEmbed && allChunks.length > 0) {
    const embedResult = await embedWithCache({
      model: embedModel,
      inputType: "search_document",
      texts: allChunks.map((c) => c.text),
      overrideCap,
      maxEmbedCalls,
    });
    cacheHits = embedResult.cache_hits;
    apiCalls = embedResult.api_calls;
    budget = embedResult.budget;
    corpusRecord.embedded = true;
    corpusRecord.embed_model = embedModel;
    writeJsonAtomic(filePath, corpusRecord);
  }

  return {
    corpus_name: corpusName,
    root_dir: rootDir,
    indexed_at: indexedAt,
    files_scanned: walkResult.filesScanned,
    files_indexed: filesNewlyIndexed,
    files_reused: filesReused,
    files_skipped_binary: walkResult.filesSkippedBinary,
    files_skipped_large: walkResult.filesSkippedLarge,
    total_chunks: allChunks.length,
    embedded: corpusRecord.embedded,
    embed_model: corpusRecord.embed_model,
    cache_hits: cacheHits,
    api_calls: apiCalls,
    budget,
  };
}

async function handleCorpusSearch(args) {
  const corpusName = validateCorpusName(args.corpus_name);
  const query = args.query;
  if (typeof query !== "string" || !query.trim()) {
    throw new Error("'query' must be a non-empty string.");
  }
  const mode = typeof args.mode === "string" && args.mode.trim() ? args.mode.trim() : "bm25_rerank";
  if (!["bm25", "bm25_rerank", "hybrid", "semantic"].includes(mode)) {
    throw new Error(`Invalid 'mode': ${mode}. Expected one of 'bm25', 'bm25_rerank', 'hybrid', 'semantic'.`);
  }

  const corpus = loadCorpus(corpusName);
  const topN = clampInt(args.top_n, 8, 1, 100);
  const bm25Candidates = clampInt(args.bm25_candidates, 40, 1, 100);
  const doRerank = args.rerank !== undefined ? Boolean(args.rerank) : mode === "bm25_rerank";
  const rerankModel = typeof args.rerank_model === "string" && args.rerank_model.trim() ? args.rerank_model.trim() : "rerank-v3.5";
  const embedModel =
    typeof args.embed_model === "string" && args.embed_model.trim()
      ? args.embed_model.trim()
      : corpus.embed_model || "embed-v4.0";
  const maxEmbedCalls =
    Number.isInteger(args.max_embed_calls) && args.max_embed_calls >= 0 ? args.max_embed_calls : 10;
  const overrideCap = Boolean(args.override_cap);

  let chunks = corpus.chunks;
  if (typeof args.path_prefix === "string" && args.path_prefix.trim()) {
    const normPrefix = toForwardSlashes(args.path_prefix.trim().replace(/\\/g, "/")).replace(/^\.\//, "");
    chunks = chunks.filter((c) => c.source.startsWith(normPrefix));
  }

  if (chunks.length === 0) {
    return {
      corpus_name: corpusName,
      mode,
      reranked: false,
      total_chunks_searched: 0,
      cache_hits: 0,
      api_calls: 0,
      results: [],
      budget: buildBudgetSummary(),
      note: "No chunks matched the corpus/path_prefix filter.",
    };
  }

  let totalCacheHits = 0;
  let totalApiCalls = 0;
  let budget = buildBudgetSummary();

  if (mode === "bm25" || mode === "bm25_rerank") {
    const bm25Scores = computeBm25Scores(chunks, query);
    const ranked = chunks
      .map((chunk, idx) => ({ idx, chunk, bm25_score: Number(bm25Scores[idx].toFixed(6)) }))
      .filter((item) => item.bm25_score > 0)
      .sort((a, b) => b.bm25_score - a.bm25_score);

    if (ranked.length === 0) {
      return {
        corpus_name: corpusName,
        mode,
        reranked: false,
        total_chunks_searched: chunks.length,
        cache_hits: 0,
        api_calls: 0,
        results: [],
        budget,
        note: "No lexical BM25 matches found; try mode: 'hybrid' or 'semantic' (or broaden the query) without spending a rerank call.",
      };
    }

    if (mode === "bm25" || !doRerank) {
      const top = ranked.slice(0, topN).map((item, i) => ({
        rank: i + 1,
        source: item.chunk.source,
        start_line: item.chunk.start_line,
        end_line: item.chunk.end_line,
        bm25_score: item.bm25_score,
        text: item.chunk.text,
      }));
      return {
        corpus_name: corpusName,
        mode,
        reranked: false,
        total_chunks_searched: chunks.length,
        candidates_considered: ranked.length,
        cache_hits: 0,
        api_calls: 0,
        results: top,
        budget,
      };
    }

    const candidates = ranked.slice(0, bm25Candidates);
    const rr = await handleRerank({
      model: rerankModel,
      query,
      documents: candidates.map((item) => ({ text: item.chunk.text, source: item.chunk.source })),
      top_n: Math.min(topN, candidates.length),
      override_cap: overrideCap,
    });
    totalApiCalls += 1;
    budget = rr.budget;

    const results = rr.results.map((item, i) => {
      const orig = candidates[item.index];
      return {
        rank: i + 1,
        source: orig.chunk.source,
        start_line: orig.chunk.start_line,
        end_line: orig.chunk.end_line,
        bm25_score: orig.bm25_score,
        relevance_score: item.relevance_score,
        text: orig.chunk.text,
      };
    });

    return {
      corpus_name: corpusName,
      mode,
      reranked: true,
      rerank_model: rerankModel,
      total_chunks_searched: chunks.length,
      candidates_considered: candidates.length,
      cache_hits: 0,
      api_calls: totalApiCalls,
      results,
      budget,
    };
  }

  // mode is "hybrid" or "semantic"
  const docEmbed = await embedWithCache({
    model: embedModel,
    inputType: "search_document",
    texts: chunks.map((c) => c.text),
    overrideCap,
    maxEmbedCalls,
  });
  const remainingEmbedCalls = Math.max(0, maxEmbedCalls - docEmbed.api_calls);
  const queryEmbed = await embedWithCache({
    model: embedModel,
    inputType: "search_query",
    texts: [query],
    overrideCap,
    maxEmbedCalls: remainingEmbedCalls,
  });

  totalCacheHits = docEmbed.cache_hits + queryEmbed.cache_hits;
  totalApiCalls = docEmbed.api_calls + queryEmbed.api_calls;
  budget = queryEmbed.budget;

  const queryVec = queryEmbed.vectors[0];
  const cosineScores = chunks.map((_, idx) => Number(cosineSimilarity(queryVec, docEmbed.vectors[idx]).toFixed(6)));
  const semIndices = chunks
    .map((_, idx) => idx)
    .sort((a, b) => cosineScores[b] - cosineScores[a])
    .slice(0, bm25Candidates);

  let pool;
  if (mode === "semantic") {
    pool = semIndices.map((idx) => ({
      idx,
      chunk: chunks[idx],
      cosine_score: cosineScores[idx],
    }));
  } else {
    const bm25Scores = computeBm25Scores(chunks, query);
    const bm25Indices = chunks
      .map((_, idx) => idx)
      .filter((idx) => bm25Scores[idx] > 0)
      .sort((a, b) => bm25Scores[b] - bm25Scores[a])
      .slice(0, bm25Candidates);
    const rrfMap = computeRrfScores(bm25Indices, semIndices);
    pool = Array.from(rrfMap.entries())
      .map(([idx, rrf]) => ({
        idx,
        chunk: chunks[idx],
        bm25_score: Number(bm25Scores[idx].toFixed(6)),
        cosine_score: cosineScores[idx],
        rrf_score: Number(rrf.toFixed(6)),
      }))
      .sort((a, b) => b.rrf_score - a.rrf_score);
  }

  if (doRerank && pool.length > 0) {
    const rerankPool = pool.slice(0, Math.min(bm25Candidates, pool.length));
    const rr = await handleRerank({
      model: rerankModel,
      query,
      documents: rerankPool.map((item) => ({ text: item.chunk.text, source: item.chunk.source })),
      top_n: Math.min(topN, rerankPool.length),
      override_cap: overrideCap,
    });
    totalApiCalls += 1;
    budget = rr.budget;

    const results = rr.results.map((item, i) => {
      const orig = rerankPool[item.index];
      const out = {
        rank: i + 1,
        source: orig.chunk.source,
        start_line: orig.chunk.start_line,
        end_line: orig.chunk.end_line,
      };
      if (orig.bm25_score !== undefined) out.bm25_score = orig.bm25_score;
      out.cosine_score = orig.cosine_score;
      if (orig.rrf_score !== undefined) out.rrf_score = orig.rrf_score;
      out.relevance_score = item.relevance_score;
      out.text = orig.chunk.text;
      return out;
    });

    return {
      corpus_name: corpusName,
      mode,
      reranked: true,
      embed_model: embedModel,
      rerank_model: rerankModel,
      total_chunks_searched: chunks.length,
      candidates_considered: rerankPool.length,
      cache_hits: totalCacheHits,
      api_calls: totalApiCalls,
      results,
      budget,
    };
  }

  const results = pool.slice(0, topN).map((orig, i) => {
    const out = {
      rank: i + 1,
      source: orig.chunk.source,
      start_line: orig.chunk.start_line,
      end_line: orig.chunk.end_line,
    };
    if (orig.bm25_score !== undefined) out.bm25_score = orig.bm25_score;
    out.cosine_score = orig.cosine_score;
    if (orig.rrf_score !== undefined) out.rrf_score = orig.rrf_score;
    out.text = orig.chunk.text;
    return out;
  });

  return {
    corpus_name: corpusName,
    mode,
    reranked: false,
    embed_model: embedModel,
    total_chunks_searched: chunks.length,
    candidates_considered: pool.length,
    cache_hits: totalCacheHits,
    api_calls: totalApiCalls,
    results,
    budget,
  };
}

function handleCorpusManage(args) {
  const action = args.action;
  if (!["list", "info", "delete"].includes(action)) {
    throw new Error("Invalid 'action'. Expected 'list', 'info', or 'delete'.");
  }

  if (action === "list") {
    const files = listCorpusFiles();
    const corpora = files.map((file) => {
      const fullPath = path.join(CORPORA_DIR, file);
      const data = readJsonFile(fullPath, {});
      let sizeBytes = 0;
      try {
        sizeBytes = fs.statSync(fullPath).size;
      } catch {
        sizeBytes = 0;
      }
      return {
        corpus_name: data.corpus_name || file.replace(/\.json$/, ""),
        root_dir: data.root_dir || null,
        indexed_at: data.indexed_at || null,
        file_count: Array.isArray(data.files) ? data.files.length : 0,
        total_chunks: Array.isArray(data.chunks) ? data.chunks.length : 0,
        embedded: Boolean(data.embedded),
        embed_model: data.embed_model || null,
        size_bytes: sizeBytes,
      };
    });
    return { count: corpora.length, corpora, corpora_dir: CORPORA_DIR };
  }

  const corpusName = validateCorpusName(args.corpus_name);
  const filePath = corpusFilePath(corpusName);

  if (action === "delete") {
    if (!fs.existsSync(filePath)) {
      throw new Error(`Corpus '${corpusName}' not found.`);
    }
    fs.unlinkSync(filePath);
    return { deleted: true, corpus_name: corpusName, remaining_corpora: listCorpusFiles().length };
  }

  // action === "info"
  const corpus = loadCorpus(corpusName);
  const extCounts = {};
  const samplePaths = [];
  for (const fileMeta of corpus.files || []) {
    const ext = path.extname(fileMeta.source).toLowerCase() || "(none)";
    extCounts[ext] = (extCounts[ext] || 0) + 1;
    if (samplePaths.length < 20) {
      samplePaths.push(fileMeta.source);
    }
  }
  const embedModel = corpus.embed_model || "embed-v4.0";
  const cache = loadEmbedCache();
  let cachedChunks = 0;
  for (const ch of corpus.chunks) {
    const key = cacheKey(embedModel, "search_document", ch.text);
    if (Array.isArray(cache[key])) {
      cachedChunks += 1;
    }
  }
  let sizeBytes = 0;
  try {
    sizeBytes = fs.statSync(filePath).size;
  } catch {
    sizeBytes = 0;
  }
  return {
    corpus_name: corpus.corpus_name || corpusName,
    root_dir: corpus.root_dir || null,
    indexed_at: corpus.indexed_at || null,
    chunk_chars: corpus.chunk_chars,
    chunk_overlap_chars: corpus.chunk_overlap_chars,
    file_count: Array.isArray(corpus.files) ? corpus.files.length : 0,
    total_chunks: corpus.chunks.length,
    embedded: Boolean(corpus.embedded),
    embed_model: embedModel,
    cached_chunks: cachedChunks,
    size_bytes: sizeBytes,
    extension_counts: extCounts,
    sample_paths: samplePaths,
  };
}

function handleBudgetStatus() {
  return {
    ...buildBudgetSummary(),
    cache: getCacheStats(),
    corpora_count: listCorpusFiles().length,
    data_dir: DATA_DIR,
    api_key_configured: Boolean(getApiKey()),
  };
}

const TOOL_DEFINITIONS = [
  {
    name: "cohere_budget_status",
    description:
      "Check current UTC month Cohere trial API call usage, remaining monthly cap, soft-warning state, endpoint breakdown, embedding cache stats, and whether COHERE_API_KEY is configured. Makes 0 API calls.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "cohere_rerank",
    description:
      "Rerank locally pre-filtered candidate documents against a query using Cohere v2 /v2/rerank (default rerank-v3.5). Accepts strings or { text, id?, source? } objects and preserves metadata. Costs 1 API call.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query to rank documents against." },
        documents: {
          type: "array",
          description: "Candidate documents (strings or objects with a 'text' field and optional 'id'/'source').",
          items: {
            anyOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  text: { type: "string" },
                  id: {},
                  source: { type: "string" },
                },
                required: ["text"],
              },
            ],
          },
        },
        top_n: { type: "integer", description: "Maximum number of top results to return (default 8)." },
        model: { type: "string", description: "Cohere rerank model ID (default 'rerank-v3.5')." },
        max_tokens_per_doc: { type: "integer", description: "Optional max tokens per document before truncation." },
        override_cap: { type: "boolean", description: "Bypass the monthly call cap guard if true (default false)." },
      },
      required: ["query", "documents"],
    },
  },
  {
    name: "cohere_embed",
    description:
      "Generate float embeddings via Cohere v2 /v2/embed (default embed-v4.0) with automatic SHA-256 disk caching and batching up to 96 uncached texts per API call.",
    inputSchema: {
      type: "object",
      properties: {
        texts: {
          type: "array",
          items: { type: "string" },
          description: "Texts to embed.",
        },
        model: { type: "string", description: "Cohere embed model ID (default 'embed-v4.0')." },
        input_type: {
          type: "string",
          enum: ["search_document", "search_query", "classification", "clustering"],
          description: "Cohere input_type (default 'search_document').",
        },
        truncate: {
          type: "string",
          enum: ["NONE", "START", "END"],
          description: "Optional truncation strategy.",
        },
        include_vectors: {
          type: "boolean",
          description: "Set false to return cache/dimension summary without large float arrays (default true).",
        },
        override_cap: { type: "boolean", description: "Bypass the monthly call cap guard if true (default false)." },
      },
      required: ["texts"],
    },
  },
  {
    name: "cohere_embed_search",
    description:
      "Semantic retrieval helper: embeds uncached documents (search_document) and query (search_query) via the local SHA-256 cache, ranks locally with cosine similarity, and optionally runs 1 rerank call on the top candidates.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Semantic search query." },
        documents: {
          type: "array",
          description: "Candidate documents (strings or { text, id?, source? } objects).",
          items: {
            anyOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  text: { type: "string" },
                  id: {},
                  source: { type: "string" },
                },
                required: ["text"],
              },
            ],
          },
        },
        top_k: { type: "integer", description: "Number of top cosine-similarity matches to keep (default 10)." },
        embed_model: { type: "string", description: "Embed model ID (default 'embed-v4.0')." },
        rerank: { type: "boolean", description: "If true, spend 1 /v2/rerank call on the top_k candidates (default false)." },
        rerank_top_n: { type: "integer", description: "Number of results to return after reranking (default 5)." },
        rerank_model: { type: "string", description: "Rerank model ID (default 'rerank-v3.5')." },
        override_cap: { type: "boolean", description: "Bypass the monthly call cap guard if true (default false)." },
      },
      required: ["query", "documents"],
    },
  },
  {
    name: "cohere_chat",
    description:
      "Single-shot Cohere v2 /v2/chat request (default command-a-03-2025) for grounded citation checks (via documents), translation, or concise second opinions. Costs 1 API call; avoid tight loops on a trial key.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "User prompt to send to Command." },
        system: { type: "string", description: "Optional system prompt." },
        documents: {
          type: "array",
          description: "Optional grounding documents (strings or { id?, data } objects) for cited answers.",
          items: {
            anyOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  id: {},
                  data: {},
                },
                required: ["data"],
              },
            ],
          },
        },
        model: { type: "string", description: "Cohere chat model ID (default 'command-a-03-2025')." },
        temperature: { type: "number", description: "Sampling temperature (default 0.2)." },
        max_tokens: { type: "integer", description: "Maximum output tokens (default 1024)." },
        override_cap: { type: "boolean", description: "Bypass the monthly call cap guard if true (default false)." },
      },
      required: ["prompt"],
    },
  },
  {
    name: "cohere_corpus_index",
    description:
      "Index a local folder into a named corpus saved under PLUGIN_DATA/corpora/ with line-aware chunking and incremental file reuse. Defaults to embed: false (0 API calls) for local BM25 indexing; set embed: true to also pre-populate the SHA-256 embed cache.",
    inputSchema: {
      type: "object",
      properties: {
        corpus_name: {
          type: "string",
          description: "Unique corpus identifier (alphanumeric plus '.', '_', '-', max 64 chars).",
        },
        root_dir: { type: "string", description: "Absolute or relative local directory path to index." },
        extensions: {
          type: "array",
          items: { type: "string" },
          description: "Optional file extensions to include (e.g. ['.md', '.ts', '.py']).",
        },
        exclude_dirs: {
          type: "array",
          items: { type: "string" },
          description: "Optional directory names to skip (defaults skip .git, node_modules, dist, build, target, etc.).",
        },
        chunk_chars: { type: "integer", description: "Target max characters per chunk (default 1600, range 200-8000)." },
        chunk_overlap_chars: {
          type: "integer",
          description: "Overlap characters between consecutive chunks (default 200, max half of chunk_chars).",
        },
        max_files: { type: "integer", description: "Maximum matched files to index (default 500, range 1-5000)." },
        max_file_bytes: { type: "integer", description: "Skip files larger than this byte size (default 524288)." },
        embed: { type: "boolean", description: "If true, embed chunks into the local SHA-256 cache (default false = 0 API calls)." },
        embed_model: { type: "string", description: "Embed model ID when embed=true (default 'embed-v4.0')." },
        max_embed_calls: {
          type: "integer",
          description: "Guard limiting uncached embed batch API calls for this run (default 25).",
        },
        override_cap: { type: "boolean", description: "Bypass the monthly call cap guard if true (default false)." },
      },
      required: ["corpus_name", "root_dir"],
    },
  },
  {
    name: "cohere_corpus_search",
    description:
      "Search a saved local corpus using 'bm25' (0 calls), 'bm25_rerank' (default, 1 rerank call when BM25 hits exist), 'hybrid' (BM25 + cached Embed v4 + RRF, optional rerank), or 'semantic' (cached Embed v4, optional rerank).",
    inputSchema: {
      type: "object",
      properties: {
        corpus_name: { type: "string", description: "Name of a corpus created by cohere_corpus_index." },
        query: { type: "string", description: "Search query." },
        mode: {
          type: "string",
          enum: ["bm25_rerank", "bm25", "hybrid", "semantic"],
          description: "Retrieval mode (default 'bm25_rerank').",
        },
        top_n: { type: "integer", description: "Number of final results to return (default 8)." },
        bm25_candidates: { type: "integer", description: "Candidate pool size from BM25/semantic search (default 40, max 100)." },
        rerank: {
          type: "boolean",
          description: "Whether to spend 1 /v2/rerank call on candidates (default true for bm25_rerank, false otherwise).",
        },
        rerank_model: { type: "string", description: "Rerank model ID (default 'rerank-v3.5')." },
        embed_model: { type: "string", description: "Embed model ID for hybrid/semantic modes (default corpus model or 'embed-v4.0')." },
        max_embed_calls: { type: "integer", description: "Guard limiting uncached embed batch API calls (default 10)." },
        path_prefix: { type: "string", description: "Optional forward-slash relative path prefix filter." },
        override_cap: { type: "boolean", description: "Bypass the monthly call cap guard if true (default false)." },
      },
      required: ["corpus_name", "query"],
    },
  },
  {
    name: "cohere_corpus_manage",
    description:
      "List, inspect (file/extension counts and cached chunk count), or delete saved local corpora. Makes 0 API calls.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "info", "delete"],
          description: "Management action to perform.",
        },
        corpus_name: {
          type: "string",
          description: "Required for 'info' and 'delete'.",
        },
      },
      required: ["action"],
    },
  },
];

function sendMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  sendMessage({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleToolCall(name, args) {
  switch (name) {
    case "cohere_budget_status":
      return handleBudgetStatus();
    case "cohere_rerank":
      return handleRerank(args || {});
    case "cohere_embed":
      return handleEmbed(args || {});
    case "cohere_embed_search":
      return handleEmbedSearch(args || {});
    case "cohere_chat":
      return handleChat(args || {});
    case "cohere_corpus_index":
      return handleCorpusIndex(args || {});
    case "cohere_corpus_search":
      return handleCorpusSearch(args || {});
    case "cohere_corpus_manage":
      return handleCorpusManage(args || {});
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function dispatchRequest(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    if (msg && Object.prototype.hasOwnProperty.call(msg, "id")) {
      sendError(msg.id ?? null, -32600, "Invalid Request");
    }
    return;
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
  const { id, method, params } = msg;

  if (!hasId) {
    // Notifications (including notifications/initialized) require no response.
    return;
  }

  try {
    switch (method) {
      case "initialize": {
        const protocolVersion =
          typeof params?.protocolVersion === "string" && params.protocolVersion
            ? params.protocolVersion
            : DEFAULT_PROTOCOL_VERSION;
        sendResult(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: SERVER_NAME,
            version: SERVER_VERSION,
          },
        });
        return;
      }
      case "ping": {
        sendResult(id, {});
        return;
      }
      case "tools/list": {
        sendResult(id, { tools: TOOL_DEFINITIONS });
        return;
      }
      case "tools/call": {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        if (typeof toolName !== "string" || !toolName) {
          sendError(id, -32602, "Invalid params: missing tool name");
          return;
        }
        try {
          const output = await handleToolCall(toolName, toolArgs);
          sendResult(id, {
            content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
          });
        } catch (toolErr) {
          sendResult(id, {
            isError: true,
            content: [{ type: "text", text: toolErr.message || String(toolErr) }],
          });
        }
        return;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
        return;
      }
    }
  } catch (err) {
    sendError(id, -32603, err.message || String(err));
  }
}

let inFlight = 0;
let stdinClosed = false;

function maybeExit() {
  if (stdinClosed && inFlight === 0) {
    process.exit(0);
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) {
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    sendError(null, -32700, "Parse error");
    return;
  }
  inFlight += 1;
  dispatchRequest(parsed)
    .catch((err) => {
      process.stderr.write(`[cohere-tools] Unhandled dispatch error: ${err.message}\n`);
    })
    .finally(() => {
      inFlight -= 1;
      maybeExit();
    });
});

rl.on("close", () => {
  stdinClosed = true;
  maybeExit();
});
