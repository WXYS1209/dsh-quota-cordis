import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCatalogInjector } from '../src/pi-ai-catalog.js';

function modules({ models = {}, list } = {}) {
  return {
    'models.generated.js': { MODELS: { 'opencode-go': models } },
    'all.js': { getBuiltinModels: list ?? (() => Object.values(models)) },
  };
}

test('the injector resolves the adapter-local pi-ai instead of a different hoisted copy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pq-catalog-'));
  try {
    const cli = join(root, 'node_modules', '@deepseek-ai', 'dsh');
    const adapter = join(root, 'node_modules', '@deepseek-ai', 'dsh-llm-pi-ai');
    const pkg = join(adapter, 'node_modules', '@earendil-works', 'pi-ai');
    const hoisted = join(root, 'node_modules', '@earendil-works', 'pi-ai');
    await mkdir(cli, { recursive: true });
    await mkdir(hoisted, { recursive: true });
    await mkdir(join(pkg, 'dist', 'providers'), { recursive: true });
    await writeFile(join(cli, 'package.json'), '{"name":"@deepseek-ai/dsh"}');
    await writeFile(join(adapter, 'package.json'), '{"name":"@deepseek-ai/dsh-llm-pi-ai"}');
    await writeFile(join(hoisted, 'package.json'), '{"name":"@earendil-works/pi-ai","version":"9.0.0"}');
    await writeFile(join(pkg, 'package.json'), '{"name":"@earendil-works/pi-ai","version":"1.3.0"}');
    await writeFile(join(pkg, 'dist', 'models.generated.js'), '');
    await writeFile(join(pkg, 'dist', 'providers', 'all.js'), '');
    const loaded = modules({ models: { 'deepseek-v4-pro': { id: 'deepseek-v4-pro', api: 'openai-completions' } } });
    const canonical = await realpath(pkg);
    const injector = createCatalogInjector({
      installation: cli,
      route: 'opencode-go',
      importModule: async url => {
        assert.ok(decodeURI(url).startsWith(`file://${canonical}/dist/`));
        return loaded[url.slice(url.lastIndexOf('/') + 1)];
      },
    });
    const catalog = await injector.load();
    assert.equal(catalog.ok, true);
    const result = await injector.inject([{ id: 'minimax-m4', api: 'openai-completions' }]);
    assert.deepEqual(result, { ok: true, native: [], injected: ['minimax-m4'], dropped: [] });
    assert.deepEqual(Object.keys(loaded['models.generated.js'].MODELS['opencode-go']), ['deepseek-v4-pro', 'minimax-m4']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('an entry the catalog already has is never overwritten', async () => {
  const existing = { id: 'minimax-m3', api: 'anthropic-messages', name: 'shipped' };
  const loaded = modules({ models: { 'minimax-m3': existing } });
  const injector = createCatalogInjector({ installation: '/nowhere', route: 'opencode-go', resolveRoot: () => '/nowhere/pi-ai', exists: () => true, importModule: async url => loaded[url.slice(url.lastIndexOf('/') + 1)] });
  const result = await injector.inject([{ id: 'minimax-m3', api: 'openai-completions', name: 'ours' }]);
  assert.deepEqual(result, { ok: true, native: ['minimax-m3'], injected: [], dropped: [] });
  assert.deepEqual(loaded['models.generated.js'].MODELS['opencode-go']['minimax-m3'], existing);
});

test('an entry pi-ai cannot see afterwards is reported as dropped, not trusted', async () => {
  const loaded = modules({ models: {}, list: () => [] });
  const injector = createCatalogInjector({ installation: '/nowhere', route: 'opencode-go', resolveRoot: () => '/nowhere/pi-ai', exists: () => true, importModule: async url => loaded[url.slice(url.lastIndexOf('/') + 1)] });
  const result = await injector.inject([{ id: 'minimax-m4' }]);
  assert.deepEqual(result, { ok: true, native: [], injected: [], dropped: ['minimax-m4'] });
});

test('a missing package, a failed import and a changed module shape all change nothing', async () => {
  const missing = createCatalogInjector({ installation: '/nowhere', route: 'opencode-go', resolveRoot: () => '/nowhere/pi-ai', exists: () => false, importModule: async () => ({}) });
  assert.deepEqual(await missing.load(), { ok: false, reason: 'not-found' });
  assert.deepEqual(await missing.inject([{ id: 'x' }]), { ok: false, reason: 'not-found', native: [], injected: [], dropped: [] });

  const failed = createCatalogInjector({ installation: '/nowhere', route: 'opencode-go', resolveRoot: () => '/nowhere/pi-ai', exists: () => true, importModule: async () => { throw new Error('boom'); } });
  assert.deepEqual(await failed.load(), { ok: false, reason: 'import-failed' });

  const shaped = createCatalogInjector({ installation: '/nowhere', route: 'opencode-go', resolveRoot: () => '/nowhere/pi-ai', exists: () => true, importModule: async url => (url.endsWith('all.js') ? { getBuiltinModels: () => [] } : { MODELS: { 'opencode-go': [] } }) });
  assert.deepEqual(await shaped.load(), { ok: false, reason: 'unexpected-shape' });
});
