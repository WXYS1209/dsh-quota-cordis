import { createCatalogInjector } from './pi-ai-catalog.js';
import {
  UPSTREAM_ROUTES, MAX_ROUTE_ENTRIES, createRouteTrust, fetchLatestCatalog,
  sanitizeStoredEntry, selectUpstreamEntries,
} from './pi-ai-catalog-source.js';

export { UPSTREAM_ROUTES };
const CATALOG_TTL_MS = 5 * 60 * 1000;
const sourceErrors = new Set([
  'registry-unavailable', 'registry-untrusted', 'catalog-unavailable', 'integrity-mismatch', 'invalid-archive',
]);
const failure = reason => ({ ok: false, reason, entries: [], injected: [] });
const aborted = () => Object.assign(new Error('aborted'), { code: 'aborted' });

// Cancellation stops this caller, not an anonymous download another route may
// already be awaiting. The source enforces a hard deadline of its own.
async function waitFor(promise, signal) {
  if (!signal) return promise;
  let cancel;
  const stopped = new Promise((_, reject) => {
    cancel = () => reject(aborted());
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
  });
  try { return await Promise.race([promise, stopped]); }
  finally { signal.removeEventListener('abort', cancel); }
}

function sanitizeEntries(entries, trust, ids) {
  const clean = new Map();
  for (const value of Array.isArray(entries) ? entries.slice(0, MAX_ROUTE_ENTRIES) : []) {
    if (ids && !ids.has(value?.id)) continue;
    const entry = sanitizeStoredEntry(value, trust);
    if (entry && !clean.has(entry.id)) clean.set(entry.id, entry);
  }
  return clean;
}

/**
 * Read and expose supplements for one existing built-in route at a time. Does
 * not inspect credentials or route settings. Optional storage is for public
 * supplement metadata only. Restore is offline and revalidates the entries.
 */
export function createUpstreamCatalog({
  installation, fetcher, cache, createInjector = createCatalogInjector, now = Date.now, ttlMs = CATALOG_TTL_MS,
} = {}) {
  const routes = new Map(UPSTREAM_ROUTES.map(route => [route, { added: new Map(), applying: Promise.resolve() }]));
  let cached;
  let inFlight;

  function latest() {
    if (cached && now() < cached.expiresAt) return Promise.resolve(cached.data);
    if (!inFlight) {
      inFlight = fetchLatestCatalog({ fetcher, previous: cached?.data })
        .then(data => { cached = { data, expiresAt: now() + ttlMs }; return data; })
        .finally(() => { inFlight = undefined; });
    }
    return inFlight;
  }

  function load(route, state) {
    state.loading ??= (async () => {
      try {
        const injector = createInjector({ installation, route });
        const catalog = await injector.load();
        if (!catalog?.ok || !catalog.models || typeof catalog.list !== 'function') return undefined;
        const visible = new Set(catalog.list().filter(entry => entry?.provider === route).map(entry => entry.id));
        const original = Object.values(catalog.models).filter(entry => visible.has(entry?.id));
        const trust = createRouteTrust(route, original);
        return trust ? { injector, catalog, trust } : undefined;
      } catch { return undefined; }
    })();
    return state.loading;
  }

  function apply(state, runtime, entries, signal) {
    const pending = state.applying.then(async () => {
      if (signal?.aborted) return failure('aborted');
      try {
        const { injector, catalog } = runtime;
        const missing = entries.filter(entry => !Object.hasOwn(catalog.models, entry.id));
        const injected = [];
        if (missing.length) {
          const result = await injector.inject(missing.map(entry => structuredClone(entry)));
          if (!result?.ok) return failure('catalog-unavailable');
          const ids = new Set(result.injected);
          for (const entry of missing) {
            if (!ids.has(entry.id) || !Object.hasOwn(catalog.models, entry.id)) continue;
            state.added.set(entry.id, { entry, model: catalog.models[entry.id] });
            injected.push(entry.id);
          }
        }
        if (!entries.length) return { ok: true, entries: [], injected };
        const visible = new Set(catalog.list().map(model => model?.id));
        const available = entries.flatMap(({ id }) => {
          const known = state.added.get(id);
          return known && known.model === catalog.models[id] && visible.has(id) ? [structuredClone(known.entry)] : [];
        });
        if (missing.length && !available.length) return failure('catalog-unavailable');
        return { ok: true, entries: available, injected };
      } catch { return failure('catalog-unavailable'); }
    });
    state.applying = pending;
    return pending;
  }

  function persist(route, state, trust, entries, signal) {
    if (!cache || !entries.length || signal?.aborted) return;
    const saving = (state.saving ?? Promise.resolve()).then(async () => {
      if (signal?.aborted) return;
      const union = sanitizeEntries(await cache.read(route), trust);
      let changed = false;
      for (const entry of entries) {
        const previous = union.get(entry.id);
        if (previous ? JSON.stringify(previous) === JSON.stringify(entry) : union.size >= MAX_ROUTE_ENTRIES) continue;
        union.set(entry.id, entry);
        changed = true;
      }
      if (changed && !signal?.aborted) await cache.write(route, [...union.values()]);
    }).catch(() => { /* Durable storage must not fail a working live catalog. */ });
    state.saving = saving;
    return saving;
  }

  async function restore(route, entries, { signal, ids } = {}) {
    const state = routes.get(route);
    if (!state) return failure('unsupported-route');
    if (signal?.aborted) return failure('aborted');
    if (!Array.isArray(entries) || !entries.length || ids?.size === 0) return { ok: true, entries: [], injected: [] };
    const runtime = await load(route, state);
    if (signal?.aborted) return failure('aborted');
    if (!runtime) return failure('catalog-unavailable');
    return apply(state, runtime, [...sanitizeEntries(entries, runtime.trust, ids).values()], signal);
  }

  return {
    async refresh(route, { signal } = {}) {
      const state = routes.get(route);
      if (!state) return failure('unsupported-route');
      if (signal?.aborted) return failure('aborted');
      const runtime = await load(route, state);
      if (signal?.aborted) return failure('aborted');
      if (!runtime) return failure('catalog-unavailable');
      let fetched;
      try { fetched = await waitFor(latest(), signal); }
      catch (cause) {
        return failure(signal?.aborted ? 'aborted' : sourceErrors.has(cause?.code) ? cause.code : 'registry-unavailable');
      }
      const group = fetched.data.get(route);
      if (!group) return failure('upstream-route-unavailable');
      const result = await apply(state, runtime, selectUpstreamEntries(group, runtime.trust), signal);
      if (!result.ok) return result;
      await persist(route, state, runtime.trust, result.entries, signal);
      return { ...result, version: fetched.version };
    },
    restore,
    async restoreCached(route, { signal, ids } = {}) {
      if (!routes.has(route)) return failure('unsupported-route');
      if (signal?.aborted) return failure('aborted');
      const selected = ids instanceof Set ? ids : Array.isArray(ids) ? new Set(ids.slice(0, MAX_ROUTE_ENTRIES)) : undefined;
      if (!cache || selected?.size === 0) return { ok: true, entries: [], injected: [] };
      let entries;
      try { entries = await waitFor(Promise.resolve(cache.read(route)), signal); }
      catch { return failure(signal?.aborted ? 'aborted' : 'cache-unavailable'); }
      return restore(route, entries, { signal, ids: selected });
    },
    injectedIds(route) { return new Set(routes.get(route)?.added.keys()); },
  };
}
