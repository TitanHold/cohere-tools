#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import readline from "node:readline";

const SERVER_NAME = "cohere-tools";
const SERVER_VERSION = "1.3.0";
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
const DEFAULT_API_BASE = "https://api.cohere.com";
const DEFAULT_MONTHLY_CAP = 950;
const DEFAULT_EMBED_CACHE_MAX_ENTRIES = 25_000;
const REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_LOCAL_TIMEOUT_MS = 120_000;
const MIN_LOCAL_TIMEOUT_MS = 1_000;
const MAX_LOCAL_TIMEOUT_MS = 600_000;
const MAX_EMBED_BATCH_SIZE = 96;
const RRF_K = 60;
const VALID_PROVIDERS = new Set(["cohere", "local", "auto"]);
const VALID_EMBED_INPUT_TYPES = new Set(["search_document", "search_query", "classification", "clustering"]);
const VALID_TRUNCATE_MODES = new Set(["NONE", "START", "END"]);
const KEY_SENTINELS = new Set(["", "${COHERE_API_KEY}", "none", "local", "disabled"]);
const RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80, 120];
const DEFAULT_LOCAL_MODELS = {
  chat: "command-r7b",
  embed: "bge-m3",
  rerank: "bge-reranker-v2-m3",
};
const DEFAULT_CLOUD_MODELS = {
  chat: "command-a-03-2025",
  embed: "embed-v4.0",
  rerank: "rerank-v3.5",
};
const CORPUS_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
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
const SECRET_FILENAME_PATTERNS = [
  /^\.env$/i,
  /^\.env\..+$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.jks$/i,
  /\.keystore$/i,
  /\.kdbx$/i,
  /^id_rsa/i,
  /^id_ed25519/i,
  /^id_ecdsa/i,
  /^id_dsa/i,
  /^\.netrc$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^\.htpasswd$/i,
  /^credentials\.json$/i,
  /^service-account.*\.json$/i,
];
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function createMutex() {
  let chain = Promise.resolve();
  return function runExclusive(fn) {
    const next = chain.then(fn, fn);
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
}

const ledgerMutex = createMutex();
const cacheMutex = createMutex();
const warnedCleartextBases = new Set();

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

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

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function redactUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = "***";
      parsed.password = "***";
    }
    for (const [k] of Array.from(parsed.searchParams.entries())) {
      if (/key|token|secret|auth|password|sig/i.test(k)) {
        parsed.searchParams.set(k, "***");
      }
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    const raw = String(rawUrl || "");
    return raw ? raw.replace(/:\/\/[^/@\s]+@/, "://***@").replace(/[?#].*$/, "") : "";
  }
}

function redactSecrets(text) {
  let out = String(text ?? "");
  if (!out) {
    return out;
  }
  const secrets = [getApiKey(), getLocalApiKey()].filter((s) => typeof s === "string" && s.length >= 4);
  for (const secret of secrets) {
    if (out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out.replace(/\b(Bearer)\s+[^\s"',;)]+/gi, "$1 [REDACTED]");
}

function isLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

function getApiBase() {
  const raw = (process.env.COHERE_API_BASE || DEFAULT_API_BASE).trim().replace(/\/+$/, "");
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Invalid COHERE_API_BASE protocol '${parsed.protocol}'. Only http: and https: are supported.`);
    }
    if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
      const redacted = redactUrl(raw);
      if (!warnedCleartextBases.has(redacted)) {
        warnedCleartextBases.add(redacted);
        process.stderr.write(
          `[cohere-tools] WARNING: COHERE_API_BASE (${redacted}) uses cleartext HTTP on a non-loopback host; COHERE_API_KEY may be exposed in transit.\n`,
        );
      }
    }
  } catch (err) {
    if (err.message.startsWith("Invalid COHERE_API_BASE")) throw err;
    throw new Error(`Invalid COHERE_API_BASE URL: ${redactUrl(raw)}`);
  }
  return raw;
}

function getApiKey() {
  const raw = (process.env.COHERE_API_KEY || "").trim();
  if (!raw || raw === "${COHERE_API_KEY}" || KEY_SENTINELS.has(raw.toLowerCase())) {
    return "";
  }
  return raw;
}

function getDefaultProvider() {
  const raw = (process.env.COHERE_DEFAULT_PROVIDER || "cohere").trim().toLowerCase();
  return VALID_PROVIDERS.has(raw) ? raw : "cohere";
}

function validateLocalBase(raw, envName) {
  const cleaned = String(raw || "").trim().replace(/\/+$/, "");
  if (!cleaned) {
    return "";
  }
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new Error(`Invalid ${envName} URL: ${redactUrl(cleaned)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid ${envName} protocol '${parsed.protocol}'. Only http: and https: are supported.`);
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname) && Boolean(getLocalApiKey())) {
    const redacted = redactUrl(cleaned);
    if (!warnedCleartextBases.has(`local:${redacted}`)) {
      warnedCleartextBases.add(`local:${redacted}`);
      process.stderr.write(
        `[cohere-tools] WARNING: ${envName} (${redacted}) uses cleartext HTTP on a non-loopback host; COHERE_LOCAL_API_KEY may be exposed in transit.\n`,
      );
    }
  }
  return cleaned;
}

function getLocalBase(capability) {
  const shared = (process.env.COHERE_LOCAL_API_BASE || "").trim();
  let specific = "";
  let envName = "COHERE_LOCAL_API_BASE";
  if (capability === "chat") {
    specific = (process.env.COHERE_LOCAL_CHAT_BASE || "").trim();
    if (specific) envName = "COHERE_LOCAL_CHAT_BASE";
  } else if (capability === "embed") {
    specific = (process.env.COHERE_LOCAL_EMBED_BASE || "").trim();
    if (specific) envName = "COHERE_LOCAL_EMBED_BASE";
  } else if (capability === "rerank") {
    specific = (process.env.COHERE_LOCAL_RERANK_BASE || "").trim();
    if (specific) envName = "COHERE_LOCAL_RERANK_BASE";
  }
  return validateLocalBase(specific || shared, envName);
}

function getLocalApiKey() {
  return (process.env.COHERE_LOCAL_API_KEY || "").trim();
}

function getLocalTimeoutMs() {
  const raw = (process.env.COHERE_LOCAL_TIMEOUT_MS || "").trim();
  if (!raw) {
    return DEFAULT_LOCAL_TIMEOUT_MS;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(
      `Invalid COHERE_LOCAL_TIMEOUT_MS='${raw}'. Expected an integer between ${MIN_LOCAL_TIMEOUT_MS} and ${MAX_LOCAL_TIMEOUT_MS} (milliseconds).`,
    );
  }
  const value = Number.parseInt(raw, 10);
  if (value < MIN_LOCAL_TIMEOUT_MS || value > MAX_LOCAL_TIMEOUT_MS) {
    throw new Error(
      `Invalid COHERE_LOCAL_TIMEOUT_MS='${raw}'. Expected an integer between ${MIN_LOCAL_TIMEOUT_MS} and ${MAX_LOCAL_TIMEOUT_MS} (milliseconds).`,
    );
  }
  return value;
}

function getLocalDefaultModel(capability) {
  if (capability === "chat") {
    return (process.env.COHERE_LOCAL_CHAT_MODEL || "").trim() || DEFAULT_LOCAL_MODELS.chat;
  }
  if (capability === "embed") {
    return (process.env.COHERE_LOCAL_EMBED_MODEL || "").trim() || DEFAULT_LOCAL_MODELS.embed;
  }
  return (process.env.COHERE_LOCAL_RERANK_MODEL || "").trim() || DEFAULT_LOCAL_MODELS.rerank;
}

function getDefaultModel(capability, provider) {
  return provider === "local" ? getLocalDefaultModel(capability) : DEFAULT_CLOUD_MODELS[capability];
}

function resolveProvider(requested, capability) {
  let candidate;
  if (requested !== undefined && requested !== null && String(requested).trim() !== "") {
    candidate = String(requested).trim().toLowerCase();
    if (!VALID_PROVIDERS.has(candidate)) {
      throw new Error(`Invalid 'provider': ${requested}. Expected 'cohere', 'local', or 'auto'.`);
    }
  } else {
    candidate = getDefaultProvider();
  }
  if (candidate === "auto") {
    return getLocalBase(capability) ? "local" : "cohere";
  }
  return candidate;
}

function buildLocalUrl(base, endpointPath) {
  const cleanBase = String(base || "").trim().replace(/\/+$/, "");
  const cleanPath = endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`;
  if (cleanBase.toLowerCase().endsWith("/v1") && cleanPath.toLowerCase().startsWith("/v1/")) {
    return `${cleanBase}${cleanPath.slice(3)}`;
  }
  return `${cleanBase}${cleanPath}`;
}

function buildLocalRootUrl(base, endpointPath) {
  const cleanBase = String(base || "").trim().replace(/\/+$/, "").replace(/\/v1$/i, "");
  const cleanPath = endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`;
  return `${cleanBase}${cleanPath}`;
}

function ensureLocalBaseOrThrow(capability) {
  const base = getLocalBase(capability);
  if (!base) {
    const capEnv = `COHERE_LOCAL_${capability.toUpperCase()}_BASE`;
    throw new Error(
      `No local ${capability} backend configured. Set COHERE_LOCAL_API_BASE or ${capEnv} (see docs/local-backends.md for Unsloth Studio, Ollama, llama-swap/llama-server, GPUStack, LocalAI, LM Studio, Infinity, or vLLM).`,
    );
  }
  return base;
}

function getMonthlyCap() {
  const raw = (process.env.COHERE_MONTHLY_CALL_CAP || "").trim();
  if (!raw) {
    return DEFAULT_MONTHLY_CAP;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(
      `Invalid COHERE_MONTHLY_CALL_CAP='${raw}'. Expected a non-negative integer (use 0 to block all cloud calls).`,
    );
  }
  return Number.parseInt(raw, 10);
}

function getEmbedCacheMaxEntries() {
  const raw = (process.env.COHERE_EMBED_CACHE_MAX_ENTRIES || "").trim();
  if (!raw) {
    return DEFAULT_EMBED_CACHE_MAX_ENTRIES;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(
      `Invalid COHERE_EMBED_CACHE_MAX_ENTRIES='${raw}'. Expected a non-negative integer (0 = unlimited).`,
    );
  }
  return Number.parseInt(raw, 10);
}

function parseMaxEmbedCalls(value, defaultVal) {
  if (value === undefined) {
    return defaultVal;
  }
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid 'max_embed_calls': ${value}. Expected a non-negative integer (0 blocks uncached embedding calls).`);
  }
  return value;
}

function getAllowedRoots() {
  const raw = (process.env.COHERE_ALLOWED_ROOTS || "").trim();
  if (!raw) {
    return null;
  }
  const parts = raw
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    return null;
  }
  return parts.map((p) => {
    const resolved = path.resolve(p);
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  });
}

function isPathInsideRoot(targetPath, rootPath) {
  const rel = path.relative(rootPath, targetPath);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !rel.startsWith("../") && !path.isAbsolute(rel));
}

function assertRootAllowed(rootDir) {
  const allowedRoots = getAllowedRoots();
  if (!allowedRoots) {
    return;
  }
  let realTarget;
  try {
    realTarget = fs.realpathSync(rootDir);
  } catch {
    realTarget = rootDir;
  }
  const ok = allowedRoots.some((allowed) => isPathInsideRoot(realTarget, allowed));
  if (!ok) {
    throw new Error(
      `Directory '${rootDir}' is outside COHERE_ALLOWED_ROOTS. Add it to COHERE_ALLOWED_ROOTS or index an allowed directory.`,
    );
  }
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
const LEDGER_LOCK_PATH = path.join(DATA_DIR, "usage-ledger.lock");
const EMBED_CACHE_PATH = path.join(DATA_DIR, "embed-cache.json");
const EMBED_CACHE_LOCK_PATH = path.join(DATA_DIR, "embed-cache.lock");
const CORPORA_DIR = path.join(DATA_DIR, "corpora");

let writeSeq = 0;
let inFlightCloudCalls = 0;
let unpersistedCloudCalls = 0;
let embedCacheMemo = {
  mtimeMs: -1,
  size: -1,
  data: null,
};

function ensureDirSecure(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
}

function withFileLock(lockPath, fn, { timeoutMs = 5000, staleMs = 15_000 } = {}) {
  ensureDirSecure(path.dirname(lockPath));
  const deadline = Date.now() + timeoutMs;
  const ownerToken = `${process.pid}:${Date.now()}:${crypto.randomBytes(6).toString("hex")}\n`;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeSync(fd, ownerToken);
    } catch (err) {
      if (err?.code !== "EEXIST") {
        throw err;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring lockfile ${lockPath} after ${timeoutMs}ms.`);
      }
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring lockfile ${lockPath} after ${timeoutMs}ms.`);
      }
      sleepSyncMs(15);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
    try {
      const currentOwner = fs.readFileSync(lockPath, "utf8");
      if (currentOwner === ownerToken) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // ignore unlink error
    }
  }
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

function writeJsonAtomic(filePath, value, { compact = false } = {}) {
  ensureDirSecure(path.dirname(filePath));
  writeSeq += 1;
  const tmpPath = `${filePath}.${process.pid}.${writeSeq}.tmp`;
  const serialized = compact ? JSON.stringify(value) : JSON.stringify(value, null, 2);
  fs.writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });

  let lastErr = null;
  for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      const code = err?.code;
      if ((code === "EPERM" || code === "EACCES" || code === "EBUSY") && attempt < RENAME_RETRY_DELAYS_MS.length) {
        sleepSyncMs(RENAME_RETRY_DELAYS_MS[attempt]);
        continue;
      }
      break;
    }
  }
  try {
    fs.unlinkSync(tmpPath);
  } catch {
    // ignore cleanup error
  }
  throw lastErr;
}

function getMonthBucket(ledger, monthKey) {
  if (!isPlainObject(ledger[monthKey])) {
    ledger[monthKey] = {
      total_calls: 0,
      endpoints: { rerank: 0, embed: 0, chat: 0 },
      local_calls: { total: 0, rerank: 0, embed: 0, chat: 0 },
      cache_hits: 0,
      last_call_at: null,
      last_local_call_at: null,
    };
  }
  const bucket = ledger[monthKey];
  if (!isPlainObject(bucket.endpoints)) {
    bucket.endpoints = { rerank: 0, embed: 0, chat: 0 };
  }
  if (!isPlainObject(bucket.local_calls)) {
    bucket.local_calls = { total: 0, rerank: 0, embed: 0, chat: 0 };
  }
  bucket.total_calls = Number(bucket.total_calls || 0);
  bucket.endpoints.rerank = Number(bucket.endpoints.rerank || 0);
  bucket.endpoints.embed = Number(bucket.endpoints.embed || 0);
  bucket.endpoints.chat = Number(bucket.endpoints.chat || 0);
  bucket.local_calls.total = Number(bucket.local_calls.total || 0);
  bucket.local_calls.rerank = Number(bucket.local_calls.rerank || 0);
  bucket.local_calls.embed = Number(bucket.local_calls.embed || 0);
  bucket.local_calls.chat = Number(bucket.local_calls.chat || 0);
  bucket.cache_hits = Number(bucket.cache_hits || 0);
  if (!Object.prototype.hasOwnProperty.call(bucket, "last_call_at")) {
    bucket.last_call_at = null;
  }
  if (!Object.prototype.hasOwnProperty.call(bucket, "last_local_call_at")) {
    bucket.last_local_call_at = null;
  }
  return bucket;
}

function loadLedger({ backupCorrupt = false } = {}) {
  if (!fs.existsSync(LEDGER_PATH)) {
    return {};
  }
  try {
    const raw = fs.readFileSync(LEDGER_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : {};
  } catch (err) {
    process.stderr.write(`[cohere-tools] Failed to read ${LEDGER_PATH}: ${err.message}\n`);
    if (backupCorrupt) {
      try {
        const backupPath = `${LEDGER_PATH}.corrupt.${Date.now()}`;
        fs.copyFileSync(LEDGER_PATH, backupPath);
        process.stderr.write(`[cohere-tools] Backed up unreadable ledger to ${backupPath}\n`);
      } catch {
        // ignore backup error
      }
    }
    return {};
  }
}

function loadEmbedCache() {
  try {
    if (!fs.existsSync(EMBED_CACHE_PATH)) {
      embedCacheMemo = { mtimeMs: -1, size: -1, data: {} };
      return {};
    }
    const stat = fs.statSync(EMBED_CACHE_PATH);
    if (embedCacheMemo.data && embedCacheMemo.mtimeMs === stat.mtimeMs && embedCacheMemo.size === stat.size) {
      return embedCacheMemo.data;
    }
    const data = readJsonFile(EMBED_CACHE_PATH, {});
    const clean = isPlainObject(data) ? data : {};
    embedCacheMemo = { mtimeMs: stat.mtimeMs, size: stat.size, data: clean };
    return clean;
  } catch (err) {
    process.stderr.write(`[cohere-tools] Failed to stat ${EMBED_CACHE_PATH}: ${err.message}\n`);
    return {};
  }
}

function saveEmbedCacheMerged(newEntries) {
  const keysToAdd = Object.keys(newEntries);
  if (keysToAdd.length === 0) {
    return;
  }
  const maxEntries = getEmbedCacheMaxEntries();
  withFileLock(EMBED_CACHE_LOCK_PATH, () => {
    const fresh = readJsonFile(EMBED_CACHE_PATH, {});
    const merged = isPlainObject(fresh) ? { ...fresh } : {};
    for (const k of keysToAdd) {
      if (Object.prototype.hasOwnProperty.call(merged, k)) {
        delete merged[k];
      }
      merged[k] = newEntries[k];
    }
    if (maxEntries > 0) {
      const allKeys = Object.keys(merged);
      const excess = allKeys.length - maxEntries;
      for (let i = 0; i < excess; i += 1) {
        delete merged[allKeys[i]];
      }
    }
    writeJsonAtomic(EMBED_CACHE_PATH, merged, { compact: true });
    try {
      const stat = fs.statSync(EMBED_CACHE_PATH);
      embedCacheMemo = { mtimeMs: stat.mtimeMs, size: stat.size, data: merged };
    } catch {
      embedCacheMemo = { mtimeMs: -1, size: -1, data: merged };
    }
  });
}

function cacheKey(model, inputType, text, provider = "cohere", truncate = undefined) {
  const base = provider === "local" ? `local\0${model}\0${inputType}\0${text}` : `${model}\0${inputType}\0${text}`;
  const raw = truncate ? `${base}\0trunc=${truncate}` : base;
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

function recordUsage({ endpoint = null, apiCalls = 0, cacheHits = 0, provider = "cohere" }) {
  return withFileLock(LEDGER_LOCK_PATH, () => {
    const ledger = loadLedger({ backupCorrupt: true });
    const monthKey = currentMonthKey();
    const bucket = getMonthBucket(ledger, monthKey);
    if (apiCalls > 0) {
      if (provider === "local") {
        bucket.local_calls.total += apiCalls;
        if (endpoint && Object.prototype.hasOwnProperty.call(bucket.local_calls, endpoint)) {
          bucket.local_calls[endpoint] += apiCalls;
        }
        bucket.last_local_call_at = new Date().toISOString();
      } else {
        bucket.total_calls += apiCalls;
        if (endpoint && Object.prototype.hasOwnProperty.call(bucket.endpoints, endpoint)) {
          bucket.endpoints[endpoint] += apiCalls;
        }
        bucket.last_call_at = new Date().toISOString();
      }
    }
    if (cacheHits > 0) {
      bucket.cache_hits += cacheHits;
    }
    writeJsonAtomic(LEDGER_PATH, ledger);
    return buildBudgetSummary(ledger);
  });
}

function safeRecordUsage(args) {
  try {
    return recordUsage(args);
  } catch (err) {
    if (args?.apiCalls > 0 && args?.provider !== "local") {
      unpersistedCloudCalls += args.apiCalls;
    }
    process.stderr.write(`[cohere-tools] Failed to persist usage ledger: ${err.message}\n`);
    return buildBudgetSummary();
  }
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
  const effectiveTotalCalls = bucket.total_calls + unpersistedCloudCalls;
  const remaining = Math.max(0, cap - effectiveTotalCalls);
  return {
    month_utc: monthKey,
    total_calls: effectiveTotalCalls,
    monthly_cap: cap,
    remaining_calls: remaining,
    soft_warning_threshold: warningThreshold,
    warning_active: effectiveTotalCalls >= warningThreshold,
    cap_reached: effectiveTotalCalls >= cap,
    endpoints: { ...bucket.endpoints },
    local_calls: { ...bucket.local_calls },
    cache_hits: bucket.cache_hits,
    last_call_at: bucket.last_call_at ?? null,
    last_local_call_at: bucket.last_local_call_at ?? null,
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

function ensureCapAvailableOrThrow(callsNeeded, overrideCap, { includeInFlight = true } = {}) {
  const summary = buildBudgetSummary();
  const reserved = includeInFlight ? inFlightCloudCalls : 0;
  if (!overrideCap && summary.total_calls + reserved + callsNeeded > summary.monthly_cap) {
    throw new Error(
      `Monthly Cohere call cap guard blocked this request (${summary.total_calls}/${summary.monthly_cap} calls used in ${summary.month_utc}, in_flight=${reserved}, requested=${callsNeeded}). Pre-filter locally, rely on cached embeddings, use provider: 'local', raise COHERE_MONTHLY_CALL_CAP, or pass override_cap: true to bypass.`,
    );
  }
  return summary;
}

function reserveCloudCalls(callsNeeded, overrideCap) {
  ensureCapAvailableOrThrow(callsNeeded, overrideCap, { includeInFlight: true });
  inFlightCloudCalls += callsNeeded;
}

function releaseCloudCalls(callsNeeded) {
  inFlightCloudCalls = Math.max(0, inFlightCloudCalls - callsNeeded);
}

function createCloudReservation(count, overrideCap) {
  let remaining = count;
  if (remaining > 0) {
    reserveCloudCalls(remaining, overrideCap);
  }
  return {
    consumeOne() {
      if (remaining > 0) {
        remaining -= 1;
        return true;
      }
      return false;
    },
    releaseAll() {
      if (remaining > 0) {
        releaseCloudCalls(remaining);
        remaining = 0;
      }
    },
  };
}

function isValidEmbeddingVector(vec) {
  return Array.isArray(vec) && vec.length > 0 && vec.every((n) => typeof n === "number" && Number.isFinite(n));
}

async function coherePost(endpointPath, endpointTag, body, { overrideCap = false, reserved = false } = {}) {
  const apiKey = ensureApiKeyOrThrow();
  if (!reserved) {
    reserveCloudCalls(1, overrideCap);
  }

  const url = `${getApiBase()}${endpointPath}`;
  let response;
  let rawText = "";
  try {
    response = await fetch(url, {
      method: "POST",
      redirect: "manual",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "X-Client-Name": "antigravity-cohere-tools",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.type === "opaqueredirect") {
      releaseCloudCalls(1);
      throw new Error(`Cohere API error (unexpected redirect) on ${endpointPath}.`);
    }
    rawText = await response.text();
  } catch (err) {
    if (!String(err?.message || "").startsWith("Cohere API error (unexpected redirect)")) {
      releaseCloudCalls(1);
    }
    if (err?.name === "TimeoutError" || err?.name === "AbortError") {
      throw new Error(`Cohere API request to ${endpointPath} timed out after ${REQUEST_TIMEOUT_MS / 1000}s.`);
    }
    if (String(err?.message || "").startsWith("Cohere API error (unexpected redirect)")) {
      throw err;
    }
    throw new Error(`Network error calling Cohere API (${endpointPath}): ${redactSecrets(err.message)}`);
  }

  let parsed = null;
  let parseError = null;
  if (rawText) {
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      parseError = err;
      parsed = null;
    }
  }

  if (!response.ok) {
    releaseCloudCalls(1);
    const apiMsg = redactSecrets(parsed?.message || rawText.slice(0, 400) || response.statusText);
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

  if (parseError || !isPlainObject(parsed)) {
    releaseCloudCalls(1);
    throw new Error(
      `Cohere API returned HTTP ${response.status} with non-JSON or unexpected body on ${endpointPath}: ${redactSecrets(rawText.slice(0, 200))}`,
    );
  }

  try {
    const budget = await ledgerMutex(() => safeRecordUsage({ endpoint: endpointTag, apiCalls: 1, provider: "cohere" }));
    return { data: parsed, budget };
  } finally {
    releaseCloudCalls(1);
  }
}

function buildLocalHeaders() {
  const headers = { "Content-Type": "application/json" };
  const apiKey = getLocalApiKey();
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

async function localFetchJson(url, { method = "POST", body = undefined, timeoutMs = undefined } = {}) {
  const effectiveTimeoutMs = timeoutMs ?? getLocalTimeoutMs();
  const safeUrl = redactUrl(url);
  let response;
  let rawText = "";
  try {
    const opts = {
      method,
      redirect: "manual",
      headers: buildLocalHeaders(),
      signal: AbortSignal.timeout(effectiveTimeoutMs),
    };
    if (body !== undefined) {
      opts.body = JSON.stringify(body);
    }
    response = await fetch(url, opts);
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      throw new Error(`Local backend error (unexpected redirect HTTP ${response.status || 300}) on ${safeUrl}.`);
    }
    rawText = await response.text();
  } catch (err) {
    if (err?.name === "TimeoutError" || err?.name === "AbortError") {
      throw new Error(`Local backend request to ${safeUrl} timed out after ${effectiveTimeoutMs}ms.`);
    }
    if (String(err?.message || "").startsWith("Local backend error (unexpected redirect")) {
      throw err;
    }
    throw new Error(`Network error calling local backend (${safeUrl}): ${redactSecrets(err.message)}`);
  }

  let parsed = null;
  let parseError = null;
  if (rawText) {
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      parseError = err;
      parsed = null;
    }
  }
  return {
    ok: response.ok,
    status: response.status,
    statusText: response.statusText,
    data: parsed,
    rawText,
    parseError,
    safeUrl,
  };
}

async function localRerankPost({ model, query, documents, topN }) {
  const base = ensureLocalBaseOrThrow("rerank");
  const body = { model, query, documents, top_n: topN };
  let url = buildLocalUrl(base, "/v1/rerank");
  let resp = await localFetchJson(url, { method: "POST", body });
  if (resp.status === 404) {
    url = buildLocalRootUrl(base, "/rerank");
    resp = await localFetchJson(url, { method: "POST", body });
  }
  if (!resp.ok) {
    const msg = redactSecrets(resp.data?.error?.message || resp.data?.message || resp.rawText.slice(0, 400) || resp.statusText);
    throw new Error(`Local rerank error (HTTP ${resp.status}) on ${resp.safeUrl}: ${msg}`);
  }
  if (resp.parseError || !isPlainObject(resp.data)) {
    throw new Error(`Local rerank returned HTTP ${resp.status} with non-JSON body on ${resp.safeUrl}.`);
  }
  const budget = await ledgerMutex(() => safeRecordUsage({ endpoint: "rerank", apiCalls: 1, provider: "local" }));
  return { data: resp.data, budget };
}

function modelBasename(value) {
  const parts = String(value || "").trim().split(/[/\\]/);
  return parts[parts.length - 1] || "";
}

function modelsMatch(requested, served) {
  if (!requested || !served) {
    return true;
  }
  const req = String(requested).trim().toLowerCase();
  const srv = String(served).trim().toLowerCase();
  if (req === srv) {
    return true;
  }
  const reqBase = modelBasename(req);
  const srvBase = modelBasename(srv);
  return Boolean(reqBase && srvBase && reqBase === srvBase);
}

function escapeXmlAttr(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractLocalCitations(text, documents) {
  if (typeof text !== "string" || !text || !Array.isArray(documents) || documents.length === 0) {
    return [];
  }
  const validIds = [];
  const seenIds = new Set();
  for (let i = 0; i < documents.length; i += 1) {
    const id = String(documents[i]?.id || `doc-${i}`);
    if (id && !seenIds.has(id)) {
      seenIds.add(id);
      validIds.push(id);
    }
  }
  if (validIds.length === 0) {
    return [];
  }
  validIds.sort((a, b) => b.length - a.length);

  const urlSpans = [];
  const urlRe = /[a-z][a-z0-9+.-]*:\/\/[^\s<>"]+/gi;
  for (const m of text.matchAll(urlRe)) {
    urlSpans.push([m.index, m.index + m[0].length]);
  }
  const inUrlSpan = (start, end) => urlSpans.some(([uStart, uEnd]) => start < uEnd && end > uStart);

  const mdLinkSpans = [];
  const mdLinkRe = /\[[^\]\n]+\]\([^\s)\n]+\)/g;
  for (const m of text.matchAll(mdLinkRe)) {
    mdLinkSpans.push([m.index, m.index + m[0].length]);
  }
  const inMdLinkSpan = (start, end) => mdLinkSpans.some(([mStart, mEnd]) => start < mEnd && end > mStart);

  const idAlt = validIds.map(escapeRegExp).join("|");
  const citeRe = new RegExp(`\\[(?:[Ii][Dd]:\\s*)?(${idAlt})\\]|\\((?:[Ii][Dd]:\\s*)?(${idAlt})\\)`, "g");
  const citations = [];
  const seenKeys = new Set();
  for (const m of text.matchAll(citeRe)) {
    const matched = m[0];
    const id = m[1] !== undefined ? m[1] : m[2];
    const start = m.index;
    const end = start + matched.length;
    if (inUrlSpan(start, end) || inMdLinkSpan(start, end)) {
      continue;
    }
    if (matched.startsWith("[") && text[end] === "(") {
      continue;
    }
    const key = `${start}:${end}:${id}`;
    if (seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);
    citations.push({
      start,
      end,
      text: matched,
      sources: [{ type: "document", id }],
    });
  }
  citations.sort((a, b) => a.start - b.start || a.end - b.end);
  return citations;
}

async function localEmbedPost({ model, texts }) {
  const base = ensureLocalBaseOrThrow("embed");
  const body = { model, input: texts };
  let url = buildLocalUrl(base, "/v1/embeddings");
  let resp = await localFetchJson(url, { method: "POST", body });
  if (resp.status === 404) {
    url = buildLocalRootUrl(base, "/embeddings");
    resp = await localFetchJson(url, { method: "POST", body });
  }
  if (!resp.ok) {
    const msg = redactSecrets(resp.data?.error?.message || resp.data?.message || resp.rawText.slice(0, 400) || resp.statusText);
    throw new Error(`Local embeddings error (HTTP ${resp.status}) on ${resp.safeUrl}: ${msg}`);
  }
  if (resp.parseError || !isPlainObject(resp.data)) {
    throw new Error(`Local embeddings returned HTTP ${resp.status} with non-JSON body on ${resp.safeUrl}.`);
  }
  const items = Array.isArray(resp.data.data) ? resp.data.data : null;
  if (!items || items.length !== texts.length) {
    throw new Error(
      `Unexpected local embeddings response shape: expected ${texts.length} entries in data[], got ${items ? items.length : typeof resp.data.data}.`,
    );
  }
  const sorted = [...items].sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0));
  const vectors = sorted.map((item) => item?.embedding);
  for (let i = 0; i < vectors.length; i += 1) {
    if (!isValidEmbeddingVector(vectors[i])) {
      throw new Error(`Invalid local embedding vector at index ${i}: expected a non-empty array of finite numbers.`);
    }
  }
  const servedModel = typeof resp.data.model === "string" && resp.data.model.trim() ? resp.data.model.trim() : null;
  const budget = await ledgerMutex(() => safeRecordUsage({ endpoint: "embed", apiCalls: 1, provider: "local" }));
  return { vectors, served_model: servedModel, budget };
}

function formatGroundingDocText(doc) {
  if (typeof doc.data === "string") {
    return doc.data;
  }
  if (
    isPlainObject(doc.data) &&
    Object.keys(doc.data).length === 1 &&
    typeof doc.data.text === "string"
  ) {
    return doc.data.text;
  }
  return Object.entries(doc.data)
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join("\n");
}

async function localChatPost({
  model,
  prompt,
  system,
  documents,
  temperature,
  maxTokens,
  strictGrounding = true,
  includeReasoning = false,
}) {
  const base = ensureLocalBaseOrThrow("chat");
  const url = buildLocalUrl(base, "/v1/chat/completions");
  const messages = [];
  const systemParts = [];
  if (typeof system === "string" && system.trim()) {
    systemParts.push(system.trim());
  }
  const hasDocs = Array.isArray(documents) && documents.length > 0;
  if (hasDocs) {
    const formattedDocs = documents
      .map((doc, idx) => {
        const id = doc.id || `doc-${idx}`;
        return `<document id="${escapeXmlAttr(id)}">\n${formatGroundingDocText(doc)}\n</document>`;
      })
      .join("\n\n");
    const groundingInstruction = strictGrounding
      ? "Answer ONLY using the reference documents below. If the documents do not contain the answer, state clearly that the provided documents do not contain that information rather than guessing. Cite supporting document IDs in plain square brackets like [id] only; never invent URLs or Markdown links."
      : "Use the reference documents below to ground your response. Cite supporting document IDs in plain square brackets like [id] only; never invent URLs or Markdown links.";
    systemParts.push(`${groundingInstruction}\n\n${formattedDocs}`);
  }
  if (systemParts.length > 0) {
    messages.push({ role: "system", content: systemParts.join("\n\n") });
  }
  messages.push({ role: "user", content: prompt });

  const resp = await localFetchJson(url, {
    method: "POST",
    body: {
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
    },
  });
  if (!resp.ok) {
    const msg = redactSecrets(resp.data?.error?.message || resp.data?.message || resp.rawText.slice(0, 400) || resp.statusText);
    throw new Error(`Local chat error (HTTP ${resp.status}) on ${resp.safeUrl}: ${msg}`);
  }
  if (resp.parseError || !isPlainObject(resp.data)) {
    throw new Error(`Local chat returned HTTP ${resp.status} with non-JSON body on ${resp.safeUrl}.`);
  }
  const choice = Array.isArray(resp.data.choices) ? resp.data.choices[0] : null;
  const rawContent = choice?.message?.content;
  let text = "";
  if (typeof rawContent === "string") {
    text = rawContent;
  } else if (Array.isArray(rawContent)) {
    text = rawContent
      .filter((part) => part && part.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("");
  }
  const finishReason = choice?.finish_reason || null;
  const truncated = finishReason === "length" || finishReason === "MAX_TOKENS";
  const rawReasoningCandidate = choice?.message?.reasoning_content ?? choice?.message?.reasoning ?? null;
  const rawReasoning =
    typeof rawReasoningCandidate === "string" && rawReasoningCandidate.trim().length > 0 ? rawReasoningCandidate : null;
  const reasoningTokensRaw = resp.data.usage?.completion_tokens_details?.reasoning_tokens;
  const reasoningTokens = Number.isFinite(reasoningTokensRaw) ? reasoningTokensRaw : null;
  const servedModel = typeof resp.data.model === "string" && resp.data.model.trim() ? resp.data.model.trim() : null;
  const modelMismatch = Boolean(servedModel && !modelsMatch(model, servedModel));

  const warnings = [];
  if (truncated && !text.trim() && (reasoningTokens > 0 || rawReasoning)) {
    warnings.push(
      `Output truncated at max_tokens=${maxTokens}: token budget was exhausted inside reasoning tokens before a final answer was produced. Retry with max_tokens: 512 or 1024.`,
    );
  } else if (truncated) {
    warnings.push(`Output was truncated at max_tokens=${maxTokens}. Increase max_tokens to receive the full response.`);
  }
  if (modelMismatch) {
    warnings.push(`Requested local chat model '${model}', but backend served '${servedModel}'.`);
  }

  const citations = hasDocs ? extractLocalCitations(text, documents) : [];
  const budget = await ledgerMutex(() => safeRecordUsage({ endpoint: "chat", apiCalls: 1, provider: "local" }));
  const result = {
    text,
    citations,
    citations_mode: hasDocs ? "extracted_inline" : "none",
    served_model: servedModel,
    model_mismatch: modelMismatch,
    finish_reason: finishReason,
    truncated,
    usage: resp.data.usage || null,
    budget,
  };
  if (includeReasoning && rawReasoning) {
    result.reasoning = rawReasoning;
  }
  if (warnings.length > 0) {
    result.warnings = warnings;
  }
  return result;
}

function normalizeDocuments(documents) {
  if (!Array.isArray(documents)) {
    throw new Error("'documents' must be an array of strings or { text, id?, source? } objects.");
  }
  return documents.map((doc, idx) => {
    if (typeof doc === "string") {
      return { index: idx, text: doc, id: undefined, source: undefined };
    }
    if (isPlainObject(doc) && typeof doc.text === "string") {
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
    if (isPlainObject(doc) && doc.data !== undefined) {
      if (typeof doc.data === "string") {
        const normalized = { data: { text: doc.data } };
        if (doc.id !== undefined) normalized.id = String(doc.id);
        return normalized;
      }
      if (isPlainObject(doc.data)) {
        const normalized = { data: doc.data };
        if (doc.id !== undefined) normalized.id = String(doc.id);
        return normalized;
      }
      throw new Error(`Chat document 'data' at index ${idx} must be a string or a plain object.`);
    }
    throw new Error(`Chat document at index ${idx} must be a string or an object with a 'data' property.`);
  });
}

function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || b.length === 0) {
    return 0;
  }
  if (a.length !== b.length) {
    throw new Error(
      `Embedding dimension mismatch (${a.length} vs ${b.length}). Re-embed corpus and query with the same provider and model.`,
    );
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i]);
    const y = Number(b[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return 0;
    }
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) {
    return 0;
  }
  const score = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Number.isFinite(score) ? score : 0;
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
  if (typeof name !== "string" || !CORPUS_NAME_RE.test(name) || WINDOWS_RESERVED_NAME_RE.test(name)) {
    throw new Error(
      "Invalid 'corpus_name'. Use 1-64 characters matching /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/ (no slashes, path traversal, or Windows reserved device names).",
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
    throw new Error(
      `Corpus '${name}' not found. Run cohere_corpus_index first or check cohere_corpus_manage(action: "list").`,
    );
  }
  const corpus = readJsonFile(filePath, null);
  if (!isPlainObject(corpus) || !Array.isArray(corpus.chunks)) {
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
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function isSecretFilename(fileName) {
  return SECRET_FILENAME_PATTERNS.some((re) => re.test(fileName));
}

function chunkTextByLines(source, rawText, chunkChars, chunkOverlapChars) {
  const normalized = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") {
    lines.pop();
  }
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
      // Trim oldest overlap lines so appending seg never exceeds chunkChars.
      while (buf.length > 0 && bufLen + 1 + seg.text.length > chunkChars) {
        const dropped = buf.shift();
        bufLen -= dropped.text.length + (buf.length > 0 ? 1 : 0);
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
  let filesSkippedUnreadable = 0;
  let filesSkippedSecret = 0;
  let maxFilesReached = false;

  function visit(currentDir) {
    if (files.length >= maxFiles) {
      maxFilesReached = true;
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      filesSkippedUnreadable += 1;
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (excludeSet.has(entry.name.toLowerCase())) {
          continue;
        }
        if (files.length >= maxFiles) {
          maxFilesReached = true;
          return;
        }
        visit(fullPath);
      } else if (entry.isFile()) {
        if (isSecretFilename(entry.name)) {
          filesSkippedSecret += 1;
          continue;
        }
        const ext = path.extname(entry.name).toLowerCase();
        if (!extensionsSet.has(ext)) {
          continue;
        }
        if (files.length >= maxFiles) {
          maxFilesReached = true;
          return;
        }
        filesScanned += 1;
        let stat;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          filesSkippedUnreadable += 1;
          continue;
        }
        if (stat.size > maxFileBytes) {
          filesSkippedLarge += 1;
          continue;
        }
        let binary;
        try {
          binary = isBinaryFile(fullPath);
        } catch {
          filesSkippedUnreadable += 1;
          continue;
        }
        if (binary) {
          filesSkippedBinary += 1;
          continue;
        }
        const relSource = toForwardSlashes(path.relative(rootDir, fullPath));
        files.push({ fullPath, relSource, size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
  }

  visit(rootDir);
  return {
    files,
    filesScanned,
    filesSkippedBinary,
    filesSkippedLarge,
    filesSkippedUnreadable,
    filesSkippedSecret,
    maxFilesReached,
  };
}

function tokenizeForBm25(text) {
  const normalized = String(text || "").normalize("NFKC").toLowerCase();
  const baseMatches = normalized.match(/[\p{L}\p{N}_]+/gu) || [];
  const tokens = [];
  for (const tok of baseMatches) {
    if (CJK_RUN_RE.test(tok)) {
      CJK_RUN_RE.lastIndex = 0;
      let lastIndex = 0;
      for (const m of tok.matchAll(CJK_RUN_RE)) {
        if (m.index > lastIndex) {
          tokens.push(tok.slice(lastIndex, m.index));
        }
        const run = Array.from(m[0]);
        for (let i = 0; i < run.length; i += 1) {
          tokens.push(run[i]);
          if (i + 1 < run.length) {
            tokens.push(`${run[i]}${run[i + 1]}`);
          }
        }
        lastIndex = m.index + m[0].length;
      }
      if (lastIndex < tok.length) {
        tokens.push(tok.slice(lastIndex));
      }
    } else {
      tokens.push(tok);
    }
  }
  return tokens;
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

function estimateUncachedEmbedBatches(requests) {
  const cache = loadEmbedCache();
  let totalBatches = 0;
  for (const { model, inputType, texts, provider = "cohere", truncate = undefined } of requests) {
    const missingKeys = new Set();
    for (const text of texts) {
      if (typeof text !== "string") continue;
      const key = cacheKey(model, inputType, text, provider, truncate);
      if (!hasOwn(cache, key) || !isValidEmbeddingVector(cache[key])) {
        missingKeys.add(key);
      }
    }
    totalBatches += Math.ceil(missingKeys.size / MAX_EMBED_BATCH_SIZE);
  }
  return totalBatches;
}

async function embedWithCache({
  model,
  inputType,
  texts,
  truncate,
  overrideCap,
  maxEmbedCalls,
  provider = "cohere",
  cloudReservation = null,
}) {
  if (!Array.isArray(texts)) {
    throw new Error("'texts' must be an array of strings.");
  }
  if (texts.length === 0) {
    return {
      provider,
      model,
      input_type: inputType,
      total: 0,
      cache_hits: 0,
      api_calls: 0,
      cloud_api_calls: 0,
      local_api_calls: 0,
      served_model: null,
      model_mismatch: false,
      warnings: [],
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
    const key = cacheKey(model, inputType, text, provider, truncate);
    if (hasOwn(cache, key) && isValidEmbeddingVector(cache[key])) {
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
  let cloudApiCalls = 0;
  let localApiCalls = 0;
  let servedModel = null;
  let modelMismatch = false;
  const warnings = [];
  let budget = buildBudgetSummary();

  let localReservation = null;
  try {
    if (batchesNeeded > 0) {
      if (maxEmbedCalls !== undefined && batchesNeeded > maxEmbedCalls) {
        throw new Error(
          `Embedding guard blocked this request: ${missingEntries.length} uncached texts require ${batchesNeeded} API call(s), exceeding max_embed_calls=${maxEmbedCalls}. Increase max_embed_calls, narrow the corpus/path_prefix, or use mode: 'bm25' / 'bm25_rerank'.`,
        );
      }
      if (provider !== "local" && !cloudReservation) {
        localReservation = createCloudReservation(batchesNeeded, overrideCap);
      }
      const activeReservation = provider !== "local" ? (cloudReservation || localReservation) : null;
      for (let offset = 0; offset < missingEntries.length; offset += MAX_EMBED_BATCH_SIZE) {
        const batch = missingEntries.slice(offset, offset + MAX_EMBED_BATCH_SIZE);
        const batchTexts = batch.map(([, entry]) => entry.text);
        let floatVectors;
        if (provider === "local") {
          const resp = await localEmbedPost({ model, texts: batchTexts });
          apiCalls += 1;
          localApiCalls += 1;
          budget = resp.budget;
          floatVectors = resp.vectors;
          if (resp.served_model) {
            servedModel = resp.served_model;
            if (!modelsMatch(model, resp.served_model)) {
              modelMismatch = true;
              const warning = `Requested local embed model '${model}', but backend served '${resp.served_model}'.`;
              if (!warnings.includes(warning)) {
                warnings.push(warning);
              }
            }
          }
        } else {
          const body = {
            model,
            input_type: inputType,
            embedding_types: ["float"],
            texts: batchTexts,
          };
          if (truncate) {
            body.truncate = truncate;
          }
          const alreadyReserved = activeReservation ? activeReservation.consumeOne() : false;
          const resp = await coherePost("/v2/embed", "embed", body, { overrideCap, reserved: alreadyReserved });
          apiCalls += 1;
          cloudApiCalls += 1;
          budget = resp.budget;
          floatVectors = resp.data?.embeddings?.float;
          if (!Array.isArray(floatVectors) || floatVectors.length !== batch.length) {
            throw new Error(
              `Unexpected /v2/embed response shape: expected ${batch.length} float vectors, got ${Array.isArray(floatVectors) ? floatVectors.length : typeof floatVectors}.`,
            );
          }
          for (let j = 0; j < floatVectors.length; j += 1) {
            if (!isValidEmbeddingVector(floatVectors[j])) {
              throw new Error(`Invalid /v2/embed vector at index ${j}: expected a non-empty array of finite numbers.`);
            }
          }
        }
        const batchCacheUpdates = {};
        for (let j = 0; j < batch.length; j += 1) {
          const [key, entry] = batch[j];
          const vec = floatVectors[j];
          batchCacheUpdates[key] = vec;
          for (const targetIdx of entry.indices) {
            vectors[targetIdx] = vec;
          }
        }
        // Checkpoint after each batch so mid-loop failures never discard already-billed vectors.
        await cacheMutex(() => saveEmbedCacheMerged(batchCacheUpdates));
      }
    }
  } finally {
    if (localReservation) {
      localReservation.releaseAll();
    }
    if (cacheHits > 0) {
      budget = await ledgerMutex(() => safeRecordUsage({ cacheHits, provider }));
    }
  }

  return {
    provider,
    model,
    input_type: inputType,
    total: texts.length,
    cache_hits: cacheHits,
    api_calls: apiCalls,
    cloud_api_calls: cloudApiCalls,
    local_api_calls: localApiCalls,
    served_model: servedModel,
    model_mismatch: modelMismatch,
    warnings,
    vectors,
    budget,
  };
}

async function handleRerank(args, { cloudReservation = null } = {}) {
  const query = args.query;
  if (typeof query !== "string" || !query.trim()) {
    throw new Error("'query' must be a non-empty string.");
  }
  const provider = resolveProvider(args.provider, "rerank");
  const model =
    typeof args.model === "string" && args.model.trim()
      ? args.model.trim()
      : getDefaultModel("rerank", provider);
  const docs = normalizeDocuments(args.documents);
  if (docs.length === 0) {
    return {
      provider,
      model,
      results: [],
      meta: { billed_units: null },
      budget: buildBudgetSummary(),
    };
  }
  if (args.top_n !== undefined && (!Number.isInteger(args.top_n) || args.top_n <= 0)) {
    throw new Error(`Invalid 'top_n': ${args.top_n}. Expected a positive integer.`);
  }
  if (
    args.max_tokens_per_doc !== undefined &&
    (!Number.isInteger(args.max_tokens_per_doc) || args.max_tokens_per_doc <= 0)
  ) {
    throw new Error(`Invalid 'max_tokens_per_doc': ${args.max_tokens_per_doc}. Expected a positive integer.`);
  }
  const topN = args.top_n !== undefined ? Math.min(args.top_n, docs.length) : Math.min(8, docs.length);
  const overrideCap = Boolean(args.override_cap);
  const docTexts = docs.map((d) => d.text);

  let data;
  let budget;
  if (provider === "local") {
    ({ data, budget } = await localRerankPost({ model, query, documents: docTexts, topN }));
  } else {
    const body = {
      model,
      query,
      documents: docTexts,
      top_n: topN,
    };
    if (args.max_tokens_per_doc !== undefined) {
      body.max_tokens_per_doc = args.max_tokens_per_doc;
    }
    const alreadyReserved = cloudReservation ? cloudReservation.consumeOne() : false;
    ({ data, budget } = await coherePost("/v2/rerank", "rerank", body, { overrideCap, reserved: alreadyReserved }));
  }

  if (!Array.isArray(data.results)) {
    throw new Error(`Unexpected rerank response shape from ${provider}: expected 'results' array.`);
  }

  const seenIndices = new Set();
  const validated = [];
  for (const item of data.results) {
    if (!item || typeof item !== "object") continue;
    if (!Number.isInteger(item.index) || item.index < 0 || item.index >= docs.length) {
      throw new Error(
        `Invalid rerank result index '${item.index}' from ${provider} (expected integer in 0..${docs.length - 1}).`,
      );
    }
    if (seenIndices.has(item.index)) continue;
    seenIndices.add(item.index);
    const score = Number(item.relevance_score);
    if (!Number.isFinite(score)) {
      throw new Error(`Invalid rerank relevance_score '${item.relevance_score}' from ${provider} at index ${item.index}.`);
    }
    const src = docs[item.index];
    const mapped = {
      index: item.index,
      relevance_score: score,
      text: src.text,
    };
    if (src.id !== undefined) mapped.id = src.id;
    if (src.source !== undefined) mapped.source = src.source;
    validated.push(mapped);
  }

  const results = validated.sort((a, b) => b.relevance_score - a.relevance_score).slice(0, topN);

  return {
    provider,
    model,
    results,
    meta: data.meta || null,
    budget,
  };
}

async function handleEmbed(args) {
  const provider = resolveProvider(args.provider, "embed");
  const model =
    typeof args.model === "string" && args.model.trim()
      ? args.model.trim()
      : getDefaultModel("embed", provider);
  const inputType = args.input_type === undefined ? "search_document" : String(args.input_type).trim();
  if (!VALID_EMBED_INPUT_TYPES.has(inputType)) {
    throw new Error(
      `Invalid 'input_type': ${args.input_type}. Expected one of ${Array.from(VALID_EMBED_INPUT_TYPES).join(", ")}.`,
    );
  }
  let truncate;
  if (args.truncate !== undefined) {
    truncate = String(args.truncate).trim().toUpperCase();
    if (!VALID_TRUNCATE_MODES.has(truncate)) {
      throw new Error(`Invalid 'truncate': ${args.truncate}. Expected one of NONE, START, END.`);
    }
  }
  const includeVectors = args.include_vectors !== false;
  const maxEmbedCalls = parseMaxEmbedCalls(args.max_embed_calls, undefined);
  const overrideCap = Boolean(args.override_cap);

  const result = await embedWithCache({
    provider,
    model,
    inputType,
    texts: args.texts,
    truncate,
    maxEmbedCalls,
    overrideCap,
  });

  const payload = {
    provider: result.provider,
    model: result.model,
    input_type: result.input_type,
    total: result.total,
    cache_hits: result.cache_hits,
    api_calls: result.api_calls,
    cloud_api_calls: result.cloud_api_calls,
    local_api_calls: result.local_api_calls,
    dimension: result.vectors[0]?.length ?? 0,
    budget: result.budget,
  };
  if (result.provider === "local") {
    payload.served_model = result.served_model;
    payload.model_mismatch = result.model_mismatch;
  }
  if (result.warnings.length > 0) {
    payload.warnings = result.warnings;
  }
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
  const doRerank = Boolean(args.rerank);
  const embedProvider = resolveProvider(args.embed_provider ?? args.provider, "embed");
  const rerankProvider = doRerank ? resolveProvider(args.rerank_provider ?? args.provider, "rerank") : null;
  const embedModel =
    typeof args.embed_model === "string" && args.embed_model.trim()
      ? args.embed_model.trim()
      : getDefaultModel("embed", embedProvider);
  const rerankModel = doRerank
    ? typeof args.rerank_model === "string" && args.rerank_model.trim()
      ? args.rerank_model.trim()
      : getDefaultModel("rerank", rerankProvider)
    : null;

  const docs = normalizeDocuments(args.documents);
  if (docs.length === 0) {
    return {
      embed_provider: embedProvider,
      embed_model: embedModel,
      rerank_provider: null,
      rerank_model: null,
      reranked: false,
      cache_hits: 0,
      api_calls: 0,
      cloud_api_calls: 0,
      local_api_calls: 0,
      results: [],
      budget: buildBudgetSummary(),
    };
  }
  if (args.top_k !== undefined && (!Number.isInteger(args.top_k) || args.top_k <= 0)) {
    throw new Error(`Invalid 'top_k': ${args.top_k}. Expected a positive integer.`);
  }
  if (args.rerank_top_n !== undefined && (!Number.isInteger(args.rerank_top_n) || args.rerank_top_n <= 0)) {
    throw new Error(`Invalid 'rerank_top_n': ${args.rerank_top_n}. Expected a positive integer.`);
  }
  const topK = args.top_k !== undefined ? Math.min(args.top_k, docs.length) : Math.min(10, docs.length);
  const maxEmbedCalls = parseMaxEmbedCalls(args.max_embed_calls, undefined);
  const overrideCap = Boolean(args.override_cap);

  // Upfront multi-step budget & max_embed_calls pre-check and atomic in-flight reservation.
  const docTexts = docs.map((d) => d.text);
  const totalEmbedBatches = estimateUncachedEmbedBatches([
    { provider: embedProvider, model: embedModel, inputType: "search_document", texts: docTexts },
    { provider: embedProvider, model: embedModel, inputType: "search_query", texts: [query] },
  ]);
  if (maxEmbedCalls !== undefined && totalEmbedBatches > maxEmbedCalls) {
    throw new Error(
      `Embedding guard blocked this request: docs + query require ${totalEmbedBatches} uncached API call(s), exceeding max_embed_calls=${maxEmbedCalls}.`,
    );
  }
  const totalCloudCallsNeeded =
    (embedProvider === "cohere" ? totalEmbedBatches : 0) + (doRerank && rerankProvider === "cohere" ? 1 : 0);
  const cloudReservation = totalCloudCallsNeeded > 0 ? createCloudReservation(totalCloudCallsNeeded, overrideCap) : null;

  try {
    const docEmbed = await embedWithCache({
      provider: embedProvider,
      model: embedModel,
      inputType: "search_document",
      texts: docTexts,
      overrideCap,
      cloudReservation,
    });
    const queryEmbed = await embedWithCache({
      provider: embedProvider,
      model: embedModel,
      inputType: "search_query",
      texts: [query],
      overrideCap,
      cloudReservation,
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
    let cloudApiCalls = docEmbed.cloud_api_calls + queryEmbed.cloud_api_calls;
    let localApiCalls = docEmbed.local_api_calls + queryEmbed.local_api_calls;
    const totalCacheHits = docEmbed.cache_hits + queryEmbed.cache_hits;
    let budget = queryEmbed.budget;
    let finalResults = scored;
    let reranked = false;

    if (doRerank && scored.length > 0) {
      const rerankTopN =
        args.rerank_top_n !== undefined ? Math.min(args.rerank_top_n, scored.length) : Math.min(5, scored.length);
      const rr = await handleRerank(
        {
          provider: rerankProvider,
          model: rerankModel,
          query,
          documents: scored.map((item) => ({
            text: item.text,
            id: item.id,
            source: item.source,
          })),
          top_n: rerankTopN,
          override_cap: overrideCap,
        },
        { cloudReservation },
      );
      totalApiCalls += 1;
      if (rerankProvider === "local") {
        localApiCalls += 1;
      } else {
        cloudApiCalls += 1;
      }
      budget = rr.budget;
      reranked = true;
      finalResults = rr.results.map((item) => {
        const orig = scored[item.index];
        const merged = {
          index: orig.index,
          relevance_score: item.relevance_score,
          cosine_score: orig.cosine_score,
          text: item.text,
        };
        if (item.id !== undefined) merged.id = item.id;
        if (item.source !== undefined) merged.source = item.source;
        return merged;
      });
    }

    return {
      embed_provider: embedProvider,
      embed_model: embedModel,
      rerank_provider: reranked ? rerankProvider : null,
      rerank_model: reranked ? rerankModel : null,
      reranked,
      cache_hits: totalCacheHits,
      api_calls: totalApiCalls,
      cloud_api_calls: cloudApiCalls,
      local_api_calls: localApiCalls,
      results: finalResults,
      budget,
    };
  } finally {
    if (cloudReservation) {
      cloudReservation.releaseAll();
    }
  }
}

async function handleChat(args) {
  const prompt = args.prompt;
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("'prompt' must be a non-empty string.");
  }
  const provider = resolveProvider(args.provider, "chat");
  const model =
    typeof args.model === "string" && args.model.trim()
      ? args.model.trim()
      : getDefaultModel("chat", provider);
  if (args.temperature !== undefined && (typeof args.temperature !== "number" || !Number.isFinite(args.temperature) || args.temperature < 0)) {
    throw new Error(`Invalid 'temperature': ${args.temperature}. Expected a finite non-negative number.`);
  }
  const temperature = args.temperature !== undefined ? args.temperature : 0.2;
  if (args.max_tokens !== undefined && (!Number.isInteger(args.max_tokens) || args.max_tokens <= 0)) {
    throw new Error(`Invalid 'max_tokens': ${args.max_tokens}. Expected a positive integer.`);
  }
  const maxTokens = args.max_tokens !== undefined ? args.max_tokens : 1024;
  if (args.strict_grounding !== undefined && typeof args.strict_grounding !== "boolean") {
    throw new Error(`Invalid 'strict_grounding': ${args.strict_grounding}. Expected a boolean.`);
  }
  const strictGrounding = args.strict_grounding !== undefined ? args.strict_grounding : true;
  if (args.include_reasoning !== undefined && typeof args.include_reasoning !== "boolean") {
    throw new Error(`Invalid 'include_reasoning': ${args.include_reasoning}. Expected a boolean.`);
  }
  const includeReasoning = args.include_reasoning === true;
  const overrideCap = Boolean(args.override_cap);
  const chatDocs = normalizeChatDocuments(args.documents);

  if (provider === "local") {
    const localResp = await localChatPost({
      model,
      prompt,
      system: args.system,
      documents: chatDocs,
      temperature,
      maxTokens,
      strictGrounding,
      includeReasoning,
    });
    return {
      provider,
      model,
      ...localResp,
    };
  }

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
  const hasDocs = Boolean(chatDocs && chatDocs.length > 0);
  if (hasDocs) {
    body.documents = chatDocs;
  }

  const { data, budget } = await coherePost("/v2/chat", "chat", body, { overrideCap });
  const contentBlocks = Array.isArray(data.message?.content) ? data.message.content : [];
  const text = contentBlocks
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
  const finishReason = data.finish_reason || null;
  const truncated = finishReason === "length" || finishReason === "MAX_TOKENS";
  const warnings = [];
  if (truncated) {
    warnings.push(`Output was truncated at max_tokens=${maxTokens}. Increase max_tokens to receive the full response.`);
  }

  const result = {
    provider,
    model,
    text,
    citations: Array.isArray(data.message?.citations) ? data.message.citations : [],
    citations_mode: hasDocs ? "native" : "none",
    finish_reason: finishReason,
    truncated,
    usage: data.usage || null,
    budget,
  };
  if (warnings.length > 0) {
    result.warnings = warnings;
  }
  return result;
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
  assertRootAllowed(rootDir);

  const extList =
    Array.isArray(args.extensions) && args.extensions.length > 0
      ? args.extensions
          .map((e) => String(e).trim().toLowerCase())
          .filter(Boolean)
          .map((s) => (s.startsWith(".") ? s : `.${s}`))
      : DEFAULT_INDEX_EXTENSIONS;
  if (extList.length === 0) {
    throw new Error("'extensions' contained no valid extension entries.");
  }

  // Merge custom exclude_dirs with defaults so .git / node_modules remain protected.
  const mergedExcludes = new Set(DEFAULT_EXCLUDE_DIRS.map((d) => d.toLowerCase()));
  if (Array.isArray(args.exclude_dirs)) {
    for (const d of args.exclude_dirs) {
      const clean = String(d).trim().toLowerCase();
      if (clean) mergedExcludes.add(clean);
    }
  }

  const chunkChars = clampInt(args.chunk_chars, 1600, 200, 8000);
  const maxOverlap = Math.floor(chunkChars / 2);
  const chunkOverlapChars = clampInt(args.chunk_overlap_chars, Math.min(200, maxOverlap), 0, maxOverlap);
  const maxFiles = clampInt(args.max_files, 500, 1, 5000);
  const maxFileBytes = clampInt(args.max_file_bytes, 524_288, 1024, 10_485_760);
  const shouldEmbed = Boolean(args.embed);
  const embedProvider = shouldEmbed ? resolveProvider(args.embed_provider ?? args.provider, "embed") : null;
  const embedModel = shouldEmbed
    ? typeof args.embed_model === "string" && args.embed_model.trim()
      ? args.embed_model.trim()
      : getDefaultModel("embed", embedProvider)
    : null;
  const maxEmbedCalls = parseMaxEmbedCalls(args.max_embed_calls, 25);
  const overrideCap = Boolean(args.override_cap);

  const filePath = corpusFilePath(corpusName);
  const existing = fs.existsSync(filePath) ? readJsonFile(filePath, null) : null;
  const canReuseChunks =
    isPlainObject(existing) &&
    existing.root_dir === rootDir &&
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
        // Ensure zero-chunk empty files still hit reuse cleanly.
        prevChunksBySource.set(meta.source, []);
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
    excludeSet: mergedExcludes,
    maxFiles,
    maxFileBytes,
  });

  const indexedFiles = [];
  const allChunks = [];
  let filesReused = 0;
  let filesNewlyIndexed = 0;
  let filesSkippedUnreadable = walkResult.filesSkippedUnreadable;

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

    let content;
    try {
      content = fs.readFileSync(fileInfo.fullPath, "utf8");
    } catch {
      filesSkippedUnreadable += 1;
      continue;
    }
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
  const prevEmbeddedMatches = Boolean(canReuseChunks && existing.embedded && filesNewlyIndexed === 0);
  const corpusRecord = {
    corpus_name: corpusName,
    root_dir: rootDir,
    indexed_at: indexedAt,
    chunk_chars: chunkChars,
    chunk_overlap_chars: chunkOverlapChars,
    // Keep prior embed metadata intact until embedWithCache succeeds.
    embedded: prevEmbeddedMatches,
    embed_provider: prevEmbeddedMatches ? existing.embed_provider || "cohere" : existing?.embed_provider || null,
    embed_model: prevEmbeddedMatches ? existing.embed_model || null : existing?.embed_model || null,
    files: indexedFiles,
    chunks: allChunks,
  };

  ensureDirSecure(CORPORA_DIR);
  writeJsonAtomic(filePath, corpusRecord);

  let cacheHits = 0;
  let apiCalls = 0;
  let cloudApiCalls = 0;
  let localApiCalls = 0;
  let budget = buildBudgetSummary();

  if (shouldEmbed && allChunks.length > 0) {
    const embedResult = await embedWithCache({
      provider: embedProvider,
      model: embedModel,
      inputType: "search_document",
      texts: allChunks.map((c) => c.text),
      overrideCap,
      maxEmbedCalls,
    });
    cacheHits = embedResult.cache_hits;
    apiCalls = embedResult.api_calls;
    cloudApiCalls = embedResult.cloud_api_calls;
    localApiCalls = embedResult.local_api_calls;
    budget = embedResult.budget;
    corpusRecord.embedded = true;
    corpusRecord.embed_provider = embedProvider;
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
    files_skipped_unreadable: filesSkippedUnreadable,
    files_skipped_secret: walkResult.filesSkippedSecret,
    max_files_reached: walkResult.maxFilesReached,
    total_chunks: allChunks.length,
    embedded: corpusRecord.embedded,
    embed_provider: corpusRecord.embed_provider,
    embed_model: corpusRecord.embed_model,
    cache_hits: cacheHits,
    api_calls: apiCalls,
    cloud_api_calls: cloudApiCalls,
    local_api_calls: localApiCalls,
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
  const candidatePoolSize = Math.max(topN, bm25Candidates);
  const doRerank = args.rerank !== undefined ? Boolean(args.rerank) : mode === "bm25_rerank";
  const maxEmbedCalls = parseMaxEmbedCalls(args.max_embed_calls, 10);
  const overrideCap = Boolean(args.override_cap);

  let chunks = corpus.chunks;
  if (typeof args.path_prefix === "string" && args.path_prefix.trim()) {
    const normPrefix = toForwardSlashes(args.path_prefix.trim().replace(/\\/g, "/"))
      .replace(/^\.\//, "")
      .replace(/^\/+/, "");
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
      cloud_api_calls: 0,
      local_api_calls: 0,
      results: [],
      budget: buildBudgetSummary(),
      note: "No chunks matched the corpus/path_prefix filter.",
    };
  }

  let totalCacheHits = 0;
  let totalApiCalls = 0;
  let cloudApiCalls = 0;
  let localApiCalls = 0;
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
        cloud_api_calls: 0,
        local_api_calls: 0,
        results: [],
        budget,
        note: "No lexical BM25 matches found; try mode: 'hybrid' or 'semantic' (or broaden the query) without spending a rerank call.",
      };
    }

    if (!doRerank) {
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
        cloud_api_calls: 0,
        local_api_calls: 0,
        results: top,
        budget,
      };
    }

    const rerankProvider = resolveProvider(args.rerank_provider ?? args.provider, "rerank");
    const rerankModel =
      typeof args.rerank_model === "string" && args.rerank_model.trim()
        ? args.rerank_model.trim()
        : getDefaultModel("rerank", rerankProvider);

    const candidates = ranked.slice(0, candidatePoolSize);
    const rr = await handleRerank({
      provider: rerankProvider,
      model: rerankModel,
      query,
      documents: candidates.map((item) => ({ text: item.chunk.text, source: item.chunk.source })),
      top_n: Math.min(topN, candidates.length),
      override_cap: overrideCap,
    });
    totalApiCalls += 1;
    if (rerankProvider === "local") {
      localApiCalls += 1;
    } else {
      cloudApiCalls += 1;
    }
    budget = rr.budget;

    const results = rr.results.map((item, i) => {
      const orig = candidates[item.index];
      if (!orig) {
        throw new Error(`Internal error: rerank index ${item.index} outside candidate pool.`);
      }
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
      rerank_provider: rerankProvider,
      rerank_model: rerankModel,
      total_chunks_searched: chunks.length,
      candidates_considered: candidates.length,
      cache_hits: 0,
      api_calls: totalApiCalls,
      cloud_api_calls: cloudApiCalls,
      local_api_calls: localApiCalls,
      results,
      budget,
    };
  }

  // mode is "hybrid" or "semantic"
  const embedProvider = resolveProvider(args.embed_provider ?? args.provider, "embed");
  const rerankProvider = doRerank ? resolveProvider(args.rerank_provider ?? args.provider, "rerank") : null;
  const rerankModel = doRerank
    ? typeof args.rerank_model === "string" && args.rerank_model.trim()
      ? args.rerank_model.trim()
      : getDefaultModel("rerank", rerankProvider)
    : null;
  const corpusEmbedProvider = corpus.embed_provider || "cohere";
  const embedModel =
    typeof args.embed_model === "string" && args.embed_model.trim()
      ? args.embed_model.trim()
      : corpus.embed_model && corpusEmbedProvider === embedProvider
        ? corpus.embed_model
        : getDefaultModel("embed", embedProvider);

  // Upfront combined pre-check for docs + query (+ cloud rerank if enabled).
  const chunkTexts = chunks.map((c) => c.text);
  const totalEmbedBatches = estimateUncachedEmbedBatches([
    { provider: embedProvider, model: embedModel, inputType: "search_document", texts: chunkTexts },
    { provider: embedProvider, model: embedModel, inputType: "search_query", texts: [query] },
  ]);
  if (totalEmbedBatches > maxEmbedCalls) {
    throw new Error(
      `Embedding guard blocked this request: docs + query require ${totalEmbedBatches} uncached API call(s), exceeding max_embed_calls=${maxEmbedCalls}. Increase max_embed_calls, narrow path_prefix, pre-embed locally, or use mode: 'bm25' / 'bm25_rerank'.`,
    );
  }
  const totalCloudCallsNeeded =
    (embedProvider === "cohere" ? totalEmbedBatches : 0) + (doRerank && rerankProvider === "cohere" ? 1 : 0);
  const cloudReservation = totalCloudCallsNeeded > 0 ? createCloudReservation(totalCloudCallsNeeded, overrideCap) : null;

  try {
    const docEmbed = await embedWithCache({
      provider: embedProvider,
      model: embedModel,
      inputType: "search_document",
      texts: chunkTexts,
      overrideCap,
      cloudReservation,
    });
    const queryEmbed = await embedWithCache({
      provider: embedProvider,
      model: embedModel,
      inputType: "search_query",
      texts: [query],
      overrideCap,
      cloudReservation,
    });

    totalCacheHits = docEmbed.cache_hits + queryEmbed.cache_hits;
    totalApiCalls = docEmbed.api_calls + queryEmbed.api_calls;
    cloudApiCalls = docEmbed.cloud_api_calls + queryEmbed.cloud_api_calls;
    localApiCalls = docEmbed.local_api_calls + queryEmbed.local_api_calls;
    budget = queryEmbed.budget;

    const queryVec = queryEmbed.vectors[0];
    const cosineScores = chunks.map((_, idx) => Number(cosineSimilarity(queryVec, docEmbed.vectors[idx]).toFixed(6)));
    const semIndices = chunks
      .map((_, idx) => idx)
      .sort((a, b) => cosineScores[b] - cosineScores[a])
      .slice(0, candidatePoolSize);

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
        .slice(0, candidatePoolSize);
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
      const rerankPool = pool.slice(0, Math.min(candidatePoolSize, pool.length));
      const rr = await handleRerank(
        {
          provider: rerankProvider,
          model: rerankModel,
          query,
          documents: rerankPool.map((item) => ({ text: item.chunk.text, source: item.chunk.source })),
          top_n: Math.min(topN, rerankPool.length),
          override_cap: overrideCap,
        },
        { cloudReservation },
      );
      totalApiCalls += 1;
      if (rerankProvider === "local") {
        localApiCalls += 1;
      } else {
        cloudApiCalls += 1;
      }
      budget = rr.budget;

      const results = rr.results.map((item, i) => {
        const orig = rerankPool[item.index];
        if (!orig) {
          throw new Error(`Internal error: rerank index ${item.index} outside candidate pool.`);
        }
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
        embed_provider: embedProvider,
        embed_model: embedModel,
        rerank_provider: rerankProvider,
        rerank_model: rerankModel,
        total_chunks_searched: chunks.length,
        candidates_considered: rerankPool.length,
        cache_hits: totalCacheHits,
        api_calls: totalApiCalls,
        cloud_api_calls: cloudApiCalls,
        local_api_calls: localApiCalls,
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
      embed_provider: embedProvider,
      embed_model: embedModel,
      total_chunks_searched: chunks.length,
      candidates_considered: pool.length,
      cache_hits: totalCacheHits,
      api_calls: totalApiCalls,
      cloud_api_calls: cloudApiCalls,
      local_api_calls: localApiCalls,
      results,
      budget,
    };
  } finally {
    if (cloudReservation) {
      cloudReservation.releaseAll();
    }
  }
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
        embed_provider: data.embed_provider || null,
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
  const hasStoredEmbed = Boolean(corpus.embed_model);
  const lookupProvider = corpus.embed_provider || "cohere";
  const lookupModel = corpus.embed_model || getDefaultModel("embed", lookupProvider);
  const cache = loadEmbedCache();
  let cachedChunks = 0;
  for (const ch of corpus.chunks) {
    const key = cacheKey(lookupModel, "search_document", ch.text, lookupProvider);
    if (hasOwn(cache, key) && isValidEmbeddingVector(cache[key])) {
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
    embed_provider: hasStoredEmbed ? lookupProvider : null,
    embed_model: hasStoredEmbed ? lookupModel : null,
    cached_chunks: cachedChunks,
    size_bytes: sizeBytes,
    extension_counts: extCounts,
    sample_paths: samplePaths,
  };
}

function summarizeLocalBackends() {
  const chatBase = getLocalBase("chat");
  const embedBase = getLocalBase("embed");
  const rerankBase = getLocalBase("rerank");
  return {
    chat: {
      configured: Boolean(chatBase),
      base_url: chatBase ? redactUrl(chatBase) : null,
      default_model: getLocalDefaultModel("chat"),
    },
    embed: {
      configured: Boolean(embedBase),
      base_url: embedBase ? redactUrl(embedBase) : null,
      default_model: getLocalDefaultModel("embed"),
    },
    rerank: {
      configured: Boolean(rerankBase),
      base_url: rerankBase ? redactUrl(rerankBase) : null,
      default_model: getLocalDefaultModel("rerank"),
    },
    api_key_configured: Boolean(getLocalApiKey()),
    timeout_ms: getLocalTimeoutMs(),
  };
}

function extractModelDetail(m, isOllama = false) {
  const detail = {};
  if (isOllama) {
    if (typeof m.size === "number" && Number.isFinite(m.size)) {
      detail.size_bytes = m.size;
    }
    if (isPlainObject(m.details)) {
      if (typeof m.details.quantization_level === "string" && m.details.quantization_level) {
        detail.quant = m.details.quantization_level;
      }
      if (typeof m.details.family === "string" && m.details.family) {
        detail.owned_by = m.details.family;
      }
      detail.details = m.details;
    }
    return detail;
  }
  if (m.loaded !== undefined && m.loaded !== null) detail.loaded = m.loaded;
  if (m.quant !== undefined && m.quant !== null) {
    detail.quant = m.quant;
  } else if (m.quantization !== undefined && m.quantization !== null) {
    detail.quant = m.quantization;
  }
  if (m.owned_by !== undefined && m.owned_by !== null) detail.owned_by = m.owned_by;
  if (m.native_context_length !== undefined && m.native_context_length !== null) {
    detail.native_context_length = m.native_context_length;
  }
  if (m.max_context_length !== undefined && m.max_context_length !== null) {
    detail.max_context_length = m.max_context_length;
  }
  if (m.capabilities !== undefined && m.capabilities !== null) detail.capabilities = m.capabilities;
  if (m.status !== undefined && m.status !== null) detail.status = m.status;
  if (m.size_bytes !== undefined && m.size_bytes !== null) {
    detail.size_bytes = m.size_bytes;
  } else if (typeof m.size === "number" && Number.isFinite(m.size)) {
    detail.size_bytes = m.size;
  }
  return detail;
}

async function probeLocalEndpoint(baseUrl, timeoutMs) {
  const modelsUrl = buildLocalUrl(baseUrl, "/v1/models");
  let usedEndpoint = modelsUrl;
  try {
    let resp = await localFetchJson(modelsUrl, { method: "GET", timeoutMs });
    if (resp.status === 404) {
      const ollamaUrl = buildLocalRootUrl(baseUrl, "/api/tags");
      usedEndpoint = ollamaUrl;
      resp = await localFetchJson(ollamaUrl, { method: "GET", timeoutMs });
    }
    if (resp.status === 404) {
      const rootModelsUrl = buildLocalRootUrl(baseUrl, "/models");
      usedEndpoint = rootModelsUrl;
      resp = await localFetchJson(rootModelsUrl, { method: "GET", timeoutMs });
    }
    if (!resp.ok) {
      return {
        reachable: false,
        status: resp.status,
        endpoint: redactUrl(usedEndpoint),
        models: [],
        model_details: {},
        truncated_count: 0,
        error: redactSecrets(resp.data?.error?.message || resp.data?.message || resp.statusText),
      };
    }
    if (resp.parseError || !isPlainObject(resp.data)) {
      return {
        reachable: false,
        status: resp.status,
        endpoint: redactUrl(usedEndpoint),
        models: [],
        model_details: {},
        truncated_count: 0,
        error: `Endpoint returned HTTP ${resp.status} with non-JSON body.`,
      };
    }
    const maxListed = 50;
    const rawEntries = [];
    if (Array.isArray(resp.data?.data)) {
      for (const m of resp.data.data) {
        if (typeof m?.id === "string") {
          rawEntries.push({ id: m.id, detail: extractModelDetail(m, false) });
        }
      }
    } else if (Array.isArray(resp.data?.models)) {
      for (const m of resp.data.models) {
        const id = typeof m?.name === "string" ? m.name : typeof m?.model === "string" ? m.model : null;
        if (id) {
          rawEntries.push({ id, detail: extractModelDetail(m, true) });
        }
      }
    }
    const listed = rawEntries.slice(0, maxListed);
    const modelDetails = {};
    for (const entry of listed) {
      modelDetails[entry.id] = entry.detail;
    }
    return {
      reachable: true,
      status: resp.status,
      endpoint: redactUrl(usedEndpoint),
      models: listed.map((entry) => entry.id),
      model_details: modelDetails,
      truncated_count: Math.max(0, rawEntries.length - maxListed),
    };
  } catch (err) {
    return {
      reachable: false,
      status: null,
      endpoint: redactUrl(usedEndpoint),
      models: [],
      model_details: {},
      truncated_count: 0,
      error: redactSecrets(err.message || String(err)),
    };
  }
}

async function handleBackendsStatus(args) {
  const doProbe = args.probe !== false;
  const timeoutMs = clampInt(args.timeout_ms, 3000, 500, 15_000);
  const budget = buildBudgetSummary();
  const local = summarizeLocalBackends();
  const probes = {};

  if (doProbe) {
    const uniqueBases = Array.from(
      new Set([getLocalBase("chat"), getLocalBase("embed"), getLocalBase("rerank")].filter(Boolean)),
    );
    await Promise.all(
      uniqueBases.map(async (rawBase) => {
        probes[redactUrl(rawBase)] = await probeLocalEndpoint(rawBase, timeoutMs);
      }),
    );
  }

  return {
    default_provider: getDefaultProvider(),
    cloud: {
      api_base: redactUrl(getApiBase()),
      api_key_configured: Boolean(getApiKey()),
      remaining_calls: budget.remaining_calls,
      monthly_cap: budget.monthly_cap,
    },
    local,
    probes,
  };
}

function handleBudgetStatus() {
  return {
    ...buildBudgetSummary(),
    default_provider: getDefaultProvider(),
    local_backends: summarizeLocalBackends(),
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
      "Check current UTC month Cohere trial API call usage, separate local_calls counts, remaining monthly cap, soft-warning state, endpoint breakdown, embedding cache stats, corpora count, and whether COHERE_API_KEY is configured. Makes 0 API calls.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "cohere_backends_status",
    description:
      "Inspect Cohere Cloud and local OpenAI/rerank backend configuration (Ollama, llama-swap/llama-server, GPUStack, LocalAI, LM Studio, Infinity, vLLM) and optionally probe /v1/models (falling back to Ollama /api/tags then root /models). Makes 0 cloud API calls.",
    inputSchema: {
      type: "object",
      properties: {
        probe: { type: "boolean", description: "Probe configured local backend URLs (default true)." },
        timeout_ms: { type: "integer", description: "Per-endpoint probe timeout in ms (default 3000, range 500-15000)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "cohere_rerank",
    description:
      "Rerank candidate documents against a query via Cohere v2 /v2/rerank (default rerank-v3.5) or a local /v1/rerank (/rerank fallback) backend (default bge-reranker-v2-m3). Preserves { id, source, text }. Local calls cost 0 cloud quota.",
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
                additionalProperties: false,
              },
            ],
          },
        },
        top_n: { type: "integer", description: "Maximum number of top results to return (default 8, must be >= 1)." },
        provider: {
          type: "string",
          enum: ["cohere", "local", "auto"],
          description: "Backend provider (defaults to COHERE_DEFAULT_PROVIDER).",
        },
        model: { type: "string", description: "Model ID (default 'rerank-v3.5' cloud or COHERE_LOCAL_RERANK_MODEL local)." },
        max_tokens_per_doc: { type: "integer", description: "Optional max tokens per document before truncation (Cohere Cloud)." },
        override_cap: { type: "boolean", description: "Bypass the cloud monthly call cap guard if true (default false)." },
      },
      required: ["query", "documents"],
      additionalProperties: false,
    },
  },
  {
    name: "cohere_embed",
    description:
      "Generate float embeddings via Cohere v2 /v2/embed (default embed-v4.0) or local /v1/embeddings (/embeddings fallback, default bge-m3) with provider-namespaced SHA-256 disk caching and batching up to 96 uncached texts per call.",
    inputSchema: {
      type: "object",
      properties: {
        texts: {
          type: "array",
          items: { type: "string" },
          description: "Texts to embed.",
        },
        provider: {
          type: "string",
          enum: ["cohere", "local", "auto"],
          description: "Backend provider (defaults to COHERE_DEFAULT_PROVIDER).",
        },
        model: { type: "string", description: "Model ID (default 'embed-v4.0' cloud or COHERE_LOCAL_EMBED_MODEL local)." },
        input_type: {
          type: "string",
          enum: ["search_document", "search_query", "classification", "clustering"],
          description: "Cohere input_type (default 'search_document').",
        },
        truncate: {
          type: "string",
          enum: ["NONE", "START", "END"],
          description: "Optional truncation strategy (Cohere Cloud).",
        },
        include_vectors: {
          type: "boolean",
          description: "Set false to return cache/dimension summary without large float arrays (default true).",
        },
        max_embed_calls: {
          type: "integer",
          description: "Optional guard limiting uncached embed batch API calls (0 blocks uncached calls).",
        },
        override_cap: { type: "boolean", description: "Bypass the cloud monthly call cap guard if true (default false)." },
      },
      required: ["texts"],
      additionalProperties: false,
    },
  },
  {
    name: "cohere_embed_search",
    description:
      "Semantic retrieval helper: embeds uncached documents and query via the SHA-256 cache (cloud or local), ranks locally with cosine similarity, and optionally reranks top candidates (cloud or local).",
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
                additionalProperties: false,
              },
            ],
          },
        },
        top_k: { type: "integer", description: "Number of top cosine-similarity matches to keep (default 10)." },
        provider: {
          type: "string",
          enum: ["cohere", "local", "auto"],
          description: "Default provider for both embed and rerank steps.",
        },
        embed_provider: {
          type: "string",
          enum: ["cohere", "local", "auto"],
          description: "Override provider for embeddings.",
        },
        rerank_provider: {
          type: "string",
          enum: ["cohere", "local", "auto"],
          description: "Override provider for reranking.",
        },
        embed_model: { type: "string", description: "Embed model ID override." },
        rerank: { type: "boolean", description: "If true, rerank the top_k candidates (default false)." },
        rerank_top_n: { type: "integer", description: "Number of results to return after reranking (default min(5, top_k, docs.length))." },
        rerank_model: { type: "string", description: "Rerank model ID override." },
        max_embed_calls: { type: "integer", description: "Optional guard limiting total uncached embed batch calls." },
        override_cap: { type: "boolean", description: "Bypass the cloud monthly call cap guard if true (default false)." },
      },
      required: ["query", "documents"],
      additionalProperties: false,
    },
  },
  {
    name: "cohere_chat",
    description:
      "Single-shot chat via Cohere v2 /v2/chat (default command-a-03-2025) or a local OpenAI-compatible /v1/chat/completions backend (default command-r7b). Supports grounding documents.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "User prompt." },
        system: { type: "string", description: "Optional system prompt." },
        documents: {
          type: "array",
          description: "Optional grounding documents (strings or { id?, data } objects where data is a string or plain object).",
          items: {
            anyOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  id: {},
                  data: { anyOf: [{ type: "string" }, { type: "object" }] },
                },
                required: ["data"],
                additionalProperties: false,
              },
            ],
          },
        },
        provider: {
          type: "string",
          enum: ["cohere", "local", "auto"],
          description: "Backend provider (defaults to COHERE_DEFAULT_PROVIDER).",
        },
        model: { type: "string", description: "Model ID (default 'command-a-03-2025' cloud or COHERE_LOCAL_CHAT_MODEL local)." },
        temperature: { type: "number", description: "Sampling temperature (default 0.2, must be >= 0)." },
        max_tokens: { type: "integer", description: "Maximum output tokens (default 1024, must be >= 1)." },
        strict_grounding: {
          type: "boolean",
          description:
            "Strict grounding mode for local chat with documents (default true). Instructs the model to answer only from supplied documents and cite plain [id] tags only.",
        },
        include_reasoning: {
          type: "boolean",
          description:
            "Include raw reasoning text (reasoning_content/reasoning) from local reasoning models when available (default false).",
        },
        override_cap: { type: "boolean", description: "Bypass the cloud monthly call cap guard if true (default false)." },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "cohere_corpus_index",
    description:
      "Index a local folder into a named corpus saved under PLUGIN_DATA/corpora/ with line-aware chunking and incremental file reuse. Defaults to embed: false (0 API calls) for local BM25 indexing; set embed: true (cloud or local) to pre-populate the SHA-256 embed cache.",
    inputSchema: {
      type: "object",
      properties: {
        corpus_name: {
          type: "string",
          description: "Unique corpus identifier (alphanumeric plus '.', '_', '-', max 64 chars, no reserved Windows device names).",
        },
        root_dir: { type: "string", description: "Absolute local directory path to index (recommend absolute path; checked against COHERE_ALLOWED_ROOTS if set)." },
        extensions: {
          type: "array",
          items: { type: "string" },
          description: "Optional file extensions to include (e.g. ['.md', '.ts', '.py']).",
        },
        exclude_dirs: {
          type: "array",
          items: { type: "string" },
          description: "Additional directory names to skip (merged with default exclusions: .git, node_modules, dist, build, target, etc.).",
        },
        chunk_chars: { type: "integer", description: "Maximum characters per chunk (default 1600, range 200-8000)." },
        chunk_overlap_chars: {
          type: "integer",
          description: "Overlap characters between consecutive chunks (default 200, range 0 to chunk_chars/2).",
        },
        max_files: { type: "integer", description: "Maximum matched files to index (default 500, range 1-5000)." },
        max_file_bytes: { type: "integer", description: "Skip files larger than this byte size (default 524288, range 1024-10485760)." },
        embed: { type: "boolean", description: "If true, embed chunks into the local SHA-256 cache (default false = 0 API calls)." },
        provider: {
          type: "string",
          enum: ["cohere", "local", "auto"],
          description: "Default provider when embed=true.",
        },
        embed_provider: {
          type: "string",
          enum: ["cohere", "local", "auto"],
          description: "Override provider when embed=true.",
        },
        embed_model: { type: "string", description: "Embed model ID override when embed=true." },
        max_embed_calls: {
          type: "integer",
          description: "Guard limiting uncached embed batch API calls for this run (default 25, >= 0).",
        },
        override_cap: { type: "boolean", description: "Bypass the cloud monthly call cap guard if true (default false)." },
      },
      required: ["corpus_name", "root_dir"],
      additionalProperties: false,
    },
  },
  {
    name: "cohere_corpus_search",
    description:
      "Search a saved local corpus using 'bm25' (0 calls unless rerank=true), 'bm25_rerank' (default), 'hybrid' (BM25 + cached Embed + RRF, optional rerank), or 'semantic' (cached Embed, optional rerank). Supports Unicode/CJK BM25 and mixing local embeddings with Cohere Cloud reranking.",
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
        top_n: { type: "integer", description: "Number of final results to return (default 8, range 1-100)." },
        bm25_candidates: { type: "integer", description: "Minimum candidate pool size from BM25/semantic search (default 40, range 1-100; expanded to top_n if top_n is larger)." },
        rerank: {
          type: "boolean",
          description: "Whether to rerank candidates (default true for bm25_rerank, false otherwise).",
        },
        provider: {
          type: "string",
          enum: ["cohere", "local", "auto"],
          description: "Default provider for embed and rerank steps.",
        },
        embed_provider: {
          type: "string",
          enum: ["cohere", "local", "auto"],
          description: "Override provider for embeddings in hybrid/semantic modes.",
        },
        rerank_provider: {
          type: "string",
          enum: ["cohere", "local", "auto"],
          description: "Override provider for reranking.",
        },
        rerank_model: { type: "string", description: "Rerank model ID override." },
        embed_model: { type: "string", description: "Embed model ID override." },
        max_embed_calls: { type: "integer", description: "Guard limiting combined uncached embed batch API calls (default 10, >= 0)." },
        path_prefix: { type: "string", description: "Optional forward-slash relative path prefix filter." },
        override_cap: { type: "boolean", description: "Bypass the cloud monthly call cap guard if true (default false)." },
      },
      required: ["corpus_name", "query"],
      additionalProperties: false,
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
      additionalProperties: false,
    },
  },
];

const KNOWN_TOOL_NAMES = new Set(TOOL_DEFINITIONS.map((t) => t.name));

function sendMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function makeResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function makeError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function sanitizeResponseId(id) {
  return typeof id === "string" || typeof id === "number" || id === null ? id : null;
}

async function handleToolCall(name, args) {
  switch (name) {
    case "cohere_budget_status":
      return handleBudgetStatus();
    case "cohere_backends_status":
      return handleBackendsStatus(args);
    case "cohere_rerank":
      return handleRerank(args);
    case "cohere_embed":
      return handleEmbed(args);
    case "cohere_embed_search":
      return handleEmbedSearch(args);
    case "cohere_chat":
      return handleChat(args);
    case "cohere_corpus_index":
      return handleCorpusIndex(args);
    case "cohere_corpus_search":
      return handleCorpusSearch(args);
    case "cohere_corpus_manage":
      return handleCorpusManage(args);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function processSingleRequest(msg) {
  if (!isPlainObject(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    const id = isPlainObject(msg) && Object.prototype.hasOwnProperty.call(msg, "id") ? sanitizeResponseId(msg.id) : null;
    return makeError(id, -32600, "Invalid Request");
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
  const { id, method, params } = msg;

  if (!hasId) {
    // Notifications (including notifications/initialized) require no response.
    return null;
  }

  const safeId = sanitizeResponseId(id);
  try {
    switch (method) {
      case "initialize": {
        const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
        return makeResult(safeId, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: SERVER_NAME,
            version: SERVER_VERSION,
          },
        });
      }
      case "ping": {
        return makeResult(safeId, {});
      }
      case "tools/list": {
        return makeResult(safeId, { tools: TOOL_DEFINITIONS });
      }
      case "tools/call": {
        const toolName = params?.name;
        if (typeof toolName !== "string" || !toolName) {
          return makeError(safeId, -32602, "Invalid params: missing tool name");
        }
        if (!KNOWN_TOOL_NAMES.has(toolName)) {
          return makeError(safeId, -32602, `Invalid params: unknown tool '${toolName}'`);
        }
        if (params?.arguments !== undefined && !isPlainObject(params.arguments)) {
          return makeError(safeId, -32602, "Invalid params: 'arguments' must be a JSON object");
        }
        const toolArgs = params?.arguments || {};
        try {
          const output = await handleToolCall(toolName, toolArgs);
          return makeResult(safeId, {
            content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
          });
        } catch (toolErr) {
          return makeResult(safeId, {
            isError: true,
            content: [{ type: "text", text: redactSecrets(toolErr.message || String(toolErr)) }],
          });
        }
      }
      default: {
        return makeError(safeId, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    return makeError(safeId, -32603, err.message || String(err));
  }
}

async function dispatchPayload(parsed) {
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      sendMessage(makeError(null, -32600, "Invalid Request"));
      return;
    }
    const responses = (await Promise.all(parsed.map((item) => processSingleRequest(item)))).filter(Boolean);
    if (responses.length > 0) {
      sendMessage(responses);
    }
    return;
  }
  const response = await processSingleRequest(parsed);
  if (response !== null) {
    sendMessage(response);
  }
}

process.stdout.on("error", (err) => {
  if (err?.code === "EPIPE") {
    process.exit(0);
  }
});
process.stdin.on("error", () => {});

let inFlight = 0;
let stdinClosed = false;
let exiting = false;

function maybeExit() {
  if (stdinClosed && inFlight === 0 && !exiting) {
    exiting = true;
    process.stdout.write("", () => process.exit(0));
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
    sendMessage(makeError(null, -32700, "Parse error"));
    return;
  }
  inFlight += 1;
  dispatchPayload(parsed)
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
