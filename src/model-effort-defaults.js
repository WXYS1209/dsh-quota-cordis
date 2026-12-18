import { CODEX_EFFORT_ROWS } from './codex-effort-catalog.js';
import { isSupportedDshVersion } from './version.js';

// Model IDs, modes and levels are provider-specific. These are public metadata,
// not proof that a user's account is entitled to a model. Never infer aliases.
const five = ['low', 'medium', 'high', 'xhigh', 'max'];
const routes = new Map([
  ['openai-codex', { api: 'openai-codex-responses', origin: 'https://chatgpt.com/backend-api', rows: CODEX_EFFORT_ROWS }],
  // https://developers.openai.com/api/docs/models/gpt-6.1-terra.md
  ['openai', { api: 'openai-responses', origin: 'https://api.openai.com/v1', rows: [['gpt-6.1-terra', five]] }],
  // https://docs.grok.com/developers/model-capabilities/text/reasoning.md
  ['xai', { api: 'openai-responses', origin: 'https://api.x.ai/v1', rows: [['grok-4.20-multi-agent', ['low', 'medium', 'high', 'xhigh']]] }],
  // https://platform.claude.com/docs/en/build-with-claude/effort.md
  ['anthropic', { api: 'anthropic-messages', origin: 'https://api.anthropic.com', adaptiveThinking: true,
    rows: [['claude-fable-5-2', five], ['claude-mythos-5-2', five]] }],
]);
export const EFFORT_DEFAULT_ROUTES = Object.freeze([...routes.keys()]);

export async function readModelEffortDefaults({ provider, runtimeVersion, readStockProfile, loadCatalog, signal }) {
  const route = routes.get(provider);
  if (!route || !isSupportedDshVersion(runtimeVersion)) return [];
  signal?.throwIfAborted();
  const stock = await readStockProfile(provider, signal);
  if (!stock || stock.profile?.compat?.supportsMidConvoEffort === true
      || (route.adaptiveThinking && stock.profile?.compat?.forceAdaptiveThinking === false)) return [];
  signal?.throwIfAborted();
  const catalog = await loadCatalog(provider);
  signal?.throwIfAborted();
  if (!catalog?.ok || !catalog.models) return [];
  const rows = catalog.list();
  // DSH can give an unlisted ID the route's API only if its catalog is
  // unanimous. Prove the destination rather than using the provider name alone.
  if (!Array.isArray(rows) || !rows.length || rows.length > 1024
      || rows.some(row => row?.api !== route.api || row.provider !== provider
        || typeof row.baseUrl !== 'string' || row.baseUrl.replace(/\/$/, '') !== route.origin)) return [];
  const installed = new Set(rows.map(row => row.id));
  return route.rows.flatMap(([id, levels]) => installed.has(id) || Object.hasOwn(catalog.models, id)
    ? [] : [{ id, levels: [...levels], ...(route.adaptiveThinking ? { adaptiveThinking: true } : {}) }]);
}
