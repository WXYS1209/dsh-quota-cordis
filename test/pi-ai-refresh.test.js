import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPiAiRefresh, nativeRuntimeSpec } from '../src/pi-ai-refresh.js';
import { createCatalogInjector } from '../src/pi-ai-catalog.js';
import { createGatewaySync } from '../src/gateway-sync.js';
import { isSupportedDshVersion, resolveDshRuntimeVersion } from '../src/version.js';

const packageName = '@deepseek-ai/dsh-llm-pi-ai';
const native = { name: 'llm-pi-ai', apply() {} };

function harness({ restart = async () => {}, hmr } = {}) {
  const entry = { options: { id: 'llm-pi-ai', name: packageName }, moduleNamespace: native };
  const fiber = { entry, uid: 7, state: 2, runtime: { callback: native.apply }, restart };
  fiber.ctx = { fiber };
  entry.fiber = Object.create(fiber); // Loader wrapper, not the canonical fiber.
  const poison = () => assert.fail('must not read or write configuration');
  Object.defineProperty(entry.options, 'config', { get: poison });
  Object.defineProperties(fiber, { rawConfig: { get: poison }, effectiveConfig: { get: poison } });
  const rows = [entry];
  const editor = { entries: () => rows.slice(), edit: poison, configuration: poison };
  const ctx = { get: key => ({ configEditor: editor, hmr })[key], emit: poison, plugin: poison };
  return { refresh: createPiAiRefresh({ ctx, loadAdapter: () => native }), rows, entry, fiber };
}

test('awaits one same-row lifecycle inside the HMR queue; reads no config or credentials', async () => {
  let unlock;
  const released = new Promise(resolve => { unlock = resolve; });
  const calls = [];
  const hmr = { async runExclusive(run) { calls.push('locked'); await released; return run(); } };
  const { refresh, rows, fiber } = harness({ hmr, restart: async function () {
    assert.equal(this, fiber);
    calls.push('restart');
  } });
  rows.push({ options: { id: 'other', name: '@example/other' }, fiber: { restart() { assert.fail('unrelated restart'); } } });
  assert.equal(await refresh.supported(), true);
  const result = refresh();
  while (!calls.length) await Promise.resolve();
  assert.deepEqual(calls, ['locked']);
  unlock();
  assert.deepEqual(await result, { ok: true });
  assert.deepEqual(calls, ['locked', 'restart']);
});

test('native refresh derives each package generation from the supported DSH range', () => {
  const spec = (packageVersion, cordis, loader) => ({ packageVersion, cordis, loader });
  for (const version of ['0.2.2-rc.1', '0.2.2-rc.4', '0.2.2-rc.5', '0.2.3-alpha.4']) {
    assert.deepEqual(nativeRuntimeSpec(version), spec(version, ['4.1.0', '4.2.0'], ['1.1.0', '1.2.0']), version);
  }
  for (const version of ['0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0']) {
    assert.deepEqual(nativeRuntimeSpec(version), spec(version, ['4.2.0', '4.3.0'], ['1.2.0', '1.3.0']), version);
  }
  for (const version of ['0.4.0-alpha.1', '0.4.0-rc.1', '0.4.0', '0.4.1']) {
    assert.deepEqual(nativeRuntimeSpec(version), spec(version, ['4.3.0', '4.4.0'], ['1.3.0', '1.4.0']), version);
  }
  for (const version of ['0.2.2-rc.0', '0.2.1', '0.5.0', '0.5.1', undefined]) {
    assert.equal(nativeRuntimeSpec(version), undefined, String(version));
  }
});

test('fails closed for unsupported version, replacement, ambiguous rows, or inactive fiber', async () => {
  const unsupported = createPiAiRefresh({ installation: fileURLToPath(new URL('..', import.meta.url)) });
  assert.equal(await unsupported.supported(), false);
  assert.deepEqual(await unsupported(), { ok: false, reason: 'unsupported-runtime' });

  const { refresh, rows, entry, fiber } = harness({ restart() { assert.fail('must fail closed'); } });
  rows.push({ options: { id: 'copy', name: packageName }, moduleNamespace: native });
  assert.equal(await refresh.supported(), false);
  assert.deepEqual(await refresh(), { ok: false, reason: 'native-pi-ai-ambiguous' });
  rows.pop();
  entry.moduleNamespace = { ...native };
  assert.equal(await refresh.supported(), false);
  assert.deepEqual(await refresh(), { ok: false, reason: 'native-pi-ai-unavailable' });
  entry.moduleNamespace = native;
  fiber.state = 0;
  assert.equal(await refresh.supported(), false);
  assert.deepEqual(await refresh(), { ok: false, reason: 'native-pi-ai-inactive' });
  fiber.state = 2;
  fiber.entry = {};
  assert.deepEqual(await refresh(), { ok: false, reason: 'native-pi-ai-inactive' });
});

test('waits for cold activation, respects cancellation before restart, and masks failure details', async () => {
  let restarts = 0;
  const { refresh, fiber } = harness({ restart() { restarts++; throw Error('do not expose this config detail'); } });
  const controller = new AbortController();
  fiber.state = 1;
  fiber.await = async () => { fiber.state = 2; controller.abort(); };
  assert.deepEqual(await refresh({ signal: controller.signal }), { ok: false, reason: 'aborted' });
  assert.equal(restarts, 0);
  assert.deepEqual(await refresh(), { ok: false, reason: 'native-pi-ai-refresh-failed' });
  assert.equal(restarts, 1);
});

const installation = process.env.DSH_INSTALL_DIR;
const verifiedInstall = isSupportedDshVersion(resolveDshRuntimeVersion({ installation }));
test('installed supported runtime: cold MiniMax M4 and implicit models resolve on the same native row after refresh', {
  skip: !verifiedInstall && 'requires an installed supported runtime (Electron for an ASAR installation)',
}, async () => {
  const requireFromDsh = createRequire(join(installation, 'package.json'));
  const load = name => import(pathToFileURL(requireFromDsh.resolve(name)).href);
  const [{ Context }, { Loader, EntryTree }, { LlmRuntime }, { ConfigEditor }, piAi] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/cordis-plugin-loader'), load('@deepseek-ai/dsh-llm'),
    load('@deepseek-ai/dsh-config-editor'), load(packageName),
  ]);
  const root = new Context();
  const explicitRoute = 'opencode-go';
  const implicitRoute = 'openai';
  const implicitId = 'quota-test-implicit-cold-refresh';
  const go = createCatalogInjector({ installation, route: explicitRoute });
  const openai = createCatalogInjector({ installation, route: implicitRoute });
  const [goCatalog, openaiCatalog] = await Promise.all([go.load(), openai.load()]);
  assert.equal(goCatalog.ok, true);
  assert.equal(openaiCatalog.ok, true);
  // Use the real cold-boot id when absent; an npm rc.5 installation can have
  // resolved a later pi-ai build than the rc.5 Desktop installation did.
  const explicitId = Object.hasOwn(goCatalog.models, 'minimax-m4') ? 'quota-test-explicit-cold-refresh' : 'minimax-m4';
  const goBase = goCatalog.list().find(model => model.type === 'chat' && model.api === 'openai-completions');
  const openaiBase = openaiCatalog.list().find(model => model.type === 'chat' && model.api === 'openai-responses');
  assert.ok(goBase && openaiBase);
  const config = {
    providers: {
      [explicitRoute]: { models: [{ id: explicitId }], displayName: 'OpenCode Go test alias' },
      [implicitRoute]: { displayName: 'OpenAI test alias' },
    },
  };
  let unrelatedStart = 0;
  let unrelatedStop = 0;
  let commits = 0;
  class InMemoryInclude extends EntryTree {
    commit() { commits++; }
    import(name) {
      // Exercise the real native resolver when available. Otherwise use the
      // installed module directly without writing a disk-backed resolve helper.
      return name === packageName && !this.ctx.loader.internal ? piAi : super.import(name);
    }
  }
  try {
    root.provide('profileContext', {});
    await root.plugin(Loader, { baseUrl: pathToFileURL(join(installation, 'package.json')).href });
    await root.plugin(LlmRuntime);
    await root.plugin(ConfigEditor);
    root.loader.builtins['test-unrelated'] = ctx => {
      unrelatedStart++;
      ctx.effect(() => () => { unrelatedStop++; });
    };
    root.loader.builtins['test-include'] = async ctx => {
      const include = new InMemoryInclude(ctx);
      ctx.effect(() => () => include.root.stop());
      await include.root.update([
        { id: 'llm-pi-ai', name: packageName, config },
        { id: 'unrelated', name: 'cordis:test-unrelated' },
      ]);
    };
    await root.loader.create({ id: 'include', name: 'cordis:test-include' });
    await root.loader.await();
    const entry = root.loader.resolve('include:llm-pi-ai');
    const fiber = entry.fiber.ctx.fiber;
    const preservedOptions = entry.options;
    const previousRaw = fiber.rawConfig;
    const previousEffective = fiber.effectiveConfig.providers.get();
    const refresh = createPiAiRefresh({ ctx: root, installation });
    assert.equal(await refresh.supported(), true);
    assert.equal((await root.llm.listConfigurableProviders()).find(row => row.provider === explicitRoute)?.settingsNs, 'llm-pi-ai');
    assert.ok((await root.llm.listConfigurableProviders()).find(row => row.provider === explicitRoute).error);
    await assert.rejects(root.llm.resolveModelInfo(explicitRoute, explicitId), { code: 'INVALID_CONFIG' });
    await assert.rejects(root.llm.resolveModelInfo(implicitRoute, implicitId), { code: 'UNKNOWN_MODEL' });
    assert.deepEqual((await openai.inject([{ ...openaiBase, id: implicitId, name: 'Implicit cold boot test' }])).injected, [implicitId]);
    const catalog = { ...goBase, provider: explicitRoute, id: explicitId, name: 'MiniMax M4 (local test)',
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    let refreshes = 0;
    let notifications = 0;
    root.on('llm/adapters-updated', () => { notifications++; });
    const gateway = createGatewaySync({
      llm: root.llm, injector: go,
      settings: { describe: () => [{ ns: 'llm-pi-ai', value: config, revision: 1 }], mutate() { assert.fail('must not rewrite the shortlist'); } },
      readConfig: () => ({ catalog: [catalog] }),
      saveConfig() { assert.fail('must not write cached metadata again'); }, fetcher() { assert.fail('must not use the network'); },
      refreshAdapter: async args => {
        assert.equal(goCatalog.list().some(model => model.id === explicitId), true);
        await assert.rejects(root.llm.resolveModelInfo(explicitRoute, explicitId), { code: 'INVALID_CONFIG' });
        await assert.rejects(root.llm.resolveModelInfo(implicitRoute, implicitId), { code: 'UNKNOWN_MODEL' });
        refreshes++;
        return refresh(args);
      },
    });
    assert.deepEqual(await gateway.restore(), { injected: 1 });
    assert.deepEqual(await gateway.reconcileSaved({ modelIds: [explicitId] }), { ok: true });
    assert.deepEqual(await gateway.reconcileSaved({ modelIds: [explicitId] }), { ok: true });
    assert.equal(refreshes, 1);
    assert.ok(notifications > 0, 'the native picker invalidates on normal adapter events');
    gateway.dispose();
    assert.equal(entry.fiber.ctx.fiber, fiber);
    assert.equal(entry.options, preservedOptions);
    assert.equal(fiber.rawConfig, previousRaw);
    assert.notEqual(fiber.effectiveConfig.providers.get(), previousEffective);
    assert.deepEqual(fiber.effectiveConfig.providers.get(), previousEffective);
    assert.deepEqual([commits, unrelatedStart, unrelatedStop], [0, 1, 0]);
    const route = (await root.llm.listConfigurableProviders()).find(row => row.provider === explicitRoute);
    assert.equal(route.error, undefined);
    assert.equal(route.settingsNs, 'llm-pi-ai');
    assert.ok((await root.llm.listModels(explicitRoute)).some(model => model.id === explicitId));
    assert.ok((await root.llm.listModels(implicitRoute)).some(model => model.id === implicitId));
    assert.equal((await root.llm.resolveModelInfo(explicitRoute, explicitId)).name, 'MiniMax M4 (local test)');
    assert.equal((await root.llm.resolveModelInfo(implicitRoute, implicitId)).name, 'Implicit cold boot test');
    const prepared = await root.llm.prepareCall({ provider: explicitRoute, model: explicitId });
    assert.equal(prepared.config.provider, explicitRoute);
    assert.equal(prepared.config.model, explicitId);
  } finally {
    delete goCatalog.models[explicitId];
    delete openaiCatalog.models[implicitId];
    await root.fiber.dispose();
  }
});
