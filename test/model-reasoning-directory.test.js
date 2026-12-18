import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../index.js';
import { createModelReasoningDirectory } from '../src/model-reasoning-directory.js';

const namespace = 'llm-pi-ai';
const entry = (provider, extra) => ({ provider, settingsNs: namespace, settingsPath: ['providers', provider], declared: false, ...extra });
const base = (provider, id, api, fields = {}) => ({ provider, id, api, name: `Catalog ${id}`, reasoning: true, ...fields });
const protocol = 'openai-responses';
const metadata = (provider, id, levels, defaultEffort) => ({ provider, id, name: `Effective ${id}`, ...(levels === undefined ? {} : { reasoning: { efforts: levels.map(id => ({ id })), defaultEffort } }) });
const fail = code => { throw Object.assign(new Error('private diagnostic'), { code }); };

function fixture({ provider = 'sample', routes = [entry(provider)], profile, docs, builtins = [], resolve, writable = true, runtimeVersion = '0.2.2-rc.5' } = {}) {
  const calls = [];
  const settings = { writable, describe(options) {
    assert.deepEqual(options, { redactSecrets: true });
    return docs ?? [{ ns: namespace, value: { providers: profile === undefined ? {} : { [provider]: profile } } }];
  } };
  const llm = { listConfigurableProviders: () => routes,
    listModels() { assert.fail('advertised catalogs may read credentials or use a native listing'); },
    discoverModels() { assert.fail('must not discover models'); },
    async resolveModelInfo(route, id, signal) { calls.push([route, id]); return resolve ? resolve(route, id, signal) : fail('NO_ADAPTER'); },
  };
  const read = createModelReasoningDirectory({ settings, llm, installation: '/installed/dsh', runtimeVersion,
    resolveRoot(installation) { assert.equal(installation, '/installed/dsh'); return '/installed/adapter/pi-ai'; },
    importModule(url) {
      assert.equal(url, 'file:///installed/adapter/pi-ai/dist/providers/all.js');
      return { getBuiltinModels(route) { assert.equal(route, provider); return builtins; } };
    },
  });
  return { read: (route = provider, signal) => read(route, signal), calls };
}

test('only complete unanimous catalog evidence describes an unlisted ID’s fallback protocol', async () => {
  const codex = 'openai-codex-responses';
  const profile = { models: [{ id: 'outside' }] };
  const builtins = [base('sample', 'builtin', codex), base('other', 'sibling', protocol)];
  const known = await fixture({ builtins, profile }).read();
  assert.deepEqual(known.models.map(m => m.id), ['outside']);
  assert.deepEqual(known.catalogIds, ['builtin']);
  assert.equal(known.catalogProtocol, codex);
  for (const id of ['builtin', 'mixed']) {
    const uncertain = await fixture({ profile, builtins: [...builtins, base('sample', id, protocol)] }).read();
    assert.ok(uncertain.catalogIds.includes(id));
    assert.equal(uncertain.catalogProtocol, null);
  }
  const custom = await fixture({ profile: { ...profile, api: protocol }, routes: [entry('sample', { declared: true })] }).read();
  assert.equal(custom.catalogProtocol, null);
  assert.equal(custom.catalogIds, null);
});

const only = async f => {
  const { models } = await f.read();
  assert.equal(models.length, 1);
  return models[0];
};

test('implicit serves the exact route’s built-ins without calling a live listing or resolver', async () => {
  const builtins = [
    base('sample', 'reasoner', protocol, { thinkingLevelMap: { off: null, minimal: null, low: 'low', high: 'high', xhigh: null, max: 'ultra' } }),
    base('sample', 'plain', protocol, { reasoning: false, thinkingLevelMap: { max: 'max' } }),
    base('other', 'wrong-route', protocol),
    base('sample', 'duplicate', protocol), base('sample', 'duplicate', 'anthropic-messages'),
  ];
  for (const profile of [undefined, { models: [] }]) {
    const f = fixture({ builtins, profile });
    const { models } = await f.read();
    assert.deepEqual(models.map(m => m.id), ['reasoner', 'plain']);
    assert.deepEqual(models[0].levels, ['low', 'medium', 'high', 'max']);
    assert.equal(models[0].wireMode, 'mapped');
    assert.deepEqual(models[0].reasoningLevelMap, { low: 'low', medium: 'medium', high: 'high', max: 'ultra' });
    assert.equal(models[0].effectiveLevels, null);
    assert.equal(models[1].status, 'unsupported');
    assert.equal(models[1].editable, false);
    if (profile === undefined) assert.deepEqual(f.calls, []);
  }
});

test('mixed protocols qualify each exact model and fail closed on unknown wire behavior', async () => {
  const f = fixture({ builtins: [
    base('sample', 'responses', protocol, { thinkingLevelMap: { off: null, low: null } }),
    base('sample', 'completions-disabled', 'openai-completions', { compat: { thinkingFormat: 'zai', supportsReasoningEffort: false } }),
    base('sample', 'completions-enabled', 'openai-completions', { thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: 'high' }, compat: { thinkingFormat: 'zai', supportsReasoningEffort: true } }),
    base('sample', 'anthropic-budget', 'anthropic-messages'),
    base('sample', 'unknown', 'unverified', { thinkingLevelMap: { low: 'low' } }),
  ] });
  const { models } = await f.read();
  assert.equal(models[0].wireMode, 'same-name');
  for (const index of [1, 3, 4]) {
    assert.equal(models[index].wireMode, null);
    assert.equal(models[index].editable, false);
    assert.deepEqual(models[index].levels, []);
    assert.equal(models[index].status, 'insufficient-metadata');
  }
  assert.deepEqual(models[2].levels, ['high']);
  assert.equal(models[2].editable, true);
  assert.equal(models[4].protocol, null);
});

test('explicit shortlist wins, native witness separates current from inherited, and mappings retain deliberate spellings', async () => {
  const f = fixture({ profile: { models: [{ id: 'm', name: 'Custom', reasoningEfforts: { off: null, high: 'boost' } }], apiKeyEnv: 'do-not-copy', headers: { Authentication: 'secret-header' } },
    builtins: [base('sample', 'm', protocol, { thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: null } }), base('sample', 'not-served', 'openai-completions')],
    resolve: (provider, id) => metadata(provider, id, ['off', 'high'], 'high'),
  });
  const model = await only(f);
  assert.deepEqual(f.calls, [['sample', 'm']]);
  assert.equal(model.name, 'Effective m');
  assert.deepEqual(model.effectiveLevels, ['off', 'high']);
  assert.deepEqual(model.inheritedLevels, ['low', 'high']);
  assert.deepEqual(model.levels, ['off', 'low', 'high']);
  assert.deepEqual(model.reasoningLevelMap, { off: 'none', low: 'low', high: 'boost' });
  assert.deepEqual(model.inheritedReasoningLevelMap, { low: 'low', high: 'high' });
  assert.equal(model.defaultLevel, 'high');
  assert.doesNotMatch(JSON.stringify(model), /do-not-copy|secret-header/);
});

test('modelOverrides and disabled state do not erase editable inherited choices', async () => {
  const builtins = [base('sample', 'm', protocol, { thinkingLevelMap: { off: null, minimal: null, low: null, medium: null } })];
  const m = await only(fixture({ profile: { models: [], modelOverrides: { m: { reasoningEfforts: false } } }, builtins,
    resolve: (provider, id) => metadata(provider, id) }));
  assert.equal(m.editable, true);
  assert.deepEqual(m.effectiveLevels, []);
  assert.deepEqual(m.inheritedLevels, ['high']);
  assert.deepEqual(m.levels, ['high']);
  assert.deepEqual(m.reasoningLevelMap, { high: 'high' });
});

test('route repoints cannot borrow stock capability; custom declared choices still need verified transport', async () => {
  const builtins = [base('sample', 'm', protocol, { thinkingLevelMap: { max: 'ultra' } })];
  const redirected = await only(fixture({ profile: { baseURL: 'https://proxy.invalid' }, builtins }));
  assert.equal(redirected.editable, false);
  assert.equal(redirected.inheritedLevels.includes('max'), true);
  const changed = await only(fixture({ profile: { api: 'openai-completions' }, builtins }));
  assert.equal(changed.protocol, 'openai-completions');
  assert.equal(changed.editable, false);
  const explicit = await only(fixture({ profile: { api: 'openai-responses', models: [{ id: 'unknown', reasoningEfforts: { high: 'high' } }] }, routes: [entry('sample', { declared: true })] }));
  assert.equal(explicit.editable, true);
  assert.equal(explicit.inheritedLevels, null);
  assert.deepEqual(explicit.levels, ['high']);
});

test('active runtime mismatches, unexportable mappings, and read-only settings never yield editable rows', async () => {
  const builtins = [base('sample', 'm', protocol, { thinkingLevelMap: { max: 'max' } })];
  for (const options of [
    { profile: {}, resolve: (_provider, id) => metadata('other', id, ['off', 'high']) },
    { profile: {}, resolve: (provider, id) => metadata(provider, id, ['off', 'high']) },
    { profile: {}, resolve: () => fail('INVALID_CONFIG') },
    { profile: { modelOverrides: { m: { reasoningEfforts: { high: 'sk-sensitive-token' } } } } },
    { writable: false },
  ]) {
    const model = await only(fixture({ builtins, ...options }));
    assert.equal(model.editable, false);
    assert.doesNotMatch(JSON.stringify(model), /sk-sensitive|private diagnostic/);
  }
});

test('witnesses and bounds are required; no guessed fallbacks for duplicate routes and settings', async () => {
  const failed = [
    [fixture({ routes: [entry('sample'), entry('sample', { settingsNs: 'other' })] }), 'unsupported'],
    [fixture({ routes: [entry('sample', { settingsPath: ['wrong'] })] }), 'unsupported'],
    [fixture({ docs: [{ ns: namespace, value: { providers: {} } }, { ns: namespace, value: { providers: {} } }] }), 'catalog-unavailable'],
    [fixture({ builtins: new Array(1025) }), 'catalog-unavailable'],
    [fixture({ profile: { models: new Array(1025) } }), 'catalog-unavailable'],
  ];
  for (const [f, code] of failed) await assert.rejects(f.read(), { code });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(fixture().read('sample', controller.signal), { name: 'AbortError' });
});

test('native resolution is allowed only on audited offline route configuration', async () => {
  const provider = 'deepseek-official';
  const settingsNs = 'llm-deepseek-api-key';
  const routes = [{ provider, settingsNs, settingsPath: [] }];
  const resolve = (provider, id) => metadata(provider, id, ['off', 'high', 'max']);
  const docs = baseURL => [{ ns: settingsNs, value: { baseURL, models: [{ id: 'm' }] } }];
  const online = fixture({ provider, routes, docs: docs('https://api.deepseek.com/anthropic'), resolve });
  assert.equal((await only(online)).status, 'insufficient-metadata');
  assert.deepEqual(online.calls, []);
  const offline = fixture({ provider, routes, docs: docs('https://gateway.invalid/anthropic'), resolve });
  const native = await only(offline);
  assert.equal(native.status, 'verified');
  assert.equal(native.editable, false);
  assert.equal(native.wireMode, null);
  assert.deepEqual(native.levels, ['off', 'high', 'max']);
  assert.deepEqual(offline.calls, [[provider, 'm']]);
  const current = fixture({ provider, routes, docs: docs('https://gateway.invalid/anthropic'), resolve, runtimeVersion: '0.3.0-rc.2' });
  assert.equal((await only(current)).status, 'verified');
  assert.deepEqual(current.calls, [[provider, 'm']]);
  const outside = fixture({ provider, routes, docs: docs('https://gateway.invalid/anthropic'), resolve, runtimeVersion: '0.3.1' });
  assert.equal((await only(outside)).status, 'insufficient-metadata');
  assert.deepEqual(outside.calls, []);
});

test('GET registers buffered and shares same-origin checks and safe response headers', async () => {
  const routes = new Map();
  const provider = 'custom';
  let blocked;
  apply({ get() {}, provide() {}, effect(setup) { setup(); }, tools: { register() {} },
    credentials: { resolve() { assert.fail('credential read'); } },
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    llm: {
      listConfigurableProviders: () => [entry(provider, { declared: true })],
      async resolveModelInfo(provider, id) {
        if (blocked) await blocked;
        return metadata(provider, id, ['high']);
      },
    },
    settings: { describe: () => [{ ns: namespace, value: { providers: { [provider]: { api: protocol, models: [{ id: 'm', reasoningEfforts: { high: 'high' } }] } } } }] },
  });
  const path = '/api/provider-quota-model-reasoning';
  const route = routes.get(path);
  assert.deepEqual(route.methods, ['GET']);
  assert.equal(route.requestBody, 'buffered');
  const get = (query, options) => route.fetch(new Request(`http://dsh.internal${path}${query}`, options));
  const headers = { Host: 'quota.test', Origin: 'https://quota.test', 'Sec-Fetch-Site': 'same-origin' };
  const valid = await get('?provider=custom', { headers });
  assert.equal(valid.status, 200);
  assert.equal(valid.headers.get('Cache-Control'), 'no-store');
  assert.equal(valid.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.deepEqual((await valid.json()).models[0].levels, ['high']);
  assert.equal((await get('?provider=custom', { headers: { ...headers, Origin: 'https://other.test' } })).status, 403);
  assert.equal((await get('?provider=custom', { headers: { ...headers, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await get('?provider=custom&provider=custom', { headers })).status, 400);
  assert.equal((await get('?provider=custom&api=openai-responses', { headers })).status, 400);
  assert.equal((await get('?provider=custom', { method: 'POST', headers })).status, 405);
  assert.equal((await get('?provider=unwitnessed', { headers })).status, 409);
  let release;
  blocked = new Promise(resolve => { release = resolve; });
  const controller = new AbortController();
  const cancelled = get('?provider=custom', { headers, signal: controller.signal });
  const outstanding = Array.from({ length: 3 }, () => get('?provider=custom', { headers }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await get('?provider=custom', { headers })).status, 429);
  controller.abort();
  assert.equal((await cancelled).status, 503);
  assert.equal((await get('?provider=custom', { headers })).status, 429);
  release();
  assert.deepEqual((await Promise.all(outstanding)).map(value => value.status), [200, 200, 200]);
  assert.equal((await get('?provider=custom', { headers })).status, 200);
});
