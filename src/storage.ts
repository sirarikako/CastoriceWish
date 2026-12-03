import { DEFAULT_SETTINGS, categories, emptyState, mergeAccounts } from './core';
import type { AppState, Account, WishRecord } from './core/types';
import { normalizeAppearance, normalizeAppearanceProfiles, PRESETS } from './core/appearance';
import { validateLibrary, validateAutoUp, validateCalibrationBackup } from './core/banner-schema.mjs';
import { resolveManifestUrl } from './core/banner-source.mjs';

// Keep the historical key so the CastoriceWish rename preserves browser archives.
const KEY = 'astral-wish-state-v1';
function validCalendarTime(time: string): boolean {
  const parts = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(time);
  if (!parts) return false;
  const [year, month, day, hour, minute, second] = parts.slice(1).map(Number);
  const date = new Date(0); date.setUTCFullYear(year, month - 1, day); date.setUTCHours(hour, minute, second, 0);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day && date.getUTCHours() === hour && date.getUTCMinutes() === minute && date.getUTCSeconds() === second;
}
/** Validate before rendering so damaged local data cannot crash the interface. */
export function validateLoadedState(value: unknown): AppState {
  if (!value || typeof value !== 'object') throw new Error('档案格式错误。');
  const state = value as AppState;
  const settings = state.settings;
  const validImage = (image: unknown) => typeof image === 'string' && (!image || /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(image) || /^https:\/\//.test(image));
  if (state.version !== 1 || !Array.isArray(state.accounts) || state.accounts.length > 100 || !settings ||
      typeof settings.appName !== 'string' || !settings.appName.trim() || settings.appName.length > 80 ||
      !(settings.background === 'builtin:castorice' || validImage(settings.background)) || typeof settings.backgroundOpacity !== 'number' || !Number.isFinite(settings.backgroundOpacity) || settings.backgroundOpacity < 0 || settings.backgroundOpacity > 100 ||
      !settings.avatarOverrides || typeof settings.avatarOverrides !== 'object' || Array.isArray(settings.avatarOverrides) ||
      !Object.values(settings.avatarOverrides).every(validImage) ||
      !(state.updatedAt === null || typeof state.updatedAt === 'string')) throw new Error('档案或设置格式错误。');
  for (const game of ['genshin', 'starrail'] as const) if (typeof settings.gamePaths?.[game] !== 'string' || typeof settings.logPaths?.[game] !== 'string') throw new Error('游戏路径设置损坏。');
  if (settings.appearanceIntroSeen !== undefined && typeof settings.appearanceIntroSeen !== 'boolean') throw new Error('首次外观引导设置损坏。');
  if (settings.accountNames !== undefined && (!settings.accountNames || typeof settings.accountNames !== 'object' || Array.isArray(settings.accountNames) ||
      Object.keys(settings.accountNames).length > 2000 || Object.entries(settings.accountNames).some(([key, name]) =>
        !/^(genshin|starrail):\d{1,30}$/.test(key) || typeof name !== 'string' || name.length > 80))) throw new Error('账号名称设置损坏。');
  for (const account of state.accounts as Account[]) {
    if (!account || !['genshin', 'starrail'].includes(account.game) || typeof account.uid !== 'string' || !/^\d+$/.test(account.uid) ||
        typeof account.lang !== 'string' || !Number.isInteger(account.timezone) || account.timezone < -12 || account.timezone > 14 ||
        !Array.isArray(account.records) || account.records.length > 1000000 ||
        (account.updatedAt !== undefined && (typeof account.updatedAt !== 'string' || account.updatedAt.length > 40 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(account.updatedAt) || !Number.isFinite(Date.parse(account.updatedAt))))) throw new Error('账号信息或更新时间损坏。');
    for (const record of account.records as WishRecord[]) {
      if (!record || typeof record !== 'object') throw new Error('抽卡记录损坏。');
      if (record.autoUp !== undefined) { if (record.rank !== 5) throw new Error('仅五星记录可保存自动 UP 判定。'); validateAutoUp(record.autoUp); }
      if (!record || record.game !== account.game || record.uid !== account.uid || (record.rank !== null && ![3, 4, 5].includes(record.rank)) ||
          typeof record.id !== 'string' || !/^\d{1,19}$/.test(record.id) || !categories(account.game).some(category => category.types.includes(record.gachaType)) ||
          !['itemId', 'name', 'itemType', 'time'].every(key => typeof record[key as keyof WishRecord] === 'string') ||
          !validCalendarTime(record.time) ||
          (record.isUp !== undefined && typeof record.isUp !== 'boolean') ||
          (record.gachaId !== undefined && typeof record.gachaId !== 'string') ||
          (record.count !== undefined && (typeof record.count !== 'string' || !/^[1-9]\d*$/.test(record.count)))) throw new Error('抽卡记录损坏。');
    }
  }
  const { appearanceTheme, appearanceProfiles, ...baseSettings } = settings;
  const theme = PRESETS.find(p => p.id === appearanceTheme)?.id;
  return {
    ...state,
    ...(state.bannerLibrary === undefined ? {} : { bannerLibrary: validateLibrary(state.bannerLibrary) }),
    ...(state.calibrationBackup === undefined ? {} : { calibrationBackup: validateCalibrationBackup(state.calibrationBackup) }),
    settings: {
      ...baseSettings,
      ...(settings.bannerManifestUrl === undefined ? {} : { bannerManifestUrl: resolveManifestUrl(settings.bannerManifestUrl) }),
      appearance: normalizeAppearance(settings.appearance),
      ...(theme === undefined ? {} : { appearanceTheme: theme }),
      ...(appearanceProfiles === undefined ? {} : { appearanceProfiles: normalizeAppearanceProfiles(appearanceProfiles) }),
      appName: settings.appName === '星轨抽卡档案' ? DEFAULT_SETTINGS.appName : settings.appName,
    },
    accounts: mergeAccounts([], state.accounts),
  };
}
export async function loadState(): Promise<AppState> {
  if (window.desktop) { const state = await window.desktop.loadState(); return state ? validateLoadedState(state) : emptyState(); }
  const raw = localStorage.getItem(KEY);
  if (!raw) return emptyState();
  try {
    return validateLoadedState(JSON.parse(raw));
  } catch { throw new Error('本地数据读取失败。为保护原始记录，已暂停保存。请先备份本地数据再恢复。'); }
}
export async function saveState(state: AppState): Promise<void> {
  if (window.desktop) await window.desktop.saveState(state);
  else localStorage.setItem(KEY, JSON.stringify(state));
}
export function download(text: string, name: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const link = document.createElement('a'); link.href = url; link.download = name; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
