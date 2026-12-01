import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyState } from '../src/core';
import { validateLoadedState } from '../src/storage';
import { currentAppearanceTheme, patchAppearanceSettings, PRESETS } from '../src/core/appearance';

test('legacy archives gain appearance defaults without altering records or background', () => {
  const state = emptyState();
  const { appearance, ...legacySettings } = state.settings;
  const legacy = { ...state, settings: legacySettings };
  assert.deepEqual(validateLoadedState(legacy), state);
});

test('JSON reload preserves all appearance controls and built-in image', () => {
  for (const scope of ['records', 'full', 'header', 'side'] as const) {
    for (const palette of ['midnight', 'violet', 'rose'] as const) {
      const state = emptyState();
      state.settings.background = 'builtin:castorice';
      state.settings.backgroundOpacity = 72;
      state.settings.appearance = { scope, palette, panelOpacity: 41, cardOpacity: 73, blur: 3, positionX: 78, positionY: 32 };
      assert.deepEqual(validateLoadedState(JSON.parse(JSON.stringify(state))), state);
    }
  }
});

test('invalid appearance values normalize and arbitrary appearance fields are removed', () => {
  const state = emptyState();
  const input = { ...state, settings: { ...state.settings, appearance: { scope: 'invalid', palette: 'invalid', panelOpacity: -30, cardOpacity: 300, blur: Infinity, positionX: '70', positionY: null, authkey: 'secret' } } };
  const renderer = validateLoadedState(input);
  assert.equal(renderer.settings.appearance.panelOpacity, 0);
  assert.equal(renderer.settings.appearance.cardOpacity, 100);
  assert.equal(JSON.stringify(renderer).includes('secret'), false);
});

test('each theme remembers every control across switches and JSON reloads', () => {
  let settings = emptyState().settings;
  settings.background = 'data:image/png;base64,YQ==';
  const expected = new Map();
  const originalPresets = structuredClone(PRESETS);
  for (const [index, preset] of PRESETS.entries()) {
    settings = patchAppearanceSettings(settings, { appearanceTheme: preset.id });
    assert.equal(settings.backgroundOpacity, preset.opacity);
    assert.deepEqual(settings.appearance, preset.appearance);
    settings = patchAppearanceSettings(settings, { backgroundOpacity: 21 + index, appearance: { scope: 'side', palette: 'rose', panelOpacity: 31 + index, cardOpacity: 41 + index, blur: 5 + index, positionX: 61 + index, positionY: 71 + index } });
    assert.equal(currentAppearanceTheme(settings).id, preset.id);
    expected.set(preset.id, { backgroundOpacity: settings.backgroundOpacity, appearance: structuredClone(settings.appearance) });
  }
  settings = validateLoadedState(JSON.parse(JSON.stringify({ ...emptyState(), settings }))).settings;
  for (const preset of [...PRESETS].reverse()) {
    settings = patchAppearanceSettings(settings, { appearanceTheme: preset.id });
    assert.deepEqual({ backgroundOpacity: settings.backgroundOpacity, appearance: settings.appearance }, expected.get(preset.id));
    assert.equal(settings.background, 'data:image/png;base64,YQ==');
  }
  assert.deepEqual(PRESETS, originalPresets);
});

test('resetting a theme replaces only its saved parameters and survives switching back', () => {
  for (const preset of PRESETS) {
    let settings = patchAppearanceSettings(emptyState().settings, { appearanceTheme: preset.id });
    settings = patchAppearanceSettings(settings, { backgroundOpacity: 17, appearance: { ...settings.appearance, blur: 9, panelOpacity: 22 } });
    const other = PRESETS.find(p => p.id !== preset.id)!;
    settings = patchAppearanceSettings(settings, { appearanceTheme: other.id });
    settings = patchAppearanceSettings(settings, { backgroundOpacity: 23 });
    settings = patchAppearanceSettings(settings, { appearanceTheme: preset.id });
    const otherProfile = structuredClone(settings.appearanceProfiles![other.id]);
    settings = patchAppearanceSettings(settings, { appearanceTheme: preset.id, backgroundOpacity: preset.opacity, appearance: { ...preset.appearance } });
    assert.equal(currentAppearanceTheme(settings).id, preset.id);
    assert.deepEqual(settings.appearanceProfiles![other.id], otherProfile);
    settings = patchAppearanceSettings(settings, { appearanceTheme: other.id });
    assert.equal(settings.backgroundOpacity, 23);
    settings = patchAppearanceSettings(settings, { appearanceTheme: preset.id });
    assert.equal(settings.backgroundOpacity, preset.opacity);
    assert.deepEqual(settings.appearance, preset.appearance);
  }
});

test('legacy customized controls are retained on first switch without adding metadata on load', () => {
  for (const preset of PRESETS) {
    const state = emptyState();
    state.settings.backgroundOpacity = 19;
    state.settings.appearance = { ...preset.appearance, positionX: 24, blur: 8 };
    const loaded = validateLoadedState(JSON.parse(JSON.stringify(state)));
    assert.deepEqual(loaded, state);
    assert.equal(currentAppearanceTheme(loaded.settings).id, preset.id);
    let settings = patchAppearanceSettings(loaded.settings, { appearanceTheme: PRESETS.find(p => p.id !== preset.id)!.id });
    settings = patchAppearanceSettings(settings, { appearanceTheme: preset.id });
    assert.deepEqual(settings.appearance, state.settings.appearance);
    assert.equal(settings.backgroundOpacity, 19);
  }
});

test('opacity changes are remembered even when the background is disabled', () => {
  let settings = patchAppearanceSettings(emptyState().settings, { appearanceTheme: 'sakura' });
  settings = patchAppearanceSettings(settings, { background: '' });
  settings = patchAppearanceSettings(settings, { backgroundOpacity: 0 });
  assert.equal(currentAppearanceTheme(settings).id, 'sakura');
  settings = patchAppearanceSettings(settings, { appearanceTheme: 'glass' });
  settings = patchAppearanceSettings(settings, { appearanceTheme: 'sakura' });
  assert.equal(settings.backgroundOpacity, 0);
  assert.equal(settings.background, '');
});

test('saved theme profiles normalize bounded fields and remove unknown data', () => {
  const state = emptyState();
  const input = { ...state, settings: { ...state.settings, appearanceTheme: 'unknown', appearanceProfiles: { sakura: { backgroundOpacity: -8, appearance: { blur: 900, panelOpacity: '42', authkey: 'secret' }, authkey: 'secret' }, glass: { backgroundOpacity: null, appearance: null }, banner: [], unknown: { authkey: 'secret' } } } };
  const settings = validateLoadedState(input).settings;
  assert.equal(settings.appearanceTheme, undefined);
  assert.deepEqual(Object.keys(settings.appearanceProfiles!), ['glass', 'sakura']);
  const sakura = PRESETS.find(p => p.id === 'sakura')!;
  assert.deepEqual(settings.appearanceProfiles!.sakura, { backgroundOpacity: 0, appearance: { ...sakura.appearance, blur: 20 } });
  const glass = PRESETS.find(p => p.id === 'glass')!;
  assert.deepEqual(settings.appearanceProfiles!.glass, { backgroundOpacity: glass.opacity, appearance: glass.appearance });
  assert.equal(JSON.stringify(settings).includes('secret'), false);
});
