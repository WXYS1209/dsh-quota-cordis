import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGatewaySync, validateGatewaySyncConfig } from '../src/gateway-sync.js';

const ROUTE = 'opencode-go';
const NATIVE_ID = 'deepseek-v4-pro';
const NEW_ID = 'minimax-m4';
const NATIVE = { id: NATIVE_ID, api: 'openai-completions', provider: ROUTE, baseUrl: 'https://opencode.ai/inference/go/v1' };
const ENTRY = {
  id: NEW_ID, name: 'MiniMax M4', api: 'openai-completions', provider: ROUTE, baseUrl: NATIVE.baseUrl,
  reasoning: true, input: ['text', 'image'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, type: 'chat',
  contextWindow: 1000000, maxTokens: 262144,
  thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null },
};
const row = (id = NEW_ID) => ({
  id, type: 'chat', name: 'MiniMax M4', recommended_api: 'chat-completions',
  api: { 'chat-completions': { base_url: 'https://opencode.ai/inference/go/openai/v1' } },
  modalities: { input: ['text', 'image/png'] },
  capabilities: { reasoning: { supported: true, effort: ['low', 'high'] } },
  limit: { context: 1000000, output: 262144 },
});
const listing = { data: [row()] };
const emptyConfig = { auto: false, owned: [], dismissed: [], catalog: [] };
const fixedModels = (...ids) => ids.map(id => ({ id }));

function jsonResponse(body) {
  const chunks = [Buffer.from(JSON.stringify(body))];
  let index = 0;
  return {
    ok: true, redirected: false,
    body: { getReader: () => ({ read: async () => (index < chunks.length ? { done: false, value: chunks[index++] } : { done: true }), cancel: async () => {} }) },
  };
}

const modelError = (code = 'UNKNOWN_MODEL') => Object.assign(new Error('private detail'), { code });
const effectiveModel = model => ({ input: [], compat: { chatTemplateKwargs: {}, chatTemplateArgs: {} }, ...model });

function harness({ onMutate, fetchImpl, onSave, onInject, visible = () => true, resolve, isStockRoute, refreshAdapter, projectModel = model => model, catalog = { [NATIVE_ID]: NATIVE }, providers = { [ROUTE]: { apiKeyEnv: 'OPENCODE_GO_API_KEY', models: fixedModels(NATIVE_ID) } }, config = emptyConfig } = {}) {
  const state = { providers: structuredClone(providers), revision: 7 };
  const calls = { fetches: [], mutates: [], saved: [], injected: [], describes: [], resolves: [] };
  const models = structuredClone(catalog);
  let stored = structuredClone(config);
  const catalogList = () => Object.values(models ?? {}).filter(visible);
  const injector = {
    load: async () => (models === null ? { ok: false, reason: 'not-found' } : { ok: true, models, list: catalogList }),
    inject: async entries => {
      calls.injected.push(...entries);
      if (onInject) await onInject(entries);
      if (models === null) return { ok: false, reason: 'not-found' };
      const native = [];
      const injected = [];
      for (const entry of entries) {
        if (Object.hasOwn(models, entry.id)) { native.push(entry.id); continue; }
        models[entry.id] = entry;
        injected.push(entry.id);
      }
      const resolved = new Set(catalogList().map(model => model.id));
      return { ok: true, native: native.filter(id => resolved.has(id)), injected: injected.filter(id => resolved.has(id)), dropped: injected.filter(id => !resolved.has(id)) };
    },
  };
  const settings = {
    describe: options => {
      calls.describes.push(options);
      return [{ ns: 'llm-pi-ai', revision: state.revision, value: { providers: state.providers } }];
    },
    mutate: async (ns, ops, expected) => {
      calls.mutates.push({ ns, ops, revision: expected });
      if (onMutate) await onMutate({ state, calls, ops, expected });
      if (expected !== state.revision) throw Object.assign(new Error('conflict'), { code: 'SETTINGS_CONFLICT' });
      for (const op of ops) {
        assert.equal(op.op, 'set');
        assert.deepEqual(op.path, ['providers', ROUTE, 'models']);
        state.providers[ROUTE] = { ...state.providers[ROUTE], models: structuredClone(op.value).map(projectModel) };
      }
      state.revision += 1;
    },
  };
  const llm = {
    get listModels() { assert.fail('listing can consult credentials and must not be used for verification'); },
    resolveModelInfo: async (provider, id, signal) => {
      assert.equal(provider, ROUTE);
      calls.resolves.push({ provider, id, signal });
      if (resolve) return resolve({ provider, id, state });
      if (!catalogList().some(model => model.id === id)) throw modelError();
      return { provider, id, name: id };
    },
  };
  const sync = createGatewaySync({
    settings, llm, injector, isStockRoute, refreshAdapter,
    readConfig: () => stored,
    saveConfig: async value => { if (onSave) await onSave(value); stored = value; calls.saved.push(value); },
    fetcher: async (url, options) => { calls.fetches.push({ url, options }); return fetchImpl ? fetchImpl(url, options) : jsonResponse(listing); },
  });
  return { sync, calls, state, stored: () => stored };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('sync uses only the public gateway and appends native as well as newly injected IDs', async () => {
  const custom = { id: 'existing', contextWindow: 123456 };
  const providers = { [ROUTE]: { apiKeyEnv: 'OPENCODE_GO_API_KEY', models: [custom] }, openai: { models: fixedModels('another-model') } };
  const { sync, calls, state, stored } = harness({ providers, fetchImpl: () => jsonResponse({ data: [row(), row(NATIVE_ID)] }) });
  const result = await sync.sync();
  assert.equal(calls.fetches.length, 1);
  const [{ url, options: { signal, ...requestOptions } }] = calls.fetches;
  assert.equal(url, 'https://opencode.ai/inference/go/v1/models');
  assert.ok(signal instanceof AbortSignal);
  assert.deepEqual(requestOptions, { method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store', headers: { Accept: 'application/json' } });
  assert.deepEqual(calls.injected, [ENTRY]);
  const expected = [custom, ...fixedModels(NATIVE_ID, NEW_ID)];
  assert.deepEqual(calls.mutates, [{ ns: 'llm-pi-ai', revision: 7, ops: [{ op: 'set', path: ['providers', ROUTE, 'models'], value: expected }] }]);
  assert.deepEqual(state.providers, { ...providers, [ROUTE]: { ...providers[ROUTE], models: expected } });
  assert.ok(calls.describes.every(options => options.redactSecrets === true));
  assert.equal(result.added, 2);
  assert.equal(result.injected, 1);
  assert.equal(result.stale, false);
  assert.deepEqual(stored().owned, [NATIVE_ID, NEW_ID]);
  assert.deepEqual(stored().dismissed, []);
  assert.deepEqual(stored().catalog, [ENTRY]);
  assert.equal('routes' in stored(), false);
  assert.deepEqual([...sync.injectedIds()], [NEW_ID]);
  assert.deepEqual([...sync.injectedIds('openai')], []);
  assert.deepEqual(sync.status().result, result);
});

test('on-demand prime saves only new restart metadata, not settings, ownership, or sync time', async () => {
  const config = { ...emptyConfig, owned: ['other'], dismissed: ['dismissed'], lastSyncAt: '2026-12-07T00:00:00.000Z' };
  const { sync, calls, state, stored } = harness({ config });
  assert.deepEqual(await sync.prime(), { injected: 1 });
  assert.deepEqual(await sync.prime(), { injected: 0 });
  assert.equal(calls.saved.length, 1);
  assert.deepEqual(stored(), { ...config, catalog: [ENTRY] });
  assert.equal(calls.mutates.length, 0);
  assert.deepEqual(state.providers[ROUTE].models, fixedModels(NATIVE_ID));
  assert.deepEqual(calls.injected, [ENTRY]);
  assert.equal(sync.status().result, null);

  const unavailable = harness({ catalog: null });
  assert.deepEqual(await unavailable.sync.prime(), { injected: 0, error: 'not-found' });
  const offline = harness({ fetchImpl: () => { throw new Error('network'); } });
  assert.deepEqual(await offline.sync.prime(), { injected: 0, error: 'directory-unavailable' });
});

test('a failed prime cache write can be retried without re-injecting or exposing errors', async () => {
  let failed = false;
  const { sync, calls, stored } = harness({ onSave: () => {
    if (failed) return;
    failed = true;
    throw Object.assign(new Error('private data'), { code: 'private-data' });
  } });
  assert.deepEqual(await sync.prime(), { injected: 1, error: 'config-unavailable' });
  assert.deepEqual(await sync.prime(), { injected: 0 });
  assert.deepEqual(calls.injected, [ENTRY]);
  assert.deepEqual(stored().catalog, [ENTRY]);
});

test('offline restore uses only validated metadata and does not label an already-native model injected', async () => {
  const stored = { ...emptyConfig, owned: [NEW_ID], catalog: [ENTRY] };
  const restarted = harness({ config: stored });
  assert.deepEqual(await restarted.sync.restore(), { injected: 1 });
  assert.equal(restarted.calls.fetches.length, 0);
  assert.equal(restarted.calls.mutates.length, 0);
  assert.equal(restarted.calls.saved.length, 0);
  assert.deepEqual([...restarted.sync.injectedIds(ROUTE)], [NEW_ID]);
  await restarted.sync.sync();
  assert.deepEqual(restarted.stored().dismissed, [NEW_ID]);
  const nowNative = harness({ config: stored, catalog: { [NEW_ID]: ENTRY } });
  assert.deepEqual(await nowNative.sync.restore(), { injected: 0 });
  assert.deepEqual([...nowNative.sync.injectedIds()], []);
});

test('failed network/empty/malformed responses cannot prune the route or flatten the cache and ledger', async () => {
  const config = { ...emptyConfig, owned: ['old-model'], dismissed: ['retained'], catalog: [ENTRY] };
  const providers = { [ROUTE]: { models: fixedModels(NATIVE_ID, 'old-model') } };
  for (const [fetchImpl, code] of [
    [() => { throw new Error('offline'); }, 'directory-unavailable'],
    [() => jsonResponse({ data: [] }), 'invalid-directory'],
    [() => jsonResponse({ data: [{ id: 'bad', type: 'image' }] }), 'invalid-directory'],
    [() => jsonResponse({ invalid: [] }), 'invalid-directory'],
  ]) {
    const { sync, calls, state, stored } = harness({ fetchImpl, providers, config });
    await assert.rejects(sync.sync(), { code });
    assert.deepEqual(state.providers, providers);
    assert.deepEqual(stored(), config);
    assert.equal(calls.mutates.length, 0);
    assert.equal(calls.saved.length, 0);
  }
});

test('a last-good directory can be used stale but never prunes an owned ID', async () => {
  let fetchImpl = () => jsonResponse(listing);
  const config = { ...emptyConfig, owned: ['old-model'], dismissed: ['dismissed'] };
  const providers = { [ROUTE]: { models: fixedModels(NATIVE_ID, 'old-model') } };
  const { sync, calls, state, stored } = harness({ config, providers, fetchImpl: () => fetchImpl() });
  // Prime establishes a good directory without planning edits.
  await sync.prime();
  fetchImpl = () => { throw new Error('offline'); };
  const stale = await sync.sync();
  assert.equal(stale.stale, true);
  assert.equal(stale.added, 1);
  assert.equal(stale.removed, 0);
  assert.deepEqual(state.providers[ROUTE].models, fixedModels(NATIVE_ID, 'old-model', NEW_ID));
  assert.ok(stored().owned.includes('old-model'));
  assert.deepEqual(stored().dismissed, ['dismissed']);
  fetchImpl = () => jsonResponse({ data: [] });
  assert.equal((await sync.sync()).stale, true);
  assert.equal(calls.mutates.length, 1);
  fetchImpl = () => jsonResponse(listing);
  assert.equal((await sync.sync()).removed, 1);
  assert.deepEqual(state.providers[ROUTE].models, fixedModels(NATIVE_ID, NEW_ID));
});

test('a missing route, unavailable or empty catalog resolution, and refused edits never persist a new ledger', async () => {
  const config = { ...emptyConfig, owned: ['old-model'], dismissed: ['retained'], catalog: [ENTRY] };
  const scenarios = [
    [{ providers: {} }, 'route-missing', undefined],
    [{ catalog: null }, 'catalog-unavailable', 'not-found'],
    [{ visible: model => model.id !== NEW_ID }, 'catalog-unavailable', 'no-resolved-models'],
    [{ onMutate: () => { throw Object.assign(new Error('private config string'), { detail: 'private detail' }); } }, 'rejected', undefined],
  ];
  for (const [opts, code, reason] of scenarios) {
    const { sync, calls, state, stored } = harness({ config, ...opts });
    const before = structuredClone(state.providers);
    const result = await sync.sync();
    assert.equal(result.error, code);
    assert.equal(result.reason, reason);
    assert.equal(JSON.stringify(result).includes('private'), false);
    assert.deepEqual(state.providers, before);
    assert.equal(calls.saved.length, 0);
    assert.deepEqual(stored(), config);
  }
});

test('implicit and empty models stay implicit, and the last explicit model is not pruned to an implicit catalog', async () => {
  for (const profile of [{ modelOverrides: { [NATIVE_ID]: { contextWindow: 123 } } }, { models: [] }]) {
    const { sync, calls, state, stored } = harness({ providers: { [ROUTE]: profile } });
    assert.equal((await sync.sync()).injected, 1);
    assert.equal(calls.mutates.length, 0);
    assert.deepEqual(state.providers[ROUTE], profile);
    assert.deepEqual(stored().catalog, [ENTRY]);
  }
  const config = { ...emptyConfig, owned: ['old-model'], dismissed: [NEW_ID] };
  const { sync, calls, stored } = harness({ config, providers: { [ROUTE]: { models: fixedModels('old-model') } } });
  assert.equal((await sync.sync()).reason, 'shortlist-empty');
  assert.equal(calls.mutates.length, 0);
  assert.deepEqual(stored(), config);
});

test('implicit sync refreshes the adapter only after durable cache persistence, without a settings edit', async () => {
  let refreshed = 0;
  const { sync, calls, stored } = harness({
    providers: { [ROUTE]: { models: [], headers: {} } },
    resolve: ({ provider, id }) => {
      if (!refreshed) throw modelError();
      return { provider, id };
    },
    refreshAdapter: async ({ signal }) => {
      assert.equal(signal.aborted, false);
      assert.deepEqual(stored().catalog, [ENTRY]);
      refreshed += 1;
      return { ok: true };
    },
  });
  const result = await sync.sync();
  assert.equal(result.implicit, true);
  assert.equal(refreshed, 1);
  assert.deepEqual(calls.mutates, []);
  assert.deepEqual(calls.resolves.map(call => call.id), [NEW_ID, NEW_ID]);
  const explicit = harness({ refreshAdapter: () => { refreshed += 1; } });
  assert.equal((await explicit.sync.sync()).implicit, undefined);
  assert.equal(refreshed, 1);
});

test('an already-saved Go model becomes resolvable without re-saving its shortlist', async () => {
  let refreshed = 0;
  const { sync, calls, state, stored } = harness({
    providers: { [ROUTE]: { models: fixedModels(NATIVE_ID, NEW_ID) } },
    resolve: ({ provider, id }) => {
      if (id === NEW_ID && !refreshed) throw modelError('INVALID_CONFIG');
      return { provider, id };
    },
    refreshAdapter: async () => { refreshed++; return { ok: true }; },
  });
  assert.deepEqual(await sync.reconcileSaved({ modelIds: [NEW_ID, 'draft-only'] }), { ok: true });
  assert.equal(refreshed, 1);
  assert.equal(calls.fetches.length, 1);
  assert.deepEqual(calls.mutates, []);
  assert.deepEqual(state.providers[ROUTE].models, fixedModels(NATIVE_ID, NEW_ID));
  assert.deepEqual(stored().catalog, [ENTRY]);
  assert.deepEqual(await sync.reconcileSaved(), { ok: true });
  assert.equal(refreshed, 1, 'already-visible models do not restart the adapter');
  assert.equal(calls.fetches.length, 1);
});

test('an explicit no-op sync checks already-saved injected models and does not report a refused refresh as success', async () => {
  let refreshed = 0;
  const { sync, calls } = harness({
    providers: { [ROUTE]: { models: fixedModels(NEW_ID) } },
    resolve: () => { throw modelError('INVALID_CONFIG'); },
    refreshAdapter: () => { refreshed++; return { ok: false, reason: 'native-pi-ai-unavailable' }; },
  });
  const result = await sync.sync();
  assert.equal(refreshed, 1);
  assert.equal(result.verified, false);
  assert.deepEqual(calls.mutates, []);
});

test('an unchanged route performs no settings write and dismissal survives an empty cache', async () => {
  const unchanged = harness({ providers: { [ROUTE]: { models: fixedModels(NEW_ID) } }, config: { ...emptyConfig, owned: [NEW_ID] } });
  assert.equal((await unchanged.sync.sync()).added, 0);
  assert.equal(unchanged.calls.mutates.length, 0);
  const removed = harness({ config: { ...emptyConfig, owned: [NEW_ID] } });
  assert.equal((await removed.sync.sync()).added, 0);
  assert.deepEqual(removed.stored().dismissed, [NEW_ID]);
  assert.equal(removed.calls.mutates.length, 0);
});

test('custom and missing profiles stop before directory fetch, prime, or offline restore', async () => {
  for (const [profile, reason] of [
    [undefined, 'route-missing'],
    [{ api: 'openai-completions' }, 'route-customized'],
    [{ baseURL: NATIVE.baseUrl }, 'route-customized'],
    [{ headers: { Authorization: 'private header' } }, 'route-customized'],
    [{ headers: [] }, 'route-customized'],
  ]) {
    const { sync, calls } = harness({
      providers: profile ? { [ROUTE]: profile } : {},
      config: { ...emptyConfig, catalog: [ENTRY] },
      isStockRoute: () => true, // Overrides only restrict; they cannot bypass the built-in guard.
    });
    const result = await sync.sync();
    assert.equal(result.reason ?? result.error, reason);
    assert.equal(JSON.stringify(result).includes('private'), false);
    assert.deepEqual(await sync.prime(), { injected: 0, error: reason });
    assert.deepEqual(await sync.restore(), { injected: 0, error: reason });
    for (const key of ['fetches', 'injected', 'saved', 'mutates']) assert.deepEqual(calls[key], []);
  }
});

test('an async stock callback receives the descriptor profile and cannot approve a replaced revision', async () => {
  const entered = deferred();
  const released = deferred();
  const inspected = [];
  const { sync, calls, state } = harness({ isStockRoute: async profile => {
    inspected.push(profile);
    entered.resolve();
    await released.promise;
    return true;
  } });
  const pending = sync.sync();
  await entered.promise;
  assert.equal(inspected[0], state.providers[ROUTE]);
  state.providers[ROUTE] = { ...state.providers[ROUTE], baseURL: 'https://private.example' };
  state.revision += 1;
  released.resolve();
  assert.equal((await pending).reason, 'route-customized');
  for (const key of ['fetches', 'injected', 'saved', 'mutates']) assert.deepEqual(calls[key], []);
});

test('prime and sync recheck stock eligibility after the directory read', async () => {
  for (const key of ['prime', 'sync']) {
    const { sync, calls, state } = harness({ fetchImpl: () => {
      state.revision += 1;
      state.providers[ROUTE].headers = { 'X-Custom': 'private' };
      return jsonResponse(listing);
    } });
    const result = await sync[key]();
    assert.equal(result.reason ?? result.error, 'route-customized');
    for (const call of ['injected', 'saved', 'mutates']) assert.deepEqual(calls[call], []);
  }
});

test('the stock callback can deny a route before network activity; timer uses the same guard', async t => {
  let tick;
  t.mock.method(globalThis, 'setInterval', callback => { tick = callback; return { unref() {} }; });
  t.mock.method(globalThis, 'clearInterval', () => {});
  const { sync, calls } = harness({ config: { ...emptyConfig, auto: true }, isStockRoute: async () => false });
  sync.startAuto();
  tick();
  await new Promise(setImmediate);
  assert.equal(sync.status().result?.reason, 'route-customized');
  for (const key of ['fetches', 'injected', 'saved', 'mutates']) assert.deepEqual(calls[key], []);
  sync.dispose();
});

test('a settings conflict is re-planned once against the fresh revision', async () => {
  const { sync, calls, state } = harness({
    onMutate: ({ state: current, expected }) => {
      if (expected !== 7) return;
      current.revision = 8;
      current.providers[ROUTE].models = fixedModels(NATIVE_ID, 'kimi-k3');
    },
  });
  assert.equal((await sync.sync()).added, 1);
  assert.deepEqual(calls.mutates.map(call => call.revision), [7, 8]);
  assert.deepEqual(state.providers[ROUTE].models, fixedModels(NATIVE_ID, 'kimi-k3', NEW_ID));
});

test('a settings conflict becoming a custom route stops before dispatching another edit', async () => {
  const { sync, calls, stored } = harness({ onMutate: ({ state }) => {
    state.providers[ROUTE].baseURL = 'https://private.example';
    state.revision += 1;
  } });
  const result = await sync.sync();
  assert.equal(result.reason, 'route-customized');
  assert.equal(calls.mutates.length, 1);
  assert.deepEqual(calls.resolves, []);
  assert.deepEqual(stored(), { ...emptyConfig, catalog: [ENTRY] });
});

test('changing the profile during the durable catalog write stops before dispatching an edit', async () => {
  const { sync, calls, state, stored } = harness({ onSave: () => {
    state.providers[ROUTE].api = 'openai-completions';
    state.revision += 1;
  } });
  assert.equal((await sync.sync()).reason, 'route-customized');
  assert.deepEqual(calls.mutates, []);
  assert.deepEqual(calls.resolves, []);
  assert.deepEqual(stored(), { ...emptyConfig, catalog: [ENTRY] });
});

test('a definitive exact catalog miss rolls back without dismissing a retryable model', async () => {
  let missing = true;
  const { sync, calls, state, stored } = harness({ resolve: ({ id, provider }) => {
    if (missing) throw modelError();
    return { id, provider, name: id };
  } });
  const result = await sync.sync();
  assert.deepEqual(result.ineffective, [NEW_ID]);
  assert.equal(result.rolledBack, true);
  assert.equal(calls.mutates.length, 2);
  assert.deepEqual(state.providers[ROUTE].models, fixedModels(NATIVE_ID));
  assert.deepEqual(stored().owned, []);
  assert.deepEqual(stored().dismissed, []);
  missing = false;
  assert.equal((await sync.sync()).added, 1);
  assert.deepEqual(stored().owned, [NEW_ID]);
});

test('verification preserves temporary failures and rejects mismatched exact results without rollback', async () => {
  for (const resolve of [
    () => { throw modelError('NO_ADAPTER'); },
    () => { throw modelError('MISSING_CREDENTIAL'); },
    () => { throw new Error('private detail'); },
    ({ id }) => ({ id, provider: 'different-route' }),
    ({ provider }) => ({ id: 'different-model', provider }),
  ]) {
    const { sync, state, stored, calls } = harness({ resolve });
    const result = await sync.sync();
    assert.equal(result.verified, false);
    assert.equal(result.ineffective, undefined);
    assert.equal(JSON.stringify(result).includes('private'), false);
    assert.deepEqual(state.providers[ROUTE].models, fixedModels(NATIVE_ID, NEW_ID));
    assert.deepEqual(stored().owned, [NEW_ID]);
    assert.deepEqual(stored().dismissed, []);
    assert.deepEqual(calls.resolves.map(({ provider, id }) => ({ provider, id })), [{ provider: ROUTE, id: NEW_ID }]);
    assert.equal(calls.mutates.length, 1);
  }
});

test('rollback refuses any other revision or a differing full row even when IDs match', async () => {
  for (const edit of [
    state => { state.revision += 1; },
    state => { state.providers[ROUTE].models[1].contextWindow = 345678; },
    state => { state.providers[ROUTE].displayName = 'Customized during resolution'; },
    state => { state.providers[ROUTE].models.push({ id: 'added-by-user' }); state.revision += 1; },
  ]) {
    const { sync, calls, state, stored } = harness({ resolve: ({ state }) => { edit(state); throw modelError(); } });
    const result = await sync.sync();
    assert.equal(result.rolledBack, false);
    assert.deepEqual(result.ineffective, [NEW_ID]);
    assert.equal(calls.mutates.length, 1);
    const expected = { revision: 8, providers: { [ROUTE]: { apiKeyEnv: 'OPENCODE_GO_API_KEY', models: fixedModels(NATIVE_ID, NEW_ID) } } };
    edit(expected);
    assert.deepEqual(state, expected);
    assert.deepEqual(stored().owned, []);
    assert.deepEqual(stored().dismissed, []);
  }
});

test('rollback also uses compare-and-swap if a user edits at dispatch', async () => {
  const { sync, state, calls, stored } = harness({
    resolve: () => { throw modelError(); },
    onMutate: ({ state, expected }) => {
      if (expected !== 8) return;
      state.providers[ROUTE].models[1].name = 'Keep this setting';
      state.revision += 1;
    },
  });
  assert.equal((await sync.sync()).rolledBack, false);
  assert.deepEqual(calls.mutates.map(call => call.revision), [7, 8]);
  assert.deepEqual(state.providers[ROUTE].models, [{ id: NATIVE_ID }, { id: NEW_ID, name: 'Keep this setting' }]);
  assert.deepEqual(stored().dismissed, []);
});

test('rollback matches installed effective schema defaults while preserving complete surviving rows', async () => {
  const existing = effectiveModel({ id: NATIVE_ID, name: 'Custom name', contextWindow: 12345 });
  const { sync, calls, state } = harness({ providers: { [ROUTE]: { models: [existing] } }, projectModel: effectiveModel, resolve: () => { throw modelError(); } });
  assert.equal((await sync.sync()).rolledBack, true);
  assert.deepEqual(calls.mutates.map(call => call.ops[0].value), [[existing, { id: NEW_ID }], [existing]]);
  assert.deepEqual(state.providers[ROUTE].models, [existing]);
});

test('a sole ineffective replacement restores the previous shortlist without opening the full catalog', async () => {
  const providers = { [ROUTE]: { models: fixedModels('old-model') } };
  const config = { ...emptyConfig, owned: ['old-model'] };
  const { sync, calls, state, stored } = harness({ config, providers, resolve: () => { throw modelError(); } });
  const result = await sync.sync();
  assert.deepEqual(result.ineffective, [NEW_ID]);
  assert.equal(result.rolledBack, true);
  assert.equal(result.removed, 0);
  assert.deepEqual(calls.mutates.map(call => call.ops[0].value), [fixedModels(NEW_ID), fixedModels('old-model')]);
  assert.deepEqual(state.providers, providers);
  assert.deepEqual(stored().owned, ['old-model']);
  assert.deepEqual(stored().dismissed, []);
});

test('catalog metadata must be durably saved before any shortlist edit', async () => {
  let fail = true;
  const { sync, calls, stored } = harness({
    onSave: () => { if (fail) throw new Error('private detail'); },
    onMutate: () => assert.deepEqual(stored().catalog, [ENTRY]),
  });
  const rejected = await sync.sync();
  assert.equal(rejected.error, 'config-unavailable');
  assert.equal(rejected.ledgerSaved, false);
  assert.equal(calls.mutates.length, 0);
  assert.equal(calls.resolves.length, 0);
  assert.deepEqual(stored(), emptyConfig);
  fail = false;
  assert.equal((await sync.sync()).added, 1);
  assert.deepEqual(calls.injected, [ENTRY]);
  assert.deepEqual(stored().owned, [NEW_ID]);
});

test('the cache bound cannot silently truncate metadata needed by a shortlist edit', async () => {
  const catalog = Array.from({ length: 2000 }, (_, index) => ({ ...ENTRY, id: `cached-${index}` }));
  const { sync, calls, stored } = harness({ config: { ...emptyConfig, catalog } });
  assert.equal((await sync.sync()).error, 'config-unavailable');
  assert.equal(stored().catalog.length, 2000);
  assert.equal(calls.mutates.length, 0);
  assert.equal(calls.saved.length, 0);
});

test('a failed sync ledger save is retried without losing ownership of the committed model', async () => {
  let failed = false;
  const { sync, calls, stored } = harness({ onSave: value => {
    if (!failed && value.owned.length) { failed = true; throw new Error('offline'); }
  } });
  assert.equal((await sync.sync()).ledgerSaved, false);
  assert.deepEqual(stored().catalog, [ENTRY]);
  assert.deepEqual(stored().owned, []);
  assert.equal((await sync.sync()).ledgerSaved, true);
  assert.equal(calls.mutates.length, 1);
  assert.deepEqual(stored().owned, [NEW_ID]);
});

test('request cancellation never falls back to stale data or persists metadata', async () => {
  const entered = deferred();
  let fetchImpl = () => jsonResponse(listing);
  const { sync, calls } = harness({ fetchImpl: () => fetchImpl() });
  await sync.prime();
  fetchImpl = () => { entered.resolve(); return new Promise(() => {}); };
  const request = new AbortController();
  const priming = sync.prime({ signal: request.signal });
  await entered.promise;
  await assert.rejects(sync.sync(), { code: 'busy' });
  request.abort(new Error('private reason'));
  assert.deepEqual(await priming, { injected: 0, error: 'cancelled' });
  assert.equal(calls.saved.length, 1);
  assert.equal(calls.mutates.length, 0);
});

test('dispose aborts a stalled sync before it can write', async () => {
  const reading = deferred();
  let cancelled = false;
  const { sync, calls } = harness({ fetchImpl: () => ({ ok: true, redirected: false, body: { getReader: () => ({
    read() { reading.resolve(); return new Promise(() => {}); }, cancel() { cancelled = true; },
  }) } }) });
  const pending = sync.sync();
  await reading.promise;
  assert.ok(sync.status().busy);
  sync.dispose();
  await assert.rejects(pending, { code: 'cancelled' });
  assert.ok(cancelled);
  assert.equal(calls.fetches[0].options.signal.aborted, true);
  assert.deepEqual(calls.mutates, []);
  assert.deepEqual(calls.saved, []);
  await assert.rejects(sync.sync(), { code: 'unavailable' });
});

test('auto is opt-in and serialized with simultaneous cache updates', async () => {
  const saving = deferred();
  const finishSave = deferred();
  const { sync, stored } = harness({ onSave: async value => { if (value.auto && !value.catalog.length) { saving.resolve(); await finishSave.promise; } } });
  assert.equal(sync.status().auto, false);
  const enabling = sync.setAuto(true);
  await saving.promise;
  const priming = sync.prime();
  finishSave.resolve();
  await Promise.all([enabling, priming]);
  assert.equal(stored().auto, true);
  assert.deepEqual(stored().catalog, [ENTRY]);
  assert.equal((await sync.setAuto(false)).auto, false);
  await assert.rejects(sync.setAuto('yes'), { code: 'invalid-request' });
});

test('the flat cache is canonical and imports only validated Go metadata from the in-flight shape', () => {
  assert.deepEqual(validateGatewaySyncConfig(undefined), emptyConfig);
  assert.deepEqual(validateGatewaySyncConfig({ auto: 'yes', owned: ['a', 'a', 2, ''], dismissed: ['b', null], lastSyncAt: 'x'.repeat(80) }), { ...emptyConfig, owned: ['a'], dismissed: ['b'] });
  assert.deepEqual(validateGatewaySyncConfig({ auto: true, routes: { [ROUTE]: { owned: ['old-model'], dismissed: ['manual-removal'], catalog: [] } }, lastSyncAt: '2026-12-07T00:00:00.000Z' }), {
    ...emptyConfig, auto: true, owned: ['old-model'], dismissed: ['manual-removal'], lastSyncAt: '2026-12-07T00:00:00.000Z',
  });
  const hostile = validateGatewaySyncConfig({ routes: { openai: { owned: ['not-go'], catalog: [ENTRY] }, [ROUTE]: { catalog: [
    { ...ENTRY, baseUrl: 'https://evil.example/v1' },
    { ...ENTRY, id: 'bad-cost', cost: { input: 5, output: 0, cacheRead: 0, cacheWrite: 0 } },
    { ...ENTRY, id: 'bad-levels', thinkingLevelMap: { low: 'high' } },
    { ...ENTRY, id: 'bad-api', api: 'made-up' },
    { ...ENTRY, id: 'bad-route', provider: 'openai' },
    { ...ENTRY, id: 'bad-input', input: ['image'] },
    'nope', { ...ENTRY, headers: { secret: 'ignored' } }, ENTRY,
  ] } } });
  assert.deepEqual(hostile, { ...emptyConfig, catalog: [ENTRY] });
});
