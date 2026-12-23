import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { modelCatalogHost, upsertHostGenerations } from '../scripts/snapshot-dsh-provider-catalog.js';

const noRouteEndpoint = { defaultBaseURL: null, baseURLEnv: [] };
const model = (id, baseUrl) => ({ id, baseUrl });

test('complete fixed HTTPS model endpoints agree by exact host, not URL path', () => {
  assert.deepEqual(modelCatalogHost(noRouteEndpoint, [
    model('second', 'https://Catalog.Example.com/inference/v2'),
    model('first', 'https://catalog.example.com:443/inference/v1'),
  ]), { hostname: 'catalog.example.com', modelIds: ['first', 'second'] });
  assert.equal(modelCatalogHost(noRouteEndpoint, [
    model('one', 'https://a.example.com/v1'), model('two', 'https://b.example.com/v1'),
  ]), undefined, 'related but different hosts do not identify one endpoint');
});

test('route-level defaults or deployment-dependent endpoints suppress the directory fallback', () => {
  const models = [model('catalog-model', 'https://catalog.example.com/v1')];
  assert.equal(modelCatalogHost({ ...noRouteEndpoint, defaultBaseURL: 'https://configured.example.com' }, models), undefined);
  assert.equal(modelCatalogHost({ ...noRouteEndpoint, baseURLEnv: ['REGION'] }, models), undefined);
  assert.equal(modelCatalogHost({ defaultBaseURL: null }, models), undefined);
  assert.equal(modelCatalogHost(noRouteEndpoint, []), undefined);
});

test('one unknown, templated or ambiguous model prevents a partial directory fallback', () => {
  const known = model('known', 'https://catalog.example.com/v1');
  for (const base of [
    undefined, 'https://{region}.example.com/v1', 'https://catalog.example.com/{project}/v1',
    'https://catalog.example.com/%7Bproject%7D/v1', 'http://catalog.example.com/v1',
    'https://user@catalog.example.com/v1', 'https://@catalog.example.com/v1',
    'https://127.0.0.1/v1', 'https://[::1]/v1', 'https://localhost/v1',
    'https://catalog.example.com/a?region=one', 'https://catalog.example.com/a#ref',
  ]) assert.equal(modelCatalogHost(noRouteEndpoint, [known, model('other', base)]), undefined, String(base));
  assert.equal(modelCatalogHost(noRouteEndpoint, [known, model('known', 'https://catalog.example.com/v2')]), undefined);
  assert.equal(modelCatalogHost(noRouteEndpoint, [known, model('', 'https://catalog.example.com/v2')]), undefined);
});

test('shipped generations preserve distinct OpenCode routes and match the fixture baseline', () => {
  const read = relativePath => JSON.parse(readFileSync(new URL(relativePath, import.meta.url), 'utf8'));
  const artifact = read('../src/data/model-catalog-hosts.json');
  const snapshot = read('fixtures/dsh-provider-catalog.json');
  assert.equal(artifact.schemaVersion, 2);
  assert.ok(Array.isArray(artifact.generations) && artifact.generations.length >= 1 && artifact.generations.length <= 32);
  const seen = new Set();
  for (const generation of artifact.generations) {
    assert.equal(generation.schemaVersion, 1);
    const pair = `${generation.dshVersion} / ${generation.piAiVersion}`;
    assert.equal(seen.has(pair), false, pair);
    seen.add(pair);
    for (const id of ['opencode', 'opencode-go']) {
      assert.equal(generation.providers[id].hostname, 'opencode.ai');
      assert.ok(generation.providers[id].modelIds.length);
    }
    assert.notDeepEqual(generation.providers.opencode.modelIds, generation.providers['opencode-go'].modelIds);
    for (const id of ['amazon-bedrock', 'azure', 'cloudflare-ai-gateway', 'cloudflare-workers-ai', 'google-vertex']) {
      assert.equal(Object.hasOwn(generation.providers, id), false);
    }
    for (const [id, row] of Object.entries(generation.providers)) {
      assert.deepEqual(Object.keys(row).sort(), ['hostname', 'modelIds']);
      assert.deepEqual(row.modelIds, [...new Set(row.modelIds)].sort());
    }
  }
  const baseline = artifact.generations.find(row => row.dshVersion === snapshot.dshVersion && row.piAiVersion === snapshot.piAiVersion);
  assert.ok(baseline, 'the fixture baseline needs a shipped grouping generation');
  for (const [id, row] of Object.entries(baseline.providers)) {
    const source = snapshot.providers.find(entry => entry.id === id);
    assert.ok(source);
    assert.equal(source.defaultBaseURL, null);
    assert.deepEqual(source.baseURLEnv, []);
    assert.ok(source.modelBaseURLs.some(value => new URL(value).hostname === row.hostname));
  }
});

test('host generations upsert the running pair in place and convert legacy snapshots', () => {
  const entry = versions => ({ schemaVersion: 1, ...versions, providers: { 'opencode-go': { hostname: 'opencode.ai', modelIds: ['m-one'] } } });
  const rc5 = entry({ dshVersion: '0.2.2-rc.5', piAiVersion: '1.3.0' });
  const rc4 = entry({ dshVersion: '0.3.0-rc.4', piAiVersion: '1.9.0' });
  const rc4updated = { ...rc4, providers: { 'opencode-go': { hostname: 'opencode.ai', modelIds: ['m-two'] } } };
  assert.deepEqual(upsertHostGenerations({ schemaVersion: 2, generations: [rc5, rc4] }, rc4updated), { schemaVersion: 2, generations: [rc5, rc4updated] });
  assert.deepEqual(upsertHostGenerations(rc5, rc4), { schemaVersion: 2, generations: [rc5, rc4] });
  assert.deepEqual(upsertHostGenerations(undefined, rc4), { schemaVersion: 2, generations: [rc4] });
  const full = { schemaVersion: 2, generations: new Array(32).fill(rc5) };
  assert.throws(() => upsertHostGenerations(full, rc4), /generations/);
  assert.deepEqual(upsertHostGenerations(full, { ...rc5, providers: {} }).generations.length, 32);
});
