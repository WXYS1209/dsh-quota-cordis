import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareDshVersions, isSupportedDshVersion, resolveDshRuntimeVersion } from './version.js';

const NATIVE_ID = 'llm-pi-ai';
const NATIVE_PACKAGE = '@deepseek-ai/dsh-llm-pi-ai';
const CORDIS = '@deepseek-ai/cordis';
// Use the declared >=0.2.2-rc.1 <0.3.1 compatibility range instead of a list of
// individual releases. The adapter and config editor still have to match the
// running DSH version exactly; Cordis and the loader only have to stay within
// the generation that release shipped (0.2: Cordis 4.1/loader 1.1, 0.3: Cordis
// 4.2/loader 1.2). Patch updates such as Cordis 4.2.1 pass; the installed-
// runtime integration test verifies the exact combination, and anything
// outside the generation fails closed.
const CORDIS_02 = { cordis: ['4.1.0', '4.2.0'], loader: ['1.1.0', '1.2.0'] };
const CORDIS_03 = { cordis: ['4.2.0', '4.3.0'], loader: ['1.2.0', '1.3.0'] };
const CORDIS_04 = { cordis: ['4.3.0', '4.4.0'], loader: ['1.3.0', '1.4.0'] };
export function nativeRuntimeSpec(runtimeVersion) {
  if (!isSupportedDshVersion(runtimeVersion)) return undefined;
  // 0.3.0 and 0.4.0 prereleases belong to their own generation; -0 sorts before
  // all of them. 0.5.x fails closed through the support range above.
  const generation = compareDshVersions(runtimeVersion, '0.3.0-0') < 0 ? CORDIS_02
    : compareDshVersions(runtimeVersion, '0.4.0-0') < 0 ? CORDIS_03 : CORDIS_04;
  return { packageVersion: runtimeVersion, cordis: generation.cordis, loader: generation.loader };
}
// Cordis 4.1.0 FiberState is a const enum (not an ESM export).
const LOADING = 1;
const ACTIVE = 2;
const failure = reason => ({ ok: false, reason });

async function loadNativeAdapter(installation) {
  const spec = nativeRuntimeSpec(resolveDshRuntimeVersion({ installation }));
  if (!spec) return undefined;
  const requireFromDsh = createRequire(join(installation, 'package.json'));
  const manifestVersion = name => {
    const manifest = JSON.parse(readFileSync(requireFromDsh.resolve(`${name}/package.json`), 'utf8'));
    return manifest.name === name ? manifest.version : undefined;
  };
  const within = (version, [min, below]) => {
    const low = compareDshVersions(version, min);
    const high = compareDshVersions(version, below);
    return low !== undefined && low >= 0 && high < 0;
  };
  if (manifestVersion(NATIVE_PACKAGE) !== spec.packageVersion || manifestVersion('@deepseek-ai/dsh-config-editor') !== spec.packageVersion) return undefined;
  if (!within(manifestVersion(CORDIS), spec.cordis) || !within(manifestVersion('@deepseek-ai/cordis-plugin-loader'), spec.loader)) return undefined;
  return import(pathToFileURL(requireFromDsh.resolve(NATIVE_PACKAGE)).href);
}

// The native adapter caches resolved profiles by the providers snapshot's
// identity. Entry.refresh() skips running fibers, and the Loader deliberately
// skips equivalent Volatile values. Cordis's public Fiber.restart() re-runs
// only the owning plugin with its retained config, without a config commit.
// It briefly unpublishes that adapter's own registrations: batch cold restores
// and do not invoke this for no-op catalog loads or ordinary native config saves.
export function createPiAiRefresh({ ctx, installation, loadAdapter = loadNativeAdapter } = {}) {
  let loadedAdapter;
  let pending = Promise.resolve();
  const installed = () => (loadedAdapter ??= Promise.resolve().then(() => loadAdapter(installation)).catch(() => undefined));
  const target = native => {
    if (native?.name !== NATIVE_ID || typeof native.apply !== 'function') return failure('unsupported-runtime');
    const editor = ctx?.get?.('configEditor');
    if (typeof editor?.entries !== 'function') return failure('native-pi-ai-unavailable');
    // Do not guess from a display name or match a third-party adapter.
    // A second Entry with the same package/id/namespace makes the target
    // ambiguous even when only one row looks stock.
    const matches = editor.entries().filter(entry => entry?.options?.id === NATIVE_ID ||
      entry?.options?.name === NATIVE_PACKAGE || entry?.moduleNamespace === native);
    if (matches.length > 1) return failure('native-pi-ai-ambiguous');
    const [entry] = matches;
    if (entry?.options?.id !== NATIVE_ID || entry.options.name !== NATIVE_PACKAGE ||
        entry.options.group || entry.moduleNamespace !== native) return failure('native-pi-ai-unavailable');
    // The Loader exposes a thenable wrapper; use the canonical fiber.
    const fiber = entry.fiber?.ctx?.fiber;
    if (fiber?.entry !== entry || fiber.runtime?.callback !== native.apply ||
        !Number.isSafeInteger(fiber.uid) || fiber.uid <= 0 || typeof fiber.restart !== 'function') {
      return failure('native-pi-ai-inactive');
    }
    return { ok: true, entry, fiber };
  };

  const refresh = ({ signal } = {}) => {
    const operation = pending.then(async () => {
      if (signal?.aborted) return failure('aborted');
      const native = await installed();
      if (signal?.aborted) return failure('aborted');
      if (!native) return failure('unsupported-runtime');
      const restart = async () => {
        if (signal?.aborted) return failure('aborted');
        const selected = target(native);
        if (!selected.ok) return selected;
        const { entry, fiber } = selected;
        const stillActive = () => {
          const current = target(native);
          return current.ok && current.entry === entry && current.fiber === fiber && fiber.state === ACTIVE;
        };
        if (fiber.state === LOADING && typeof fiber.await === 'function') await fiber.await();
        if (signal?.aborted) return failure('aborted');
        if (!stillActive()) return failure('native-pi-ai-inactive');
        await fiber.restart();
        return stillActive() ? { ok: true } : failure('native-pi-ai-refresh-failed');
      };

      try {
        const hmr = ctx?.get?.('hmr');
        // The Config editor uses the same queue, so resolution and restart do
        // not overlap profile reconciliation when a Host provides HMR.
        if (hmr !== undefined && typeof hmr?.runExclusive !== 'function') return failure('native-pi-ai-unavailable');
        return await (hmr === undefined ? restart() : hmr.runExclusive(restart));
      } catch {
        // Do not marshal errors from config/startup hooks: they can mention
        // configuration details. Expose only a stable, credential-free code.
        return failure('native-pi-ai-refresh-failed');
      }
    });
    pending = operation;
    return operation;
  };
  // A preflight before injecting catalog data; the operation checks again in
  // the HMR queue in case the target changed between preflight and injection.
  refresh.supported = async () => {
    try {
      const selected = target(await installed());
      const hmr = ctx?.get?.('hmr');
      return selected.ok && selected.fiber.state === ACTIVE && (hmr === undefined || typeof hmr?.runExclusive === 'function');
    } catch { return false; }
  };
  return refresh;
}
