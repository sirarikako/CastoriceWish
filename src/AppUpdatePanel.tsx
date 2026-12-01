import { useEffect, useRef } from 'react';
import { ArrowDownToLine, ArrowUpCircle, ExternalLink, LoaderCircle, RefreshCw, X } from 'lucide-react';
import { RELEASE_DOWNLOAD_PAGE, type AppRelease, type AppUpdates, type UpdateState } from './appUpdates';
import { downloadBusy, downloadPercent } from './appUpdateDownload';
import { APP_VERSION } from './version';
import './app-updates.css';
import { UpdateTestControls } from './updateTest/Controls';

const updateTestBuild = import.meta.env?.MODE === 'update-test';

export function AppUpdateHint({ state, store }: { state: UpdateState; store: AppUpdates }) {
  if (!state.update) return null;
  const busy = downloadBusy(state.download), percent = downloadPercent(state.download);
  const label = busy ? (state.download.phase === 'verifying' ? '正在安全校验…' : `正在下载 ${percent}%`) : `新版本 v${state.update.version}`;
  return <button className="app-update-hint" aria-label={busy ? label : `查看${label}`} aria-haspopup="dialog" onClick={() => store.showDetails('titlebar')}><ArrowDownToLine className={busy ? 'spin' : ''} size={14} /><span>{label}</span></button>;
}
function ReleaseDetails({ release, state, store, onDownload }: { release: AppRelease; state: UpdateState; store: AppUpdates; onDownload: (url: string) => void }) {
  const d = state.download, busy = downloadBusy(d), installing = d.phase === 'installing';
  return <div className="app-release-details">
    <p className="app-release-versions">当前版本 v{APP_VERSION}<span>最新版本 v{release.version}</span></p>
    <h3>更新说明</h3><pre className="app-release-notes">{release.notes}</pre>
    {busy && <div className="app-update-progress" role="status" aria-live="polite"><progress max={100} value={downloadPercent(d)} aria-label="更新下载进度" /><p>{d.cancelling ? '正在取消…' : d.phase === 'verifying' ? '正在校验更新文件…' : `正在下载 ${downloadPercent(d)}%`}</p></div>}
    {d.confirmInstall && <p className="app-update-install-question" role="status">新版本已下载并通过安全校验，是否立即安装？</p>}
    {d.error && <p className="app-update-error" role="alert">{d.error}</p>}
    {installing && <p role="status">正在准备更新助手…</p>}
    <div className="setting-actions">
      {busy ? <><button className="primary-button" onClick={store.dismissDetails}>后台下载</button><button className="secondary-button" disabled={d.cancelling} onClick={() => void store.cancelDownload()}>取消更新</button></> : <><button className="primary-button" disabled={updateTestBuild || installing} onClick={() => { if (!updateTestBuild) void store.startDownload(); }}><ArrowDownToLine size={14} />{updateTestBuild ? '测试版禁用下载' : d.phase === 'ready' ? '立即安装' : d.phase === 'error' ? '重试更新' : '立即更新'}</button><button className="secondary-button" disabled={installing} onClick={d.phase === 'ready' ? store.deferInstall : store.dismissDetails}>{d.phase === 'ready' ? '稍后更新' : '暂不更新'}</button></>}
      <button className="secondary-button app-update-github" onClick={() => onDownload(release.url)}><ExternalLink size={14} />GitHub 下载页</button>
    </div>
  </div>;
}
export function AppUpdateSettings({ state, store, onDownload }: { state: UpdateState; store: AppUpdates; onDownload: (url: string) => void }) {
  const busy = state.status === 'checking';
  const transferActive = downloadBusy(state.download) || state.download.phase === 'ready' || state.download.phase === 'installing';
  return <section className="settings-panel app-update-settings" aria-labelledby="app-update-heading">
    <div className="panel-heading"><div className="panel-icon"><ArrowUpCircle size={20} /></div><div><h2 id="app-update-heading">版本更新</h2></div></div>
    {updateTestBuild && <UpdateTestControls store={store} />}
    <div className="setting-row"><div><div className="app-update-label"><strong>程序版本更新</strong><a className="app-update-github" href={RELEASE_DOWNLOAD_PAGE} onClick={event => { event.preventDefault(); onDownload(RELEASE_DOWNLOAD_PAGE); }}><ExternalLink size={13} />GitHub 下载页</a></div><p>从官方公开发行仓库检查正式版本。</p></div><button className="secondary-button" disabled={busy || transferActive} aria-busy={busy} onClick={() => { void store.check('manual'); }}>{busy ? <LoaderCircle className="spin" size={14} /> : <RefreshCw size={14} />}{busy ? '正在检查…' : '检查更新'}</button></div>
    <div className="app-update-result" role={state.status === 'error' ? 'alert' : 'status'} aria-live="polite" aria-atomic="true">
      {state.status === 'latest' && `已是最新版本 · 当前 v${APP_VERSION}`}
      {state.status === 'unpublished' && '暂无已发布版本，官方仓库尚无正式 Release。'}
      {state.status === 'error' && `检查失败：${state.error}`}
      {state.update && <button className="app-update-reopen" aria-haspopup="dialog" onClick={() => store.showDetails('settings')}>已发现新版本 v{state.update.version} · 查看详情</button>}
    </div>
  </section>;
}
export function AppUpdateDialog({ state, store, onDownload }: { state: UpdateState; store: AppUpdates; onDownload: (url: string) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (state.details && state.update) dialog.current?.showModal();
    else dialog.current?.close();
  }, [state.details, state.update]);
  return <dialog ref={dialog} className="modal app-update-dialog" aria-labelledby="app-update-title" onCancel={event => { event.preventDefault(); store.dismissDetails(); }} onClick={event => { if (event.target === dialog.current) { const r = dialog.current.getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) store.dismissDetails(); } }}>
    <button className="modal-close icon-button" aria-label="关闭更新详情" onClick={store.dismissDetails}><X size={18} /></button>
    <h2 id="app-update-title">{state.download.confirmInstall ? '更新已就绪' : '发现新版本'}</h2>{state.update && state.details && <ReleaseDetails release={state.update} state={state} store={store} onDownload={onDownload} />}
  </dialog>;
}
