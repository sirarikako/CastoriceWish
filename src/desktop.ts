import { convertFileSrc, invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { AppState, DesktopApi, SyncResult } from './core/types';
import { trace } from './diagnostics';

/** Narrow transport boundary also used by unit tests without a running WebView. */
export interface DesktopTransport {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  listen<T>(event: string, callback: (event: { payload: T }) => void): Promise<() => void>;
}
interface ActiveSync {
  taskId: string;
  cancelled: boolean;
  done: Promise<void>;
  finish(): void;
}
const cancellationMessage = '同步已取消，原有记录已保留。';

/** Cancels only orchestration. Accepted disk writes remain in saveQueue until settlement. */
export function waitForClose<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('关闭等待已取消或超时；已提交的保存仍会继续，原生层将检查写入是否结束。'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export async function createDesktopApi(transport: DesktopTransport, closeTimeoutMs = 8000): Promise<DesktopApi> {
  const pageGeneration = await transport.invoke<number>('frontend_session');
  let activeSync: ActiveSync | null = null;
  let activeMigration: { done: Promise<void>; finish(): void } | null = null;
  let automaticUpload: Promise<Awaited<ReturnType<DesktopApi['autoUploadGithubSync']>>> | null = null;
  let requiresReload = false;
  let saveQueue = Promise.resolve();
  let closing = false;
  let closeAttempt: { generation: number; controller: AbortController } | null = null;
  let activityGeneration = 0;
  let lastCloseGeneration = 0;
  let recoverySealed = false;
  let healthy = false;
  let fatal = false;
  let healthEpoch = 0;
  const session = crypto.randomUUID();
  const progressCallbacks = new Set<(message: string) => void>();
  const updateCallbacks = new Set<(progress: import('./appUpdateDownload').UpdateProgress) => void>();
  const installErrorCallbacks = new Set<(message: string) => void>();
  const addressCallbacks = new Set<(url: string) => void>();
  const closeCallbacks = new Set<(signal: AbortSignal) => Promise<void>>();
  const reportError = (error: unknown) => {
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('desktop-error', { detail: error instanceof Error ? error.message : String(error) }));
  };
  const fireCommand = (command: string) => { void transport.invoke(command).catch(reportError); };
  const api: DesktopApi = {
    fetchAppRelease: () => transport.invoke('fetch_app_release'),
    downloadAppUpdate: (version, taskId) => transport.invoke('download_app_update', { version, taskId }),
    cancelAppUpdate: taskId => transport.invoke('cancel_app_update', { taskId }),
    installAppUpdate: version => transport.invoke('install_app_update', { version }),
    onAppUpdateProgress: callback => { updateCallbacks.add(callback); return () => { updateCallbacks.delete(callback); }; },
    onAppUpdateInstallError: callback => { installErrorCallbacks.add(callback); return () => { installErrorCallbacks.delete(callback); }; },
    async ready() { const epoch = healthEpoch; await transport.invoke('frontend_ready', { session, pageGeneration }); if (epoch === healthEpoch) { healthy = true; fatal = false; } },
    setTitle: title => transport.invoke('window_set_title', { title }),
    async loadState() {
      if (activeMigration) await activeMigration.done;
      const state = await transport.invoke<AppState | null>('load_state', { session, pageGeneration });
      if (requiresReload && !state) throw new Error('迁入后的档案未能读取，已暂停保存，请检查数据目录后重新启动。');
      requiresReload = false;
      return state;
    },
    async saveState(state) {
      if (recoverySealed) throw new Error('已进入恢复关闭，停止接收新的保存。');
      if (activeMigration || requiresReload) throw new Error('旧档案迁入与重新读取期间暂停保存，请等待完成后重试。');
      trace('save.queued');
      const run = saveQueue.catch(() => {}).then(async () => {
        if (recoverySealed) throw new Error('恢复关闭已取消尚未开始的保存，现有档案保持不变。');
        const started = performance.now(); trace('save.ipc.start');
        try { await transport.invoke<void>('save_state', { state, session, pageGeneration }); trace('save.ipc.done', { ms: performance.now() - started }); }
        catch (error) { trace('save.ipc.failed', { ms: performance.now() - started }); throw error; }
      });
      saveQueue = run;
      await run;
    },
    async importFile() {
      const generation = activityGeneration;
      const result = await transport.invoke<{ text: string; name: string } | null>('import_file');
      return generation === activityGeneration && !closing && !recoverySealed ? result : null;
    },
    exportFile: (text, suggestedName) => transport.invoke('export_file', { text, suggestedName }),
    exportBannerFile: (bytes, format) => transport.invoke('export_banner_file', { bytes: Array.from(bytes), format }),
    choosePath: (kind, game) => transport.invoke('choose_path', { kind, game }),
    async chooseImage() {
      const generation = activityGeneration;
      const result = await transport.invoke<string | null>('choose_image');
      return generation === activityGeneration && !closing && !recoverySealed ? result : null;
    },
    cachedImage: async (source, repair = false) => convertFileSrc(await transport.invoke<string>('cached_image', { source, repair }), 'cw-image'),
    fetchAccountName: (game, uid) => transport.invoke('fetch_account_name', { game, uid }),
    async fetchBannerUpdates(manifestUrl, cachedHashes) {
      const generation = activityGeneration;
      const result = await transport.invoke<Awaited<ReturnType<DesktopApi['fetchBannerUpdates']>>>('fetch_banner_updates', { manifestUrl, cachedHashes });
      if (generation !== activityGeneration || closing || recoverySealed) throw new Error('关闭时已取消卡池检查。');
      return result;
    },
    githubTokenStatus: () => transport.invoke('github_token_status'),
    setGithubToken: token => transport.invoke('set_github_token', { token }),
    githubSyncStatus: () => transport.invoke('github_sync_status'),
    configureGithubSync: (target, token) => transport.invoke('configure_github_sync', { target, ...(token === undefined ? {} : { token }), removeToken: token === null }),
    previewGithubSync: direction => transport.invoke('preview_github_sync', { direction }),
    async autoUploadGithubSync() {
      if (closing || recoverySealed || activeMigration || requiresReload) throw new Error('请先完成当前档案操作，再自动备份。');
      if (automaticUpload) return automaticUpload;
      const task = (async () => {
        await saveQueue;
        if (closing || recoverySealed || activeMigration || requiresReload) throw new Error('当前档案操作已变更，停止自动备份。');
        return await transport.invoke<Awaited<ReturnType<DesktopApi['autoUploadGithubSync']>>>('auto_upload_github_sync', { session, pageGeneration });
      })();
      automaticUpload = task;
      try { return await task; }
      finally { automaticUpload = null; }
    },
    async applyGithubSync(id) {
      if (closing || activeSync || activeMigration || automaticUpload || requiresReload) throw new Error('请先完成当前档案操作，再恢复 GitHub 备份。');
      let finish!: () => void;
      const task = { done: new Promise<void>(resolve => { finish = resolve; }), finish: () => finish() };
      activeMigration = task;
      try {
        await saveQueue;
        // Even an interrupted IPC response may follow a successful atomic restore.
        requiresReload = true;
        return await transport.invoke('apply_github_sync', { id, session, pageGeneration });
      } finally { activeMigration = null; task.finish(); }
    },
    fpsStatus: () => transport.invoke('fps_status'),
    setFps120: enabled => transport.invoke('set_fps_120', { enabled }),
    openDataFolder: () => transport.invoke('open_data_folder'),
    openExternal: url => transport.invoke('open_external', { url }),
    async importLegacyData() {
      if (closing) throw new Error('正在关闭程序，请重新打开后迁入旧档案。');
      if (activeSync) throw new Error('同步任务尚未结束，请完成或取消后迁入旧档案。');
      if (activeMigration || requiresReload) throw new Error('旧档案正在迁入或等待重新读取，请等待完成。');
      if (automaticUpload) throw new Error('GitHub 正在后台自动备份，请稍候再迁入旧档案。');
      let finish!: () => void;
      const task = { done: new Promise<void>(resolve => { finish = resolve; }), finish: () => finish() };
      activeMigration = task;
      try {
        // Saves accepted before this lock must complete before replacing the archive.
        await saveQueue;
        const imported = await transport.invoke<boolean>('import_legacy_data', { session, pageGeneration });
        requiresReload = imported;
        return imported;
      } finally { activeMigration = null; task.finish(); }
    },
    minimize: () => fireCommand('window_minimize'),
    maximize: () => fireCommand('window_maximize'),
    close: () => { void transport.invoke('window_close', { pageGeneration, ...(fatal ? { recovery: true } : {}) }).catch(reportError); },
    onSyncProgress: callback => { progressCallbacks.add(callback); return () => { progressCallbacks.delete(callback); }; },
    onSyncAddress: callback => { addressCallbacks.add(callback); return () => { addressCallbacks.delete(callback); }; },
    onBeforeClose: callback => { closeCallbacks.add(callback); return () => { closeCallbacks.delete(callback); }; },
    async syncGame(game, options) {
      if (closing) throw new Error('正在关闭程序，无法开始新的同步。');
      if (activeMigration || requiresReload) throw new Error('旧档案正在迁入或重新读取，请完成后同步。');
      if (activeSync) throw new Error('已有同步任务正在运行，请等待完成或取消。');
      let finish!: () => void;
      const task: ActiveSync = { taskId: crypto.randomUUID(), cancelled: false, done: new Promise(resolve => { finish = resolve; }), finish: () => finish() };
      activeSync = task;
      try {
        const result = await transport.invoke<SyncResult>('sync_game', { game, options, taskId: task.taskId });
        if (task.cancelled) throw new Error(cancellationMessage);
        return result;
      } catch (error) {
        if (task.cancelled) throw new Error(cancellationMessage);
        throw error;
      } finally {
        if (activeSync === task) activeSync = null;
        task.finish();
      }
    },
    async cancelSync() {
      const task = activeSync;
      if (!task) return;
      task.cancelled = true;
      await transport.invoke('cancel_sync', { taskId: task.taskId });
      await task.done;
    },
  };
  // Subscribe before exposing the bridge so first-load/close events cannot race initialization.
  await transport.listen<{message:string}>('app-update-install-error', ({payload}) => { installErrorCallbacks.forEach(callback => callback(payload.message)); });
  await transport.listen<import('./appUpdateDownload').UpdateProgress>('app-update-progress', ({ payload }) => {
    updateCallbacks.forEach(callback => callback(payload));
  });
  await transport.listen<{ taskId: string; url: string }>('sync-address', ({ payload }) => {
    if (!activeSync || activeSync.cancelled || payload.taskId !== activeSync.taskId) return;
    addressCallbacks.forEach(callback => callback(payload.url));
  });
  await transport.listen<{ taskId: string; message: string }>('sync-progress', ({ payload }) => {
    if (!activeSync || activeSync.cancelled || payload.taskId !== activeSync.taskId) return;
    progressCallbacks.forEach(callback => callback(payload.message));
  });
  if (typeof window !== 'undefined') window.addEventListener?.('frontend-fatal', () => {
    healthEpoch++; healthy = false; fatal = true;
    void transport.invoke('frontend_failed', { pageGeneration }).catch(() => {});
  });
  await transport.listen<{ nonce: number }>('frontend-probe', ({ payload }) => {
    if (!healthy) return;
    setTimeout(() => { if (healthy) void transport.invoke('frontend_heartbeat', { session, nonce: payload.nonce, pageGeneration }).catch(() => {}); }, 0);
  });
  await transport.listen('close-abort', () => {
    recoverySealed = true; activityGeneration++;
    closeAttempt?.controller.abort(); closeAttempt = null; closing = false;
  });
  await transport.listen<{ generation: number }>('before-close', ({ payload }) => {
    const generation = payload.generation;
    if (recoverySealed || !Number.isSafeInteger(generation) || generation <= lastCloseGeneration) return;
    lastCloseGeneration = generation;
    closeAttempt?.controller.abort();
    const attempt = { generation, controller: new AbortController() };
    closeAttempt = attempt; activityGeneration++;
    const { signal } = attempt.controller;
    closing = true;
    const timeout = setTimeout(() => attempt.controller.abort(), closeTimeoutMs);
    const started = performance.now(); trace('close.frontend.start');
    void (async () => {
      try {
        await waitForClose(api.cancelSync(), signal);
        if (activeMigration) await waitForClose(activeMigration.done, signal);
        for (const callback of closeCallbacks) {
          signal.throwIfAborted(); await waitForClose(callback(signal), signal);
        }
        await waitForClose(saveQueue, signal);
        signal.throwIfAborted();
        trace('close.frontend.done', { ms: performance.now() - started });
        if (closeAttempt === attempt) await waitForClose(transport.invoke('close_ready', { generation, success: true, pageGeneration }), signal);
      } catch (error) {
        trace('close.frontend.failed', { ms: performance.now() - started });
        reportError(error);
        if (closeAttempt === attempt && !recoverySealed) void transport.invoke('close_ready', { generation, success: false, pageGeneration }).catch(reportError);
      } finally {
        clearTimeout(timeout);
        if (closeAttempt === attempt) { closeAttempt = null; closing = false; }
      }
    })();
  });
  return api;
}

export async function initializeDesktop(): Promise<void> {
  if (!isTauri()) return;
  window.desktop = await createDesktopApi({ invoke, listen });
}
