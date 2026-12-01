import { useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, ArrowUpFromLine, Check, Github, LoaderCircle, X } from 'lucide-react';
import type { AppState, GithubSyncPreview, GithubSyncStatus, GithubSyncTarget } from './core/types';
import './github-sync.css';

const initial: GithubSyncTarget = { repository: '', branch: 'main', path: 'CastoriceWish/snapshot.json' };
export default function GithubSyncPanel({ disabled, backgroundBusy, onRun, onRestored }: {
  disabled: boolean; backgroundBusy: boolean; onRun: <T>(action: () => Promise<T>) => Promise<T>; onRestored: (state: AppState) => void;
}) {
  const [status, setStatus] = useState<GithubSyncStatus | null>(null);
  const [target, setTarget] = useState(initial);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [preview, setPreview] = useState<GithubSyncPreview | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    let active = true;
    window.desktop?.githubSyncStatus().then(value => { if (active) { setStatus(value); setTarget(value.target); setError(value.warning || ''); } }).catch(error => { if (active) setError(String(error)); });
    return () => { active = false; };
  }, []);
  useEffect(() => { if (preview) dialog.current?.showModal(); }, [preview]);
  const dirty = JSON.stringify(target) !== JSON.stringify(status?.target) || !!token;
  const blocked = disabled || busy || !window.desktop || !status;
  async function run(action: () => Promise<void>) {
    setBusy(true); setError(''); setMessage('');
    try { await onRun(action); }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  const patch = (value: Partial<GithubSyncTarget>) => { setTarget(current => ({ ...current, ...value })); setPreview(null); };
  async function save(remove = false) {
    await run(async () => {
      const next = await window.desktop!.configureGithubSync(target, remove ? null : token.trim() || undefined);
      setStatus(next); setTarget(next.target); setToken(''); setPreview(null); setMessage(remove ? '同步 Token 已移除。' : 'GitHub 同步配置已保存。');
    });
  }
  async function prepare(direction: 'upload' | 'download') {
    await run(async () => { setPreview(await window.desktop!.previewGithubSync(direction)); });
  }
  async function apply() {
    const selected = preview;
    if (!selected) return;
    setPreview(null);
    await run(async () => {
      const result = await window.desktop!.applyGithubSync(selected.id);
      if (result.state) onRestored(result.state);
      setMessage(result.message);
    });
  }
  return <section className="settings-panel github-sync-panel">
    <div className="panel-heading"><div className="panel-icon violet"><Github size={20} /></div><div><h2>GitHub 同步</h2><p>在自己的私有仓库中备份数据与设置，换设备也能恢复</p></div></div>
    <p className="github-sync-hint">先在 GitHub 创建并初始化一个专用私有仓库，再填写仓库和分支。Token 只授权该仓库的 Contents 读写权限。</p>
    {backgroundBusy && <p className="github-sync-hint" role="status">正在后台自动备份，可继续查看、导出或更新抽卡记录。</p>}
    <fieldset disabled={blocked} className="github-sync-fields">
      <label>私有仓库<input aria-label="GitHub 同步仓库" placeholder="用户名/仓库名" value={target.repository} maxLength={160} onChange={e => patch({ repository: e.target.value })} /></label>
      <label>分支<input aria-label="GitHub 同步分支" value={target.branch} maxLength={200} onChange={e => patch({ branch: e.target.value })} /></label>
      <label className="github-sync-wide">手动备份文件路径<input aria-label="GitHub 同步文件路径" value={target.path} maxLength={240} onChange={e => patch({ path: e.target.value })} /></label>
      <label className="github-sync-wide">同步专用 Token · {status?.tokenConfigured ? '已加密保存' : '尚未配置'}<input aria-label="GitHub 同步 Token" type="password" autoComplete="new-password" spellCheck={false} placeholder={status?.tokenConfigured ? '留空保留现有 Token' : 'Fine-grained personal access token'} value={token} maxLength={4096} onChange={e => setToken(e.target.value)} /></label>
    </fieldset>
    <div className="github-sync-actions"><button className="secondary-button" disabled={blocked || !dirty} onClick={() => save()}><Check size={14} />保存配置</button>{status?.tokenConfigured && <button className="secondary-button" disabled={blocked} onClick={() => save(true)}>移除 Token</button>}<span className="github-sync-spacer" /><button className="secondary-button" disabled={blocked || dirty || !status?.tokenConfigured} onClick={() => prepare('download')}><ArrowDownToLine size={15} />从 GitHub 恢复</button><button className="primary-button" disabled={blocked || dirty || !status?.tokenConfigured} onClick={() => prepare('upload')}><ArrowUpFromLine size={15} />上传到 GitHub</button></div>
    <p className="github-sync-hint">保存同步 Token 后，每次成功读取或导入抽卡记录都会自动备份全部数据与设置。自动备份使用独立的 .auto.json 文件{status?.autoPath ? `：${status.autoPath}` : '，例如 CastoriceWish/snapshot.auto.json'}，手动备份文件单独保留。移除 Token 后停止自动备份。</p>
    <p className="github-sync-hint">同步全部账号、抽卡记录、名称、外观图片、卡池修订和撤销快照。游戏与日志路径保留本机设置；Token、授权链接、窗口位置和 FPS 配置不上传。手动上传与恢复先预览，恢复前自动备份。</p>
    {!window.desktop && <p className="github-sync-hint">请在 Windows 桌面版中使用 GitHub 同步。</p>}
    {(busy || error || message) && <p className={`github-sync-feedback${!busy && error ? ' error' : ''}`} role={!busy && error ? 'alert' : 'status'} aria-atomic="true">
      {busy && <LoaderCircle className="spin" size={15} />}<span>{busy ? '正在处理 GitHub 同步…' : error || message}</span>
    </p>}
    {preview && <dialog className="github-sync-dialog" ref={dialog} onCancel={() => setPreview(null)} aria-labelledby="github-preview-title">
      <button className="modal-close icon-button" aria-label="关闭 GitHub 同步预览" onClick={() => setPreview(null)}><X size={18} /></button>
      <h2 id="github-preview-title">{preview.direction === 'upload' ? '上传备份到 GitHub' : '从 GitHub 恢复档案'}</h2>
      <p className="github-sync-target">{preview.target.repository} · {preview.target.branch}<br />{preview.target.path}</p>
      <div className="github-sync-comparison">{([{ label: '本机档案', summary: preview.local }, { label: 'GitHub 备份', summary: preview.remote }]).map(row => <div key={row.label}><strong>{row.label}</strong>{row.summary ? <><span>{row.summary.accounts} 个账号 · {row.summary.records.toLocaleString()} 条记录</span><span>{row.summary.appName}</span></> : <span>尚无备份，将首次创建</span>}</div>)}</div>
      {preview.exportedAt && <p className="github-sync-hint">云端备份时间：{new Date(preview.exportedAt).toLocaleString('zh-CN', { hour12: false })}</p>}
      <p className="github-sync-hint">{preview.direction === 'upload' ? '确认后以本机完整档案更新上述文件，GitHub 提交历史保留旧版本。' : '确认后以云端完整档案替换本机记录与设置。本机当前档案先保存到 github-sync-backups，游戏与日志路径保留。'}</p>
      <div className="github-sync-actions"><button className="secondary-button" autoFocus onClick={() => setPreview(null)}>取消</button><button className="primary-button" onClick={apply}>{preview.direction === 'upload' ? '确认上传' : '备份并恢复'}</button></div>
    </dialog>}
  </section>;
}
