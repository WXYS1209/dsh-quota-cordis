// Runtime access to the pi-ai catalog the Host itself resolves `opencode-go`
// with. DSH refuses a model the installed catalog does not describe, so a model
// the gateway already serves can only appear inside the existing route once the
// catalog resolves it. This module adds the missing entries to that catalog
// object in the running Host and verifies the result through the module pi-ai
// reads; nothing is written to settings from here.
//
// Everything is best-effort: a missing package, a changed module shape or a
// failed import reports a reason and changes nothing.

import { existsSync, realpathSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const obj = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const GENERATED = join('dist', 'models.generated.js');
const PROVIDERS = join('dist', 'providers', 'all.js');

function under(root, file) {
  const path = relative(root, file);
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

// Resolve from the installed adapter, not the plugin workspace or the CLI's
// nearest pi-ai. A hoisted SDK can differ from the adapter's nested SDK.
export function resolvePiAiPackageRoot(installation) {
  if (typeof installation !== 'string' || !isAbsolute(installation) || typeof nodeModule.findPackageJSON !== 'function') return null;
  try {
    const cli = realpathSync(installation);
    let root = dirname(cli);
    while (basename(root) !== 'node_modules' && dirname(root) !== root) root = dirname(root);
    if (basename(root) !== 'node_modules') return null;
    const anchor = nodeModule.createRequire(join(cli, 'package.json'));
    const adapter = realpathSync(anchor.resolve('@deepseek-ai/dsh-llm-pi-ai/package.json'));
    if (!under(root, adapter)) return null;
    const manifest = realpathSync(nodeModule.findPackageJSON('@earendil-works/pi-ai', pathToFileURL(adapter)));
    return under(root, manifest) ? dirname(manifest) : null;
  } catch { return null; }
}

/**
 * @param options.installation - the running DSH installation directory.
 * @param options.route - catalog route whose entries are extended.
 * @param options.exists - file existence probe, for tests.
 * @param options.importModule - dynamic import, for tests.
 */
export function createCatalogInjector({ installation, route, resolveRoot = resolvePiAiPackageRoot, exists = existsSync, importModule = url => import(url) }) {
  let loading;
  const load = () => (loading ??= (async () => {
    const root = resolveRoot(installation);
    if (!root) return { ok: false, reason: 'not-found' };
    const generated = join(root, GENERATED);
    const providers = join(root, PROVIDERS);
    if (!exists(generated) || !exists(providers)) return { ok: false, reason: 'not-found' };
    try {
      const catalog = await importModule(pathToFileURL(generated).href);
      const listing = await importModule(pathToFileURL(providers).href);
      const models = catalog?.MODELS?.[route];
      if (!obj(models) || typeof listing?.getBuiltinModels !== 'function') return { ok: false, reason: 'unexpected-shape' };
      return { ok: true, models, list: () => listing.getBuiltinModels(route) };
    } catch { return { ok: false, reason: 'import-failed' }; }
  })());
  return {
    load,
    /**
     * Add entries the catalog does not have yet and report which ids the
     * catalog now resolves. An entry that already exists is never overwritten.
     */
    async inject(entries) {
      const catalog = await load();
      if (!catalog.ok) return { ok: false, reason: catalog.reason, native: [], injected: [], dropped: [] };
      const native = [];
      const injected = [];
      for (const entry of entries) {
        if (Object.hasOwn(catalog.models, entry.id)) { native.push(entry.id); continue; }
        catalog.models[entry.id] = entry;
        injected.push(entry.id);
      }
      const visible = new Set(catalog.list().map(model => model?.id));
      return {
        ok: true,
        native: native.filter(id => visible.has(id)),
        injected: injected.filter(id => visible.has(id)),
        dropped: injected.filter(id => !visible.has(id)),
      };
    },
  };
}
