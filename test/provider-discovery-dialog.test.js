import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
const pure = source.split('// BEGIN PURE LAYOUT')[1].split('// END PURE LAYOUT')[0];
const { selectVisibleProviderCandidates, providerDiscoveryChoices, dedupeDiscoveredModels } = vm.runInNewContext(`${pure}\n({selectVisibleProviderCandidates,providerDiscoveryChoices,dedupeDiscoveredModels})`, { URL });
const editor = source.split('function ProviderManagerEditor(')[1].split('function ProviderSettings(')[0];
const help = source.split('function ProviderKeyHelp(')[1].split('function ProviderDiscoveryDialog(')[0];
const dialog = source.split('function ProviderDiscoveryDialog(')[1].split('function ProviderModelIcon(')[0];
const discoverBody = editor.split('async function discover()')[1].split('function applyDiscoverySelection()')[0];
const closeBody = editor.split('function closeDiscovery()')[1].split('React.useEffect')[0];
const applyBody = editor.split('function applyDiscoverySelection()')[1].split('function addFieldOperation')[0];
// Run actual async action functions with injected callbacks, not React hooks or a DOM simulation.
const actions = vm.runInNewContext(`env => {
  const { namespace, namespaceId, discoveryBusy, profileDisabled, isNewCustom, isCustomRoute, routeId, urlText, endpointChanged, protocol, keyDraft, manager, discoveryController, stockCatalog, retentionController, setRetainedModelIds, setRetentionBusy, setRetentionError,
    setDiscoveryOpen, setDiscoveryBusy, setDiscoveryCompleted, setDiscoveryError, setCandidateQuery, setCandidates, setSelectedCandidates, setDiscoveryBaseline,
    retentionBusy, discoveryOpen, useDefaultCatalog, discoveryBaseline, catalogChoiceTouched, inheritedSources, selectionBlocked, selectionChanged,
    selectedCandidateCount, modelRows, candidates, selectedCandidates, readInheritedSources, makeModelDraft, setModelRows, setModelQuery,
    setExpandedModels, setModelDraftNotice, setModelsTouched, setUseDefaultCatalog, setFormError, revealModel } = env;
  function closeDiscovery() ${closeBody}
  async function discover() ${discoverBody}
  function applyDiscoverySelection() ${applyBody}
  return { discover, closeDiscovery, applyDiscoverySelection };
}`, { AbortController, dedupeDiscoveredModels });
const normalize = value => JSON.parse(JSON.stringify(value));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function fixture(discoverModels, overrides = {}) {
  const events = [];
  const env = { namespace: {}, namespaceId: 'test', discoveryBusy: false, profileDisabled: false, modelRows: [], isNewCustom: false, isCustomRoute: false, routeId: 'test-provider', urlText: 'https://models.example.test/v1', protocol: 'openai-completions', keyDraft: '', manager: { discoverModels }, discoveryController: { current: null }, retentionController: { current: null }, stockCatalog: true, ...overrides };
  for (const name of ['setDiscoveryOpen', 'setDiscoveryBusy', 'setDiscoveryCompleted', 'setDiscoveryError', 'setCandidateQuery', 'setCandidates', 'setSelectedCandidates', 'setDiscoveryBaseline', 'setRetainedModelIds', 'setRetentionBusy', 'setRetentionError']) env[name] = value => { events.push([name, value]); };
  return { env, events, ...actions(env) };
}

test('visible-only selection toggles existing models and preserves hidden choices', () => {
  const original = new Set(['hidden-selected', 'visible-existing']);
  const visible = Object.freeze([{ id: 'visible-new' }, { id: 'visible-existing' }]);
  const selected = selectVisibleProviderCandidates(original, visible, true);
  assert.deepEqual([...selected], ['hidden-selected', 'visible-existing', 'visible-new']);
  assert.deepEqual([...original], ['hidden-selected', 'visible-existing']);
  assert.deepEqual([...selectVisibleProviderCandidates(selected, visible, false)], ['hidden-selected']);
  assert.deepEqual([...selectVisibleProviderCandidates(selected, [{ id: 'visible-existing' }], false)], ['hidden-selected', 'visible-new']);
});

test('the picker separates configured models from live results without hiding missing models or duplicating IDs', () => {
  const current = [{ id: 'gemini-old', name: 'Original' }, { id: 'gemini-kept', name: '' }, { id: '' }];
  const found = [{ id: 'gemini-kept', name: 'Listed name' }, { id: 'gemini-new' }];
  const models = normalize(providerDiscoveryChoices(current, found));
  assert.deepEqual(models, [
    { id: 'gemini-old', name: 'Original', existing: true, discovered: false },
    { id: 'gemini-kept', name: 'Listed name', existing: true, discovered: true },
    { id: 'gemini-new', existing: false, discovered: true },
  ]);
  assert.ok(providerDiscoveryChoices(current, []).every(model => model.existing && !model.discovered));
});

test('selection uses only visible model IDs and does not inspect source-private metadata', () => {
  const model = { id: 'model' };
  Object.defineProperty(model, 'source', { get() { throw new Error('private metadata must not be read'); } });
  assert.deepEqual([...selectVisibleProviderCandidates(new Set(), [model, { id: 123 }], true)], ['model']);
});

test('discovery opens the modal before the explicit request and copies only the typed temporary key', async () => {
  let captured;
  const h = fixture(async (...args) => { captured = args; return { kind: 'found', models: [{ id: 'model' }] }; }, { keyDraft: ' temporary-test-key ' });
  await h.discover();
  assert.deepEqual(h.events[0], ['setDiscoveryOpen', true]);
  assert.equal(captured[0], 'test');
  assert.deepEqual(normalize(captured[1]), { provider: 'test-provider', baseURL: 'https://models.example.test/v1', apiKey: 'temporary-test-key' });
  assert.equal(captured[2], h.env.discoveryController.current.signal);
  assert.deepEqual([...h.events.filter(([name]) => name === 'setCandidates').at(-1)[1].map(model => model.id)], ['model']);
  assert.deepEqual(h.events.at(-1), ['setDiscoveryBusy', false]);
});

test('discovery signals an intentionally cleared route endpoint without sending a blank URL', async () => {
  let captured;
  const h = fixture(async (_, request) => { captured = request; return { kind: 'found', source: 'dsh-catalog', reason: 'unsafe-endpoint', models: [] }; }, { urlText: '', endpointChanged: true });
  await h.discover();
  assert.deepEqual(normalize(captured), { provider: 'test-provider', endpointChanged: true });
  assert.deepEqual(normalize(h.events.filter(([name]) => name === 'setDiscoveryCompleted').at(-1)[1]), { source: 'dsh-catalog', reason: 'unsafe-endpoint' });
});

test('cancel aborts the real signal, discards selection and ignores a late successful response', async () => {
  const late = deferred();
  const h = fixture(() => late.promise);
  const pending = h.discover();
  const signal = h.env.discoveryController.current.signal;
  h.closeDiscovery();
  assert.equal(signal.aborted, true);
  late.resolve({ kind: 'found', models: [{ id: 'late-result' }] });
  await pending;
  assert.equal(h.events.some(([name, value]) => name === 'setCandidates' && value.length > 0), false);
  assert.deepEqual(h.events.filter(([name]) => name === 'setDiscoveryBusy').map(([, value]) => value), [true, false]);
  assert.deepEqual(h.events.filter(([name]) => name === 'setDiscoveryOpen').map(([, value]) => value), [true, false]);
  assert.equal(h.events.filter(([name]) => name === 'setSelectedCandidates').at(-1)[1].size, 0);
  assert.equal(h.events.some(([name]) => name === 'setModelsTouched'), false);
});

test('an older canceled query cannot populate or clear the busy state of a newer open modal', async () => {
  const old = deferred(), fresh = deferred();
  let calls = 0;
  const h = fixture(() => ++calls === 1 ? old.promise : fresh.promise);
  const first = h.discover();
  h.closeDiscovery();
  const second = h.discover();
  const count = h.events.length;
  old.resolve({ kind: 'found', models: [{ id: 'old' }] });
  await first;
  assert.equal(h.events.length, count, 'old response produces no callbacks after cancellation');
  fresh.resolve({ kind: 'found', models: [{ id: 'fresh' }] });
  await second;
  assert.deepEqual(h.events.filter(([name, value]) => name === 'setCandidates' && value.length > 0).map(([, value]) => [...value.map(model => model.id)]), [['fresh']]);
  assert.equal(calls, 2);
});

test('busy or unavailable profiles do not open or send discovery requests', async () => {
  for (const override of [{ namespace: null }, { discoveryBusy: true }, { profileDisabled: true }]) {
    const h = fixture(() => { throw new Error('must not query'); }, override);
    await h.discover();
    assert.deepEqual(h.events, []);
  }
});

test('discovery failures expose a fixed error state and never an upstream exception or secret', async () => {
  const h = fixture(async () => { throw new Error('PRIVATE_UPSTREAM_ERROR'); });
  await h.discover();
  assert.ok(h.events.some(([name, value]) => name === 'setDiscoveryError' && value === true));
  assert.equal(JSON.stringify(h.events).includes('PRIVATE_UPSTREAM_ERROR'), false);
  assert.deepEqual(h.events.at(-1), ['setDiscoveryBusy', false]);
});

test('key help is an actual button with hover, focus, click-pinning, Escape and outside dismissal', () => {
  assert.ok(help.includes("h('button', { type: 'button'"));
  assert.ok(help.includes("role: 'tooltip'"));
  assert.ok(help.includes("'aria-describedby': open ? tooltipId : undefined"));
  assert.ok(help.includes('onPointerEnter:'));
  assert.ok(help.includes('onFocus:'));
  assert.ok(help.includes('if (pinned) close(); else setPinned(true)'));
  assert.ok(help.includes('}, 180)'));
  for (const name of ['pointerdown', 'keydown']) {
    assert.ok(help.includes(`document.addEventListener('${name}'`));
    assert.ok(help.includes(`document.removeEventListener('${name}'`));
  }
  assert.ok(help.includes("event.key === 'Escape'"));
  assert.ok(editor.includes("h('label', { htmlFor: apiKeyInputId }"));
  assert.ok(editor.includes('h(ProviderKeyHelp,'));
  assert.ok(editor.includes('disabled: discoveryOpen'));
});

test('native modal owns focus and Escape, closes on cleanup and restores only its own trigger or heading', () => {
  assert.ok(dialog.includes('if (!dialog.open) dialog.showModal()'));
  assert.ok(dialog.includes('if (dialog.open) dialog.close()'));
  assert.ok(dialog.includes('closingRef.current = true'));
  assert.ok(dialog.includes('event.preventDefault(); dismissRef.current()'));
  assert.ok(dialog.includes('if (!closingRef.current && !event.currentTarget.open) dismissRef.current()'));
  assert.ok(dialog.includes('trigger?.isConnected && !trigger.disabled'));
  assert.ok(dialog.includes('fallbackRef.current?.focus'));
  assert.equal(/createPortal|document\.body|querySelector/.test(dialog), false);
  assert.ok(source.includes('.pq-model-dialog:not([open]){display:none}'));
  assert.ok(source.includes('.pq-model-dialog-body{min-height:0;overflow-y:auto;'));
});

test('the modal uses one editable selection and does not persist settings on Apply', () => {
  assert.ok(editor.includes('discoveryOpen ? h(ProviderDiscoveryDialog,'));
  assert.ok(editor.includes('onDismiss: closeDiscovery'));
  assert.ok(editor.includes('checked: selectedCandidates.has(model.id), disabled: selectionBlocked'));
  assert.ok(editor.includes('const selectionBlocked = profileDisabled || discoveryBusy || retentionBusy || hasModelOverrides || nativeReasoningPending || !discoveryBaseline'));
  assert.ok(editor.includes("t('providerManagerDiscoveryNotReturned')"));
  assert.ok(editor.includes("onClick: applyDiscoverySelection"));
  assert.doesNotMatch(editor, /[Ss]hortlist|only selected models|只使用所选模型/);
  assert.ok(closeBody.includes('discoveryController.current?.abort()'));
  assert.equal(/manager\.(?:writeSettings|storeCredential)/.test(applyBody), false);
  assert.ok(applyBody.includes('closeDiscovery()'));
});

test('Google discovery checks current defaults, including those the live listing omits, but not newly found IDs', async () => {
  const h = fixture(async () => ({
    kind: 'found', source: 'live', models: [{ id: 'gemini-kept' }, { id: 'gemini-new' }],
    retainModelIds: ['gemini-kept', 'gemini-existing-only'],
  }), { routeId: 'google', useDefaultCatalog: true, makeModelDraft: model => ({ ...model }) });
  await h.discover();
  assert.deepEqual([...h.events.filter(([name]) => name === 'setSelectedCandidates').at(-1)[1]], ['gemini-kept', 'gemini-existing-only']);
  assert.equal(h.events.some(([name]) => name === 'setModelRows'), false);
});

function selectionFixture(overrides = {}) {
  const discoveryBaseline = Object.freeze([
    { id: 'gemini-kept', contextWindow: '1234', draftKey: 'keep', reasoningTouched: true },
    { id: 'gemini-remove', draftKey: 'remove' }, { id: '', draftKey: 'unsaved' },
    { id: 'gemini-existing-only', draftKey: 'current' },
  ]);
  const candidates = [{ id: 'gemini-kept', contextWindow: 4321 }, { id: 'gemini-new', maxTokens: 345 }];
  let draft = discoveryBaseline;
  let expanded = new Set(discoveryBaseline.map(row => row.draftKey));
  const confirm = fixture(null, {
    discoveryOpen: true, candidates, discoveryBaseline, selectionBlocked: false, selectionChanged: true, selectedCandidateCount: 3,
    selectedCandidates: new Set(['gemini-kept', 'gemini-existing-only', 'gemini-new']),
    setModelRows: value => { draft = value; }, setExpandedModels: update => { expanded = update(expanded); },
    makeModelDraft: model => ({ ...model, draftKey: 'new' }),
    setModelDraftNotice() {}, setModelsTouched() {}, setUseDefaultCatalog() {}, setFormError() {}, setModelQuery() {}, revealModel() {},
    ...overrides,
  });
  return { ...confirm, baseline: discoveryBaseline, draft: () => draft, expanded: () => expanded };
}

test('Apply adds and removes models without overwriting retained drafts or removing a blank manual row', () => {
  const h = selectionFixture();
  h.applyDiscoverySelection();
  assert.deepEqual(Array.from(h.draft(), row => row.id), ['gemini-kept', '', 'gemini-existing-only', 'gemini-new']);
  assert.equal(h.draft()[0], h.baseline[0]);
  assert.equal(h.draft()[3].maxTokens, 345);
  assert.deepEqual([...h.expanded()], ['keep', 'unsaved', 'current']);
  assert.ok(h.events.some(([name, value]) => name === 'setDiscoveryOpen' && !value));
});

test('Apply never stages an empty, unchanged or blocked selection; Cancel leaves a pending choice unapplied', () => {
  for (const overrides of [{ selectedCandidateCount: 0 }, { selectionChanged: false }, { selectionBlocked: true }]) {
    const h = selectionFixture(overrides);
    h.applyDiscoverySelection();
    assert.equal(h.draft(), h.baseline);
  }
  const h = selectionFixture();
  h.closeDiscovery();
  assert.equal(h.draft(), h.baseline);
});

test('closing discovery while waiting for the native baseline cannot initialize a stale selection', async () => {
  const pending = deferred();
  const started = deferred();
  const h = fixture(async () => ({ kind: 'found', source: 'live', models: [] }), {
    useDefaultCatalog: true,
    readInheritedSources: () => { started.resolve(); return pending.promise; },
    makeModelDraft: model => ({ ...model }),
  });
  const fetchModels = h.discover();
  await started.promise;
  h.closeDiscovery();
  pending.resolve([{ id: 'gemini-keep' }]);
  await fetchModels;
  assert.equal(h.events.filter(([name]) => name === 'setDiscoveryBaseline').at(-1)[1], null);
});
