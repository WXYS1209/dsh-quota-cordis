import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempDisposable, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { apply } from '../index.js';
import { createGatewaySyncStorage } from '../src/gateway-sync-storage.js';

const host = await readFile(new URL('../index.js', import.meta.url), 'utf8');
const syncModule = await readFile(new URL('../src/gateway-sync.js', import.meta.url), 'utf8');
const client = await readFile(new URL('../client.js', import.meta.url), 'utf8');

test('Go sync stays on the host, with no new panel or request header', () => {
  assert.ok(host.includes("name: 'opencode_go_model_sync'"));
  assert.ok(host.includes("enum: ['read', 'sync']"));
  assert.equal(host.includes('provider-quota-gateway-sync'), false);
  assert.equal(host.includes('llm-pi-ai/request-headers'), false);
  assert.equal(host.includes('x-opencode-session'), false);
  assert.equal(client.includes('GatewaySyncCard'), false);
  assert.ok(host.includes('refreshAdapter: refreshPiAi'));
  assert.ok(host.includes('isStockRoute: async profile =>'));
  assert.ok(syncModule.includes("path: ['providers', ROUTE_ID, 'models']"));
  assert.ok(syncModule.includes("credentials: 'omit'"));
  assert.ok(syncModule.includes('llm.resolveModelInfo(ROUTE_ID, id, signal)'));
});

test('maintain a credential-free installed baseline and reject altered-catalog writes', async () => {
  const routes = new Map();
  const profile = {};
  const calls = [];
  apply({
    get(key) { return key === 'profileContext' ? { installAnchor: '/synthetic/dsh-install/package.json' } : undefined; },
    provide() {}, effect(setup) { setup(); }, tools: { register() {} },
    connection: { fetch: { register(options) { routes.set(options.path, options); } } },
    credentials: { resolve() { throw new Error('must not resolve any credential'); } },
    llm: {
      listConfigurableProviders() { return [{ provider: 'opencode-go', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'opencode-go'], declared: false }]; },
      discoverModels(ns, args) { calls.push([ns, args]); return [{ id: 'native-one' }, { id: 'native-two' }]; },
      listModels(provider) { assert.equal(provider, 'opencode-go'); return [{ id: 'native-one' }]; },
    },
    settings: { describe() { return [{ ns: 'llm-pi-ai', value: { providers: { 'opencode-go': profile } } }]; } },
  });
  const route = routes.get('/api/provider-quota-model-catalog');
  const action = routes.get('/api/provider-quota-model-catalog/action');
  // rc.5 bridges by exact path: a streaming GET never reaches the route's handler.
  assert.deepEqual(route.methods, ['GET']);
  assert.equal(route.requestBody, 'buffered');
  assert.deepEqual(action.methods, ['POST']);
  assert.equal(action.requestBody, 'streaming');
  const get = query => route.fetch(new Request(`http://dsh.internal/api/provider-quota-model-catalog${query}`));
  const { csrf } = await (await get('')).json();
  assert.equal(typeof csrf, 'string');
  assert.deepEqual(calls, []);
  assert.deepEqual(await (await get('?provider=opencode-go')).json(), { csrf, retainModelIds: ['native-one', 'native-two'] });
  assert.deepEqual(calls, [['llm-pi-ai', { provider: 'opencode-go' }]]);
  const post = (body, token = csrf) => action.fetch(new Request('http://dsh.internal/api/provider-quota-model-catalog/action', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Quota-Settings-CSRF': token }, body: JSON.stringify(body),
  }));
  const body = { provider: 'opencode-go', modelIds: ['native-one'] };
  assert.equal((await post(body, 'wrong')).status, 403);
  assert.equal((await post({ ...body, apiKey: 'synthetic' })).status, 400);
  assert.deepEqual(await (await post(body)).json(), { resolvedModelIds: ['native-one'] });
  assert.deepEqual(await (await post({ ...body, modelIds: ['native-one', 'native-two'], action: 'verify' })).json(), { visibleModelIds: ['native-one'] });
  assert.equal((await post({ ...body, action: 'unknown' })).status, 400);
  profile.baseURL = 'https://example.invalid/v1';
  assert.equal((await get('?provider=opencode-go')).status, 409);
  assert.equal((await post(body)).status, 409);
});

test('Go state persists without a config edit, and missing storage refuses a new write', async () => {
  const values = new Map();
  let closed = 0;
  const ctx = { get(name) {
    assert.equal(name, 'storageDomain');
    return { open: async spec => ({
      table: () => ({ get: key => values.get(key), put: (key, value) => values.set(key, spec.tables.state.valueSchema.parse(value)) }),
      close: () => { closed++; },
    }) };
  } };
  const original = createGatewaySyncStorage(ctx);
  assert.equal(await original.read(), undefined);
  await original.write({ owned: ['test-model'], auto: true });
  await original.close();
  assert.equal(closed, 1);
  const restarted = createGatewaySyncStorage(ctx);
  assert.deepEqual((await restarted.read()).owned, ['test-model']);
  await restarted.close();
  const disabled = createGatewaySyncStorage({ get() {} });
  await assert.rejects(disabled.write({}), { code: 'config-unavailable' });
});

test('a pre-activation Go cache read does not poison later writes', async () => {
  let ready = false;
  const values = new Map();
  let opens = 0;
  const cache = createGatewaySyncStorage({ get() {
    if (!ready) return undefined;
    return { open: async () => {
      opens++;
      return { table: () => ({ get: key => values.get(key), put: (key, value) => values.set(key, value) }), close() {} };
    } };
  } });
  assert.equal(await cache.read(), undefined);
  ready = true;
  await cache.write({ owned: ['minimax-m4'] });
  assert.deepEqual((await cache.read()).owned, ['minimax-m4']);
  assert.equal(opens, 1);
  await cache.close();
});

// Mocking DomainFacility missed the real JSON backend's unit name validation.
// Use the installed backend, isolated under a disposable temp directory.
test('installed Desktop storage can write and reopen M4 catalog metadata', {
  skip: !process.versions.electron || !process.env.DSH_INSTALL_DIR ? 'requires the installed Electron runtime' : false,
}, async t => {
  const requireFromDsh = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
  const load = name => import(pathToFileURL(requireFromDsh.resolve(name)).href);
  const [{ DomainFacility }, { JsonStorageBackend }] = await Promise.all([
    load('@deepseek-ai/dsh-storage-domain'), load('@deepseek-ai/dsh-storage-json'),
  ]);
  const temporary = await mkdtempDisposable(join(tmpdir(), 'dsh-quota-go-'));
  const backend = new JsonStorageBackend(temporary.path);
  const domain = new DomainFacility({ storage: { backend: { get: () => backend } }, emit() {} }, { backend: 'json' });
  t.after(async () => {
    try { await domain.closeAll(); await backend.close(); }
    finally { await temporary.remove(); }
  });
  const context = { get: key => key === 'storageDomain' ? domain : undefined };
  const catalog = [{
    id: 'minimax-m4', name: 'MiniMax M4', api: 'openai-completions', provider: 'opencode-go',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1', reasoning: true, input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, type: 'chat',
  }];
  const cache = createGatewaySyncStorage(context);
  assert.equal(await cache.read(), undefined);
  await cache.write({ catalog });
  await cache.close();
  const reopened = createGatewaySyncStorage(context);
  assert.deepEqual((await reopened.read()).catalog, catalog);
  await reopened.close();
});
