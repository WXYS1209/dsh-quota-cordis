// Metadata only. Never use discovery, listModels(), prepareCall(), or inference here:
// those surfaces may resolve credentials or go to a provider's network catalog.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolvePiAiPackageRoot } from './pi-ai-catalog.js';
import { isSupportedDshVersion } from './version.js';

const NS = 'llm-pi-ai';
const MAX_MODELS = 1024;
const MAX_ROUTE_ROWS = 2048;
const MAX_NATIVE_MODELS = 64;
const ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const PROTOCOLS = new Set(['openai-completions', 'openai-responses', 'openai-codex-responses', 'azure-openai-responses', 'anthropic-messages', 'google-generative-ai', 'google-vertex', 'bedrock-converse-stream', 'mistral-conversations']);
const providerId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const modelId = value => typeof value === 'string' && value.length <= 512 && value.trim() === value && value.length > 0 && !/[\u0000-\u001f\u007f]/.test(value);
const label = (value, fallback) => typeof value === 'string' && value.length <= 320 && value.trim() && !/[\u0000-\u001f\u007f]/.test(value) ? value : fallback;
const obj = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => obj(value) && Object.hasOwn(value, key) ? value[key] : undefined;
const wireToken = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(value) && !/^(?:sk-|gh[pousr]_|xox[baprs]-|eyJ)/.test(value);
const error = code => Object.assign(new Error(code), { code });

function boundedArray(rows, limit) {
  if (!Array.isArray(rows) || rows.length > limit) throw error('catalog-unavailable');
  return rows;
}

function catalogById(rows, provider, seenIds) {
  const result = new Map();
  const ambiguous = new Set();
  for (const row of boundedArray(rows, MAX_MODELS)) {
    if (!modelId(row?.id) || (provider !== undefined && row.provider !== provider)) continue;
    seenIds?.add(row.id);
    if (result.has(row.id)) ambiguous.add(row.id);
    else result.set(row.id, row);
  }
  for (const id of ambiguous) result.delete(id);
  return result;
}

// These are the installed adapter's logical rules (dsh-llm-pi-ai/src/models.ts),
// not seven universally supported choices. In pi-ai's map null means forbidden;
// absent xhigh/max are also forbidden. A missing reasoning bit is not evidence.
function catalogReasoning(row) {
  if (row?.reasoning === false) return { levels: [], map: {} };
  if (row?.reasoning !== true || (row.thinkingLevelMap !== undefined && !obj(row.thinkingLevelMap))) return null;
  const map = {};
  for (const key of ORDER) {
    const value = own(row.thinkingLevelMap, key);
    if (value === null || (value === undefined && (key === 'xhigh' || key === 'max'))) continue;
    if (value !== undefined && !wireToken(value)) return null;
    map[key] = value ?? (key === 'off' ? null : key);
  }
  return { levels: Object.keys(map), map, implicitMinimal: own(row.thinkingLevelMap, 'minimal') === undefined };
}

// By contrast a configured off:null is a supported off with no explicit wire
// value. Each other supplied key names a wire token; missing keys are disabled.
function configuredReasoning(value) {
  if (value === false) return { levels: [], map: {} };
  if (!obj(value) || Object.keys(value).some(key => !ORDER.includes(key))) return null;
  const map = {};
  for (const key of ORDER) {
    const wire = own(value, key);
    if (wire === undefined) continue;
    if (!wireToken(wire) && (key !== 'off' || wire !== null)) return null;
    map[key] = wire;
  }
  return Object.keys(map).some(level => level !== 'off') ? { levels: Object.keys(map), map } : null;
}

function nativeReasoning(info, provider, id) {
  if (info?.provider !== provider || info.id !== id) return null;
  if (info.reasoning === undefined) return { name: info.name, levels: [], defaultLevel: null };
  const list = info.reasoning?.efforts;
  if (!Array.isArray(list) || !list.length || list.length > 16) return null;
  const levels = list.map(row => row?.id);
  if (levels.some(level => typeof level !== 'string' || !/^[a-z][a-z0-9]{0,31}$/.test(level)) || new Set(levels).size !== levels.length) return null;
  const defaultLevel = info.reasoning.defaultEffort;
  return { name: info.name, levels, defaultLevel: levels.includes(defaultLevel) ? defaultLevel : null };
}

// Supported by exact wire implementations in installed pi-ai 1.3.0. A reasoner
// is not necessarily a string-effort transport: e.g. older Anthropic models
// use token budgets and Chat Completions can be enable/disable only. Do not
// present a writable mapping for unknown compatibility or infer one from a URL.
function editableMap(reasoning, protocol, compat, stock, provider) {
  if (!reasoning?.levels.some(level => level !== 'off')) return null;
  const { map } = reasoning;
  if (protocol === 'openai-responses' || (stock && ['openai-codex-responses', 'azure-openai-responses'].includes(protocol))) {
    // Copilot omits the reasoning field instead of passing an off spelling.
    if (provider === 'github-copilot' && map.off != null) return null;
    return { ...map, ...(Object.hasOwn(map, 'off') && provider !== 'github-copilot' ? { off: map.off ?? 'none' } : {}) };
  }
  if (protocol === 'anthropic-messages' && compat.forceAdaptiveThinking === true) {
    if (map.off != null) return null; // Anthropic ignores that string; don't rewrite it as if honored.
    const applied = { ...map, ...(reasoning.implicitMinimal && map.minimal === 'minimal' ? { minimal: 'low' } : {}) };
    return Object.entries(applied).every(([level, wire]) => level === 'off' || ['low', 'medium', 'high', 'xhigh', 'max'].includes(wire)) ? applied : null;
  }
  if (protocol !== 'openai-completions') return null;
  const format = compat.thinkingFormat;
  if (['openrouter', 'string-thinking'].includes(format)) {
    return { ...map, ...(Object.hasOwn(map, 'off') ? { off: map.off ?? 'none' } : {}) };
  }
  if (format === 'ant-ling') return null; // Undefined mappings are not sent by this transport.
  const knownStockDeepSeek = stock && format === 'deepseek' && ['deepseek', 'opencode', 'opencode-go'].includes(provider);
  const sendsEffort = compat.supportsReasoningEffort === true || (compat.supportsReasoningEffort === undefined && knownStockDeepSeek);
  if (!sendsEffort || !['openai', 'deepseek', 'zai', 'qwen', 'together', 'baseten'].includes(format)) return null;
  if (map.off != null && ['deepseek', 'zai', 'qwen', 'together'].includes(format)) return null;
  return map;
}

function mergeEditableMaps(inherited, effective) {
  if (!inherited && !effective) return null;
  const out = {};
  for (const key of ORDER) {
    if (Object.hasOwn(effective ?? {}, key)) out[key] = effective[key];
    else if (Object.hasOwn(inherited ?? {}, key)) out[key] = inherited[key];
  }
  return out;
}

function sameLevels(a, b) {
  return a?.length === b?.length && a.every((level, index) => level === b[index]);
}

function piRow({ id, base, model, profile, route, sharedProtocol, diagnostic, info, writable }) {
  const provider = route.provider;
  const name = label(info?.name ?? model?.name ?? base?.name, id);
  const ownProtocol = PROTOCOLS.has(base?.api) ? base.api : undefined;
  const requested = profile?.api === undefined ? ownProtocol ?? sharedProtocol : profile.api;
  const protocol = PROTOCOLS.has(requested) ? requested : null;
  const compat = { ...(ownProtocol === protocol ? base?.compat : undefined), ...profile?.compat, ...model?.compat };
  const stock = !!base && profile?.baseURL === undefined && profile?.api === undefined
    && (route.baseURLEnv === undefined || (Array.isArray(route.baseURLEnv) && route.baseURLEnv.length === 0));
  const inherited = catalogReasoning(base);
  const configured = own(model, 'reasoningEfforts');
  const local = configured !== undefined ? configuredReasoning(configured) : inherited;
  const verifiedProtocol = protocol !== null && (configured !== undefined || stock);
  const effectiveLevels = info?.levels ?? null;
  const agrees = !info || !local || sameLevels(info.levels, local.levels);
  const verified = !diagnostic && verifiedProtocol && agrees && (configured === undefined || local !== null);
  const inheritedSource = obj(base?.thinkingLevelMap) ? inherited : null;
  const originalMap = editableMap(inheritedSource, ownProtocol, base?.compat ?? {}, !!base, provider);
  const inheritedMap = verified && stock ? editableMap(inheritedSource, protocol, compat, stock, provider) : null;
  const effectiveMap = verified ? editableMap(configured !== undefined ? local : inheritedSource, protocol, compat, stock, provider) : null;
  const map = mergeEditableMaps(inheritedMap, effectiveMap);
  // For other stock transports, report logical levels only when native exact
  // metadata witnessed them, or when the catalog actually names the levels.
  // An absent map can otherwise advertise five SDK defaults without specifying
  // a model-level capability on a dormant route.
  const levels = map ? Object.keys(map) : verified
    ? (info?.levels ?? (configured !== undefined || base?.thinkingLevelMap ? local?.levels : undefined) ?? []) : [];
  const explicitlyNonReasoning = configured === false || (configured === undefined && base?.reasoning === false);
  return {
    id, name, protocol, levels,
    wireMode: map ? (levels.some(level => map[level] !== level) ? 'mapped' : 'same-name') : null,
    editable: writable && map !== null,
    status: levels.some(level => level !== 'off') ? 'verified' : verified && explicitlyNonReasoning ? 'unsupported' : 'insufficient-metadata',
    inheritedLevels: inherited?.levels ?? null,
    effectiveLevels,
    reasoningLevelMap: map,
    inheritedReasoningLevelMap: originalMap,
    defaultLevel: info?.defaultLevel ?? null,
  };
}

// Only this native path is demonstrably offline: the public/API-key adapter
// follows the remote listing only on the exact official origin (and stock model
// set). The account adapter always follows a network-capable listing. Use the
// declared compatibility range; unknown versions fail closed.
function permitsNativeResolution(route, profile, runtimeVersion) {
  if (!isSupportedDshVersion(runtimeVersion) || route.provider !== 'deepseek-official'
    || route.settingsNs !== 'llm-deepseek-api-key' || route.settingsPath.length !== 0 || typeof profile?.baseURL !== 'string') return false;
  try {
    const target = new URL(profile.baseURL);
    return ['https:', 'http:'].includes(target.protocol) && target.origin !== 'https://api.deepseek.com';
  } catch { return false; }
}

export function createModelReasoningDirectory({ llm, settings, installation, runtimeVersion,
  resolveRoot = resolvePiAiPackageRoot, importModule = url => import(url) }) {
  let loading;
  const installed = () => (loading ??= (async () => {
    const root = resolveRoot(installation);
    if (!root) return null;
    try {
      const module = await importModule(pathToFileURL(join(root, 'dist', 'providers', 'all.js')).href);
      return typeof module.getBuiltinModels === 'function' ? module.getBuiltinModels : null;
    } catch { return null; }
  })());

  return async function read(provider, signal) {
    signal?.throwIfAborted();
    if (typeof provider !== 'string' || !providerId.test(provider)) throw error('invalid-request');
    const directory = boundedArray(await llm.listConfigurableProviders(), MAX_ROUTE_ROWS);
    signal?.throwIfAborted();
    const routes = directory.filter(row => row?.provider === provider);
    if (routes.length !== 1) throw error('unsupported');
    const [route] = routes;
    const pi = route.settingsNs === NS && Array.isArray(route.settingsPath)
      && route.settingsPath.length === 2 && route.settingsPath[0] === 'providers' && route.settingsPath[1] === provider
      && typeof route.declared === 'boolean';
    const native = provider === 'deepseek-official' && route.settingsNs === 'llm-deepseek-api-key'
      && Array.isArray(route.settingsPath) && route.settingsPath.length === 0;
    if (!pi && !native) throw error('unsupported');
    const catalog = pi && route.declared === false ? await installed() : null;
    signal?.throwIfAborted();
    const docs = boundedArray(await settings.describe({ redactSecrets: true }), MAX_ROUTE_ROWS).filter(row => row?.ns === route.settingsNs);
    signal?.throwIfAborted();
    if (docs.length !== 1 || !obj(docs[0].value)) throw error('catalog-unavailable');
    const profile = pi ? own(own(docs[0].value, 'providers'), provider) : docs[0].value;
    if (profile !== undefined && !obj(profile)) throw error('catalog-unavailable');
    if (pi && (!obj(own(docs[0].value, 'providers')) || (route.declared && !profile))) throw error('catalog-unavailable');
    if (profile?.models !== undefined) boundedArray(profile.models, MAX_MODELS);
    const exactModels = profile?.models?.length ? catalogById(profile.models) : null;
    const catalogIds = catalog ? new Set() : null;
    const bases = catalog ? catalogById(catalog(provider), provider, catalogIds) : new Map();
    const baseProtocols = new Set([...bases.values()].map(base => base.api));
    const sharedProtocol = baseProtocols.size === 1 ? baseProtocols.values().next().value : undefined;
    // Route fallback for an ID not in the bundled catalog. If duplicate IDs
    // were discarded, their protocols cannot support a unanimous claim.
    const catalogProtocol = catalogIds?.size === bases.size && PROTOCOLS.has(sharedProtocol) ? sharedProtocol : null;
    const known = exactModels ?? bases;
    const needsNativeWitness = native && permitsNativeResolution(route, profile, runtimeVersion);
    if (native && known.size > MAX_NATIVE_MODELS) throw error('catalog-unavailable');
    if (pi && !catalog && !exactModels && route.declared === false) throw error('catalog-unavailable');
    const rows = [...known.entries()];
    const resolved = new Map();
    if (typeof llm.resolveModelInfo === 'function' && ((pi && profile) || needsNativeWitness)) {
      // Start all permitted native calls in the turn that read the settings
      // witness: the adapter captures its offline connection synchronously.
      // PiAiAdapter.resolveModel() is also metadata-only and reads no credentials.
      const resolve = async id => {
        signal?.throwIfAborted();
        try {
          const metadata = await llm.resolveModelInfo(provider, id, signal);
          const info = nativeReasoning(metadata, provider, id);
          resolved.set(id, { info, failed: info === null });
        } catch (cause) { resolved.set(id, { failed: cause?.code !== 'NO_ADAPTER' }); }
      };
      if (needsNativeWitness) await Promise.allSettled(rows.map(([id]) => resolve(id)));
      else {
        let cursor = 0;
        await Promise.allSettled(Array.from({ length: Math.min(8, rows.length) }, async () => {
          while (cursor < rows.length && !signal?.aborted) await resolve(rows[cursor++][0]);
        }));
      }
      signal?.throwIfAborted();
    }
    const writable = settings.writable !== false;
    return { catalogIds: catalogIds ? [...catalogIds] : null, catalogProtocol, models: rows.map(([id, model]) => {
      const { info, failed } = resolved.get(id) ?? {};
      if (native) return {
        id, name: label(info?.name ?? model.name, id), protocol: null, levels: info?.levels ?? [], wireMode: null, editable: false,
        status: info ? (info.levels.some(level => level !== 'off') ? 'verified' : 'unsupported') : 'insufficient-metadata',
        inheritedLevels: null, effectiveLevels: info?.levels ?? null, reasoningLevelMap: null, inheritedReasoningLevelMap: null,
        defaultLevel: info?.defaultLevel ?? null,
      };
      return piRow({ id, base: bases.get(id), model: exactModels ? model : own(profile?.modelOverrides, id), profile, route, sharedProtocol,
        diagnostic: failed || (!info && !!route.error), info, writable });
    }) };
  };
}
