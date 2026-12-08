import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
const pure = source.split('// BEGIN PURE LAYOUT')[1]?.split('// END PURE LAYOUT')[0];
assert.ok(pure);
const { requestProviderReasoningModels, providerReasoningCapabilities, verifiedModelReasoningCapability, manualModelReasoningCapability, manualReasoningTarget, providerReasoningIssue, providerModelDraftRow, providerModelDraftValue } = vm.runInNewContext(`${pure}\n({requestProviderReasoningModels,providerReasoningCapabilities,verifiedModelReasoningCapability,manualModelReasoningCapability,manualReasoningTarget,providerReasoningIssue,providerModelDraftRow,providerModelDraftValue})`, { URL });
const { withModelEffortDefaults, requestModelEffortDefaults } = vm.runInNewContext(pure + '\n({ withModelEffortDefaults, requestModelEffortDefaults })', { URL, URLSearchParams });
const normalize = value => JSON.parse(JSON.stringify(value));
const literal = value => ({ type: 'const', value });
const union = (...list) => ({ type: 'union', list });
const shape = (levels, allowNull = true) => union(literal(false), {
  type: 'dict', sKey: union(...levels.map(literal)), inner: allowNull ? union({ type: 'string' }, literal(null)) : { type: 'string' },
});
const schema = shape(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const capability = providerReasoningCapabilities(schema);

const sample = {
  id: 'model', name: 'Original', input: ['text'], reasoningEfforts: { off: null, high: 'custom-wire' }, compat: { keep: true },
};

test('Codex save fills only new untouched rows; no Off, ultra or extra write', async () => {
  const modelPath = ['providers', 'openai-codex', 'models'];
  const names = ['gpt-6.2-sol', 'disabled', 'mapped', 'inherit-selected', 'already-saved', 'gpt-6.2-sol-alias'];
  const rows = names.map((id, index) => providerModelDraftRow({ id }, String(index)));
  rows[3].reasoningTouched = true;
  const values = names.map(id => ({ id }));
  values[1].reasoningEfforts = false;
  values[2].reasoningEfforts = { high: 'high' };
  const added = names.filter(id => id !== 'already-saved');
  const ops = [{ op: 'set', path: modelPath, value: values }, { op: 'set', path: ['unrelated'], value: true }];
  const data = names.slice(0, -1).map(id => ({ id, levels: ['off', 'low', 'high', 'ultra'] }));
  const enriched = await withModelEffortDefaults(ops, modelPath, added, rows, capability, 'high', async () => data);
  assert.deepEqual(normalize(enriched[0].value[0]), { id: 'gpt-6.2-sol', reasoningEfforts: { low: 'low', high: 'high' } });
  for (const [i, model] of values.entries()) if (i !== 0) assert.equal(enriched[0].value[i], model);
  assert.equal(enriched[1], ops[1]);
  assert.equal(Object.hasOwn(values[0], 'reasoningEfforts'), false);
  assert.equal(await withModelEffortDefaults(ops, modelPath, added, rows, capability, 'off', async () => data), ops);
  assert.equal(await withModelEffortDefaults(ops, modelPath, added, rows, capability, undefined, async () => { throw Error('unavailable'); }), ops);
  assert.equal(await withModelEffortDefaults(ops, modelPath, added, rows, capability, undefined, async () => [data[0], data[0]]), ops);
  assert.equal(await withModelEffortDefaults(ops, modelPath, [], rows, capability, undefined, () => assert.fail('unexpected lookup')), ops);
});

test('effort default lookup fetches only local fixed metadata and falls back on failure', async () => {
  const signal = new AbortController().signal;
  const data = [{ id: 'gpt-6.2-sol', levels: ['low'] }];
  const lookup = await requestModelEffortDefaults('https://quota.test/', async (url, init) => {
    assert.equal(url.href, 'https://quota.test/api/provider-quota-model-reasoning?provider=anthropic&view=effort-defaults');
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(init.signal, signal);
    return { ok: true, json: async () => ({ defaults: data }) };
  }, 'anthropic', signal);
  assert.equal(lookup, data);
  assert.deepEqual(normalize(await requestModelEffortDefaults('https://quota.test/', async () => ({ ok: false }), 'xai', signal)), []);
  assert.deepEqual(normalize(await requestModelEffortDefaults('https://quota.test/', () => assert.fail('unexpected fetch'), 'custom', signal)), []);
});

test('Anthropic defaults only enable adaptive thinking when the schema permits it and the user has not disabled it', async () => {
  const path = ['providers', 'anthropic', 'models'];
  const id = 'claude-fable-5-2';
  const models = [{ id, compat: { allowEmptySignature: true } }];
  const ops = [{ op: 'set', path, value: models }];
  const rows = models.map((model, i) => providerModelDraftRow(model, String(i)));
  const load = async () => [{ id, levels: ['off', 'low', 'high', 'max'], adaptiveThinking: true }];
  assert.equal(await withModelEffortDefaults(ops, path, [id], rows, capability, undefined, load), ops);
  const saved = await withModelEffortDefaults(ops, path, [id], rows, capability, 'max', load, true);
  assert.deepEqual(normalize(saved[0].value[0]), { id, compat: { allowEmptySignature: true, forceAdaptiveThinking: true },
    reasoningEfforts: { low: 'low', high: 'high', max: 'max' } });
  assert.deepEqual(models[0].compat, { allowEmptySignature: true });
  models[0].compat.forceAdaptiveThinking = false;
  assert.equal(await withModelEffortDefaults(ops, path, [id], rows, capability, undefined, load, true), ops);
});

test('requires the installed reasoning union and finite literal key dictionary', () => {
  assert.deepEqual(normalize(capability), { levels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], levelsOnly: false, allowBlankOff: true });
  assert.deepEqual(normalize(providerReasoningCapabilities(shape(['medium', 'high'], false))), { levels: ['medium', 'high'], levelsOnly: false, allowBlankOff: false });
  for (const missing of [null, {}, { type: 'boolean' }, union(literal(true), schema.list[1]), union(literal(false), { type: 'dict', sKey: { type: 'string' }, inner: { type: 'string' } }), shape(['off']), shape(['constructor', 'low']), shape(['low', 4])]) {
    assert.equal(providerReasoningCapabilities(missing), null);
  }
});

const verifiedMetadata = (levels, extra = {}) => ({
  status: 'verified', editable: true, wireMode: 'same-name', levels,
  inheritedLevels: [], effectiveLevels: [], reasoningLevelMap: {}, ...extra,
});

test('the reasoning metadata read is route-scoped, safe and rejects unavailable response data', async () => {
  const calls = [];
  const signal = new AbortController().signal;
  const base = 'http://localhost/app/';
  const { models, catalogIds, catalogProtocol } = await requestProviderReasoningModels(base, async (url, options) => {
    calls.push([String(url), options]);
    return { ok: true, json: async () => ({ catalogIds: ['vendor/model'], catalogProtocol: 'openai-responses', models: [
      { id: 'vendor/model', ...verifiedMetadata(['high', 'high'], { wireMode: 'mapped', reasoningLevelMap: { high: 'provider-high', off: null, low: '\u001b', medium: 1 } }), privatePayload: 'not model metadata' },
      { id: 'unconfirmed', ...verifiedMetadata(['high'], { status: 'unknown' }) },
      null,
    ] }) };
  }, 'openrouter', signal);
  assert.equal(calls.length, 1);
  const [[url, { signal: requestSignal, ...options }]] = calls;
  assert.equal(url, `${base}api/provider-quota-model-reasoning?provider=openrouter`);
  assert.equal(requestSignal, signal);
  assert.deepEqual(normalize(options), { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: { Accept: 'application/json' } });
  assert.deepEqual([...catalogIds], ['vendor/model']);
  assert.equal(catalogProtocol, 'openai-responses');
  const confirmed = models.get('vendor/model');
  assert.deepEqual(normalize(confirmed.levels), ['high']);
  assert.deepEqual(normalize(confirmed.reasoningLevelMap), { high: 'provider-high', off: null });
  assert.equal(Object.hasOwn(confirmed, 'privatePayload'), false);
  assert.equal(verifiedModelReasoningCapability(capability, models.get('unconfirmed')), null);
  let errorBodyReads = 0;
  assert.equal(await requestProviderReasoningModels(base, async () => ({ ok: false, json: () => { errorBodyReads++; } }), 'openrouter', signal), null);
  assert.equal(errorBodyReads, 0);
  assert.equal(await requestProviderReasoningModels(base, async () => ({ ok: true, json: async () => ({ models: {} }) }), 'openrouter', signal), null);
});

test('model reasoning controls require verified editable levels for the exact model, not schema alone', () => {
  const verified = verifiedMetadata(['low', 'high']);
  for (const unavailable of [undefined, null, {},
    { ...verified, status: 'unknown' }, { ...verified, status: 'unsupported' },
    { ...verified, editable: false }, { ...verified, editable: 'true' }, { ...verified, wireMode: null },
    { ...verified, levels: 'high' }, { ...verified, levels: [] }, { ...verified, levels: ['future'] }, { ...verified, levels: ['off'] },
    { ...verified, levels: [], inheritedLevels: ['low'], effectiveLevels: ['high'] },
  ]) assert.equal(verifiedModelReasoningCapability(capability, unavailable), null);
  assert.equal(verifiedModelReasoningCapability(null, verified), null);
  assert.deepEqual(normalize(verifiedModelReasoningCapability(capability, verified).levels), ['low', 'high']);
  assert.deepEqual(normalize(verifiedModelReasoningCapability(capability, verifiedMetadata(['xhigh'])).levels), ['xhigh']);
});

test('per-model evidence cannot expand the live schema, and protocol constraints survive intersection', () => {
  const mapping = Object.freeze({ off: null, medium: 'mid', xhigh: 'highest' });
  const verified = verifiedMetadata(Object.freeze(['off', 'medium', 'xhigh']), { wireMode: 'mapped', reasoningLevelMap: mapping });
  const narrowed = verifiedModelReasoningCapability(providerReasoningCapabilities(shape(['off', 'medium', 'max'])), verified);
  assert.deepEqual(normalize(narrowed.levels), ['off', 'medium']);
  assert.equal(narrowed.allowBlankOff, true);
  assert.equal(narrowed.levelMap.off, null);
  assert.equal(narrowed.levelMap.medium, 'mid');
  assert.equal(narrowed.levelsOnly, false);
  const geminiSchema = providerReasoningCapabilities(shape(['off', 'medium', 'xhigh'], false), 'google-generative-ai');
  const gemini = verifiedModelReasoningCapability(geminiSchema, verifiedMetadata(['off', 'medium', 'xhigh']));
  assert.deepEqual(normalize(gemini.levels), ['medium']);
  assert.equal(gemini.levelsOnly, true);
  assert.equal(gemini.allowBlankOff, false);
});

test('opening, editing another field and serializing an untouched row preserve existing reasoning and compat', () => {
  const sourceRow = providerModelDraftRow(sample, 'model-0');
  assert.equal(sourceRow.reasoningMode, 'custom');
  assert.deepEqual(normalize(providerModelDraftValue({ ...sourceRow, name: 'Edited', nameTouched: true })), { ...sample, name: 'Edited' });
  assert.equal(providerReasoningIssue([sourceRow], null), null);
  const partial = { ...sample, reasoningEfforts: { high: 'high', futureLevel: 'new' } };
  const unknown = providerModelDraftRow(partial, 'model-1');
  assert.equal(providerReasoningIssue([unknown], capability), null);
  assert.deepEqual(normalize(providerModelDraftValue(unknown)), partial);
  assert.equal(providerModelDraftRow({ id: 'i' }, 'inherit').reasoningMode, 'inherit');
  assert.equal(providerModelDraftRow({ id: 'd', reasoningEfforts: false }, 'disabled').reasoningMode, 'disabled');
});

test('save distinguishes explicit inherit, disable and configured wire values', () => {
  const row = { ...providerModelDraftRow(sample, 'model-0'), reasoningTouched: true };
  const { reasoningEfforts, ...withoutReasoning } = sample;
  assert.deepEqual(normalize(providerModelDraftValue({ ...row, reasoningMode: 'inherit' })), withoutReasoning);
  assert.deepEqual(normalize(providerModelDraftValue({ ...row, reasoningMode: 'disabled' })), { ...withoutReasoning, reasoningEfforts: false });
  const custom = { ...row, reasoningEntries: { off: null, medium: 'explicit-wire' } };
  assert.deepEqual(normalize(providerModelDraftValue(custom)), { ...withoutReasoning, reasoningEfforts: { off: null, medium: 'explicit-wire' } });
  assert.equal(providerReasoningIssue([custom], capability), null);
  assert.deepEqual(sample.reasoningEfforts, reasoningEfforts);
});

test('selected blank levels serialize to their names while off and explicit aliases retain their meanings', () => {
  const row = { ...providerModelDraftRow(sample, 'model-0'), reasoningTouched: true,
    reasoningEntries: { off: null, low: '', medium: ' \t ', high: ' explicit-wire\t' } };
  assert.equal(providerReasoningIssue([row], capability), null);
  assert.deepEqual(normalize(providerModelDraftValue(row).reasoningEfforts), { off: null, low: 'low', medium: 'medium', high: 'explicit-wire' });
  assert.equal(row.reasoningEntries.low, '');
  assert.equal(row.reasoningEntries.high, ' explicit-wire\t');
  assert.equal(Object.hasOwn(providerModelDraftValue(row).reasoningEfforts, 'max'), false);
  const stringOnly = providerReasoningCapabilities(shape(['off', 'high'], false));
  const ordinaryOff = { ...row, reasoningEntries: { off: '', high: '' } };
  assert.equal(providerReasoningIssue([ordinaryOff], stringOnly), null);
  assert.deepEqual(normalize(providerModelDraftValue(ordinaryOff).reasoningEfforts), { off: 'off', high: 'high' });
});

test('validation blocks malformed touched mappings and fails closed if schema is withdrawn', () => {
  const row = { ...providerModelDraftRow(sample, 'model-0'), reasoningTouched: true };
  const expected = { kind: 'reasoning', index: 1, field: 'reasoningEfforts' };
  for (const reasoningEntries of [{}, { off: null }, { medium: null }, { medium: 1 }, { typo: 'high' }]) {
    assert.deepEqual(normalize(providerReasoningIssue([{}, { ...row, reasoningEntries }], capability)), expected);
  }
  assert.deepEqual(normalize(providerReasoningIssue([{}, row], null)), expected);
  assert.equal(providerReasoningIssue([{ ...row, reasoningMode: 'inherit' }], capability), null);
  assert.equal(providerReasoningIssue([{ ...row, reasoningMode: 'disabled' }], capability), null);
  assert.deepEqual(normalize(providerReasoningIssue([{}, row], providerReasoningCapabilities(shape(['off', 'high'], false)))), expected);
});

test('a wire mapping allowed for one model cannot validate a different or unknown model', () => {
  const discoveryOnly = providerModelDraftRow({ id: 'unknown-model', reasoningEfforts: { high: 'unchanged' } }, 'unknown');
  const first = { ...providerModelDraftRow({ id: 'high-model' }, 'high'), reasoningMode: 'custom', reasoningEntries: { high: 'provider-high' }, reasoningTouched: true };
  const second = { ...first, id: 'low-model', draftKey: 'low' };
  const evidence = new Map([
    ['high-model', verifiedMetadata(['high'], { wireMode: 'mapped', reasoningLevelMap: { high: 'provider-high' }, inheritedReasoningLevelMap: { high: 'high' } })],
    ['low-model', verifiedMetadata(['low'], { wireMode: 'mapped', reasoningLevelMap: { low: 'provider-low' } })],
  ]);
  const resolve = row => verifiedModelReasoningCapability(capability, evidence.get(row.id));
  const expected = { kind: 'reasoning', index: 1, field: 'reasoningEfforts' };
  assert.equal(providerReasoningIssue([first, discoveryOnly], resolve), null);
  assert.equal(providerReasoningIssue([{ ...first, reasoningEntries: { high: 'high' } }], resolve), null, 'verified catalog wire remains available');
  assert.deepEqual(normalize(providerReasoningIssue([{ ...first, reasoningEntries: { high: 'invented-wire' } }], resolve)), { ...expected, index: 0 });
  assert.deepEqual(normalize(providerReasoningIssue([first, second], resolve)), expected);
  assert.deepEqual(normalize(providerReasoningIssue([first, { ...discoveryOnly, reasoningTouched: true }], resolve)), expected);
  assert.equal(providerReasoningIssue([first, { ...second, reasoningEntries: { low: 'provider-low' } }], resolve), null);
});

test('an explicitly selected Gemini protocol obeys the installed client wire-level restrictions', () => {
  const gemini = providerReasoningCapabilities(schema, 'google-generative-ai');
  assert.deepEqual(normalize(gemini.levels), ['minimal', 'low', 'medium', 'high']);
  const row = { ...providerModelDraftRow(sample, 'model-0'), reasoningTouched: true, reasoningEntries: { high: 'high' } };
  assert.equal(providerReasoningIssue([row], gemini), null);
  assert.deepEqual(normalize(providerReasoningIssue([{ ...row, reasoningEntries: { high: 'highest' } }], gemini)), { kind: 'reasoning', index: 0, field: 'reasoningEfforts' });
  const oldMapping = { ...row, reasoningTouched: false, reasoningEntries: { off: null, high: 'highest' } };
  assert.equal(providerReasoningIssue([oldMapping], gemini), null);
  assert.deepEqual(normalize(providerReasoningIssue([oldMapping], gemini, true)), { kind: 'reasoning', index: 0, field: 'reasoningEfforts' });
});

const outside = {
  id: 'vendor/new', namespace: 'llm-pi-ai', declared: false, inheritedIds: new Set(), allowCatalogApi: true,
  catalog: { catalogIds: new Set(['vendor/known']), catalogProtocol: 'openai-codex-responses' },
};

test('manual declaration requires an unlisted ID and a known effort transport', () => {
  const manual = manualModelReasoningCapability(capability, outside);
  assert.deepEqual(normalize(manual), { manual: true, api: 'openai-codex-responses', levels: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], levelsOnly: false });
  for (const override of [{ id: '' }, { id: 'vendor/known' }, { inheritedIds: new Set(['vendor/new']) },
    { catalog: null }, { allowCatalogApi: false }, { catalog: { ...outside.catalog, catalogProtocol: null } },
    { explicitApi: 'anthropic-messages' }, { explicitApi: 'openai-completions' }, { namespace: 'other' }]) {
    assert.equal(manualModelReasoningCapability(capability, { ...outside, ...override }), null);
  }
  assert.deepEqual(normalize(manualModelReasoningCapability(providerReasoningCapabilities(shape(['off', 'high'])), {
    ...outside, declared: true, catalog: null, explicitApi: 'openai-responses',
  }).levels), ['high']);
  assert.ok(manualModelReasoningCapability(capability, { ...outside, explicitApi: 'openai-completions',
    compat: { thinkingFormat: 'deepseek', supportsReasoningEffort: true },
  }));
  const stamp = manualReasoningTarget('codex', 'https://example.invalid', manual, outside.id);
  assert.equal(stamp, manualReasoningTarget('codex', 'https://example.invalid', manual, ' vendor/new '));
  for (const next of [
    manualReasoningTarget('other', 'https://example.invalid', manual, outside.id),
    manualReasoningTarget('codex', 'https://other.invalid', manual, outside.id),
    manualReasoningTarget('codex', 'https://example.invalid', { ...manual, api: 'openai-responses' }, outside.id),
    manualReasoningTarget('codex', 'https://example.invalid', manual, 'vendor/other'),
    manualReasoningTarget('codex', 'https://example.invalid', null, outside.id),
  ]) assert.notEqual(next, stamp);
});

test('the manual panel starts empty and saves selected non-Off levels on a new model row', () => {
  const panel = source.split('function ProviderModelReasoning(')[1].split('function ProviderQuotaNavIcon(')[0];
  const render = vm.runInNewContext(pure + '\n(function ProviderModelReasoning(' + panel + ')', {
    React: { Fragment: 'fragment' }, t: key => key, h: (tag, props, ...children) => ({ tag, props, children }),
  });
  const walk = item => !item?.tag ? [] : [item, ...item.children.flatMap(walk)];
  const manual = manualModelReasoningCapability(capability, outside);
  let row = { ...providerModelDraftRow({}, 'new'), id: outside.id };
  const props = () => ({ row, capability: manual, metadata: { effectiveLevels: ['off', 'high'] }, onChange: values => { row = { ...row, ...values }; } });
  const mode = walk(render(props())).find(x => x.tag === 'select');
  assert.ok(mode.children.some(x => x.children.includes('providerManagerReasoningManual')));
  mode.props.onChange({ target: { value: 'custom' } });
  assert.deepEqual(normalize(row.reasoningEntries), {});
  assert.ok(providerReasoningIssue([row], manual));
  const controls = walk(render(props()));
  assert.ok(!controls.some(x => x.children.includes('off')));
  controls.find(x => x.tag === 'label' && x.children.some(y => y?.children?.includes('high')))
    .children[0].props.onChange({ target: { checked: true } });
  assert.equal(providerReasoningIssue([row], manual), null);
  assert.deepEqual(normalize(providerModelDraftValue(row)), { id: outside.id, reasoningEfforts: { high: 'high' } });
  for (const entries of [{ high: 'none' }, { high: '' }, { high: 'invented' }, { off: null, high: 'high' }, { off: 'low', high: 'high' }]) {
    assert.ok(providerReasoningIssue([{ ...row, reasoningEntries: entries }], manual));
  }
  assert.equal(providerReasoningIssue([{ ...row, reasoningEntries: { minimal: 'low' } }], manual), null);
});

test('reasoning UI shows effective levels, keeps unverified models read-only and folds wire aliases', () => {
  const panel = source.split('function ProviderModelReasoning(')[1]?.split('function ProviderQuotaNavIcon(')[0];
  assert.ok(panel);
  assert.match(panel, /metadata\?\.effectiveLevels/);
  assert.match(panel, /!capability \? h\('p',[^\n]+t\('providerManagerReasoningReadOnly'\)/);
  assert.match(panel, /\['inherit', 'Inherit'\]/);
  assert.match(panel, /\['custom', 'Custom'\]/);
  assert.match(panel, /reasoningMode: 'inherit', reasoningEntries: \{\}, reasoningTouched: true/);
  assert.match(panel, /capability\.levels\.map\(level => h\('label'/);
  assert.match(panel, /return verifiedReasoningWires\(capability, level\)\[0\]/);
  assert.match(panel, /options\.map\(wire => h\('option'/);
  assert.match(panel, /!capability\.levelsOnly[\s\S]{0,280}h\('details',[^\n]+t\('providerManagerReasoningAdvanced'\)/);
});

test('the settings navigation icon uses the optional SDK slot', () => {
  assert.match(source, /ctx\.slots\.inject\('settings\.section\.icon', \(\) => ctx\.slots\.register\(\{ name: 'settings\.section\.icon', id: 'provider-quota' \}, ProviderQuotaNavIcon\)\)/);
  assert.match(source, /function ProviderQuotaNavIcon\(\{ size = 16 \}\)[\s\S]{0,350}stroke: 'currentColor'/);
});
