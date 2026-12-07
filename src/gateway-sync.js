// Host-side OpenCode Go sync. Read only the public gateway directory and edit
// only the existing opencode-go route's explicit models list.

import { isDeepStrictEqual } from 'node:util';
import { parseGatewayDirectory, planRouteModels, buildCatalogEntry, isGatewayEndpoint, GATEWAY_MODELS_URL, ROUTE_ID } from './gateway-catalog.js';

const NAMESPACE = 'llm-pi-ai';
const MAX_BODY = 4 * 1024 * 1024;
const DEADLINE_MS = 15_000;
export const AUTO_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MAX_REPORT_ROWS = 20;
const MAX_CATALOG_ENTRIES = 2000;
const CATALOG_APIS = new Set(['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai']);
const CATALOG_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const CATALOG_FAILURES = new Set(['not-found', 'unexpected-shape', 'import-failed', 'no-resolved-models']);
const DIRECTORY_FAILURES = new Set(['directory-unavailable', 'directory-too-large', 'invalid-directory']);
const validId = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(id);
const obj = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const ids = value => (Array.isArray(value) ? [...new Set(value.filter(validId))] : []);
const failure = code => Object.assign(new Error(code), { code });
const checkCancelled = signal => { if (signal.aborted) throw failure('cancelled'); };
const catalogFailure = code => CATALOG_FAILURES.has(code) ? code : 'unavailable';
const ROUTE_FAILURES = new Set(['route-missing', 'route-customized', 'route-changed']);

function stockProfile(profile) {
  const { api, baseURL, headers } = profile;
  return api === undefined && baseURL === undefined && (headers === undefined || (obj(headers)
    && [Object.prototype, null].includes(Object.getPrototypeOf(headers)) && Reflect.ownKeys(headers).length === 0));
}

// The installed pi-ai schema materializes these empty containers on effective
// model entries. Compare full rows, accepting only that exact projection of
// a newly written `{ id }`, not arbitrary metadata with the same ID.
const projectedModel = ({ id }) => ({ id, input: [], compat: { chatTemplateKwargs: {}, chatTemplateArgs: {} } });

/** One persisted catalog entry, or undefined when it may not be injected. */
function sanitizeCatalogEntry(value) {
  if (!obj(value) || !validId(value.id)) return undefined;
  if (typeof value.name !== 'string' || value.name.length === 0 || (value.name.length > 120 && value.name !== value.id)) return undefined;
  if (!CATALOG_APIS.has(value.api) || value.provider !== ROUTE_ID || value.type !== 'chat' || typeof value.reasoning !== 'boolean') return undefined;
  if (!isGatewayEndpoint(value.baseUrl)) return undefined;
  if (!Array.isArray(value.input) || !value.input.includes('text') || value.input.length > 2 || value.input.some(modality => modality !== 'text' && modality !== 'image')) return undefined;
  if (!obj(value.cost) || value.cost.input !== 0 || value.cost.output !== 0 || value.cost.cacheRead !== 0 || value.cost.cacheWrite !== 0) return undefined;
  const entry = { id: value.id, name: value.name, api: value.api, provider: ROUTE_ID, baseUrl: value.baseUrl, reasoning: value.reasoning, input: [...new Set(value.input)], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, type: 'chat' };
  for (const field of ['contextWindow', 'maxTokens']) {
    const capacity = value[field];
    if (capacity === undefined) continue;
    if (!Number.isSafeInteger(capacity) || capacity <= 0 || capacity > 100_000_000) return undefined;
    entry[field] = capacity;
  }
  if (value.thinkingLevelMap !== undefined) {
    if (!obj(value.thinkingLevelMap)) return undefined;
    const map = {};
    for (const [level, wire] of Object.entries(value.thinkingLevelMap)) {
      if (!CATALOG_LEVELS.has(level) || (wire !== null && wire !== level)) return undefined;
      map[level] = wire;
    }
    entry.thinkingLevelMap = map;
  }
  return entry;
}

/** Validate the single-route format. Recover only Go data from an in-flight multi-route shape. */
export function validateGatewaySyncConfig(value) {
  const source = obj(value) ? value : {};
  const nested = source.routes?.[ROUTE_ID];
  const section = ['owned', 'dismissed', 'catalog'].some(key => Array.isArray(source[key])) || !obj(nested) ? source : nested;
  const catalog = new Map();
  for (const candidate of Array.isArray(section.catalog) ? section.catalog.slice(0, MAX_CATALOG_ENTRIES) : []) {
    const entry = sanitizeCatalogEntry(candidate);
    if (entry && !catalog.has(entry.id)) catalog.set(entry.id, entry);
  }
  const lastSyncAt = typeof source.lastSyncAt === 'string' && source.lastSyncAt.length <= 40 ? source.lastSyncAt : undefined;
  return { auto: source.auto === true, owned: ids(section.owned), dismissed: ids(section.dismissed), catalog: [...catalog.values()], ...lastSyncAt === undefined ? {} : { lastSyncAt } };
}

// Bound fetch and body reads even when a fetch implementation does not settle on abort.
function abortable(start, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(failure('cancelled'));
    if (signal.aborted) { abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => { checkCancelled(signal); return start(); }).then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

async function readDirectory(fetcher, signal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(DEADLINE_MS)]);
  let reader;
  const chunks = [];
  let size = 0;
  try {
    const response = await abortable(() => fetcher(GATEWAY_MODELS_URL, {
      method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store', signal: deadline,
      headers: { Accept: 'application/json' },
    }), deadline);
    if (!obj(response) || response.redirected !== false || response.ok !== true || typeof response.body?.getReader !== 'function') throw failure('directory-unavailable');
    reader = response.body.getReader();
    for (;;) {
      const { done, value } = await abortable(() => reader.read(), deadline);
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) break;
      chunks.push(value);
    }
  } catch {
    checkCancelled(signal);
    throw failure('directory-unavailable');
  } finally {
    try { void Promise.resolve(reader?.cancel()).catch(() => {}); } catch {}
    try { reader?.releaseLock?.(); } catch {}
  }
  checkCancelled(signal);
  if (size > MAX_BODY) throw failure('directory-too-large');
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw failure('invalid-directory'); }
}

export function createGatewaySync({ settings, llm, injector, readConfig, saveConfig, fetcher = globalThis.fetch, isStockRoute, refreshAdapter }) {
  const lifetime = new AbortController();
  const operationSignal = signal => signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
  const config = () => validateGatewaySyncConfig(readConfig());
  const injectedEntries = new Map();
  let lastDirectory = null;
  let last = null;
  let timer = null;
  let busy = false;
  let restoring;
  let pendingLedger;
  let writes = Promise.resolve();

  // A timer flag change and a catalog/ledger update must merge against the latest save.
  function persist(update, signal) {
    const task = writes.then(async () => {
      if (signal) checkCancelled(signal);
      const current = config();
      const patch = update(current);
      if (!patch) return current;
      const next = validateGatewaySyncConfig({ ...current, ...patch });
      await saveConfig(next);
      return next;
    });
    writes = task.catch(() => {});
    return task;
  }

  function cachePatch(current) {
    const catalog = new Map(current.catalog.map(entry => [entry.id, entry]));
    let changed = false;
    for (const [id, entry] of injectedEntries) {
      if (isDeepStrictEqual(catalog.get(id), entry)) continue;
      catalog.set(id, entry);
      changed = true;
    }
    // Validation bounds the saved array, so an overflowing write would not
    // make all injected IDs durable. Refuse settings changes in that case.
    if (catalog.size > MAX_CATALOG_ENTRIES) throw failure('config-unavailable');
    return changed ? { catalog: [...catalog.values()] } : null;
  }

  function routeModels() {
    let matches;
    try { matches = settings.describe({ redactSecrets: true }).filter(row => row?.ns === NAMESPACE); }
    catch { throw failure('namespace-unavailable'); }
    if (matches.length !== 1) throw failure('namespace-unavailable');
    const [{ revision, value }] = matches;
    if (!Number.isSafeInteger(revision) || revision < 0) throw failure('namespace-unavailable');
    const route = value?.providers?.[ROUTE_ID];
    return { revision, route: obj(route) ? route : undefined };
  }

  function assertCurrent(snapshot) {
    const current = routeModels();
    if (current.revision !== snapshot.revision || !isDeepStrictEqual(current.route, snapshot.route)) throw failure('route-changed');
  }

  async function stockRoute(signal) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      checkCancelled(signal);
      const { revision, route } = routeModels();
      if (!route) throw failure('route-missing');
      if (!stockProfile(route)) throw failure('route-customized');
      const snapshot = { revision, route: structuredClone(route) };
      let allowed = true;
      if (isStockRoute !== undefined) {
        try { allowed = await abortable(() => isStockRoute(route), signal) === true; }
        catch { checkCancelled(signal); allowed = false; }
      }
      try { assertCurrent(snapshot); }
      catch (cause) {
        if (cause?.code === 'route-changed' && attempt === 0) continue;
        throw cause;
      }
      if (!allowed) throw failure('route-customized');
      return snapshot;
    }
  }

  async function persistCatalog(snapshot, signal) {
    try {
      await persist(current => { assertCurrent(snapshot); return cachePatch(current); }, signal);
    } catch (cause) {
      checkCancelled(signal);
      if (ROUTE_FAILURES.has(cause?.code) || cause?.code === 'namespace-unavailable') throw cause;
      throw failure('config-unavailable');
    }
  }

  async function injectEntries(entries) {
    if (entries.length === 0) return { ok: true, injected: [], native: [] };
    const result = await injector.inject(entries);
    if (result.ok) {
      const visible = new Set(result.injected);
      for (const entry of entries) if (visible.has(entry.id)) injectedEntries.set(entry.id, entry);
    }
    return result;
  }

  async function resolveCatalog(parsed, signal) {
    try {
      const catalog = await abortable(() => injector.load(), signal);
      if (!catalog.ok) return { ok: false, reason: catalogFailure(catalog.reason) };
      const siblings = new Map();
      for (const entry of Object.values(catalog.models)) {
        if (entry?.provider === ROUTE_ID && isGatewayEndpoint(entry.baseUrl) && !siblings.has(entry.api)) siblings.set(entry.api, entry);
      }
      const additions = [];
      for (const model of parsed.models.values()) {
        if (Object.hasOwn(catalog.models, model.id)) continue;
        const entry = sanitizeCatalogEntry(buildCatalogEntry(model, siblings.get(model.api)));
        if (entry) additions.push(entry);
      }
      const snapshot = await stockRoute(signal);
      checkCancelled(signal);
      assertCurrent(snapshot);
      const result = await injectEntries(additions);
      checkCancelled(signal);
      if (!result.ok) return { ok: false, reason: catalogFailure(result.reason) };
      // Native IDs are not part of an inject(additions) result unless passed in.
      const available = new Set([...(catalog.list().map(model => model?.id)), ...result.native, ...result.injected]);
      return { ok: true, available, injected: result.injected.length };
    } catch (cause) {
      checkCancelled(signal);
      if (ROUTE_FAILURES.has(cause?.code) || cause?.code === 'namespace-unavailable') throw cause;
      return { ok: false, reason: 'unavailable' };
    }
  }

  async function readParsed(signal) {
    try {
      const parsed = parseGatewayDirectory(await readDirectory(fetcher, signal));
      // A structurally valid but empty/all-skipped listing says nothing about delistings.
      if (parsed.models.size === 0) throw failure('invalid-directory');
      lastDirectory = parsed;
      return { parsed, stale: false };
    } catch (cause) {
      checkCancelled(signal);
      if (!lastDirectory || !DIRECTORY_FAILURES.has(cause?.code)) throw cause;
      return { parsed: lastDirectory, stale: true };
    }
  }

  /** Offline startup recovery; join it before a network operation touches the same catalog. */
  function restore() {
    if (lifetime.signal.aborted) return Promise.resolve({ injected: 0 });
    if (restoring) return restoring;
    restoring = (async () => {
      try {
        const entries = config().catalog;
        if (!entries.length) return { injected: 0 };
        const signal = lifetime.signal;
        assertCurrent(await stockRoute(signal));
        const catalog = await abortable(() => injector.load(), signal);
        if (!catalog.ok) return { injected: 0, error: catalogFailure(catalog.reason) };
        const snapshot = await stockRoute(signal);
        checkCancelled(signal);
        assertCurrent(snapshot);
        const result = await injectEntries(entries);
        return result.ok ? { injected: result.injected.length } : { injected: 0, error: catalogFailure(result.reason) };
      } catch (cause) { return { injected: 0, error: ROUTE_FAILURES.has(cause?.code) ? cause.code : 'unavailable' }; }
    })();
    return restoring;
  }

  /** Extend the live catalog before a hand edit; persist only new restart metadata. */
  async function prime({ signal: requestSignal } = {}) {
    if (lifetime.signal.aborted || busy) return { injected: 0 };
    const signal = operationSignal(requestSignal);
    busy = true;
    let injected = 0;
    try {
      checkCancelled(signal);
      assertCurrent(await stockRoute(signal));
      if (restoring) await abortable(() => restoring, signal);
      assertCurrent(await stockRoute(signal));
      const { parsed } = await readParsed(signal);
      const resolved = await resolveCatalog(parsed, signal);
      if (!resolved.ok) return { injected: 0, error: resolved.reason };
      injected = resolved.injected;
      // Retry a cache write after a transient failure, even if nothing was injected this time.
      await persistCatalog(await stockRoute(signal), signal);
      return { injected };
    } catch (cause) {
      const code = cause?.code;
      return { injected, error: DIRECTORY_FAILURES.has(code) || ROUTE_FAILURES.has(code) || ['namespace-unavailable', 'cancelled', 'config-unavailable'].includes(code) ? code : 'unavailable' };
    } finally { busy = false; }
  }

  function finish({ stale, models, added = 0, removed = 0, skipped = [], error, reason, ineffective = [], verified = true, rolledBack = true, ledgerSaved = true, injected = 0, implicit = false }) {
    last = {
      at: new Date().toISOString(), stale, models, added, removed, injected, skipped: skipped.slice(0, MAX_REPORT_ROWS),
      ...error === undefined ? {} : { error },
      ...reason === undefined ? {} : { reason },
      ...ineffective.length ? { ineffective, rolledBack } : {},
      ...verified ? {} : { verified: false },
      ...implicit ? { implicit: true } : {},
      ledgerSaved,
    };
    return last;
  }

  async function verify(ids, signal) {
    const ineffective = [];
    let verified = true;
    for (const id of ids) {
      try {
        const model = await abortable(() => llm.resolveModelInfo(ROUTE_ID, id, signal), signal);
        if (model?.id !== id || model?.provider !== ROUTE_ID) verified = false;
      } catch (cause) {
        // Only an exact, definitive catalog miss is grounds for rollback.
        // Missing credentials, an unavailable adapter or an invalid result
        // don't prove the model is absent.
        if (cause?.code === 'UNKNOWN_MODEL') ineffective.push(id);
        else verified = false;
      }
    }
    return { ineffective, verified };
  }

  async function rollback(before, written, added, ineffective, signal) {
    try {
      const after = await stockRoute(signal);
      const appended = new Set(added);
      const projected = written.map(model => appended.has(model.id) ? projectedModel(model) : model);
      const expected = { ...before.route, models: written };
      if (after.revision !== before.revision + 1 || (!isDeepStrictEqual(after.route, expected)
        && !isDeepStrictEqual(after.route, { ...expected, models: projected }))) return { rolledBack: false };
      const changed = new Set(ineffective);
      const without = written.filter(model => !changed.has(model.id));
      // Never turn a failed replacement into an unrestricted catalog.
      const restoredShortlist = without.length === 0;
      assertCurrent(after);
      await settings.mutate(NAMESPACE, [{ op: 'set', path: ['providers', ROUTE_ID, 'models'], value: restoredShortlist ? before.route.models : without }], after.revision);
      return { rolledBack: true, restoredShortlist };
    } catch { return { rolledBack: false }; }
  }

  // An unchanged shortlist does not invalidate rc.5's memoized adapter. Only
  // rebuild it when a configured model we can actually supply is still missing.
  async function needsRefresh(modelIds, signal) {
    if (typeof llm?.resolveModelInfo !== 'function') return false;
    for (const id of modelIds) {
      try { await abortable(() => llm.resolveModelInfo(ROUTE_ID, id, signal), signal); }
      catch (cause) {
        checkCancelled(signal);
        if (cause?.code === 'UNKNOWN_MODEL' || cause?.code === 'INVALID_CONFIG') return true;
      }
    }
    return false;
  }

  async function refreshKnown(snapshot, modelIds, signal) {
    if (!modelIds.length || !await needsRefresh(modelIds, signal)) return true;
    if (typeof refreshAdapter !== 'function') return false;
    try {
      assertCurrent(snapshot);
      const result = await abortable(() => refreshAdapter({ signal }), signal);
      if (result?.ok !== true) return false;
      return !await needsRefresh(modelIds, signal);
    } catch (cause) {
      checkCancelled(signal);
      if (ROUTE_FAILURES.has(cause?.code)) throw cause;
      return false;
    }
  }

  // Recover exact IDs already in a stock route (e.g. a profile carried over
  // from a build that saved the shortlist but did not persist its metadata).
  // No changes to the shortlist, even on failure.
  async function reconcileSaved({ modelIds, signal: requestSignal } = {}) {
    if (lifetime.signal.aborted || busy) return { ok: false };
    const signal = operationSignal(requestSignal);
    try {
      if (restoring) await abortable(() => restoring, signal);
      let snapshot = await stockRoute(signal);
      const requested = modelIds ? new Set(modelIds) : null;
      const saved = (Array.isArray(snapshot.route.models) ? snapshot.route.models : []).map(model => model?.id)
        .filter(id => validId(id) && (!requested || requested.has(id)));
      if (!saved.length) return { ok: true };
      const catalog = await abortable(() => injector.load(), signal);
      if (!catalog.ok) return { ok: false };
      const installed = new Set(catalog.list().map(model => model?.id));
      const missing = saved.filter(id => !installed.has(id));
      if (missing.length && await needsRefresh(missing, signal)) {
        if (typeof refreshAdapter?.supported === 'function' && !await abortable(() => refreshAdapter.supported(), signal)) return { ok: false };
        const result = await prime({ signal });
        if (result.error) return { ok: false };
      }
      snapshot = await stockRoute(signal);
      const current = new Set((snapshot.route.models ?? []).map(model => model?.id));
      const durable = new Set(config().catalog.map(model => model.id));
      const mapped = saved.filter(id => current.has(id) && durable.has(id) && injectedEntries.has(id));
      return { ok: await refreshKnown(snapshot, mapped, signal) };
    } catch { return { ok: false }; }
  }

  async function sync({ signal: requestSignal } = {}) {
    if (lifetime.signal.aborted) throw failure('unavailable');
    if (busy) throw failure('busy');
    const signal = operationSignal(requestSignal);
    busy = true;
    let report = { stale: false, models: 0 };
    try {
      if (restoring) await abortable(() => restoring, signal);
      assertCurrent(await stockRoute(signal));
      const { parsed, stale } = await readParsed(signal);
      report = { stale, models: parsed.models.size, skipped: parsed.skipped };
      const resolved = await resolveCatalog(parsed, signal);
      if (!resolved.ok || ![...parsed.models.keys()].some(id => resolved.available.has(id))) {
        return finish({ ...report, error: 'catalog-unavailable', reason: resolved.reason ?? 'no-resolved-models' });
      }
      report.injected = resolved.injected;
      let plan, snapshot, beforeWrite, written;
      let catalogReady = false;
      let replanned = false;
      const unconfirmed = new Set(parsed.skipped.map(row => row.id));
      const preserve = id => !parsed.models.has(id) && (stale || unconfirmed.has(id));
      for (;;) {
        snapshot = await stockRoute(signal);
        const { route, revision } = snapshot;
        // Absent and empty lists mean "serve the built-in catalog" in DSH.
        const models = route.models;
        if (models !== undefined && (!Array.isArray(models) || models.some(model => !obj(model) || typeof model.id !== 'string'))) {
          return finish({ ...report, error: 'rejected' });
        }
        const { owned, dismissed } = pendingLedger ?? config();
        plan = models?.length ? planRouteModels({ gateway: parsed.models, available: resolved.available, existingModels: models, owned: owned.filter(id => !preserve(id)), dismissed }) : undefined;
        if (plan?.ops.length && !plan.ops[0].value.length) {
          return finish({ ...report, error: 'rejected', reason: 'shortlist-empty' });
        }
        if (!catalogReady) {
          // A committed shortlist must be resolvable after a restart even if
          // verification, the ledger save, or the process itself fails later.
          await persistCatalog(snapshot, signal);
          catalogReady = true;
          continue; // Recheck the live profile after the asynchronous save.
        }
        if (plan) {
          plan.owned.push(...owned.filter(preserve));
          plan.dismissed.push(...dismissed.filter(preserve));
        }
        checkCancelled(signal);
        if (!plan?.ops.length) break;
        written = structuredClone(plan.ops[0].value);
        try {
          assertCurrent(snapshot);
          await settings.mutate(NAMESPACE, plan.ops, revision);
          beforeWrite = { ...snapshot, owned, dismissed };
          break;
        } catch (cause) {
          checkCancelled(signal);
          if (['SETTINGS_CONFLICT', 'route-changed'].includes(cause?.code) && !replanned) { replanned = true; continue; }
          return finish({ ...report, error: 'rejected' });
        }
      }

      const implicit = !plan;
      const selected = implicit ? null : new Set(snapshot.route.models.map(model => model.id));
      const candidates = !beforeWrite ? [...injectedEntries.keys()].filter(id => resolved.available.has(id)
        && (selected ? selected.has(id) : parsed.models.has(id))) : [];
      const refreshed = await refreshKnown(snapshot, candidates, signal);

      // Once a settings write succeeds, settle it even if its caller stops waiting.
      const verificationSignal = AbortSignal.timeout(DEADLINE_MS);
      const { ineffective, verified } = await verify(plan?.added ?? [], verificationSignal);
      const { rolledBack = true, restoredShortlist } = ineffective.length
        ? await rollback(beforeWrite, written, plan.added, ineffective, verificationSignal) : {};
      if (plan) {
        report.added = plan.added.length - ineffective.length;
        report.removed = restoredShortlist ? 0 : plan.removed;
        report.skipped = [...report.skipped, ...plan.skipped];
      }
      let ledgerSaved = true;
      try {
        if (beforeWrite && plan) {
          const { owned, dismissed } = restoredShortlist ? beforeWrite : plan;
          // An ineffective model wasn't a user's deletion. Keep it retryable
          // and don't claim a row that might have been edited concurrently.
          pendingLedger = { owned: owned.filter(id => !ineffective.includes(id)), dismissed };
        }
        await persist(() => {
          if (!beforeWrite) assertCurrent(snapshot);
          const ledger = beforeWrite || !plan ? pendingLedger : { owned: plan.owned, dismissed: plan.dismissed };
          return { ...ledger, lastSyncAt: new Date().toISOString() };
        }, beforeWrite ? undefined : signal);
        pendingLedger = undefined;
      } catch {
        if (!beforeWrite) checkCancelled(signal);
        ledgerSaved = false;
      }
      return finish({ ...report, ineffective, verified: verified && refreshed, rolledBack, ledgerSaved, implicit });
    } catch (cause) {
      if (cause?.code === 'route-missing') return finish({ ...report, error: 'route-missing' });
      if (ROUTE_FAILURES.has(cause?.code)) return finish({ ...report, error: 'rejected', reason: cause.code });
      if (cause?.code === 'config-unavailable') return finish({ ...report, error: 'config-unavailable', ledgerSaved: false });
      throw cause;
    } finally { busy = false; }
  }

  const schedule = () => {
    if (timer || lifetime.signal.aborted) return;
    timer = setInterval(() => { void sync().catch(() => {}); }, AUTO_INTERVAL_MS);
    timer.unref?.();
  };

  return {
    status() {
      const current = config();
      return { auto: current.auto, busy, lastSyncAt: current.lastSyncAt ?? null, owned: current.owned, dismissed: current.dismissed, catalog: current.catalog.length, result: last };
    },
    sync,
    prime,
    reconcileSaved,
    restore,
    injectedIds: (route = ROUTE_ID) => new Set(route === ROUTE_ID ? injectedEntries.keys() : []),
    async setAuto(auto) {
      if (typeof auto !== 'boolean') throw failure('invalid-request');
      const next = await persist(() => ({ auto }), lifetime.signal);
      if (next.auto) schedule();
      else if (timer) { clearInterval(timer); timer = null; }
      return this.status();
    },
    startAuto() { if (config().auto) schedule(); },
    dispose() {
      lifetime.abort();
      if (timer) { clearInterval(timer); timer = null; }
    },
  };
}
