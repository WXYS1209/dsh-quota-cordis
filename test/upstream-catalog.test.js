import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { CATALOG_DATA_PREFIX, REGISTRY_LATEST_URL, fetchLatestCatalog, readTarEntries } from '../src/pi-ai-catalog-source.js';
import { UPSTREAM_ROUTES, createUpstreamCatalog } from '../src/upstream-catalog.js';
import { UPSTREAM_CATALOG_DOMAIN_SPEC, createUpstreamCatalogCache } from '../src/upstream-catalog-storage.js';

const version = '1.8.0';
const tarUrl = `https://registry.npmjs.org/@earendil-works/pi-ai/-/pi-ai-${version}.tgz`;
const wire = {
  openai: ['openai-responses', 'https://api.openai.com/v1'],
  'openai-codex': ['openai-codex-responses', 'https://chatgpt.com/backend-api'],
  'zai-coding-cn': ['openai-completions', 'https://open.bigmodel.cn/api/coding/paas/v4'],
};
const price = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
const tiers = [{ inputTokensAbove: 272000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }];
const resize = { maxWidth: 2000, maxHeight: 2000, maxBytes: 4718592, jpegQuality: 80 };
const limits = { images: { resize } };
const model = (route, id, overrides = {}) => ({
  id, name: id, type: 'chat', provider: route, api: wire[route][0], baseUrl: wire[route][1],
  reasoning: true, input: ['text', 'image'], contextWindow: 500000, maxTokens: 128000,
  cost: price, inputLimits: limits,
  compat: route === 'zai-coding-cn' ? { supportsReasoningEffort: true, thinkingFormat: 'zai', zaiToolStream: true } : { supportsToolSearch: true },
  ...overrides,
});
const fileName = route => `${CATALOG_DATA_PREFIX}${route}.json`;
const jsonFile = (route, entries, other = {}) => ({
  name: fileName(route), data: JSON.stringify({ ...other, [wire[route][0]]: Object.fromEntries(entries.map(value => [`chat:${value.id}`, value])) }),
});

function tar(entries, end = Buffer.alloc(1024)) {
  const chunks = [];
  for (const { name, data, type = '0', size } of entries) {
    const bytes = Buffer.from(data);
    const header = Buffer.alloc(512);
    header.write(name);
    header.write(size ?? bytes.length.toString(8).padStart(11, '0'), 124);
    header.fill(32, 148, 156);
    header.write(type, 156);
    header.write('ustar\0', 257);
    header.write('00', 263);
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    chunks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return Buffer.concat([...chunks, end]);
}

function registry(files, { metadata: change = value => value, tamper = false } = {}) {
  const archive = gzipSync(tar(files));
  const metadata = change({ name: '@earendil-works/pi-ai', version, dist: {
    tarball: tarUrl, integrity: `sha512-${createHash('sha512').update(archive).digest('base64')}`,
  } });
  const calls = [];
  return {
    calls, async fetcher(url, options) {
      calls.push(url);
      assert.equal(options.method, 'GET');
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
      assert.deepEqual(Object.keys(options.headers), ['Accept']);
      assert.ok(options.signal instanceof AbortSignal);
      switch (url) {
        case REGISTRY_LATEST_URL: return Response.json(metadata);
        case tarUrl: return new Response(tamper ? Buffer.concat([archive, Buffer.from('tampered')]) : archive);
        default: assert.fail('unexpected URL');
      }
    },
  };
}

function runtime({ unavailable, native = {}, modifyLocal = (route, entry) => entry } = {}) {
  const opened = [];
  const injections = [];
  const catalogs = Object.fromEntries(UPSTREAM_ROUTES.map(route => [route, {
    existing: modifyLocal(route, model(route, 'existing')),
    ...native[route],
  }]));
  return {
    catalogs, opened, injections,
    createInjector({ route }) {
      opened.push(route);
      const models = catalogs[route];
      return {
        async load() { return unavailable === route ? { ok: false, reason: 'secret internal error' } : { ok: true, models, list: () => Object.values(models) }; },
        async inject(entries) {
          const injected = [];
          for (const entry of entries) {
            assert.equal(entry.provider, route);
            assert.equal(Object.hasOwn(models, entry.id), false);
            models[entry.id] = entry;
            injected.push(entry.id);
          }
          injections.push([route, injected]);
          return { ok: true, native: [], dropped: [], injected };
        },
      };
    },
  };
}

test('reads only fixed catalog data; refuses duplicate names, aliases and malformed tar', async () => {
  const chosen = jsonFile('openai-codex', [model('openai-codex', 'gpt-6.2-sol')]);
  const js = { name: 'package/dist/index.js', data: 'throw new Error("must never run");' };
  const wrongRoute = { name: fileName('opencode-go'), data: '{}' };
  const traversal = { name: `package/dist/providers/data/../data/openai.json`, data: '{}' };
  assert.deepEqual([...readTarEntries(tar([chosen, js, wrongRoute, traversal])).keys()], [chosen.name]);
  const oversized = { name: fileName('openai'), data: Buffer.alloc(1024 ** 2 + 1) };
  assert.deepEqual([...readTarEntries(tar([oversized, chosen])).keys()], [chosen.name]);
  const corrupted = tar([chosen]);
  corrupted[0] = 0x2e;
  for (const archive of [corrupted, tar([chosen], Buffer.alloc(512)), tar([chosen, chosen]), tar([{ ...chosen, type: '2' }]), tar([{ ...chosen, type: 'x' }]), tar([{ ...chosen, size: '00123junk00' }])]) {
    assert.throws(() => readTarEntries(archive), { code: 'invalid-archive' });
  }
  const { fetcher, calls } = registry([js, wrongRoute, traversal, chosen]);
  const parsed = await fetchLatestCatalog({ fetcher });
  assert.equal(parsed.version, version);
  assert.deepEqual([...parsed.data.keys()], ['openai-codex']);
  assert.deepEqual(calls, [REGISTRY_LATEST_URL, tarUrl]);
});

test('refuses displaced registry/tar URLs, oversized bodies and integrity mismatches', async () => {
  const files = [jsonFile('openai', [])];
  for (const metadata of [
    data => ({ ...data, name: 'unrelated' }),
    data => ({ ...data, version: '1.8.0/../../v' }),
    data => ({ ...data, dist: { ...data.dist, tarball: `${tarUrl}?other=1` } }),
    data => ({ ...data, dist: { ...data.dist, integrity: `sha256-${'a'.repeat(43)}=` } }),
  ]) {
    const { fetcher, calls } = registry(files, { metadata });
    await assert.rejects(fetchLatestCatalog({ fetcher }), { code: 'registry-untrusted' });
    assert.deepEqual(calls, [REGISTRY_LATEST_URL]);
  }
  const { fetcher } = registry(files, { tamper: true });
  await assert.rejects(fetchLatestCatalog({ fetcher }), { code: 'integrity-mismatch' });
  await assert.rejects(fetchLatestCatalog({ fetcher: async () => new Response(Buffer.alloc(256 * 1024 + 1)) }), { code: 'registry-unavailable' });
  await assert.rejects(fetchLatestCatalog({ fetcher: async () => ({ ok: true, redirected: true }) }), { code: 'registry-unavailable' });
  await assert.rejects(fetchLatestCatalog({ fetcher: async () => { throw new Error('raw internal detail'); } }), { message: 'registry-unavailable' });
});

test('exposes supplemental candidates only for the requested route without replacing native models', async () => {
  const api = model('openai', 'gpt-6.2-sol', { cost: { ...price, tiers } });
  const codex = model('openai-codex', 'gpt-6.2-sol', { cost: { ...price, tiers }, contextWindow: 750000 });
  const cn = model('zai-coding-cn', 'glm-5.4', { cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 } });
  const files = [
    jsonFile('openai', [api]),
    jsonFile('openai-codex', [codex, model('openai-codex', 'existing', { name: 'remote replacement' }), model('openai-codex', 'api-copy', { api: api.api, baseUrl: api.baseUrl }), { ...api, id: 'wrong-provider' }]),
    jsonFile('zai-coding-cn', [cn, model('zai-coding-cn', 'international', { baseUrl: 'https://api.z.ai/api/coding/paas/v4' })]),
  ];
  const { calls, fetcher } = registry(files);
  const r = runtime();
  let time = 0;
  const service = createUpstreamCatalog({ ...r, fetcher, now: () => time, ttlMs: 10 });
  const initial = await service.refresh('openai-codex');
  assert.equal(initial.ok, true);
  assert.deepEqual(initial.entries, [codex]);
  assert.deepEqual(initial.injected, ['gpt-6.2-sol']);
  assert.deepEqual(r.opened, ['openai-codex']);
  assert.deepEqual(Object.keys(r.catalogs.openai), ['existing']);
  assert.equal(r.catalogs['openai-codex'].existing.name, 'existing');
  initial.entries[0].cost.input = 0; // callers cannot edit the live catalog
  assert.equal(r.catalogs['openai-codex']['gpt-6.2-sol'].cost.input, 2);

  const [openai, glm, repeated] = await Promise.all([
    service.refresh('openai'), service.refresh('zai-coding-cn'), service.refresh('openai-codex'),
  ]);
  assert.deepEqual(openai.entries, [api]);
  assert.deepEqual(glm.entries, [cn]);
  assert.deepEqual(repeated.entries, [codex]);
  assert.deepEqual(repeated.injected, []);
  assert.deepEqual([...service.injectedIds('openai-codex')], ['gpt-6.2-sol']);
  assert.deepEqual([...service.injectedIds('zai-coding-cn')], ['glm-5.4']);
  assert.deepEqual(calls, [REGISTRY_LATEST_URL, tarUrl]);
  time = 11;
  await service.refresh('openai');
  assert.deepEqual(calls, [REGISTRY_LATEST_URL, tarUrl, REGISTRY_LATEST_URL]);
});

test('validates restored entries against original local wire and supported pricing and model fields', async () => {
  const route = 'openai-codex';
  const r = runtime();
  const service = createUpstreamCatalog({ ...r, fetcher: async () => assert.fail('restore must not fetch') });
  const valid = model(route, 'gpt-6.2-sol', {
    name: 'Untrusted\u202e text', headers: { authorization: 'untrusted' },
    cost: { ...price, tiers: [{ ...tiers[0], arbitrary: 41 }], arbitrary: 22 },
    thinkingLevelMap: { off: 'none', minimal: 'low', low: 'new-effort', max: 'max', arbitrary: 'custom' },
    compat: { supportsToolSearch: true, supportsDeveloperRole: true, supportsAdditionalTools: 'yes', someEndpoint: 'https://example.com' },
    inputLimits: { ...limits, unknown: {}, images: { resize: { ...resize, anotherLimit: { path: 'x' } } } },
  });
  const wrong = [
    model('openai', 'different-route'),
    model(route, 'not-https', { baseUrl: 'http://chatgpt.com/backend-api' }),
    model(route, 'new-endpoint', { baseUrl: 'https://chatgpt.com/backend-api/anything' }),
    model(route, 'userinfo', { baseUrl: 'https://chatgpt.com@other.invalid/backend-api' }),
    model(route, 'new-protocol', { api: 'openai-responses' }),
    model(route, 'constructor'),
    model(route, 'image-only', { input: ['image'] }),
    model(route, 'classifier', { type: 'classifier' }),
    model(route, 'fake-free', { cost: { input: 1, output: 4 } }),
    model(route, 'fake-tier', { cost: { ...price, tiers: [{ ...tiers[0], output: 'guess' }] } }),
    model(route, 'existing'),
  ];
  const restored = await service.restore(route, [...wrong, valid, valid]);
  assert.equal(restored.ok, true);
  assert.deepEqual(restored.injected, ['gpt-6.2-sol']);
  assert.deepEqual(restored.entries, [model(route, 'gpt-6.2-sol', {
    thinkingLevelMap: { off: 'none', minimal: 'low', max: 'max' }, cost: { ...price, tiers },
  })]);
  r.catalogs[route].externallyChanged = model(route, 'externallyChanged', { baseUrl: 'https://other.invalid/v1' });
  const second = await service.restore(route, [model(route, 'retry-endpoint', { baseUrl: 'https://other.invalid/v1' }), model(route, 'gpt-extra', {
    inputLimits: { images: { resize: { ...resize, maxWidth: 4096 } } },
  })]);
  assert.deepEqual(second.injected, ['gpt-extra']);
  assert.equal(second.entries[0].inputLimits, undefined);
  assert.deepEqual([...service.injectedIds('openai')], []);
});

test('missing/unsupported routes fail closed; a shared download survives one caller aborting', async () => {
  const r = runtime({ unavailable: 'openai' });
  const { calls, fetcher } = registry([jsonFile('openai-codex', [model('openai-codex', 'gpt-6.2-sol')])]);
  let markStarted, unblock;
  const started = new Promise(resolve => { markStarted = resolve; });
  const release = new Promise(resolve => { unblock = resolve; });
  const service = createUpstreamCatalog({ ...r, fetcher: async (url, options) => {
    if (url === REGISTRY_LATEST_URL) { markStarted(); await release; }
    return fetcher(url, options);
  } });
  assert.equal((await service.refresh('openai')).reason, 'catalog-unavailable');
  assert.equal((await service.refresh('zai')).reason, 'unsupported-route');
  assert.equal((await service.restore('opencode-go', [])).reason, 'unsupported-route');
  assert.deepEqual(calls, []);

  const controller = new AbortController();
  const canceled = service.refresh('openai-codex', { signal: controller.signal });
  await started;
  const other = service.refresh('zai-coding-cn');
  const survivor = service.refresh('openai-codex');
  controller.abort();
  assert.equal((await canceled).reason, 'aborted');
  assert.deepEqual(r.injections, []);
  unblock();
  assert.equal((await other).reason, 'upstream-route-unavailable');
  assert.deepEqual((await survivor).injected, ['gpt-6.2-sol']);
  assert.deepEqual(calls, [REGISTRY_LATEST_URL, tarUrl]);

  const mismatched = runtime({ modifyLocal: (route, entry) => ({ ...entry, baseUrl: 'https://proxy.example/v1' }) });
  const noWire = createUpstreamCatalog({ ...mismatched, fetcher });
  assert.equal((await noWire.refresh('openai-codex')).reason, 'catalog-unavailable');
  assert.equal((await noWire.restore('openai-codex', [model('openai-codex', 'gpt-6.2-sol')])).reason, 'catalog-unavailable');
  assert.deepEqual(calls, [REGISTRY_LATEST_URL, tarUrl]);
});

function storage(initial = [], { failRead = false } = {}) {
  const records = new Map(initial);
  const calls = { opened: 0, closed: 0, reads: [], writes: [] };
  return { records, calls, context: { get(key) {
    assert.equal(key, 'storageDomain');
    return { async open(spec) {
      calls.opened++;
      assert.equal(spec, UPSTREAM_CATALOG_DOMAIN_SPEC);
      return { table(name) {
        assert.equal(name, 'cache');
        return {
          get(route) { calls.reads.push(route); if (failRead) throw Error('private database error'); return records.get(route); },
          async put(route, value) { calls.writes.push(route); records.set(route, spec.tables.cache.valueSchema.parse(value)); },
        };
      }, async close() { calls.closed++; } };
    } };
  } } };
}

test('persists a validated successful union then restores selected configured models offline', async () => {
  const route = 'openai-codex';
  const sibling = 'zai-coding-cn';
  const previous = model(route, 'previous');
  const remote = model(route, 'gpt-6.2-sol', { cost: { ...price, tiers } });
  const f = storage([
    [route, { route, entries: [previous, model(route, 'spoofed', { baseUrl: 'https://other.invalid/' })] }],
    [sibling, { route: sibling, entries: [model(sibling, 'glm-5.4')] }],
  ]);
  const first = createUpstreamCatalogCache(f.context);
  const { fetcher, calls } = registry([jsonFile(route, [remote])]);
  const service = createUpstreamCatalog({ ...runtime(), fetcher, cache: first });
  assert.equal(f.calls.opened, 0);
  assert.deepEqual((await service.refresh(route)).injected, [remote.id]);
  assert.deepEqual(f.records.get(route).entries, [previous, remote]);
  assert.deepEqual(f.calls.reads, [route]);
  assert.deepEqual(f.calls.writes, [route]);
  assert.equal((await service.refresh(route)).ok, true);
  assert.deepEqual(f.calls.writes, [route], 'no duplicate writes to unchanged cache');
  assert.deepEqual(calls, [REGISTRY_LATEST_URL, tarUrl]);
  await Promise.all([first.close(), first.close()]);
  assert.equal(f.calls.closed, 1);

  const second = createUpstreamCatalogCache(f.context);
  const rt = runtime();
  let offlineFetches = 0;
  const restarted = createUpstreamCatalog({ ...rt, cache: second, fetcher: () => { offlineFetches++; throw Error('offline'); } });
  const chosen = await restarted.restoreCached(route, { ids: new Set([previous.id]) });
  assert.deepEqual(chosen.entries, [previous]);
  assert.deepEqual(chosen.injected, [previous.id]);
  assert.deepEqual(rt.opened, [route]);
  assert.equal(offlineFetches, 0);
  assert.deepEqual(f.calls.reads, [route, route, route]);
  assert.deepEqual(f.calls.writes, [route]);
  assert.equal(f.records.get(sibling).entries[0].id, 'glm-5.4');
  const failed = await restarted.refresh(route);
  assert.equal(failed.reason, 'registry-unavailable');
  assert.deepEqual(f.calls.writes, [route], 'failed refresh never erases the durable row');
  await second.close();
});

test('storage is optional and rejects wrong keys and overlong records before using them', async () => {
  const route = 'zai-coding-cn';
  const row = { route, entries: [model(route, 'glm-5.4')] };
  const schema = UPSTREAM_CATALOG_DOMAIN_SPEC.tables.cache.valueSchema;
  assert.throws(() => schema.parse({ route: 'zai', entries: [] }), { code: 'cache-unavailable' });
  assert.throws(() => schema.parse({ route: 'openai', entries: row.entries }), { code: 'cache-unavailable' });
  assert.throws(() => schema.parse({ route, entries: Array(201).fill(row.entries[0]) }), { code: 'cache-unavailable' });
  assert.throws(() => schema.parse({ route, entries: [{ ...row.entries[0], name: 'x'.repeat(4097) }] }), { code: 'cache-unavailable' });

  const registryMock = registry([jsonFile(route, row.entries)]);
  for (const f of [storage([], { failRead: true }), storage([['openai', row]]), { context: { get: () => undefined } }]) {
    const cache = createUpstreamCatalogCache(f.context);
    const service = createUpstreamCatalog({ ...runtime(), fetcher: registryMock.fetcher, cache });
    if (f.records?.has('openai')) assert.equal((await service.restoreCached('openai')).reason, 'cache-unavailable');
    else assert.deepEqual((await service.restoreCached(route)).entries, []);
    assert.deepEqual((await service.refresh(route)).injected, ['glm-5.4']);
    if (f.calls) assert.deepEqual(f.calls.writes, []);
    await cache.close();
  }
});
