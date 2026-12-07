// Read only data from the official pi-ai npm package; never load its code.
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

const obj = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = code => { throw Object.assign(new Error(code), { code }); };
const PACKAGE = '@earendil-works/pi-ai';
const REGISTRY = 'https://registry.npmjs.org';
export const REGISTRY_LATEST_URL = `${REGISTRY}/@earendil-works%2fpi-ai/latest`;
export const CATALOG_DATA_PREFIX = 'package/dist/providers/data/';

// A tuple must be both approved here and witnessed in the bundled route. Do not
// infer the API from a URL or share either allowlist across sibling routes.
const WIRE = new Map([
  ['openai', ['openai-responses', 'https://api.openai.com/v1']],
  ['openai-codex', ['openai-codex-responses', 'https://chatgpt.com/backend-api']],
  ['zai-coding-cn', ['openai-completions', 'https://open.bigmodel.cn/api/coding/paas/v4']],
]);
export const UPSTREAM_ROUTES = Object.freeze([...WIRE.keys()]);
const FILES = new Set(UPSTREAM_ROUTES.map(route => `${CATALOG_DATA_PREFIX}${route}.json`));
const MAX_METADATA = 256 * 1024;
const MAX_TARBALL = 8 * 1024 * 1024;
const MAX_UNPACKED = 32 * 1024 * 1024;
const MAX_ROUTE_FILE = 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 8192;
export const MAX_ROUTE_ENTRIES = 200;
const DEADLINE_MS = 15_000;
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/;
const UTF8 = new TextDecoder('utf-8', { fatal: true });

async function readBody(response, url, limit, code) {
  if (response?.redirected !== false || response.ok !== true || (response.url && response.url !== url) ||
      typeof response.body?.getReader !== 'function') fail(code);
  const reader = response.body.getReader();
  let buffer = Buffer.allocUnsafe(Math.min(16 * 1024, limit));
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return buffer.subarray(0, size);
      if (!(value instanceof Uint8Array) || size + value.byteLength > limit) fail(code);
      const next = size + value.byteLength;
      if (next > buffer.length) {
        const grown = Buffer.allocUnsafe(Math.min(limit, Math.max(next, buffer.length * 2)));
        buffer.copy(grown, 0, 0, size);
        buffer = grown;
      }
      buffer.set(value, size);
      size = next;
    }
  } catch {
    void reader.cancel().catch(() => {});
    fail(code);
  } finally { reader.releaseLock(); }
}

function octal(buffer, start, length) {
  const field = buffer.toString('latin1', start, start + length);
  if (!/^ *[0-7]+[\0 ]*$/.test(field)) fail('invalid-archive');
  return Number.parseInt(field, 8);
}

/** Walk a bounded ustar archive in memory. Retain only the three literal JSON paths. */
export function readTarEntries(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length > MAX_UNPACKED || buffer.length % 512) fail('invalid-archive');
  const files = new Map();
  const seen = new Set();
  let count = 0;
  for (let offset = 0; offset + 512 <= buffer.length;) {
    const start = offset + 512;
    if (!buffer.subarray(offset, start).some(byte => byte !== 0)) {
      if (offset + 1024 > buffer.length || buffer.subarray(start).some(byte => byte !== 0)) fail('invalid-archive');
      return files;
    }
    if (++count > MAX_ARCHIVE_ENTRIES || buffer.toString('latin1', offset + 257, offset + 263) !== 'ustar\0') fail('invalid-archive');
    const checksum = octal(buffer, offset + 148, 8);
    let sum = 0;
    for (let byte = 0; byte < 512; byte++) sum += byte >= 148 && byte < 156 ? 32 : buffer[offset + byte];
    if (checksum !== sum) fail('invalid-archive');
    const size = octal(buffer, offset + 124, 12);
    const next = start + Math.ceil(size / 512) * 512;
    if (next > buffer.length) fail('invalid-archive');
    const name = buffer.toString('latin1', offset, offset + 100).split('\0', 1)[0];
    const prefix = buffer.toString('latin1', offset + 345, offset + 500).split('\0', 1)[0];
    const path = prefix ? `${prefix}/${name}` : name;
    const type = buffer[offset + 156];
    // Do not interpret PAX/GNU metadata (or let it rename a JSON entry).
    if (type !== 0 && (type < 48 || type > 55)) fail('invalid-archive');
    if (FILES.has(path)) {
      if (seen.has(path) || (type !== 0 && type !== 48)) fail('invalid-archive');
      seen.add(path);
      if (size <= MAX_ROUTE_FILE) files.set(path, buffer.subarray(start, start + size));
    }
    offset = next;
  }
  fail('invalid-archive');
}

/** Fetch and verify the latest npm release. Optional `previous` is in-memory verified data. */
export async function fetchLatestCatalog({ fetcher = globalThis.fetch, signal, previous } = {}) {
  const timeout = AbortSignal.timeout(DEADLINE_MS);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const request = async (url, accept, limit, code) => {
    try {
      deadline.throwIfAborted();
      const response = await fetcher(url, {
        method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store', signal: deadline, headers: { Accept: accept },
      });
      return await readBody(response, url, limit, code);
    } catch { fail(signal?.aborted ? 'aborted' : code); }
  };

  let metadata;
  try { metadata = JSON.parse(UTF8.decode(await request(REGISTRY_LATEST_URL, 'application/json', MAX_METADATA, 'registry-unavailable'))); }
  catch { fail(signal?.aborted ? 'aborted' : 'registry-unavailable'); }
  const { version, dist, name } = metadata ?? {};
  if (name !== PACKAGE || typeof version !== 'string' || version.length > 80 || !VERSION.test(version) ||
      typeof dist?.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(dist.integrity)) fail('registry-untrusted');
  const tarball = `${REGISTRY}/${PACKAGE}/-/pi-ai-${version}.tgz`;
  if (dist.tarball !== tarball) fail('registry-untrusted');
  if (previous?.version === version && previous.integrity === dist.integrity) return previous;

  const archive = await request(tarball, 'application/octet-stream', MAX_TARBALL, 'catalog-unavailable');
  if (`sha512-${createHash('sha512').update(archive).digest('base64')}` !== dist.integrity) fail('integrity-mismatch');
  let unpacked;
  try { unpacked = gunzipSync(archive, { maxOutputLength: MAX_UNPACKED }); }
  catch { fail('invalid-archive'); }

  const files = readTarEntries(unpacked);
  const data = new Map();
  for (const route of UPSTREAM_ROUTES) {
    const file = files.get(`${CATALOG_DATA_PREFIX}${route}.json`);
    if (!file) continue;
    try {
      const group = JSON.parse(UTF8.decode(file))?.[WIRE.get(route)[0]];
      if (obj(group)) data.set(route, group);
    } catch { /* One malformed route must not compromise any sibling. */ }
  }
  return { version, integrity: dist.integrity, data };
}

const IDS = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const COST_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const MAX_CAPACITY = 100_000_000;
const integer = (n, max) => Number.isSafeInteger(n) && n > 0 && n <= max;
const boolean = value => typeof value === 'boolean';
const BOOLEAN_COMPAT = Object.fromEntries([
  'supportsStrictMode', 'supportsOpenAIGrammarTools', 'supportsAdditionalTools', 'supportsToolSearch',
  'supportsMidConvoSystemMessages', 'supportsExplicitPromptCacheMode', 'supportsMidConvoEffort',
].map(key => [key, boolean]));
const GLM_COMPAT = {
  supportsStore: value => value === false,
  supportsDeveloperRole: value => value === false,
  supportsReasoningEffort: boolean,
  maxTokensField: value => value === 'max_tokens',
  thinkingFormat: value => value === 'zai',
  supportsStrictMode: boolean,
  zaiToolStream: boolean,
};

function costFields(value) {
  if (!obj(value) || COST_KEYS.some(key => !Object.hasOwn(value, key) ||
    !Number.isFinite(value[key]) || value[key] < 0 || value[key] > 1_000_000)) return undefined;
  return Object.fromEntries(COST_KEYS.map(key => [key, value[key]]));
}

function sanitizeCost(value) {
  const cost = costFields(value);
  if (!cost) return undefined;
  if (!Object.hasOwn(value, 'tiers')) return cost;
  if (!Array.isArray(value.tiers) || value.tiers.length > 8) return undefined;
  const tiers = [];
  let previous = 0;
  for (const tier of value.tiers) {
    const next = costFields(tier);
    if (!next || !integer(tier.inputTokensAbove, MAX_CAPACITY) || tier.inputTokensAbove <= previous) return undefined;
    previous = tier.inputTokensAbove;
    tiers.push({ inputTokensAbove: previous, ...next });
  }
  return { ...cost, tiers };
}

// Project only understood fields, and only reuse an input-limit profile the
// installed route already uses. Do not forward remote objects to pi-ai.
function inputLimitProfile(value) {
  if (!obj(value)) return undefined;
  const result = {};
  if (integer(value.maxRequestBytes, 1024 ** 3)) result.maxRequestBytes = value.maxRequestBytes;
  if (obj(value.images)) {
    const images = {};
    if (integer(value.images.maxPerRequest, 2_000)) images.maxPerRequest = value.images.maxPerRequest;
    const { resize } = value.images;
    if (obj(resize) && integer(resize.maxWidth, 8_192) && integer(resize.maxHeight, 8_192) &&
        integer(resize.maxBytes, 64 * 1024 ** 2) && integer(resize.jpegQuality, 100)) {
      images.resize = { maxWidth: resize.maxWidth, maxHeight: resize.maxHeight, maxBytes: resize.maxBytes, jpegQuality: resize.jpegQuality };
    }
    if (Object.keys(images).length) result.images = images;
  }
  return Object.keys(result).length ? result : undefined;
}

/** Snapshot the exact installed route before any supplements are injected. */
export function createRouteTrust(route, bundled) {
  const wire = WIRE.get(route);
  if (!wire || !Array.isArray(bundled)) return undefined;
  const [api, baseUrl] = wire;
  const local = bundled.filter(entry => entry?.provider === route && entry.api === api && entry.baseUrl === baseUrl &&
    (entry.type === undefined || entry.type === 'chat'));
  if (!local.length) return undefined;
  const compat = new Map();
  const inputLimits = new Set();
  for (const entry of local) {
    for (const [key, check] of Object.entries(route === 'zai-coding-cn' ? GLM_COMPAT : BOOLEAN_COMPAT)) {
      const value = entry.compat?.[key];
      if (!check(value)) continue;
      if (!compat.has(key)) compat.set(key, new Set());
      compat.get(key).add(value);
    }
    const limits = inputLimitProfile(entry.inputLimits);
    if (limits) inputLimits.add(JSON.stringify(limits));
  }
  return { route, api, baseUrl, compat, inputLimits, native: new Set(bundled.map(entry => entry?.id)) };
}

/** Reconstruct one bounded chat model with the same rules for source and restore. */
export function sanitizeStoredEntry(value, trust) {
  if (!trust || !obj(value) || value.provider !== trust.route || value.api !== trust.api || value.baseUrl !== trust.baseUrl || value.type !== 'chat') return undefined;
  const { id } = value;
  if (typeof id !== 'string' || !IDS.test(id) || id === 'prototype' || Object.hasOwn(Object.prototype, id) || trust.native.has(id)) return undefined;
  if (!boolean(value.reasoning) || !integer(value.contextWindow, MAX_CAPACITY) || !integer(value.maxTokens, value.contextWindow)) return undefined;
  if (!Array.isArray(value.input) || !value.input.includes('text') || value.input.length > 2 ||
      value.input.some(modality => modality !== 'text' && modality !== 'image')) return undefined;
  const cost = sanitizeCost(value.cost);
  if (!cost) return undefined; // An incomplete rate is not a zero-price estimate.
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  const input = value.input.includes('image') ? ['text', 'image'] : ['text'];
  const entry = {
    id, name: name && name.length <= 120 && !/[\p{Cc}\p{Cf}]/u.test(name) ? name : id,
    api: trust.api, provider: trust.route, baseUrl: trust.baseUrl,
    reasoning: value.reasoning, input, cost, contextWindow: value.contextWindow, maxTokens: value.maxTokens, type: 'chat',
  };
  if (entry.reasoning && obj(value.thinkingLevelMap)) {
    const map = {};
    for (const level of LEVELS) {
      const wire = value.thinkingLevelMap[level];
      if (wire === null || (level !== 'off' && wire === level) || (level === 'off' && wire === 'none') || (level === 'minimal' && wire === 'low')) map[level] = wire;
    }
    if (Object.keys(map).length) entry.thinkingLevelMap = map;
  }
  if (obj(value.compat)) {
    const compat = Object.fromEntries([...trust.compat].filter(([key, allowed]) => allowed.has(value.compat[key])).map(([key]) => [key, value.compat[key]]));
    if (Object.keys(compat).length) entry.compat = compat;
  }
  if (input.includes('image')) {
    const limits = inputLimitProfile(value.inputLimits);
    if (limits && trust.inputLimits.has(JSON.stringify(limits))) entry.inputLimits = limits;
  }
  return entry;
}

/** Select chat models from the already-extracted exact API group. */
export function selectUpstreamEntries(group, trust) {
  const entries = [];
  if (!obj(group)) return entries;
  for (const [key, value] of Object.entries(group)) {
    if (typeof value?.id !== 'string' || key !== `chat:${value.id}`) continue;
    const entry = sanitizeStoredEntry(value, trust);
    if (entry) entries.push(entry);
    if (entries.length >= MAX_ROUTE_ENTRIES) break;
  }
  return entries;
}
