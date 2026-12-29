import { QuotaManager } from './src/manager.js';
import { CodexOAuthController } from './src/codex-oauth.js';
import { isSupportedDshVersion, resolveDshRuntimeVersion, resolveHostDshInstallation } from './src/version.js';
import { describeOpenAIAdminKey, resolveOpenAIAdminKey } from './src/openai-admin.js';
import { CompanyDomainAliasSettings, QuotaColorSettings, validateDockStyle } from './src/quota-settings.js';
import { readProviderRouteHosts, nativeDeepSeekEndpointEnvironment } from './src/route-hosts.js';
import { CompanyRulesManager } from './src/company-rules.js';
import { createCompanyRulesCache } from './src/company-rules-storage.js';
import { readInstalledModelCatalog, runModelDiscovery, stockCatalogProfile } from './src/model-discovery-operation.js';
import { createUpstreamCatalog, UPSTREAM_ROUTES } from './src/upstream-catalog.js';
import { createUpstreamCatalogCache } from './src/upstream-catalog-storage.js';
import { loadModelCatalogGrouping } from './src/model-catalog-grouping.js';
import { createGatewaySync, validateGatewaySyncConfig } from './src/gateway-sync.js';
import { createGatewaySyncStorage } from './src/gateway-sync-storage.js';
import { createCatalogInjector } from './src/pi-ai-catalog.js';
import { createModelReasoningDirectory } from './src/model-reasoning-directory.js';
import { EFFORT_DEFAULT_ROUTES, readModelEffortDefaults } from './src/model-effort-defaults.js';
import { createPiAiRefresh } from './src/pi-ai-refresh.js';
import { ROUTE_ID } from './src/gateway-catalog.js';

export const name = 'provider-quota';
// Cordis 4.2 (DSH 0.3) only reaches services through declared injection or a
// committed dependency, and the typert account service is no longer visible to
// an undeclared ctx.get. deepseek-account is part of dsh-base in every profile
// that provides llm/settings, so declaring it cannot narrow the load surface.
export const inject = ['llm', 'settings', 'credentials', 'deepseekAccount', 'connection', 'tools'];
const ADMIN_KEY_REF = 'OPENAI_ADMIN_KEY_DSH';
const validAdminKey = value => typeof value === 'string' && /^sk-admin-[A-Za-z0-9_-]{8,8192}$/.test(value);
async function readSettingsPayload(request, parentSignal = request.signal) {
  const reader = request.body?.getReader();
  if (!reader) throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
  const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(5000)]);
  if (signal.aborted) {
    try { Promise.resolve(reader.cancel()).catch(() => {}); } catch {}
    try { reader.releaseLock(); } catch {}
    throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
  }
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const item = await new Promise((resolve, reject) => {
        const abort = () => { signal.removeEventListener('abort', abort); reject(new Error('invalid-request')); };
        if (signal.aborted) { reject(new Error('invalid-request')); return; }
        signal.addEventListener('abort', abort, { once: true });
        reader.read().then(value => { signal.removeEventListener('abort', abort); resolve(value); }, () => { signal.removeEventListener('abort', abort); reject(new Error('invalid-request')); });
      });
      if (item.done) break;
      size += item.value.byteLength;
      if (size > 16_384) throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
      chunks.push(item.value);
    }
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid-request');
    return value;
  } catch { throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' }); }
  finally {
    try { Promise.resolve(reader.cancel()).catch(() => {}); } catch {}
    try { reader.releaseLock(); } catch {}
  }
}

// The SDK HTTP bridge preserves Host/Origin but uses http://dsh.internal as
// Request.url. Compare browser origins to Host, not that synthetic carrier URL.
function sameOriginOAuthRequest(request) {
  const site = request.headers.get('Sec-Fetch-Site');
  if (site && !['same-origin', 'none'].includes(site)) return false;
  const origin = request.headers.get('Origin');
  if (origin === null) return true; // Authenticated non-browser clients still need CSRF for writes.
  try {
    const parsed = new URL(origin);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin || parsed.username || parsed.password) return false;
    const carrier = new URL(request.url);
    const host = request.headers.get('Host') ?? (carrier.hostname !== 'dsh.internal' ? carrier.host : null);
    if (!host || /[\\/@?#\s]/.test(host)) return false;
    const authority = new URL(`${parsed.protocol}//${host}`);
    return authority.host === parsed.host && !authority.username && !authority.password && authority.pathname === '/' && !authority.search && !authority.hash;
  } catch { return false; }
}

export function apply(ctx, config = {}) {
  const editor = ctx.get('configEditor');
  const entry = ctx.fiber?.entry;
  const colors = new QuotaColorSettings(config.colorThresholds, editor && entry ? async (colorThresholds, dockStyle) => {
    await editor.edit(entry, current => ({ ...current, colorThresholds, ...(dockStyle === undefined ? {} : { dockStyle }) }));
  } : undefined, config.dockStyle);
  const domainAliases = new CompanyDomainAliasSettings(config.domainAliases, editor && entry ? async value => {
    await editor.edit(entry, current => ({ ...current, domainAliases: value }));
  } : undefined);
  const launchEnvironment = nativeDeepSeekEndpointEnvironment(ctx.get('launchEnvironment'), () => process.env.DEEPSEEK_BASE_URL);
  const installation = resolveHostDshInstallation(ctx.get('profileContext'));
  const runtimeVersion = resolveDshRuntimeVersion({ installation });
  const catalogGroupingSnapshot = loadModelCatalogGrouping(installation);
  const stockDirectoryEntry = async provider => {
    const rows = (await ctx.llm.listConfigurableProviders()).filter(row => row?.provider === provider && row.settingsNs === 'llm-pi-ai');
    return rows.length === 1 ? rows[0] : undefined;
  };
  const readStockProfile = async (provider, signal) => {
    const route = await stockDirectoryEntry(provider);
    const docs = (await ctx.settings.describe({ redactSecrets: true })).filter(row => row?.ns === 'llm-pi-ai');
    signal.throwIfAborted();
    const profile = docs[0]?.value?.providers?.[provider];
    return docs.length === 1 && stockCatalogProfile(route, profile)
      && (provider !== 'openai-codex' || profile?.apiKeyEnv === undefined) ? { profile } : null;
  };
  const readStockRoute = async (provider, signal) => Boolean(await readStockProfile(provider, signal));
  const refreshPiAi = createPiAiRefresh({ ctx, installation });
  const gatewayStorage = createGatewaySyncStorage(ctx);
  const legacyGateway = validateGatewaySyncConfig(config.gatewaySync);
  let gatewaySyncConfig = legacyGateway;
  const gatewayStorageReady = entry && installation ? gatewayStorage.read().then(saved => {
    if (saved) gatewaySyncConfig = validateGatewaySyncConfig({ ...saved, auto: legacyGateway.auto });
  }) : Promise.resolve();
  const gatewaySync = createGatewaySync({
    settings: ctx.settings,
    llm: ctx.llm,
    injector: createCatalogInjector({ installation, route: ROUTE_ID }),
    isStockRoute: async profile => isSupportedDshVersion(runtimeVersion) && stockCatalogProfile(await stockDirectoryEntry(ROUTE_ID), profile),
    refreshAdapter: refreshPiAi,
    readConfig: () => gatewaySyncConfig,
    saveConfig: async value => {
      await gatewayStorageReady;
      await gatewayStorage.write(value);
      gatewaySyncConfig = value;
    },
  });
  // Legacy profile metadata and plugin-owned cache are both read-only at boot.
  const gatewayReady = gatewayStorageReady.then(() => gatewaySync.restore()).catch(() => undefined);
  ctx.effect(() => {
    return () => { gatewaySync.dispose(); void gatewayStorage.close(); };
  });
  // The bundled catalog-host snapshot only knows the shipped models; ids this plugin
  // injected resolve too, so the route keeps its OpenCode grouping after a sync.
  const upstreamCache = createUpstreamCatalogCache(ctx);
  const upstreamCatalog = createUpstreamCatalog({ installation, cache: upstreamCache });
  const catalogGrouping = (route, profile) => catalogGroupingSnapshot(route, profile,
    route?.provider === ROUTE_ID ? gatewaySync.injectedIds() : upstreamCatalog.injectedIds(route?.provider));
  const supplementCatalog = (provider, options) => upstreamCatalog.refresh(provider, options);
  const catalogLifetime = new AbortController();
  ctx.effect(() => {
    const signal = catalogLifetime.signal;
    // Restore only metadata for explicitly configured stock routes. Installation
    // and startup do not fetch or change the user's model lists.
    if (entry && installation) void (async () => {
      const directory = await ctx.llm.listConfigurableProviders();
      const docs = (await ctx.settings.describe({ redactSecrets: true })).filter(row => row?.ns === 'llm-pi-ai');
      if (docs.length !== 1 || signal.aborted) return;
      const reports = await Promise.all([gatewayReady, ...UPSTREAM_ROUTES.map(async provider => {
        const rows = directory.filter(row => row?.settingsNs === 'llm-pi-ai' && row.provider === provider);
        const profile = docs[0]?.value?.providers?.[provider];
        if (rows.length !== 1 || !stockCatalogProfile(rows[0], profile)
          || (provider === 'openai-codex' && profile?.apiKeyEnv !== undefined) || !Array.isArray(profile?.models) || !profile.models.length) return;
        const ids = profile.models.map(model => model?.id).filter(id => typeof id === 'string');
        if (ids.length) return upstreamCatalog.restoreCached(provider, { ids, signal });
      })]);
      if (!signal.aborted && reports.some(report => Array.isArray(report?.injected) ? report.injected.length > 0 : report?.injected > 0)) {
        const refreshed = await refreshPiAi({ signal });
        if (!refreshed.ok && !signal.aborted) ctx.logger?.warn?.(`provider-quota: native catalog not refreshed (${refreshed.reason})`);
      }
      if (legacyGateway.auto && !signal.aborted && await refreshPiAi.supported()) gatewaySync.startAuto();
    })().catch(() => { /* Offline restoration is optional; stock settings remain in place. */ });
    return () => { catalogLifetime.abort(); void upstreamCache.close(); };
  });
  let activeCatalogPrimes = 0;
  // In rc.5 the streaming bridge attaches a body even to GET; the Fetch
  // Request constructor rejects it before routing. The registry keys by path,
  // so keep the credential-free bootstrap and the bounded action separate.
  const catalogJson = (value, status = 200) => Response.json(value, {
    status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
  const readModelReasoning = createModelReasoningDirectory({ llm: ctx.llm, settings: ctx.settings, installation, runtimeVersion });
  const effortCatalogs = new Map(EFFORT_DEFAULT_ROUTES.map(route => [route, createCatalogInjector({ installation, route })]));
  let activeReasoningReads = 0;
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/provider-quota-model-reasoning', methods: ['GET'], requestBody: 'buffered',
    async fetch(request) {
      if (request.method !== 'GET') return catalogJson({ error: 'invalid-request' }, 405);
      if (!sameOriginOAuthRequest(request)) return catalogJson({ error: 'forbidden' }, 403);
      const params = new URL(request.url).searchParams;
      const provider = params.get('provider');
      const effortDefaults = effortCatalogs.has(provider) && params.get('view') === 'effort-defaults';
      if (params.getAll('provider').length !== 1 || params.size !== (effortDefaults ? 2 : 1)
          || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(provider ?? '')) return catalogJson({ error: 'invalid-request' }, 400);
      if (activeReasoningReads >= 4) return catalogJson({ error: 'busy' }, 429);
      activeReasoningReads++;
      const signal = AbortSignal.any([request.signal, catalogLifetime.signal, AbortSignal.timeout(1500)]);
      let stop;
      // Count unfinished native calls even once their HTTP response times out.
      const work = (async () => effortDefaults
        ? { defaults: await readModelEffortDefaults({ provider, runtimeVersion, readStockProfile,
          loadCatalog: route => effortCatalogs.get(route).load(), signal }) }
        : readModelReasoning(provider, signal))().finally(() => { activeReasoningReads--; });
      try {
        const deadline = new Promise((_, reject) => {
          stop = () => reject(new Error('catalog-unavailable'));
          if (signal.aborted) stop();
          else signal.addEventListener('abort', stop, { once: true });
        });
        return catalogJson(await Promise.race([work, deadline]));
      } catch (cause) {
        if (cause?.code === 'unsupported') return catalogJson({ error: 'unsupported' }, 409);
        return catalogJson({ error: 'catalog-unavailable' }, 503);
      } finally { signal.removeEventListener('abort', stop); }
    },
  }));
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/provider-quota-model-catalog', methods: ['GET'], requestBody: 'buffered',
    async fetch(request) {
      if (request.method !== 'GET') return catalogJson({ error: 'invalid-request' }, 405);
      if (!sameOriginOAuthRequest(request)) return catalogJson({ error: 'forbidden' }, 403);
      const params = new URL(request.url).searchParams;
      const csrf = colors.browserRead().csrf;
      if (params.size === 0) return catalogJson({ csrf });
      const provider = params.get('provider');
      if (params.size !== 1 || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(provider ?? '')) return catalogJson({ error: 'invalid-request' }, 400);
      try {
        const signal = AbortSignal.any([request.signal, catalogLifetime.signal, AbortSignal.timeout(1500)]);
        if (!await readStockRoute(provider, signal)) return catalogJson({ error: 'unsupported' }, 409);
        const models = await readInstalledModelCatalog(ctx.llm, provider, signal);
        if (!models.length) return catalogJson({ error: 'catalog-unavailable' }, 503);
        return catalogJson({ csrf, retainModelIds: models.map(model => model.id) });
      } catch { return catalogJson({ error: 'catalog-unavailable' }, 503); }
    },
  }));
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/provider-quota-model-catalog/action', methods: ['POST'], requestBody: 'streaming',
    async fetch(request) {
      const json = catalogJson;
      if (request.method !== 'POST') return json({ error: 'invalid-request' }, 405);
      if (!sameOriginOAuthRequest(request)) return json({ error: 'forbidden' }, 403);
      if (!colors.csrfMatches(request.headers.get('X-Quota-Settings-CSRF')) || !/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) return json({ error: 'forbidden' }, 403);
      if (activeCatalogPrimes >= 4) return json({ error: 'busy' }, 429);
      activeCatalogPrimes++;
      try {
        const signal = AbortSignal.any([request.signal, catalogLifetime.signal, AbortSignal.timeout(5000)]);
        const { provider, modelIds, action, ...extra } = await readSettingsPayload(request, signal);
        if (Object.keys(extra).length || (action !== undefined && (action !== 'verify' || provider !== ROUTE_ID))
          || (provider !== ROUTE_ID && !UPSTREAM_ROUTES.includes(provider)) || !Array.isArray(modelIds)
          || !modelIds.length || modelIds.length > 32 || modelIds.some(id => typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(id))) return json({ error: 'invalid-request' }, 400);
        if (provider === ROUTE_ID) await gatewayReady;
        if (!await readStockRoute(provider, signal)) return json({ error: 'unsupported' }, 409);
        if (action === 'verify') {
          // Check the actual native picker inventory, not the discovery list or
          // the fact that the settings write succeeded.
          await gatewaySync.reconcileSaved({ modelIds, signal });
          signal.throwIfAborted();
          if (!await readStockRoute(provider, signal)) return json({ error: 'unsupported' }, 409);
          const advertised = new Set((await ctx.llm.listModels(provider)).map(model => model.id));
          return json({ visibleModelIds: [...new Set(modelIds)].filter(id => advertised.has(id)) });
        }
        const initial = new Set((await readInstalledModelCatalog(ctx.llm, provider, signal)).map(model => model.id));
        if (modelIds.some(id => !initial.has(id)) || (provider === ROUTE_ID && modelIds.some(id => gatewaySync.injectedIds().has(id) && !gatewaySyncConfig.catalog.some(model => model.id === id)))) {
          if (provider === ROUTE_ID && !await refreshPiAi.supported()) return json({ error: 'unsupported' }, 409);
          const result = provider === ROUTE_ID ? await gatewaySync.prime({ signal }) : await supplementCatalog(provider, { signal });
          if (result.error || result.ok === false) return json({ error: 'catalog-unavailable' }, 503);
        }
        if (!await readStockRoute(provider, signal)) return json({ error: 'unsupported' }, 409);
        const available = new Set((await readInstalledModelCatalog(ctx.llm, provider, signal)).map(model => model.id));
        return json({ resolvedModelIds: [...new Set(modelIds)].filter(id => available.has(id)) });
      } catch (cause) {
        const invalid = cause?.code === 'invalid-request';
        return json({ error: invalid ? 'invalid-request' : 'catalog-unavailable' }, invalid ? 400 : 503);
      } finally { activeCatalogPrimes--; }
    },
  }));
  const manager = new QuotaManager({
    llm: ctx.llm, settings: ctx.settings, credentials: ctx.credentials, launchEnvironment,
    deepseekAccount: ctx.get('deepseekAccount'), agentDefaultModel: ctx.get('agentDefaultModel'),
  }, { version: resolveDshRuntimeVersion({ installation }), colorThresholdsProvider: () => colors.read().colorThresholds });
  ctx.effect(() => () => manager.dispose());
  ctx.provide('providerQuota', manager);
  const codexOAuth = new CodexOAuthController({
    llm: ctx.llm, settings: ctx.settings, credentials: ctx.credentials,
    authorization: () => ctx.get('authorization'),
  });
  ctx.effect(() => () => codexOAuth.dispose());
  ctx.provide('providerQuotaCodexOAuth', codexOAuth);
  const codexOAuthFetch = async request => {
    const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
    if (!sameOriginOAuthRequest(request)) return Response.json({ error: 'forbidden' }, { status: 403, headers });
    try {
      if (request.method === 'GET') return Response.json(await codexOAuth.read(), { headers });
      if (request.method !== 'POST') return Response.json({ error: 'invalid-request' }, { status: 405, headers });
      if (!codexOAuth.csrfMatches(request.headers.get('X-Quota-Codex-CSRF')) || !/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) {
        return Response.json({ error: 'forbidden' }, { status: 403, headers });
      }
      const raw = await readSettingsPayload(request);
      return Response.json(await codexOAuth.mutate(raw), { headers });
    } catch (cause) {
      const safe = new Set(['invalid-request', 'invalid-mode', 'invalid-callback', 'flow-unavailable', 'route-missing', 'api-key-override', 'endpoint-override', 'busy', 'attempt-mismatch', 'prompt-mismatch', 'not-active', 'conflict', 'auth-failed', 'not-committed', 'unsupported-prompt', 'unsafe-auth-link', 'expired', 'timeout']);
      const error = safe.has(cause?.code) ? cause.code : 'service-unavailable';
      const status = ['invalid-request', 'invalid-mode', 'invalid-callback'].includes(error) ? 400 : error === 'service-unavailable' ? 503 : 409;
      return Response.json({ error }, { status, headers });
    }
  };
  // GET has no body; stream POSTs so the SDK's aggregate JSON buffer is never
  // allocated before our 16 KiB / five-second mutation-body fence runs.
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/provider-quota-codex-oauth', methods: ['GET'], requestBody: 'buffered', fetch: codexOAuthFetch,
  }));
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/provider-quota-codex-oauth/action', methods: ['POST'], requestBody: 'streaming', fetch: codexOAuthFetch,
  }));
  const discoveryLifetime = new AbortController();
  ctx.effect(() => () => discoveryLifetime.abort());
  let activeDiscoveries = 0;
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/provider-quota-model-discovery', methods: ['POST'], requestBody: 'streaming',
    async fetch(request) {
      const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
      if (request.method !== 'POST') return Response.json({ error: 'invalid-request' }, { status: 405, headers });
      if (!sameOriginOAuthRequest(request) || !colors.csrfMatches(request.headers.get('X-Quota-Settings-CSRF')) || !/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) {
        return Response.json({ error: 'forbidden' }, { status: 403, headers });
      }
      if (activeDiscoveries >= 4) return Response.json({ error: 'busy' }, { status: 429, headers });
      activeDiscoveries++;
      try {
        const signal = AbortSignal.any([request.signal, discoveryLifetime.signal, AbortSignal.timeout(15_000)]);
        signal.throwIfAborted();
        const raw = await readSettingsPayload(request, signal);
        const work = runModelDiscovery({
          llm: ctx.llm, settings: ctx.settings, credentials: ctx.credentials, supplementCatalog,
          reconcileSavedGo: async options => { await gatewayReady; return gatewaySync.reconcileSaved(options); },
        }, raw, { signal });
        // Bound service calls which don't expose cancellation; the same signal
        // fences subsequent credential lookups and fetches inside the operation.
        let stop;
        try {
          const deadline = new Promise((_, reject) => {
            stop = () => reject(Object.assign(new Error('discovery stopped'), { code: request.signal.aborted || discoveryLifetime.signal.aborted ? 'cancelled' : 'timeout' }));
            if (signal.aborted) stop();
            else signal.addEventListener('abort', stop, { once: true });
          });
          return Response.json(await Promise.race([work, deadline]), { headers });
        } finally { signal.removeEventListener('abort', stop); }
      } catch (cause) {
        const error = ['invalid-request', 'unsupported', 'timeout', 'cancelled'].includes(cause?.code) ? cause.code : 'failed';
        return Response.json({ error }, { status: error === 'invalid-request' ? 400 : error === 'timeout' ? 504 : 503, headers });
      } finally { activeDiscoveries--; }
    },
  }));
  ctx.effect(() => ctx.tools.register({
    name: 'opencode_go_model_sync',
    description: 'Keep the existing opencode-go route current with the OpenCode Go gateway: read sync status, or sync so models the bundled pi-ai catalog lacks become usable inside that same route. Sync edits only that route\'s model list; it never adds a route, never changes a protocol or endpoint, and never reads or sends a credential.',
    deferLoading: true,
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['read', 'sync'], description: 'Default read. Sync fetches the gateway model list and updates the opencode-go route.' } }, additionalProperties: false },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    timeoutMs: 30_000,
    isConcurrencySafe: args => args?.action !== 'sync',
    async execute(args) {
      try {
        await gatewayReady;
        if (args?.action !== 'sync') return gatewaySync.status();
        if (!await refreshPiAi.supported()) return { error: 'unsupported' };
        return await gatewaySync.sync();
      }
      catch (cause) {
        const allowed = ['busy', 'unavailable', 'directory-unavailable', 'directory-too-large', 'invalid-directory', 'namespace-unavailable', 'rejected', 'config-unavailable'];
        return { error: allowed.includes(cause?.code) ? cause.code : 'unavailable', ...(cause?.code === 'rejected' && typeof cause.detail === 'string' && cause.detail ? { detail: cause.detail } : {}) };
      }
    },
  }));
  const companyRules = new CompanyRulesManager({ cache: createCompanyRulesCache(ctx) });
  ctx.provide('providerCompanyRules', companyRules);
  ctx.effect(() => () => companyRules.dispose());
  const companyRulesOperation = async (args = {}) => {
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => key !== 'action')) throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
    const action = args.action === undefined ? 'read' : args.action;
    if (action === 'read') return companyRules.read();
    if (action === 'refresh') return companyRules.refresh();
    throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
  };
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/provider-quota-company-rules', methods: ['GET', 'POST'], requestBody: 'buffered',
    async fetch(request) {
      const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
      try {
        if (request.method === 'GET') return Response.json({ ...await companyRulesOperation(), csrf: colors.browserRead().csrf }, { headers });
        if (!colors.csrfMatches(request.headers.get('X-Quota-Settings-CSRF')) || !/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) return Response.json({ error: 'forbidden' }, { status: 403, headers });
        const raw = await readSettingsPayload(request);
        if (raw.action !== 'refresh' || Object.keys(raw).some(key => key !== 'action')) throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
        return Response.json({ ...await companyRulesOperation(raw), csrf: colors.browserRead().csrf }, { headers });
      } catch (cause) {
        const invalid = cause?.code === 'invalid-request';
        return Response.json({ error: invalid ? 'invalid-request' : 'rules-unavailable' }, { status: invalid ? 400 : 503, headers });
      }
    },
  }));
  ctx.effect(() => ctx.tools.register({
    name: 'provider_company_rules',
    description: 'Read provider grouping rules and update status, or refresh from the single bundled public rule-source URL. Read may check for updates in the background; refresh shares a 60-second cooldown. No provider domains, credentials, or configurable URLs are sent.',
    deferLoading: true,
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['read', 'refresh'], description: 'Default read. Refresh checks the fixed public source and retains last-known-good rules on failure.' } }, additionalProperties: false },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    timeoutMs: 15_000,
    isConcurrencySafe: () => true,
    async execute(args) {
      try { return await companyRulesOperation(args); }
      catch (cause) { return { error: cause?.code === 'invalid-request' ? 'invalid-request' : 'rules-unavailable' }; }
    },
  }));
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/provider-quota-route-hosts', methods: ['GET'], requestBody: 'buffered',
    async fetch(request) {
      const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
      try {
        return Response.json(await readProviderRouteHosts({ llm: ctx.llm, settings: ctx.settings, credentials: ctx.credentials, launchEnvironment, deepseekAccount: ctx.get('deepseekAccount'), catalogGrouping }, { signal: request.signal }), { headers });
      } catch {
        return Response.json({ error: 'route-hosts-unavailable' }, { status: 503, headers });
      }
    },
  }));
  const colorOperation = async ({ action = 'read', greenMin, orangeMin } = {}) => {
    if (action === 'read') return colors.read();
    if (action !== 'set') throw Object.assign(new Error('invalid-thresholds'), { code: 'invalid-thresholds' });
    return colors.save({ greenMin, orangeMin });
  };
  const adminStatus = async () => {
    try { return await describeOpenAIAdminKey(ctx.credentials); }
    catch (cause) {
      const code = ['invalid-admin-key', 'admin-credential-error'].includes(cause?.code) ? cause.code : 'admin-credential-error';
      // An unavailable optional credential reference must not prevent users from
      // viewing or saving unrelated color thresholds.
      return { configured: false, source: null, error: code };
    }
  };
  const settingsSnapshot = async () => ({ ...colors.browserRead(), ...domainAliases.read(), adminKey: await adminStatus() });
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/provider-quota-settings', methods: ['GET', 'POST'], requestBody: 'buffered',
    async fetch(request) {
      const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
      try {
        if (request.method === 'GET') return Response.json(await settingsSnapshot(), { headers });
        if (!colors.csrfMatches(request.headers.get('X-Quota-Settings-CSRF')) || !/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) return Response.json({ error: 'forbidden' }, { status: 403, headers });
        const raw = await readSettingsPayload(request);
        if (raw.action === 'saveDisplaySettings') {
          if (Object.keys(raw).some(key => !['action', 'greenMin', 'orangeMin', 'dockStyle'].includes(key))) throw Object.assign(new Error('invalid-request'), { code: 'invalid-request' });
          await colors.save({ greenMin: raw.greenMin, orangeMin: raw.orangeMin }, validateDockStyle(raw.dockStyle));
          return Response.json({ ...(await settingsSnapshot()), saved: true, savedItem: 'displaySettings' }, { headers });
        }
        if (raw.action === 'saveDomainAliases') {
          if (!Object.hasOwn(raw, 'domainAliases') || Object.keys(raw).some(key => !['action', 'domainAliases'].includes(key))) throw Object.assign(new Error('invalid-domain-aliases'), { code: 'invalid-domain-aliases' });
          await domainAliases.save(raw.domainAliases);
          return Response.json({ ...(await settingsSnapshot()), saved: true, savedItem: 'domainAliases' }, { headers });
        }
        if (raw.action === 'saveAdminKey') {
          if (Object.keys(raw).some(key => !['action', 'adminKey'].includes(key)) || !validAdminKey(raw.adminKey)) throw Object.assign(new Error('invalid-admin-key'), { code: 'invalid-admin-key' });
          await ctx.credentials.set(ADMIN_KEY_REF, raw.adminKey);
          const status = await adminStatus();
          if (!status.configured) throw Object.assign(new Error('save-failed'), { code: 'save-failed' });
          return Response.json({ ...(await settingsSnapshot()), saved: true, savedItem: 'adminKey' }, { headers });
        }
        const value = raw.action === undefined ? raw : (() => { throw Object.assign(new Error('invalid-thresholds'), { code: 'invalid-thresholds' }); })();
        await colorOperation({ action: 'set', ...value });
        return Response.json({ ...(await settingsSnapshot()), saved: true, savedItem: 'colorThresholds' }, { headers });
      } catch (cause) {
        const allowed = ['invalid-thresholds', 'invalid-dock-style', 'invalid-domain-aliases', 'invalid-admin-key', 'admin-credential-error', 'invalid-request', 'settings-unavailable', 'settings-conflict', 'save-failed'];
        const code = allowed.includes(cause?.code) ? cause.code : 'save-failed';
        return Response.json({ error: code }, { status: ['invalid-thresholds', 'invalid-dock-style', 'invalid-domain-aliases', 'invalid-admin-key', 'invalid-request'].includes(code) ? 400 : code === 'settings-conflict' ? 409 : 503, headers });
      }
    },
  }));
  ctx.effect(() => ctx.tools.register({
    name: 'quota_color_settings',
    description: 'Read or persist remaining-quota color thresholds for every session in the current profile. Colors stay fixed green/orange/red; only percentage boundaries change.',
    deferLoading: true,
    parameters: { type: 'object', properties: {
      action: { type: 'string', enum: ['read', 'set'], description: 'Default read. Set persists both boundaries.' },
      greenMin: { type: 'integer', description: 'For set: green when remaining percentage is at least this value; 1–100 and greater than orangeMin.' },
      orangeMin: { type: 'integer', description: 'For set: orange at or above this value but below greenMin; 0–99. Below this is red.' },
    }, additionalProperties: false },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    timeoutMs: 15_000,
    isConcurrencySafe: args => args?.action !== 'set',
    async execute(args) {
      try { return { ok: true, ...await colorOperation(args ?? {}) }; }
      catch (cause) { return { ok: false, error: ['invalid-thresholds', 'settings-unavailable', 'settings-conflict', 'save-failed'].includes(cause?.code) ? cause.code : 'save-failed' }; }
    },
  }));
  const operation = async ({ refresh = false, provider } = {}) => {
    if (typeof refresh !== 'boolean' || (provider !== undefined && (typeof provider !== 'string' || provider.length > 200))) throw new Error('Invalid quota request');
    return manager.snapshot({ refresh, provider });
  };
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/provider-quota', methods: ['GET', 'POST'], requestBody: 'buffered',
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === 'POST' && Number(request.headers.get('content-length') || 0) > 1024) return new Response(null, { status: 413 });
      try {
        const result = await operation({ refresh: request.method === 'POST', provider: url.searchParams.get('provider') || undefined });
        return Response.json({ ...result, dockStyle: colors.dockStyle }, { headers: { 'Cache-Control': 'no-store' } });
      } catch {
        return Response.json({ error: 'quota-service-unavailable' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
      }
    },
  }));
  ctx.effect(() => ctx.tools.register({
    name: 'provider_quota',
    description: 'Read balances and subscription quota windows for providers configured in this app. Returns normalized balances, subscription windows, OpenAI organization month-to-date API spend, freshness and per-provider errors; never returns credentials. Spend is not remaining balance.',
    parameters: {
      type: 'object', properties: {
        provider: { type: 'string', description: 'Optional exact provider route ID from an earlier result; omit for all configured providers.' },
        refresh: { type: 'boolean', description: 'Request a refresh instead of a recent success cache. Default false; cooldowns and error backoff still apply.' },
      }, additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    timeoutMs: 60_000,
    isConcurrencySafe: () => true,
    execute: args => operation(args ?? {}),
  }));
}
