import { APP_VERSION } from './version';
import { createUpdateTestStore } from './updateTest/runtime';
import { downloadBusy, emptyDownload, type DownloadState, type UpdateDownloadApi } from './appUpdateDownload';

export const RELEASE_REPOSITORY = 'https://github.com/sirarikako/CastoriceWish.Releases';
export const RELEASE_DOWNLOAD_PAGE = `${RELEASE_REPOSITORY}/releases/latest`;
export const UPDATE_CACHE_KEY = 'castoricewish-app-update-v1';
export const AUTO_CHECK_INTERVAL = 24 * 60 * 60 * 1000;
export interface AppRelease { version: string; tag: string; url: string; notes: string; publishedAt: string | null; }
export interface UpdateState {
  status: 'idle' | 'checking' | 'latest' | 'unpublished' | 'available' | 'error';
  update: AppRelease | null;
  error: string;
  details: 'titlebar' | 'settings' | null;
  download: DownloadState;
}
const versionPattern = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
function versionParts(version: string): bigint[] {
  if (version.length > 80 || !versionPattern.test(version)) throw new Error('发行版本号格式异常。');
  return version.replace(/^v/, '').split('.').map(BigInt);
}
export function compareVersions(left: string, right: string): number {
  const a = versionParts(left), b = versionParts(right);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  return 0;
}
/** Accept only a published stable release and its exact official tag page. Notes stay plain text. */
export function parseRelease(value: unknown): AppRelease | null {
  if (value === null) return null; // Only the transport's explicit no-published-release sentinel.
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('发行信息响应异常。');
  const r = value as Record<string, unknown>;
  if (typeof r.draft !== 'boolean' || typeof r.prerelease !== 'boolean') throw new Error('发行状态响应异常。');
  if (r.draft || r.prerelease) return null;
  if (typeof r.tag_name !== 'string') throw new Error('发行版本号缺失。');
  versionParts(r.tag_name);
  const url = `${RELEASE_REPOSITORY}/releases/tag/${r.tag_name}`;
  if (r.html_url !== url) throw new Error('发行链接未通过官方来源校验。');
  const pages = r.metadata_source === 'github-pages' && r.published_at === null;
  if (!pages && (typeof r.published_at !== 'string' || !Number.isFinite(Date.parse(r.published_at)))) throw new Error('发行时间响应异常。');
  if (r.body !== null && (typeof r.body !== 'string' || r.body.length > 100000)) throw new Error('更新说明响应异常。');
  return { version: r.tag_name.replace(/^v/, ''), tag: r.tag_name, url, notes: (r.body || '').trim() || '此版本暂无更新说明。', publishedAt: pages ? null : r.published_at as string };
}
type CacheStorage = Partial<Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>>;
export interface UpdateOptions {
  currentVersion?: string;
  fetchRelease: () => Promise<unknown>;
  storage?: CacheStorage;
  initialUpdate?: AppRelease | null;
  now?: () => number;
  timeoutMs?: number;
  downloader?: UpdateDownloadApi;
}

/** One store for the title bar and settings; never part of AppState or its save/close queue. */
// Allow both 10-second native requests to finish before the UI watchdog.
export function createAppUpdates({ currentVersion = APP_VERSION, fetchRelease, storage, initialUpdate, now = Date.now, timeoutMs = 22000, downloader }: UpdateOptions) {
  let state: UpdateState = { status: 'idle', update: initialUpdate && compareVersions(initialUpdate.version, currentVersion) > 0 ? initialUpdate : null, error: '', details: null, download: emptyDownload() };
  let lastAttempt: number | null = null;
  let inFlight: Promise<void> | null = null;
  let manualRequested = false;
  const listeners = new Set<() => void>();
  const emit = (patch: Partial<UpdateState>) => { state = { ...state, ...patch }; listeners.forEach(listener => listener()); };
  const transfer = (patch: Partial<DownloadState>) => emit({ download: { ...state.download, ...patch } });
  let task: { id: string; cancelled: boolean } | null = null;
  let readyTaskId: string | null = null;
  // Remove the legacy persistent metadata; new checks stay in this process only.
  try { storage?.removeItem?.(UPDATE_CACHE_KEY); } catch { /* Storage may be unavailable. */ }
  downloader?.onInstallError?.(message => { transfer({ phase: 'error', error: message, confirmInstall: false }); emit({ details: 'titlebar' }); });
  downloader?.onProgress(progress => {
    if (!task || task.cancelled || progress.taskId !== task.id || !downloadBusy(state.download)) return;
    if (!Number.isSafeInteger(progress.received) || !Number.isSafeInteger(progress.total) || progress.received < 0 || progress.total < progress.received) return;
    transfer({ phase: progress.phase, received: progress.received, total: progress.total });
  });
  async function install() {
    const d = state.download;
    if (!downloader || d.phase !== 'ready' || !d.version) return;
    transfer({ phase: 'installing', confirmInstall: false, error: '' });
    readyTaskId = null;
    try { await downloader.install(d.version); }
    catch (error) {
      const failure = error && typeof error === 'object' ? error as { kind?: string; message?: unknown } : null;
      transfer({ phase: 'error', error: typeof failure?.message === 'string' ? failure.message : String(error) });
    }
  }
  async function startDownload() {
    // A check already in flight may change the release identity or clear it.
    if (inFlight) await inFlight;
    if (!state.update || task || state.download.phase === 'installing') return;
    if (state.download.phase === 'ready' && state.download.version === state.update.version) { await install(); return; }
    if (!downloader) { transfer({ phase: 'error', error: '此环境不支持自动更新，请前往 GitHub 下载页。' }); return; }
    const version = state.update.version;
    const current = { id: crypto.randomUUID(), cancelled: false }; task = current;
    emit({ download: { ...emptyDownload(), phase: 'downloading', version } });
    try {
      const artifact = await downloader.download(version, current.id);
      if (current.cancelled) return;
      if (artifact.version !== version) throw Error('下载版本不匹配，已阻止安装。');
      readyTaskId = current.id;
      const background = state.download.background;
      transfer({ phase: 'ready', confirmInstall: background, received: state.download.total });
      if (background) emit({ details: 'titlebar' });
      else await install();
    } catch (error) {
      if (!current.cancelled) transfer({ phase: 'error', error: error instanceof Error ? error.message : String(error) });
    } finally {
      task = null;
      if (current.cancelled) emit({ download: emptyDownload() });
    }
  }
  async function cancelDownload() {
    const current = task;
    if (!current || !downloadBusy(state.download) || state.download.cancelling) return;
    current.cancelled = true; transfer({ cancelling: true, error: '' });
    try { await downloader!.cancel(current.id); }
    catch (error) { current.cancelled = false; transfer({ cancelling: false, error: `取消失败：${error instanceof Error ? error.message : String(error)}` }); }
  }
  function check(mode: 'auto' | 'manual'): Promise<void> {
    if (inFlight) { if (mode === 'manual') manualRequested = true; return inFlight; }
    // Keep release identity stable until this transfer (or deferred install) is resolved.
    if (task || state.download.phase === 'ready' || state.download.phase === 'installing') return Promise.resolve();
    const at = now();
    if (mode === 'auto' && lastAttempt !== null && at >= lastAttempt && at - lastAttempt < AUTO_CHECK_INTERVAL) return Promise.resolve();
    lastAttempt = at;
    manualRequested = mode === 'manual';
    let timer: ReturnType<typeof setTimeout>;
    // Start in a microtask so even synchronous transports share the in-flight lock.
    inFlight = Promise.resolve().then(async () => {
      try {
        const raw = await Promise.race([
          fetchRelease(),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('检查更新超时，请重试。')), timeoutMs); }),
        ]);
        const release = parseRelease(raw);
        const available = release && compareVersions(release.version, currentVersion) > 0;
        const update = available ? release : null;
        emit({ status: available ? 'available' : release ? 'latest' : 'unpublished', update, error: '', details: manualRequested && available ? 'settings' : null });
      } catch (error) {
        // Errors keep a release already confirmed in this process.
        emit({ status: manualRequested ? 'error' : previous.status, error: manualRequested ? (error instanceof Error ? error.message : String(error)) : previous.error });
      } finally { clearTimeout(timer!); inFlight = null; }
    });
    const previous = state;
    emit({ status: 'checking', error: '' });
    return inFlight;
  }
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    check,
    startDownload,
    cancelDownload,
    install,
    async deferInstall() {
      const id = readyTaskId; readyTaskId = null;
      emit({ download: emptyDownload(), details: null });
      if (id) await downloader?.cancel(id);
    },
    showDetails(location: 'titlebar' | 'settings') { if (state.update) emit({ details: location }); },
    dismissDetails() {
      if (state.download.phase === 'ready') {
        const id = readyTaskId; readyTaskId = null;
        emit({ download: emptyDownload(), details: null });
        if (id) void downloader?.cancel(id).catch(error => transfer({ phase: 'error', error: String(error) }));
        return;
      }
      if (downloadBusy(state.download)) transfer({ background: true }); transfer({ confirmInstall: false }); emit({ details: null });
    },
  };
}
export type AppUpdates = ReturnType<typeof createAppUpdates>;
let shared: AppUpdates | undefined;
export function getAppUpdates(): AppUpdates {
  if (!shared) {
    let storage: Storage | undefined;
    try { storage = window.localStorage; } catch { /* Optional cache. */ }
    const options: UpdateOptions = { storage, downloader: window.desktop ? {
      download: (version, taskId) => window.desktop!.downloadAppUpdate(version, taskId),
      cancel: taskId => window.desktop!.cancelAppUpdate(taskId),
      install: version => window.desktop!.installAppUpdate(version),
      onProgress: callback => window.desktop!.onAppUpdateProgress(callback),
      onInstallError: callback => window.desktop!.onAppUpdateInstallError(callback),
    } : undefined, fetchRelease: () => {
      if (!window.desktop) return Promise.reject(new Error('请在 Windows 桌面版中检查程序更新。'));
      return window.desktop.fetchAppRelease();
    } };
    // Vite replaces MODE at build time and removes the entire test module in normal builds.
    shared = import.meta.env?.MODE === 'update-test' ? createUpdateTestStore(options) : createAppUpdates(options);
  }
  return shared;
}
