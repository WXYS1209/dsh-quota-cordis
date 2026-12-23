import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { apply } from '../index.js';
import { createModelCatalogGrouping, loadModelCatalogGrouping, resolveModelCatalogVersions, selectCatalogHostSnapshot } from '../src/model-catalog-grouping.js';
import { readProviderRouteHosts, resolveProviderBaseURL } from '../src/route-hosts.js';

const versions = { dshVersion: '0.2.2-rc.5', piAiVersion: '1.3.0' };
const row = { hostname: 'catalog.example.com', modelIds: ['chat-one', 'chat-two'] };
const snapshot = { schemaVersion: 1, ...versions, providers: { 'stock-gateway': row } };
const entry = { declared: false, settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'stock-gateway'], provider: 'stock-gateway' };
const grouping = createModelCatalogGrouping(snapshot, versions);

test('binds catalog grouping to exact certified DSH and pi-ai versions', () => {
  assert.equal(grouping(entry), row.hostname);
  for (const observed of [null, {}, { ...versions, dshVersion: '0.2.2-rc.4' }, { ...versions, piAiVersion: '1.3.1' }]) {
    assert.equal(createModelCatalogGrouping(snapshot, observed)(entry), null);
  }
  for (const invalid of [{ ...row, hostname: 'https://example.com/api' }, { ...row, modelIds: [] }, { ...row, modelIds: ['same', 'same'] }]) {
    assert.equal(createModelCatalogGrouping({ ...snapshot, providers: { 'stock-gateway': invalid } }, versions)(entry), null);
  }
  assert.equal(resolveModelCatalogVersions('relative/install'), null);
  assert.equal(resolveModelCatalogVersions(new URL('.', import.meta.url).pathname), null);
});

test('the shipped hosts file selects the exact installed generation', () => {
  const rc5 = { schemaVersion: 1, dshVersion: '0.2.2-rc.5', piAiVersion: '1.3.0', providers: { 'stock-gateway': row } };
  const rc4 = { schemaVersion: 1, dshVersion: '0.3.0-rc.4', piAiVersion: '1.9.0', providers: { 'stock-gateway': row } };
  const document = { schemaVersion: 2, generations: [rc5, rc4] };
  assert.equal(selectCatalogHostSnapshot(document, { dshVersion: '0.3.0-rc.4', piAiVersion: '1.9.0' }), rc4);
  assert.equal(selectCatalogHostSnapshot(document, { dshVersion: '0.2.2-rc.5', piAiVersion: '1.3.0' }), rc5);
  assert.equal(selectCatalogHostSnapshot(document, { dshVersion: '0.3.0', piAiVersion: '1.9.0' }), null);
  assert.equal(selectCatalogHostSnapshot(rc5, { dshVersion: '0.2.2-rc.5', piAiVersion: '1.3.0' }), rc5);
  assert.equal(selectCatalogHostSnapshot(rc5, { dshVersion: '0.3.0-rc.4', piAiVersion: '1.9.0' }), null);
  for (const invalid of [null, {}, { schemaVersion: 2, generations: [] }, { schemaVersion: 2, generations: new Array(33).fill(rc5) }, { schemaVersion: 3, generations: [rc5] }]) {
    assert.equal(selectCatalogHostSnapshot(invalid, { dshVersion: '0.2.2-rc.5', piAiVersion: '1.3.0' }), null);
  }
});

const shippedGenerations = async () => {
  const document = JSON.parse(await readFile(new URL('../src/data/model-catalog-hosts.json', import.meta.url), 'utf8'));
  return document.schemaVersion === 2 ? document.generations : [document];
};

test('requires the stock exact route and a compatible modeled profile', () => {
  for (const invalid of [{ ...entry, declared: true }, { ...entry, declared: undefined }, { ...entry, settingsNs: 'other' }, { ...entry, settingsPath: ['wrong', 'stock-gateway'] },
    { ...entry, defaultBaseURL: 'https://other.example.com' }, { ...entry, baseURLEnv: ['ENDPOINT'] }, { ...entry, error: 'invalid' }]) assert.equal(grouping(invalid), null);
  for (const compatible of [undefined, {}, { apiKeyEnv: 'BOUND_KEY', headers: {}, models: [{ id: 'chat-two', name: 'Name' }] }, { modelOverrides: { 'chat-one': { name: 'Name' } } }]) {
    assert.equal(grouping(entry, compatible), row.hostname);
  }
  for (const invalid of [null, [], { baseURL: null }, { baseURL: '' }, { api: 'openai-responses' }, { headers: { Host: 'relay.example.com' } },
    { models: [{ id: 'custom' }] }, { models: [{ id: 'chat-one', baseUrl: 'https://relay.example.com' }] }, { models: [{ id: 'chat-one', api: 'other' }] },
    { models: [{ id: 'chat-one' }, { id: 'chat-one' }] }, { models: [{ id: 'chat-one' }], modelOverrides: { 'chat-one': {} } },
    { modelOverrides: { custom: {} } }, { modelOverrides: { 'chat-one': { id: 'chat-two' } } }, { modelOverrides: { 'chat-one': { baseURL: 'https://relay.example.com' } } }]) assert.equal(grouping(entry, invalid), null);
});

const fixture = (directory, document, credentials) => ({
  llm: { listConfigurableProviders: async () => directory, discoverModels: () => assert.fail('no discovery'), listModels: () => assert.fail('no models query') },
  settings: { describe: async options => {
    assert.deepEqual(options, { redactSecrets: true });
    return [{ ns: 'llm-pi-ai', value: document }];
  } },
  credentials: credentials ?? { resolve: () => assert.fail('no credential lookup') },
  catalogGrouping: grouping,
});

test('projects grouping separately from the request endpoint', async () => {
  const { routes: [value] } = await readProviderRouteHosts(fixture([entry], { providers: {} }));
  assert.deepEqual(value, { settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'stock-gateway'], provider: 'stock-gateway', hostname: null,
    groupingHostname: row.hostname, groupingSource: 'model-catalog' });
  assert.equal(await resolveProviderBaseURL(entry, undefined, {}), undefined);
});

const checkHost = async (entry, document, hostname, credentials) => {
  const { routes: [value] } = await readProviderRouteHosts(fixture([entry], document, credentials));
  assert.equal(value.hostname, hostname);
  assert.equal(Object.hasOwn(value, 'groupingHostname'), false);
  assert.equal(Object.hasOwn(value, 'groupingSource'), false);
};

test('effective endpoint wins and invalid or ambiguous resolution never falls back', async () => {
  await checkHost(entry, { providers: { 'stock-gateway': { baseURL: 'https://relay.example.com/openai' } } }, 'relay.example.com');
  for (const baseURL of ['', null, 'invalid', 'https://user@relay.example.com']) {
    await checkHost(entry, { providers: { 'stock-gateway': { baseURL } } }, null);
  }
  await checkHost(entry, { providers: null }, null);
  await checkHost(entry, { providers: { 'stock-gateway': { models: [{ id: 'custom' }] } } }, null);
  await checkHost({ ...entry, baseURLEnv: ['ENDPOINT'] }, {}, null, { resolve: async () => { throw Error('unavailable'); } });
  await checkHost({ ...entry, baseURLEnv: ['ENDPOINT'] }, {}, null, { resolve: async () => undefined });
});

test('managed Electron baseline loads both OpenCode routes when versions can be verified', { skip: !process.versions.electron || !process.env.DSH_INSTALL_DIR?.includes('.asar') }, async t => {
  const observed = resolveModelCatalogVersions();
  assert.ok(observed, 'the managed Desktop package layout must resolve both versions');
  if (!(await shippedGenerations()).some(row => row.dshVersion === observed.dshVersion && row.piAiVersion === observed.piAiVersion)) return t.skip('installed catalog has no shipped grouping snapshot');
  const installed = loadModelCatalogGrouping();
  for (const provider of ['opencode', 'opencode-go']) {
    assert.equal(installed({ ...entry, provider, settingsPath: ['providers', provider] }), 'opencode.ai');
  }
  assert.equal(installed({ ...entry, provider: 'amazon-bedrock', settingsPath: ['providers', 'amazon-bedrock'] }), null);
});

test('Desktop plugin apply serves the grouping from profileContext without a shell overlay', { skip: !process.versions.electron || !process.env.DSH_INSTALL_DIR?.includes('.asar') }, async t => {
  const installation = process.env.DSH_INSTALL_DIR;
  const observed = resolveModelCatalogVersions(installation);
  assert.ok(observed);
  if (!(await shippedGenerations()).some(row => row.dshVersion === observed.dshVersion && row.piAiVersion === observed.piAiVersion)) return t.skip('installed catalog has no shipped grouping snapshot');
  const ids = ['opencode', 'opencode-go'];
  const register = new Map();
  const provided = new Map();
  const services = fixture(ids.map(provider => ({ ...entry, provider, settingsPath: ['providers', provider] })), { providers: {} });
  delete process.env.DSH_INSTALL_DIR;
  try {
    assert.equal(resolveModelCatalogVersions(), null);
    apply({ ...services,
      get: name => name === 'profileContext' ? { installAnchor: join(installation, 'package.json') } : undefined,
      effect: setup => setup(), provide: (name, value) => provided.set(name, value),
      connection: { fetch: { register: options => register.set(options.path, options) } }, tools: { register() {} },
    });
    const response = await register.get('/api/provider-quota-route-hosts').fetch(new Request('http://dsh.internal/api/provider-quota-route-hosts'));
    assert.equal(response.status, 200);
    assert.equal(provided.get('providerQuota').version, observed.dshVersion);
    assert.deepEqual((await response.json()).routes.map(({ provider, hostname, groupingHostname, groupingSource }) => [provider, hostname, groupingHostname, groupingSource]),
      ids.map(provider => [provider, null, 'opencode.ai', 'model-catalog']));
  } finally {
    process.env.DSH_INSTALL_DIR = installation;
    await provided.get('providerQuota')?.dispose();
  }
});

test('stock OpenCode Go remains grouped while an added model is unresolved, without adopting overrides', async () => {
  const go = { declared: false, settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'opencode-go'], provider: 'opencode-go' };
  const opencode = createModelCatalogGrouping({ ...snapshot, providers: {
    'opencode-go': { hostname: 'opencode.ai', modelIds: ['deepseek-v4-pro'] },
  } }, versions);
  const profile = { models: [{ id: 'deepseek-v4-pro' }, { id: 'minimax-m4' }] };
  const diagnostic = 'llm-pi-ai: provider "opencode-go" model "minimax-m4" needs an api; the installed catalog does not describe it, so set the route\'s api to the wire protocol its endpoint speaks';
  const row = { ...go, error: diagnostic };
  const result = await readProviderRouteHosts({ ...fixture([row], { providers: { 'opencode-go': profile } }), catalogGrouping: opencode });
  assert.equal(result.routes[0].hostname, null, 'the grouping hint must not become a resolved request endpoint');
  assert.equal(result.routes[0].groupingHostname, 'opencode.ai');
  assert.equal(opencode(go, profile), 'opencode.ai', 'a lost or still-loading cache does not change the provider identity');
  assert.equal(opencode({ ...row, error: diagnostic.replace('minimax-m4', 'other-model') }, profile), null);
  assert.equal(opencode({ ...row, error: 'route rejected' }, profile), null);
  assert.equal(opencode({ ...row, declared: true }, profile), null);
  assert.equal(opencode(row, { ...profile, api: 'openai-completions' }), null);
  assert.equal(opencode(row, { ...profile, baseURL: 'https://relay.example/v1' }), null);
  assert.equal(opencode(row, { ...profile, headers: { Host: 'relay.example' } }), null);
  assert.equal(opencode(row, { models: [{ id: 'minimax-m4', baseUrl: 'https://relay.example/v1' }] }), null);
  assert.equal(opencode(go, { models: [{ id: 'invalid id' }] }), null);
});

test('a model id the live catalog resolves beyond the snapshot keeps the grouping hint', () => {
  const profile = { models: [{ id: 'chat-one' }, { id: 'minimax-m4' }] };
  // The bundled snapshot knows only the shipped models, so an unknown id drops the hint...
  assert.equal(grouping(entry, profile), null);
  // ...until the running catalog is known to resolve it.
  assert.equal(grouping(entry, profile, new Set(['minimax-m4'])), row.hostname);
  // An id that is neither shipped nor injected still drops the hint.
  assert.equal(grouping(entry, profile, new Set(['something-else'])), null);
});
