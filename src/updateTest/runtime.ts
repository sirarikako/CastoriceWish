/** Only reachable in Vite's dedicated update-test build. No window/global hooks. */
import { createAppUpdates, RELEASE_REPOSITORY } from '../appUpdates';
import type { AppUpdates, UpdateOptions } from '../appUpdates';
import { APP_VERSION } from '../version';

export type UpdateScenario = 'available' | 'latest' | 'checking' | 'network' | '403' | 'real';
export interface UpdateTestStore extends AppUpdates {
  getScenario(): UpdateScenario;
  selectScenario(scenario: UpdateScenario): Promise<void>;
}

export function createUpdateTestStore(options: UpdateOptions): UpdateTestStore {
  let scenario: UpdateScenario = 'latest';
  let active: AppUpdates;
  let unsubscribe: (() => void) | undefined;
  let finishPending: (() => void) | undefined;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach(listener => listener());

  function replace(next: UpdateScenario) {
    // Detach before settling the previous request. A slow real response can never
    // overwrite the current simulated state, nor can mocks reach persistent storage.
    const previous = scenario === 'real' ? null : active?.getSnapshot().update;
    unsubscribe?.();
    finishPending?.();
    finishPending = undefined;
    scenario = next;
    let cancelled = false;
    let resolvePending: ((value: null) => void) | undefined;
    finishPending = () => { cancelled = true; resolvePending?.(null); };
    const currentVersion = options.currentVersion ?? APP_VERSION;
    const parts = currentVersion.split('.').map(Number);
    parts[2]++;
    const version = next === 'available' ? parts.join('.') : currentVersion;
    const simulatedRelease = {
      tag_name: `v${version}`, html_url: `${RELEASE_REPOSITORY}/releases/tag/v${version}`,
      draft: false, prerelease: false, published_at: '2026-10-24T00:00:00Z',
      body: 'P3 异机人工验收 · 离线模拟版本\n验证标题栏提示、暂不更新、重复打开详情、页面切换和窗口缩放。\n本版本仅用于界面验收，不提供下载或安装。',
    };
    active = next === 'real' ? createAppUpdates(options) : createAppUpdates({
      currentVersion, timeoutMs: 24 * 60 * 60 * 1000,
      // Carry the previous mock result in memory only.
      initialUpdate: previous,
      fetchRelease: () => {
        if (cancelled) return Promise.resolve(null);
        if (next === 'checking') return new Promise(resolve => { resolvePending = resolve; });
        if (next === 'network') return Promise.reject(new Error('模拟网络连接失败，请检查网络后重试。'));
        if (next === '403') return Promise.reject(new Error('GitHub HTTP 403：模拟访问受限或请求额度已用尽，请稍后重试。'));
        return Promise.resolve(simulatedRelease);
      },
    });
    unsubscribe = active.subscribe(notify);
  }
  replace(scenario);
  return {
    getSnapshot: () => active.getSnapshot(),
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    check: mode => active.check(mode),
    startDownload: () => active.startDownload(),
    cancelDownload: () => active.cancelDownload(),
    install: () => active.install(),
    deferInstall: () => active.deferInstall(),
    showDetails: location => active.showDetails(location),
    dismissDetails: () => active.dismissDetails(),
    getScenario: () => scenario,
    selectScenario(next) {
      replace(next);
      const pending = active.check('manual');
      notify();
      return pending;
    },
  };
}
