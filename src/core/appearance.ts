import type { AppSettings, AppearanceProfile, AppearanceSettings, AppearanceThemeId } from './types';
import defaults from '../../appearance.defaults.json';
import presets from '../../appearance.presets.json';

export const PRESETS = presets as { id: AppearanceThemeId; name: string; description: string; opacity: number; appearance: AppearanceSettings }[];

// Optional appearance fields are normalized independently so older archives still load.
export function normalizeAppearance(value: unknown, fallback: AppearanceSettings = defaults as AppearanceSettings): AppearanceSettings {
  const a = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const number = (key: 'panelOpacity' | 'cardOpacity' | 'blur' | 'positionX' | 'positionY', max = 100) => typeof a[key] === 'number' && Number.isFinite(a[key]) ? Math.max(0, Math.min(max, a[key] as number)) : fallback[key];
  return {
    scope: ['records', 'full', 'header', 'side'].includes(String(a.scope)) ? a.scope as AppearanceSettings['scope'] : fallback.scope,
    palette: ['midnight', 'violet', 'rose'].includes(String(a.palette)) ? a.palette as AppearanceSettings['palette'] : fallback.palette,
    panelOpacity: number('panelOpacity'), cardOpacity: number('cardOpacity'), blur: number('blur', 20), positionX: number('positionX'), positionY: number('positionY'),
  };
}

export function currentAppearanceTheme(settings: AppSettings) {
  return PRESETS.find(p => p.id === settings.appearanceTheme)
    || PRESETS.find(p => p.opacity === settings.backgroundOpacity && Object.entries(p.appearance).every(([key, value]) => settings.appearance[key as keyof AppearanceSettings] === value))
    || PRESETS.find(p => p.appearance.scope === settings.appearance.scope && p.appearance.palette === settings.appearance.palette)
    || PRESETS.find(p => p.appearance.scope === settings.appearance.scope)
    || PRESETS.find(p => p.id === 'banner')!;
}

export function normalizeAppearanceProfiles(value: unknown): AppSettings['appearanceProfiles'] {
  const profiles: AppSettings['appearanceProfiles'] = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return profiles;
  for (const preset of PRESETS) {
    const profile = (value as Record<string, unknown>)[preset.id];
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) continue;
    const { backgroundOpacity, appearance } = profile as Record<string, unknown>;
    profiles[preset.id] = {
      backgroundOpacity: typeof backgroundOpacity === 'number' && Number.isFinite(backgroundOpacity) ? Math.max(0, Math.min(100, backgroundOpacity)) : preset.opacity,
      appearance: normalizeAppearance(appearance, preset.appearance),
    };
  }
  return profiles;
}

// Capture the live controls before switching, and after every adjustment (including settings-page sliders).
export function patchAppearanceSettings(settings: AppSettings, patch: Partial<AppSettings>): AppSettings {
  if (patch.appearance === undefined && patch.backgroundOpacity === undefined && patch.appearanceTheme === undefined) return { ...settings, ...patch };
  const current = currentAppearanceTheme(settings);
  const target = PRESETS.find(p => p.id === patch.appearanceTheme) || current;
  const snapshot = (source: AppSettings): AppearanceProfile => ({ backgroundOpacity: source.backgroundOpacity, appearance: { ...source.appearance } });
  const profiles = { ...settings.appearanceProfiles, [current.id]: snapshot(settings) };
  const restored = target.id === current.id ? snapshot(settings) : profiles[target.id] || { backgroundOpacity: target.opacity, appearance: { ...target.appearance } };
  const next = { ...settings, ...restored, ...patch, appearanceTheme: target.id };
  return { ...next, appearanceProfiles: { ...profiles, [target.id]: snapshot(next) } };
}
