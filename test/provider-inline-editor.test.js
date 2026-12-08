import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
const pure = source.split('// BEGIN PURE LAYOUT')[1]?.split('// END PURE LAYOUT')[0];
const { providerEditorCompany, providerRetryPolicyBranches, providerRetryPolicyOperations, providerCredentialPlaceholder, isBundledProviderCatalog,
  isStockProviderCatalog, hasProviderModelOverrides, inheritedProviderModelSources, addedProviderModelIds, providerSettingsRefusal, writeProviderWithCatalog,
  providerModelDraftRow, providerReasoningOverrideOperations } = vm.runInNewContext(`${pure}\n({providerEditorCompany,providerRetryPolicyBranches,providerRetryPolicyOperations,providerCredentialPlaceholder,isBundledProviderCatalog,isStockProviderCatalog,hasProviderModelOverrides,inheritedProviderModelSources,addedProviderModelIds,providerSettingsRefusal,writeProviderWithCatalog,providerModelDraftRow,providerReasoningOverrideOperations})`, { URL });
const normal = { dict: { mode: { value: 'normal' }, maxRetries: {}, retryableCodes: {}, backoff: {} } };
const always = { dict: { mode: { value: 'always' }, backoff: {} } };
const retryNode = { list: [normal, always] };
const path = Object.freeze(['providers', 'example', 'retryPolicy']);
const normalize = value => JSON.parse(JSON.stringify(value));
const manager = source.split('function ProviderManager(')[1].split('function ProviderKeyHelp(')[0];
const editor = source.split('function ProviderManagerEditor(')[1].split('function ProviderSettings(')[0];

// Pure state/schema tests and source invariants only: not a React/DOM or visual-page simulation.
test('inline editor pins its original company through regrouping, route removal and conflict refreshes', () => {
  const row = { entry: { provider: 'example', settingsNs: 'test' } };
  const opened = { key: 'company-a', entries: [row] };
  const refreshed = { key: 'company-a', entries: [] };
  assert.equal(providerEditorCompany([refreshed], 'company-a', row, 'edit', opened), opened);
  assert.equal(providerEditorCompany([], 'company-a', row, 'edit', opened), opened);
  assert.equal(providerEditorCompany([refreshed], 'company-a', null, 'edit', opened), refreshed);
  assert.equal(providerEditorCompany([], 'company-a', null, 'edit', opened), null);
  assert.equal(providerEditorCompany([], 'company-a', {}, 'custom', opened), null);
  assert.ok(manager.includes('editingCompanyRef.current = selectedCompany'));
  assert.ok(manager.includes("const isEditing = target === row && formMode !== 'custom'"));
  assert.ok(editor.includes('const liveNamespace = state.namespaces.get(namespaceId)'));
  assert.ok(editor.includes('const namespace = liveNamespace ?? openedNamespace'));
  assert.ok(editor.includes("const readOnly = !state.writable || state.status !== 'ready' || !liveNamespace"));
  assert.ok(editor.includes('if (busy || readOnly || stale || validationKey) return'));
  assert.ok(editor.includes('if (!namespace || discoveryBusy || retentionBusy || profileDisabled) return'));
});

test('editing opens within the same provider article, without returning a replacement page', () => {
  assert.equal(manager.includes('if (target) return'), false);
  assert.ok(manager.includes("className: 'pq-manager-card pq-manager-provider-entry'"));
  assert.ok(manager.includes("h('div', { id: editorId, hidden: !isEditing }, isEditing ? renderEditor() : null)"));
  assert.ok(manager.includes("'aria-expanded': isEditing, 'aria-controls': editorId"));
  assert.match(manager, /disabled: !state\.writable \|\| isEditing \|\| Boolean\(removingId\)/);
  assert.ok(manager.includes("target && formMode === 'custom' ? h('article'"));
  assert.ok(editor.includes('pq-manager-inline-editor'));
  assert.equal(editor.includes("t('providerManagerEditorBack')"), false);
  assert.match(editor, /disabled: busy,[^\n]*onBack\(\)[^\n]*t\('providerManagerCancel'\)/);
});

test('address, retry selector and model catalog live inside one custom-settings fold above the footer', () => {
  const start = editor.indexOf("h('details', { className: 'pq-manager-connection'");
  const footer = editor.indexOf("className: 'pq-manager-actions pq-manager-footer'");
  const fold = editor.slice(start, footer);
  assert.ok(start > editor.indexOf("className: 'pq-manager-form-section'"));
  assert.ok(fold.includes('providerManagerUiBaseUrlLabel'));
  assert.ok(fold.includes('providerManagerRetryPolicy'));
  assert.ok(fold.includes("className: 'pq-manager-model-section'"));
  assert.ok(source.includes('.pq-manager-inline-editor .pq-manager-model-list{display:flex;flex-direction:column;gap:8px}'), 'model rows stay full-width in one vertical list, not the legacy multi-column grid');
  assert.ok(fold.includes('onClick: useDefaultCatalog ? () => { void customizeCatalog(); } : restoreCatalog'));
  assert.ok(fold.includes("t(discoveryBusy ? 'providerManagerUiDiscovering' : 'providerManagerFetchModels')"));
  assert.ok(editor.includes('if (urlInvalid || modelFailure || unknownCatalogModels.length) setConnectionOpen(true)'));
  assert.ok(source.includes("providerManagerConnectionSettings: '自定义设置'"));
});

test('safe credential preview uses only configured public masked metadata, never a secret value', () => {
  const fallback = 'Enter a new key';
  assert.equal(providerCredentialPlaceholder(undefined, fallback), fallback);
  assert.equal(providerCredentialPlaceholder({ configured: false, masked: 'not applicable' }, fallback), fallback);
  assert.equal(providerCredentialPlaceholder({ configured: true, masked: 'prefix-••••' }, fallback), 'prefix-••••');
  for (const masked of [undefined, '', 123, 'x'.repeat(513)]) assert.equal(providerCredentialPlaceholder({ configured: true, masked }, fallback), '••••••••••••••••');
  const credential = { configured: true, masked: '••••' };
  Object.defineProperty(credential, 'value', { get() { throw new Error('secret must not be read'); } });
  assert.equal(providerCredentialPlaceholder(credential, fallback), '••••');
  assert.ok(editor.includes("const [keyDraft, setKeyDraft] = React.useState('')"));
  assert.ok(editor.includes('placeholder: providerCredentialPlaceholder(target.credential'));
  assert.equal(/setKeyDraft\([^)]*(?:credential|masked)/.test(editor), false);
});

test('configured native status can beat an absent convention ref without borrowing past an explicit key ref', () => {
  const code = source.split('const enriched = rows.map(row => {')[1].split('return { ...row, credential')[0];
  const choose = vm.runInNewContext(`(row, credentials) => { ${code}\nreturn credential; }`);
  const missing = { configured: false };
  const present = { configured: true, masked: '••••' };
  const row = { profile: {}, credentialRef: 'CONVENTION', entry: { nativeAuth: { env: ['NATIVE'] } } };
  assert.equal(choose(row, { CONVENTION: missing, NATIVE: present }), present);
  assert.equal(choose(row, { CONVENTION: present, NATIVE: { configured: true } }), present);
  assert.equal(choose({ ...row, profile: { apiKeyEnv: 'EXPLICIT' }, credentialRef: 'EXPLICIT' }, { EXPLICIT: missing, NATIVE: present }), missing);
});

test('retry modes come from schema branches rather than a guessed global list', () => {
  assert.deepEqual(normalize(providerRetryPolicyBranches(retryNode).map(entry => entry.mode)), ['normal', 'always']);
  assert.deepEqual(normalize(providerRetryPolicyBranches(undefined)), []);
  assert.deepEqual(normalize(providerRetryPolicyBranches({ list: [null, {}, normal, normal] }).map(entry => entry.mode)), ['normal']);
  assert.equal(providerRetryPolicyBranches({ list: [{ dict: { mode: { value: 'future' }, custom: {} } }] })[0].mode, 'future');
});

test('retry inheritance only removes an existing user override and does not materialize defaults', () => {
  assert.deepEqual(normalize(providerRetryPolicyOperations(undefined, 'inherit', retryNode, path)), []);
  assert.deepEqual(normalize(providerRetryPolicyOperations({ mode: 'normal', maxRetries: 8 }, 'inherit', retryNode, path)), [{ op: 'unset', path: [...path] }]);
  assert.deepEqual(normalize(providerRetryPolicyOperations(undefined, 'normal', retryNode, path)), [{ op: 'set', path: [...path, 'mode'], value: 'normal' }]);
  assert.deepEqual(normalize(providerRetryPolicyOperations(undefined, 'invalid', retryNode, path)), []);
});

test('switching to always uses leaf operations, drops normal-only overrides and keeps backoff intact', () => {
  const backoff = Object.freeze({ initialDelayMs: 900, maxDelayMs: 20000, jitterRatio: 0.2 });
  const policy = Object.freeze({ mode: 'normal', maxRetries: 8, retryableCodes: Object.freeze(['CUSTOM_CODE']), backoff });
  assert.deepEqual(normalize(providerRetryPolicyOperations(policy, 'always', retryNode, path)), [
    { op: 'set', path: [...path, 'mode'], value: 'always' },
    { op: 'unset', path: [...path, 'maxRetries'] },
    { op: 'unset', path: [...path, 'retryableCodes'] },
  ]);
  assert.equal(policy.backoff, backoff);
  assert.deepEqual(normalize(providerRetryPolicyOperations(policy, 'normal', retryNode, path)), []);
  assert.deepEqual([...path], ['providers', 'example', 'retryPolicy']);
});

test('normal selection preserves existing backoff and omitted-mode user fields without copying inherited values', () => {
  assert.deepEqual(normalize(providerRetryPolicyOperations({ mode: 'always', backoff: { maxDelayMs: 40000 } }, 'normal', retryNode, path)), [{ op: 'set', path: [...path, 'mode'], value: 'normal' }]);
  assert.deepEqual(normalize(providerRetryPolicyOperations({ maxRetries: 12, backoff: { jitterRatio: 0 } }, 'normal', retryNode, path)), [{ op: 'set', path: [...path, 'mode'], value: 'normal' }]);
  assert.ok(editor.includes('schema.getPath(openedNamespace.user'));
  assert.ok(editor.includes('schema.getPath(namespace.base'));
  assert.ok(editor.includes('if (retryTouched && retryNode !== undefined) ops.push(...providerRetryPolicyOperations'));
  assert.ok(editor.includes('manager.writeSettings(namespaceId, writeOps, revision, catalogTarget)'));
  assert.ok(editor.includes('providerManagerRetryAlwaysHint'));
});

test('ordering is UID-based and keyboard-accessible, and filtering cannot silently move hidden rows', () => {
  assert.ok(editor.includes("'aria-keyshortcuts': 'ArrowUp ArrowDown'"));
  assert.ok(editor.includes("if (editorDisabled || useDefaultCatalog || modelQuery.trim()) return"));
  assert.ok(editor.includes('disabled: disabled || Boolean(modelQuery.trim())'));
  assert.ok(editor.includes('modelRows.findIndex(model => model.draftKey === draggedModelKey.current)'));
  assert.ok(editor.includes('modelRows.findIndex(model => model.draftKey === row.draftKey)'));
  assert.ok(editor.includes('moveProviderModelDraftRow(modelRows, from, to)'));
  assert.ok(editor.includes("fieldRef('order')"));
  assert.ok(editor.includes("h(ProviderModelIcon, { name: 'trash' })"));
  assert.ok(editor.includes("h(ProviderModelIcon, { name: expanded ? 'down' : 'right' })"));
});


const stockEntry = Object.freeze({ provider: 'openai', settingsNs: 'llm-pi-ai', declared: false });
const stockPath = ['providers', 'openai'];
const stockModelsPath = [...stockPath, 'models'];
const modelOverridePath = id => [...stockPath, 'modelOverrides', id];
const reasoningPath = id => [...modelOverridePath(id), 'reasoningEfforts'];
function reasoningEdit(id, reasoningMode, reasoningEntries = {}) {
  return Object.freeze({ ...providerModelDraftRow({ id }, `draft-${id}`), reasoningMode,
    reasoningEntries: Object.freeze(reasoningEntries), reasoningTouched: true });
}

test('changing stock reasoning sets only the exact model leaf, never the model list or override dictionary', () => {
  const id = 'vendor/model.v1';
  const saved = Object.freeze({ [id]: Object.freeze({ contextWindow: 40000 }), other: Object.freeze({ reasoningEfforts: false }) });
  const inherited = Object.freeze({ defaultModel: Object.freeze({ reasoningEfforts: Object.freeze({ high: 'base' }) }) });
  const rows = Object.freeze([reasoningEdit(id, 'custom', { off: null, high: '  provider-high  ' }),
    providerModelDraftRow({ id: 'other', reasoningEfforts: false }, 'other')]);
  const effective = Object.freeze({ ...inherited, ...saved });
  const before = JSON.stringify([rows, saved, inherited, effective]);
  assert.deepEqual(normalize(providerReasoningOverrideOperations(stockPath, rows, saved, inherited, effective)), [
    { op: 'set', path: reasoningPath(id), value: { off: null, high: 'provider-high' } },
  ]);
  const alreadyEffective = { ...effective, [id]: { ...saved[id], reasoningEfforts: { high: 'provider-high', off: null } } };
  assert.deepEqual(normalize(providerReasoningOverrideOperations(stockPath, rows, saved, inherited, alreadyEffective)), []);
  assert.equal(JSON.stringify([rows, saved, inherited, effective]), before);
});

test('inheriting stock reasoning unsets only the user-owned leaf if that model has other overrides', () => {
  const id = 'vendor/model.v1';
  const saved = Object.freeze({
    [id]: Object.freeze({ reasoningEfforts: false, compat: Object.freeze({ supportsStore: false }), contextWindow: 40000 }),
    sibling: Object.freeze({ reasoningEfforts: Object.freeze({ low: 'kept' }), maxTokens: 1200 }),
  });
  const inherited = Object.freeze({ [id]: Object.freeze({ reasoningEfforts: Object.freeze({ high: 'base-wire' }) }) });
  const rows = Object.freeze([reasoningEdit(id, 'inherit'), providerModelDraftRow({ id: 'sibling' }, 'sibling')]);
  const before = JSON.stringify([rows, saved, inherited]);
  assert.deepEqual(normalize(providerReasoningOverrideOperations(stockPath, rows, saved, inherited, saved)), [
    { op: 'unset', path: reasoningPath(id) },
  ]);
  assert.equal(JSON.stringify([rows, saved, inherited]), before);
});

test('inheriting a reasoning-only entry restores the inherited entry without overwriting siblings or copying defaults', () => {
  const user = { modified: { reasoningEfforts: false }, sibling: { name: 'Kept' } };
  const inherited = { modified: { reasoningEfforts: { high: 'base' }, contextWindow: 8192 }, inheritedOnly: { reasoningEfforts: { low: 'base' } } };
  const effective = { ...inherited, ...user, modified: { ...inherited.modified, ...user.modified } };
  const rows = [reasoningEdit('modified', 'inherit'), reasoningEdit('inheritedOnly', 'inherit'), reasoningEdit('sibling', 'inherit')];
  // DSH Settings restores the lower layer at the exact unset path; leave unrelated entries alone.
  const expected = [{ op: 'unset', path: modelOverridePath('modified') }];
  assert.deepEqual(normalize(providerReasoningOverrideOperations(stockPath, rows, user, inherited, effective)), expected);
  assert.deepEqual(normalize(providerReasoningOverrideOperations(stockPath, rows, user, undefined, user)), expected);
  assert.deepEqual(normalize(providerReasoningOverrideOperations(stockPath, rows, undefined, inherited, inherited)), []);
});

test('a restored inherited value copied into the profile by Settings is not an override to reset again', () => {
  const inherited = { stock: { reasoningEfforts: { off: null, high: 'base' } } };
  const effective = { stock: { name: 'User name', reasoningEfforts: { high: 'base', off: null } } };
  assert.deepEqual(normalize(providerReasoningOverrideOperations(stockPath, [reasoningEdit('stock', 'inherit')], effective, inherited, effective)), []);
  const changed = { stock: { ...effective.stock, reasoningEfforts: false } };
  assert.deepEqual(normalize(providerReasoningOverrideOperations(stockPath,
    [reasoningEdit('stock', 'custom', { high: 'base', off: null })], changed, inherited, changed)), [
    { op: 'unset', path: reasoningPath('stock') },
  ], 'choosing the inherited mapping again restores it rather than writing another copy');
});

test('stock reasoning operations skip untouched rows, unchanged false values and unsafe model IDs', () => {
  const saved = { unchanged: { reasoningEfforts: false } };
  const rows = [
    providerModelDraftRow({ id: 'untouched', reasoningEfforts: false }, 'untouched'),
    reasoningEdit('unchanged', 'disabled'),
    ...['', ' ', '__proto__', 'prototype', 'constructor'].map(id => reasoningEdit(id, 'disabled')),
  ];
  assert.deepEqual(normalize(providerReasoningOverrideOperations(stockPath, rows, saved, undefined, saved)), []);
});

test('implicit stock models require the complete installed IDs, not platform candidates or empty arrays', () => {
  const baseline = ['native-not-in-platform-list', 'shared'];
  const inherited = Object.freeze([{ id: 'inherited', maxTokens: 200, reasoningEfforts: false, compat: { preserve: true } }]);
  assert.equal(inheritedProviderModelSources(true, undefined, null), null);
  assert.equal(inheritedProviderModelSources(true, [], []), null);
  assert.deepEqual(normalize(inheritedProviderModelSources(true, [], baseline)), baseline.map(id => ({ id })));
  assert.equal(inheritedProviderModelSources(true, inherited, baseline), inherited);
  assert.deepEqual(normalize(inheritedProviderModelSources(false, undefined, null)), []);
  assert.ok(editor.includes('openedUsesNative ? undefined : inheritedCatalog'), 'an explicit empty pi-ai list still means installed models, even over a narrower base');
  assert.ok(editor.includes("if (bundledCatalog && target.useDefaultCatalog && !inheritedSources) { setFormError('providerManagerCatalogRetainFailed'); return; }"));
});

test('catalog preparation eligibility rejects persisted remaps and never clears structural overrides', () => {
  assert.equal(isBundledProviderCatalog(stockEntry, stockPath), true);
  assert.equal(isStockProviderCatalog(stockEntry, stockPath, { headers: {}, retryPolicy: { mode: 'always' } }), true);
  for (const profile of [{ api: 'openai-responses' }, { baseURL: 'https://other.example' }, { headers: { 'x-custom': 'value' } }, { headers: [] }]) {
    assert.equal(isStockProviderCatalog(stockEntry, stockPath, profile), false);
  }
  assert.equal(isStockProviderCatalog({ ...stockEntry, baseURLEnv: ['OPENAI_BASE_URL'] }, stockPath, {}), false);
  assert.equal(isStockProviderCatalog({ ...stockEntry, declared: true }, stockPath, {}), false);
  assert.equal(isStockProviderCatalog(stockEntry, ['not-provider', 'openai'], {}), false);
  assert.equal(hasProviderModelOverrides(undefined, {}, undefined), false);
  for (const override of [{ native: {} }, { native: { name: 'kept' } }, [], null, 'unexpected']) {
    assert.equal(hasProviderModelOverrides({}, override), true);
  }
  assert.ok(editor.includes('!endpointChanged && !protocolChanged'));
  assert.ok(editor.includes("if (hasModelOverrides) { setFormError('providerManagerModelOverridesBlock'); return; }"));
  assert.equal(/op: ['"]unset['"].*overridesPath/.test(editor), false);
});

test('only new IDs in the exact route model-list operation can trigger preparation', () => {
  const previous = [{ id: 'one' }, { id: 'two' }, { id: 'removed' }];
  const ops = [
    { op: 'set', path: ['providers', 'another', 'models'], value: [{ id: 'unrelated' }] },
    { op: 'set', path: stockModelsPath, value: [{ id: 'two' }, { id: 'one', name: 'modified' }, { id: 'new' }] },
  ];
  assert.deepEqual(normalize(addedProviderModelIds(ops, stockModelsPath, previous)), ['new']);
  assert.deepEqual(normalize(addedProviderModelIds([{ op: 'unset', path: stockModelsPath }], stockModelsPath, previous)), []);
  assert.deepEqual(normalize(addedProviderModelIds([{ op: 'set', path: [...stockPath, 'baseURL'], value: 'https://example.test' }], stockModelsPath, previous)), []);
});

test('classification recognizes only the precise typed DSH refusal for the active route and new model', () => {
  const result = { code: 'settings/rejected', details: { ns: 'llm-pi-ai' }, message: 'llm-pi-ai: provider "openai" model "new" needs a baseURL; the installed catalog does not describe this route' };
  const target = { provider: 'openai', modelIds: ['new'] };
  const classify = error => normalize(providerSettingsRefusal(error, 'llm-pi-ai', target));
  assert.deepEqual(classify(result), { kind: 'catalog-missing', modelId: 'new' });
  for (const change of [{ code: 'INVALID_CONFIG' }, { details: {} }, { details: { ns: 'different' } }, { message: result.message + ': PRIVATE-KEY' }, { message: result.message.replace('"openai"', '"other"') }, { message: result.message.replace('"new"', '"another"') }, { message: 'modelOverrides cannot be combined' }]) {
    assert.deepEqual(classify({ ...result, ...change }), { kind: 'refused' });
  }
  assert.deepEqual(classify({ ...result, code: 'settings/conflict' }), { kind: 'conflict' });
});

test('ordinary native and unknown-but-accepted saves stay local, while known missing IDs prepare exactly', async () => {
  const calls = [];
  const write = () => { calls.push('write'); return { kind: 'written' }; };
  const prepare = (...args) => { calls.push(args); return []; };
  await writeProviderWithCatalog(write, prepare, 'openai', ['native'], ['native']);
  await writeProviderWithCatalog(write, prepare, 'openai', ['unknown'], null);
  await writeProviderWithCatalog(write, prepare, 'openai', ['native', 'new-one', 'new-two'], ['native']);
  assert.deepEqual(normalize(calls), ['write', 'write', ['openai', ['new-one', 'new-two']], 'write']);
});

test('a genuine missing-model refusal retries at most once and only for a proven resolution', async () => {
  for (const [first, resolved, expected] of [
    [{ kind: 'catalog-missing', modelId: 'new' }, ['new'], ['write', ['openai', ['new']], 'write']],
    [{ kind: 'catalog-missing', modelId: 'new' }, [], ['write', ['openai', ['new']]]],
    [{ kind: 'catalog-missing', modelId: 'another' }, ['another'], ['write']],
    [{ kind: 'conflict' }, ['new'], ['write']],
    [{ kind: 'refused' }, ['new'], ['write']],
  ]) {
    const calls = [];
    const write = () => { calls.push('write'); return first; };
    await writeProviderWithCatalog(write, (...args) => { calls.push(args); return resolved; }, 'openai', ['new'], null);
    assert.deepEqual(normalize(calls), expected);
  }
});
