// OpenCode Go gateway directory parsing, pi-ai catalog entries and route-model
// planning. Pure functions only: no network, no settings access, no credentials.
//
// The gateway listing is public and keyless. This plugin never adds a route: it
// makes the models the bundled pi-ai catalog has not caught up with resolvable
// on the existing `opencode-go` route, then edits only that route's model list.

const obj = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = code => { throw Object.assign(new Error(code), { code }); };

export const GATEWAY_HOST = 'opencode.ai';
export const GATEWAY_MODELS_URL = `https://${GATEWAY_HOST}/inference/go/v1/models`;
/** The one route this plugin edits. */
export const ROUTE_ID = 'opencode-go';

/** Gateway protocol key -> pi-ai protocol. */
const PROTOCOLS = Object.freeze({
  'chat-completions': 'openai-completions',
  responses: 'openai-responses',
  messages: 'anthropic-messages',
  'generate-content': 'google-generative-ai',
});
const PROTOCOL_ORDER = Object.freeze(['chat-completions', 'responses', 'messages', 'generate-content']);
const THINKING_LEVELS = Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

const MAX_ROWS = 2000;
const MAX_ID_LENGTH = 200;
const MAX_NAME_LENGTH = 120;
const MAX_CAPACITY = 100_000_000;

/** True for a URL the listing may point a model at. */
export function isGatewayEndpoint(value) {
  if (typeof value !== 'string' || value.length > 300) return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  return url.protocol === 'https:' && url.hostname === GATEWAY_HOST && url.port === ''
    && url.username === '' && url.password === '' && url.search === '' && url.hash === ''
    && (url.pathname === '/inference/go' || url.pathname.startsWith('/inference/go/'));
}

function protocolOf(row, skipped, id) {
  const declared = obj(row.api) ? row.api : null;
  if (!declared) { skipped.push({ id, reason: 'no-protocol' }); return null; }
  const recommended = typeof row.recommended_api === 'string' && Object.hasOwn(PROTOCOLS, row.recommended_api) && obj(declared[row.recommended_api])
    ? row.recommended_api
    : PROTOCOL_ORDER.find(key => obj(declared[key]));
  if (!recommended) { skipped.push({ id, reason: 'unsupported-protocol' }); return null; }
  const endpoint = declared[recommended];
  if (typeof endpoint.base_url !== 'string' || !isGatewayEndpoint(endpoint.base_url)) { skipped.push({ id, reason: 'untrusted-endpoint' }); return null; }
  const api = PROTOCOLS[recommended];
  // The anthropic client appends `/v1/messages` itself, so a declared `/v1` would double the segment.
  const baseURL = api === 'anthropic-messages' ? endpoint.base_url.replace(/\/v1$/, '') : endpoint.base_url;
  const model = obj(row.capabilities) ? row.capabilities : {};
  const wire = obj(endpoint.capabilities) ? endpoint.capabilities : {};
  const reasoning = { ...(obj(model.reasoning) ? model.reasoning : {}), ...(obj(wire.reasoning) ? wire.reasoning : {}) };
  const efforts = Array.isArray(reasoning.effort)
    ? [...new Set(reasoning.effort.filter(level => typeof level === 'string' && THINKING_LEVELS.includes(level)))]
    : [];
  return { api, baseURL, reasoning: reasoning.supported !== false, efforts };
}

function capacity(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_CAPACITY ? value : undefined;
}

function inputModalities(row) {
  const declared = Array.isArray(row.modalities?.input) ? row.modalities.input : [];
  const input = new Set();
  for (const value of declared) {
    if (typeof value !== 'string') continue;
    if (value === 'text' || value.startsWith('image/')) input.add(value === 'text' ? 'text' : 'image');
  }
  return [...input];
}

/**
 * Parse one gateway `/models` listing.
 * @param body - parsed JSON listing (`{data:[…]}`, `{models:[…]}` or an array).
 * @returns `{ models, skipped }`; `models` maps id to a parsed model.
 */
export function parseGatewayDirectory(body) {
  const rows = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : null;
  if (!Array.isArray(rows) || rows.length > MAX_ROWS) invalid('invalid-directory');
  const models = new Map();
  const skipped = [];
  for (const row of rows) {
    const id = typeof row?.id === 'string' ? row.id.trim() : '';
    if (!id || id.length > MAX_ID_LENGTH || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id)) { skipped.push({ id: id.slice(0, MAX_ID_LENGTH) || '(unknown)', reason: 'invalid-id' }); continue; }
    if (models.has(id)) continue;
    if (row.type !== 'chat') { skipped.push({ id, reason: 'not-chat' }); continue; }
    const protocol = protocolOf(row, skipped, id);
    if (!protocol) continue;
    const input = inputModalities(row);
    if (!input.includes('text')) { skipped.push({ id, reason: 'no-text-input' }); continue; }
    const name = typeof row.name === 'string' && row.name.trim() && row.name.trim().length <= MAX_NAME_LENGTH ? row.name.trim() : id;
    const model = { id, name, api: protocol.api, baseURL: protocol.baseURL, input, reasoning: protocol.reasoning, efforts: protocol.efforts };
    const contextWindow = capacity(row.limit?.context);
    const maxTokens = capacity(row.limit?.output);
    if (contextWindow !== undefined) model.contextWindow = contextWindow;
    if (maxTokens !== undefined) model.maxTokens = maxTokens;
    models.set(id, model);
  }
  return { models, skipped };
}

/**
 * Build the pi-ai catalog entry for one parsed model.
 *
 * A sibling entry already shipped for the same protocol on this gateway is the
 * proven endpoint for pi-ai's client, so its base URL wins over the listing's
 * own path. Compat is deliberately left out: pi-ai then applies its own
 * protocol defaults instead of another vendor's quirks, and no price is invented.
 * @param model - one entry from {@link parseGatewayDirectory}.
 * @param sibling - an installed catalog entry of the same route and protocol, when one exists.
 */
export function buildCatalogEntry(model, sibling) {
  const baseUrl = typeof sibling?.baseUrl === 'string' && sibling.baseUrl.length > 0 ? sibling.baseUrl : model.baseURL;
  const entry = {
    id: model.id,
    name: model.name,
    api: model.api,
    provider: ROUTE_ID,
    baseUrl,
    reasoning: model.reasoning,
    input: model.input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    type: 'chat',
  };
  if (model.contextWindow !== undefined) entry.contextWindow = model.contextWindow;
  if (model.maxTokens !== undefined) entry.maxTokens = model.maxTokens;
  if (model.reasoning && model.efforts.length) {
    // Every level is decided explicitly: an absent key means "supported" for the
    // base levels in pi-ai, which would advertise efforts the gateway does not take.
    entry.thinkingLevelMap = Object.fromEntries(THINKING_LEVELS.map(level => [level, model.efforts.includes(level) ? level : null]));
  }
  return entry;
}

const ids = value => (Array.isArray(value) ? value.filter(id => typeof id === 'string' && id.length > 0 && id.length <= MAX_ID_LENGTH) : []);

/**
 * Plan the one settings operation that brings the route's model list in line.
 *
 * Existing entries are never rewritten: the plan only appends `{ id }` for
 * gateway models the catalog can now resolve, and removes ids this plugin
 * appended that the gateway no longer lists. An id the user deleted by hand is
 * remembered as dismissed instead of being added back.
 * @param options.gateway - parsed gateway models.
 * @param options.available - ids the installed catalog resolves for this route.
 * @param options.existingModels - the route's current `models` list.
 * @param options.owned - ids this plugin appended previously.
 * @param options.dismissed - ids the user removed from the route.
 */
export function planRouteModels({ gateway, available, existingModels, owned, dismissed }) {
  const existing = Array.isArray(existingModels) ? existingModels.filter(obj) : [];
  const ownedIds = new Set(ids(owned));
  const dismissedIds = new Set(ids(dismissed));
  const availableIds = available instanceof Set ? available : new Set(ids([...(available ?? [])]));
  const kept = existing.filter(model => !(typeof model.id === 'string' && ownedIds.has(model.id) && !gateway.has(model.id)));
  const present = new Set(kept.map(model => model.id).filter(id => typeof id === 'string'));
  const appended = [];
  const skipped = [];
  const nextDismissed = new Set(dismissedIds);
  // An id this plugin added that is gone from the route was removed by hand: remember
  // that instead of adding it back on every sync.
  for (const id of ownedIds) if (gateway.has(id) && !present.has(id)) nextDismissed.add(id);
  for (const model of gateway.values()) {
    if (present.has(model.id)) { nextDismissed.delete(model.id); continue; }
    if (nextDismissed.has(model.id)) continue;
    if (!availableIds.has(model.id)) { skipped.push({ id: model.id, reason: 'not-in-catalog' }); continue; }
    appended.push(model.id);
  }
  // A stable order keeps successive syncs from rewriting the list for no reason.
  appended.sort();
  const nextModels = [...kept, ...appended.map(id => ({ id }))];
  const nextOwned = [...new Set([...ownedIds, ...appended])].filter(id => gateway.has(id) && nextModels.some(model => model.id === id));
  return {
    ops: appended.length || kept.length !== existing.length ? [{ op: 'set', path: ['providers', ROUTE_ID, 'models'], value: nextModels }] : [],
    owned: nextOwned,
    dismissed: [...nextDismissed].filter(id => gateway.has(id) && !nextModels.some(model => model.id === id)),
    added: appended,
    removed: existing.length - kept.length,
    skipped,
  };
}
