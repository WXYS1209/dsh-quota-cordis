import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readModelEffortDefaults } from '../src/model-effort-defaults.js';
import { createCatalogInjector } from '../src/pi-ai-catalog.js';
import { isSupportedDshVersion, resolveDshRuntimeVersion } from '../src/version.js';

const route = 'openai-codex';
const runtimeVersion = '0.2.2-rc.5';
const base = { provider: route, api: 'openai-codex-responses', baseUrl: 'https://chatgpt.com/backend-api' };
const fixture = (rows = [{ ...base, id: 'native' }], models = {}) => ({ runtimeVersion, provider: route,
  readStockProfile: provider => { assert.equal(provider, route); return {}; },
  loadCatalog: () => ({ ok: true, list: () => rows, models }),
});
const sol = 'gpt-6.2-sol';
const expected = { id: sol, levels: ['low', 'medium', 'high', 'xhigh', 'max'] };

test('pinned Codex defaults are exact and never supersede installed or injected entries', async () => {
  assert.deepEqual((await readModelEffortDefaults(fixture())).find(row => row.id === sol), expected);
  assert.ok(!(await readModelEffortDefaults(fixture([{ ...base, id: sol, reasoning: false }]))).some(row => row.id === sol));
  assert.ok(!(await readModelEffortDefaults(fixture(undefined, { [sol]: base }))).some(row => row.id === sol));
});

test('Codex defaults require the supported DSH range, stock profile and unanimous official transport', async () => {
  const notCalled = () => assert.fail('must decline before loading catalog');
  for (const unsupported of ['0.2.2-rc.0', '0.3.1']) {
    assert.deepEqual(await readModelEffortDefaults({ provider: route, runtimeVersion: unsupported, readStockProfile: notCalled, loadCatalog: notCalled }), []);
  }
  assert.deepEqual(await readModelEffortDefaults({ provider: route, runtimeVersion, readStockProfile: () => null, loadCatalog: notCalled }), []);
  assert.deepEqual(await readModelEffortDefaults(fixture([])), []);
  for (const override of [{ api: 'openai-responses' }, { baseUrl: 'https://gateway.invalid/backend-api' }, { provider: 'openai' }]) {
    assert.deepEqual(await readModelEffortDefaults(fixture([{ ...base, id: 'native' }, { ...base, id: 'other', ...override }])), []);
  }
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(readModelEffortDefaults({ ...fixture(), signal: controller.signal, loadCatalog: notCalled }), { name: 'AbortError' });
});

const directCases = [
  ['openai', 'openai-responses', 'https://api.openai.com/v1', [{ id: 'gpt-6.1-terra', levels: expected.levels }]],
  ['anthropic', 'anthropic-messages', 'https://api.anthropic.com', ['claude-fable-5-2', 'claude-mythos-5-2'].map(id => ({ id, levels: expected.levels, adaptiveThinking: true }))],
  ['xai', 'openai-responses', 'https://api.x.ai/v1', [{ id: 'grok-4.20-multi-agent', levels: ['low', 'medium', 'high', 'xhigh'] }]],
];

test('direct defaults keep exact model IDs, endpoints and provider-specific effort contracts separate', async () => {
  for (const [provider, api, baseUrl, wanted] of directCases) {
    const loadCatalog = name => {
      assert.equal(name, provider);
      return { ok: true, list: () => [{ provider, api, baseUrl, id: 'native' }], models: {} };
    };
    const options = { provider, runtimeVersion, loadCatalog, readStockProfile: () => ({}) };
    assert.deepEqual(await readModelEffortDefaults(options), wanted);
    assert.ok(!(await readModelEffortDefaults(options)).some(row => row.id === sol));
    if (provider === 'anthropic') assert.deepEqual(await readModelEffortDefaults({ ...options,
      readStockProfile: () => ({ profile: { compat: { forceAdaptiveThinking: false } } }) }), []);
  }
  assert.deepEqual(await readModelEffortDefaults({ provider: 'openrouter', runtimeVersion,
    readStockProfile: () => assert.fail('unsupported route') }), []);
});

const installation = process.env.DSH_INSTALL_DIR;
const verifiedInstall = isSupportedDshVersion(resolveDshRuntimeVersion({ installation }));
test('installed supported runtime: Codex fallback follows actual catalog and returns no extra wire vocabulary', {
  skip: !verifiedInstall && 'requires an installed supported runtime (Electron for ASAR)',
}, async () => {
  const injector = createCatalogInjector({ installation, route });
  const catalog = await injector.load();
  assert.equal(catalog.ok, true);
  const defaults = await readModelEffortDefaults({ ...fixture(), loadCatalog: injector.load });
  const ids = new Set(catalog.list().map(row => row.id));
  assert.ok(defaults.every(row => !ids.has(row.id) && !row.levels.includes('off') && !row.levels.includes('ultra')));
  assert.deepEqual(defaults.find(row => row.id === sol), ids.has(sol) || Object.hasOwn(catalog.models, sol) ? undefined : expected);
});

test('installed supported runtime: exact direct defaults match all three audited stock transports', {
  skip: !verifiedInstall && 'requires an installed supported runtime (Electron for ASAR)',
}, async () => {
  for (const [provider, , , wanted] of directCases) {
    const injector = createCatalogInjector({ installation, route: provider });
    const catalog = await injector.load();
    assert.equal(catalog.ok, true);
    const ids = new Set(catalog.list().map(row => row.id));
    assert.deepEqual(await readModelEffortDefaults({ provider, runtimeVersion, readStockProfile: () => ({}), loadCatalog: injector.load }),
      wanted.filter(row => !ids.has(row.id) && !Object.hasOwn(catalog.models, row.id)));
  }
});

test('installed supported runtime: saved exact rows expose intended levels through native model resolution', {
  skip: !verifiedInstall && 'requires an installed supported runtime (Electron for ASAR)',
}, async () => {
  const requireFromDsh = createRequire(join(installation, 'package.json'));
  const load = name => import(pathToFileURL(requireFromDsh.resolve(name)).href);
  const [{ Context }, { LlmRuntime }, piAi] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-llm'), load('@deepseek-ai/dsh-llm-pi-ai'),
  ]);
  const root = new Context();
  const profiles = Object.fromEntries(directCases.map(([provider, , , defaults]) => [provider, {
    models: defaults.map(({ id, levels, adaptiveThinking }) => ({ id,
      reasoningEfforts: Object.fromEntries(levels.map(level => [level, level])),
      ...(adaptiveThinking ? { compat: { forceAdaptiveThinking: true } } : {}),
    })),
  }]));
  try {
    await root.plugin(LlmRuntime);
    await root.plugin(piAi, { providers: profiles });
    const directory = await root.llm.listConfigurableProviders();
    for (const [provider, , , defaults] of directCases) {
      assert.equal(directory.find(row => row.provider === provider)?.declared, false);
      for (const { id, levels } of defaults) {
        const info = await root.llm.resolveModelInfo(provider, id);
        assert.deepEqual(info.reasoning?.efforts.map(effort => effort.id), levels, provider + '/' + id);
      }
    }
  } finally { await root.fiber.dispose(); }
});
