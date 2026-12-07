import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGatewayDirectory, buildCatalogEntry, planRouteModels, isGatewayEndpoint, ROUTE_ID } from '../src/gateway-catalog.js';

const endpoint = base_url => ({ base_url });
const row = (id, overrides = {}) => ({
  id,
  type: 'chat',
  name: id.toUpperCase(),
  recommended_api: 'chat-completions',
  api: { 'chat-completions': endpoint('https://opencode.ai/inference/go/openai/v1') },
  modalities: { input: ['text', 'image/png'] },
  capabilities: { reasoning: { supported: true, effort: ['low', 'high'] } },
  limit: { context: 1000000, output: 262144 },
  ...overrides,
});

test('the parser keeps chat models, maps protocol and endpoint, and reports every skip', () => {
  const { models, skipped } = parseGatewayDirectory({
    data: [
      row('minimax-m4'),
      row('grok-4.7', { recommended_api: 'responses', api: { responses: endpoint('https://opencode.ai/inference/go/openai/v1') } }),
      row('claude-haiku-5-5', { recommended_api: 'messages', api: { messages: endpoint('https://opencode.ai/inference/go/anthropic/v1') } }),
      row('gemini-4-argon', { recommended_api: 'interactions', api: { interactions: endpoint('https://opencode.ai/inference/go/google/v1beta'), 'generate-content': endpoint('https://opencode.ai/inference/go/google/v1beta') } }),
      { id: 'jev-1.14', type: 'decision' },
      row('no-protocol', { api: undefined }),
      row('bad-endpoint', { api: { 'chat-completions': endpoint('https://evil.example/v1') } }),
      row('no-text', { modalities: { input: ['image/png'] } }),
      row('bad id!'),
    ],
  });
  assert.deepEqual([...models.keys()], ['minimax-m4', 'grok-4.7', 'claude-haiku-5-5', 'gemini-4-argon']);
  assert.deepEqual(models.get('minimax-m4'), {
    id: 'minimax-m4', name: 'MINIMAX-M4', api: 'openai-completions', baseURL: 'https://opencode.ai/inference/go/openai/v1',
    input: ['text', 'image'], reasoning: true, efforts: ['low', 'high'], contextWindow: 1000000, maxTokens: 262144,
  });
  // The anthropic client appends /v1 itself, so the declared /v1 must not survive.
  assert.equal(models.get('claude-haiku-5-5').baseURL, 'https://opencode.ai/inference/go/anthropic');
  // An unsupported recommendation falls back to the first protocol pi-ai can serve.
  assert.equal(models.get('gemini-4-argon').api, 'google-generative-ai');
  assert.deepEqual(skipped, [
    { id: 'jev-1.14', reason: 'not-chat' },
    { id: 'no-protocol', reason: 'no-protocol' },
    { id: 'bad-endpoint', reason: 'untrusted-endpoint' },
    { id: 'no-text', reason: 'no-text-input' },
    { id: 'bad id!', reason: 'invalid-id' },
  ]);
});

test('reasoning follows the gateway, including disabled models and unknown levels', () => {
  const { models } = parseGatewayDirectory([
    row('off-model', { capabilities: { reasoning: { supported: false, effort: ['low'] } } }),
    row('toggle-model', { capabilities: { reasoning: { supported: true } } }),
    row('unknown-levels', { capabilities: { reasoning: { supported: true, effort: ['low', 'turbo', 'off', 'low'] } } }),
    row('endpoint-override', { capabilities: { reasoning: { supported: true, effort: ['low'] } }, api: { 'chat-completions': { base_url: 'https://opencode.ai/inference/go/openai/v1', capabilities: { reasoning: { supported: true, effort: ['medium', 'xhigh'] } } } } }),
  ]);
  assert.equal(models.get('off-model').reasoning, false);
  assert.deepEqual(models.get('off-model').efforts, ['low']);
  assert.deepEqual(models.get('toggle-model').efforts, []);
  assert.deepEqual(models.get('unknown-levels').efforts, ['low', 'off']);
  assert.deepEqual(models.get('endpoint-override').efforts, ['medium', 'xhigh']);
});

test('a malformed or oversized listing is refused instead of partially applied', () => {
  assert.throws(() => parseGatewayDirectory({ data: 'nope' }), { code: 'invalid-directory' });
  assert.throws(() => parseGatewayDirectory(null), { code: 'invalid-directory' });
  assert.throws(() => parseGatewayDirectory(new Array(2001).fill(row('x'))), { code: 'invalid-directory' });
});

test('only official opencode.ai inference endpoints are accepted', () => {
  assert.equal(isGatewayEndpoint('https://opencode.ai/inference/go/openai/v1'), true);
  assert.equal(isGatewayEndpoint('https://opencode.ai/inference/go'), true);
  for (const value of [
    'http://opencode.ai/inference/go/v1', 'https://opencode.ai.evil.example/inference/go/v1', 'https://evil.example/inference/go/v1',
    'https://opencode.ai:8443/inference/go/v1', 'https://user:pw@opencode.ai/inference/go/v1', 'https://opencode.ai/inference/go/v1?x=1',
    'https://opencode.ai/inference/gateway/v1', 'https://opencode.ai/zen/go/v1', 'not-a-url',
  ]) assert.equal(isGatewayEndpoint(value), false, value);
});

test('a catalog entry reuses the proven sibling endpoint and decides every thinking level', () => {
  const { models } = parseGatewayDirectory([row('minimax-m4')]);
  const sibling = { id: 'deepseek-v4-pro', api: 'openai-completions', baseUrl: 'https://opencode.ai/inference/go/v1', compat: { thinkingFormat: 'deepseek' }, cost: { input: 9 } };
  assert.deepEqual(buildCatalogEntry(models.get('minimax-m4'), sibling), {
    id: 'minimax-m4', name: 'MINIMAX-M4', api: 'openai-completions', provider: ROUTE_ID,
    baseUrl: 'https://opencode.ai/inference/go/v1', reasoning: true, input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, type: 'chat',
    contextWindow: 1000000, maxTokens: 262144,
    thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null },
  });
  // Without a sibling the listing's own endpoint is used, still normalised for anthropic.
  const anthropic = parseGatewayDirectory([row('claude-x', { recommended_api: 'messages', api: { messages: endpoint('https://opencode.ai/inference/go/anthropic/v1') } })]).models.get('claude-x');
  assert.equal(buildCatalogEntry(anthropic, undefined).baseUrl, 'https://opencode.ai/inference/go/anthropic');
});

test('a model without declared efforts or capacities still yields a usable entry', () => {
  const { models } = parseGatewayDirectory([row('bare', { capabilities: { reasoning: { supported: true } }, limit: {}, modalities: { input: ['text'] } })]);
  const entry = buildCatalogEntry(models.get('bare'), undefined);
  assert.equal(entry.thinkingLevelMap, undefined);
  assert.equal(entry.contextWindow, undefined);
  assert.equal(entry.maxTokens, undefined);
  assert.deepEqual(entry.input, ['text']);
});

test('planning only appends ids, keeps every existing entry and removes our delisted ids', () => {
  const { models: gateway } = parseGatewayDirectory([row('minimax-m4'), row('kimi-k3')]);
  const existing = [
    { id: 'deepseek-v4-pro', name: 'My DeepSeek', input: ['text'], maxTokens: 1234 },
    { id: 'gone-model', name: 'Gone', input: ['text'] },
    { id: 'hand-added', name: 'Hand added', input: ['text'] },
  ];
  const plan = planRouteModels({ gateway, available: new Set(['minimax-m4', 'kimi-k3']), existingModels: existing, owned: ['gone-model'], dismissed: [] });
  assert.deepEqual(plan.ops, [{ op: 'set', path: ['providers', ROUTE_ID, 'models'], value: [...existing.filter(model => model.id !== 'gone-model'), { id: 'kimi-k3' }, { id: 'minimax-m4' }] }]);
  // The user's own entry is carried over byte for byte, never rewritten.
  assert.deepEqual(plan.ops[0].value[0], existing[0]);
  assert.deepEqual(plan.added, ['kimi-k3', 'minimax-m4']);
  assert.equal(plan.removed, 1);
  assert.deepEqual(plan.owned, ['kimi-k3', 'minimax-m4']);
  assert.deepEqual(plan.dismissed, []);
  assert.deepEqual(plan.skipped, []);
});

test('a model the catalog cannot resolve is skipped, and a dismissed id is not added back', () => {
  const { models: gateway } = parseGatewayDirectory([row('minimax-m4'), row('kimi-k3'), row('mystery')]);
  const plan = planRouteModels({ gateway, available: new Set(['minimax-m4']), existingModels: [], owned: [], dismissed: ['kimi-k3'] });
  assert.deepEqual(plan.added, ['minimax-m4']);
  assert.deepEqual(plan.skipped, [{ id: 'mystery', reason: 'not-in-catalog' }]);
  assert.deepEqual(plan.dismissed, ['kimi-k3']);
  assert.deepEqual(plan.ops[0].value, [{ id: 'minimax-m4' }]);
});

test('a user who deletes one of our ids keeps it deleted, and an unchanged route writes nothing', () => {
  const { models: gateway } = parseGatewayDirectory([row('minimax-m4')]);
  const removed = planRouteModels({ gateway, available: new Set(['minimax-m4']), existingModels: [{ id: 'other' }], owned: ['minimax-m4'], dismissed: [] });
  assert.deepEqual(removed.added, []);
  assert.deepEqual(removed.dismissed, ['minimax-m4']);
  assert.deepEqual(removed.ops, []);

  const unchanged = planRouteModels({ gateway, available: new Set(['minimax-m4']), existingModels: [{ id: 'minimax-m4' }, { id: 'other' }], owned: ['minimax-m4'], dismissed: [] });
  assert.deepEqual(unchanged.ops, []);
  assert.deepEqual(unchanged.owned, ['minimax-m4']);
  assert.deepEqual(unchanged.dismissed, []);
});
