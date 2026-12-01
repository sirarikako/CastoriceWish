import { useEffect, useMemo, useRef, useState } from 'react';
import { Database, Download, Plus, RefreshCw, Search, Upload, X } from 'lucide-react';
import type { AppState, GameId, HistoryBanner } from './core/types';
import { EMPTY_LIBRARY, REGION_LABELS, bannerConflicts, bannerDateRange, effectiveBanners, mergeManualBanners } from './core/bannerLibrary';
import { applyCalibration, calibrationPreview, undoCalibration } from './core/calibration';
import type { CalibrationRow } from './core/calibration';
import { exportBannerData, importBannerData } from './core/bannerSpreadsheet';
import type { BannerFormat } from './core/bannerSpreadsheet';
import Select from './Select';
import PublicBannerEditor from './PublicBannerEditor';
import { exportPublicBundle, newPublicBanner, publicGroup, savePublicRevision } from './core/bannerEditor';
import type { PublicBanner } from './core/types';
import './banner-settings.css';
import { DEFAULT_BANNER_MANIFEST_URL, resolveManifestUrl as normalizeManifestUrl } from './core/banner-source.mjs';
const optionsOf = (items: Record<string, string>) => Object.entries(items).map(([value, label]) => ({ value, label }));

const names = { genshin: '原神', starrail: '星穹铁道' };
const statuses = { up: 'UP', lost: '歪了', unknown: '待确认', standard: '常驻 / 新手' };
const types: Record<GameId, Record<string, string>> = {
  genshin: { '301': '角色活动祈愿', '400': '角色活动祈愿-2', '302': '武器活动祈愿', '500': '集录祈愿', '100': '新手祈愿', '200': '常驻祈愿' },
  starrail: { '11': '角色活动跃迁', '12': '光锥活动跃迁', '21': '联动角色跃迁', '22': '联动光锥跃迁', '1': '常驻跃迁', '2': '新手跃迁' },
};
const sourceNames = { builtin: '内置', network: '卡池数据', manual: '手动 / 本地修订' };
type Commit = (change: (state: AppState) => AppState) => Promise<void>;
function Modal({ title, busy, onClose, children }: { title: string; busy: boolean; onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog className="banner-dialog" ref={ref} onCancel={e => { e.preventDefault(); if (!busy) onClose(); }}>
    <header className="banner-dialog-header"><div><span className="eyebrow">历史卡池与 UP 校准</span><h2>{title}</h2></div><button className="icon-button" aria-label="关闭卡池窗口" disabled={busy} onClick={onClose}><X size={20} /></button></header>
    {children}
  </dialog>;
}
export default function BannerSettings({ state, currentAccount, disabled, onCommit, updating, updateStatus, onRefresh }: { state: AppState; currentAccount?: string; disabled: boolean; onCommit: Commit; updating: boolean; updateStatus: string; onRefresh: () => Promise<void> }) {
  const [sourceDraft, setSourceDraft] = useState(state.settings.bannerManifestUrl ?? DEFAULT_BANNER_MANIFEST_URL);
  const [sourceError, setSourceError] = useState('');
  const [tokenDraft, setTokenDraft] = useState('');
  const [tokenConfigured, setTokenConfigured] = useState(false);
  useEffect(() => { window.desktop?.githubTokenStatus().then(setTokenConfigured).catch(error => setSourceError(String(error))); }, []);
  async function saveToken(token: string | null) {
    if (!window.desktop) return;
    setBusy(true); setSourceError('');
    try { setTokenConfigured(await window.desktop.setGithubToken(token)); setTokenDraft(''); await onRefresh(); }
    catch (error) { setSourceError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  useEffect(() => { setSourceDraft(state.settings.bannerManifestUrl ?? DEFAULT_BANNER_MANIFEST_URL); }, [state.settings.bannerManifestUrl]);
  async function saveSource(value: string) {
    setBusy(true); setSourceError('');
    try { const url = normalizeManifestUrl(value); await onCommit(current => ({ ...current, settings: { ...current.settings, bannerManifestUrl: url } })); setSourceDraft(url); await onRefresh(); }
    catch (error) { setSourceError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  const [view, setView] = useState<'manage' | 'calibrate' | null>(null);
  const [game, setGame] = useState<GameId>('genshin');
  const [search, setSearch] = useState('');
  const [exportFormat, setExportFormat] = useState<BannerFormat>('xlsx');
  const [filter, setFilter] = useState('all');
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [publicEditor, setPublicEditor] = useState<{ banner: PublicBanner; game: GameId; original?: HistoryBanner } | null>(null);
  const [stage, setStage] = useState<HistoryBanner[] | null>(null);
  const [scope, setScope] = useState('all');
  const [mode, setMode] = useState<'unknown' | 'all'>('unknown');
  const [preview, setPreview] = useState<CalibrationRow[] | null>(null);
  const [previewPage, setPreviewPage] = useState(1);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => { listRef.current?.scrollTo({ top: 0 }); }, [page, previewPage, game, search, filter, view, stage]);
  const fileRef = useRef<HTMLInputElement>(null);
  const library = state.bannerLibrary ?? EMPTY_LIBRARY;
  const banners = useMemo(() => effectiveBanners(library), [library]);
  const conflicts = useMemo(() => bannerConflicts(banners), [banners]);
  const filtered = banners.filter(row => row.game === game && (filter === 'all' || filter === 'pending' && !(row.complete || row.identityComplete) || filter === 'conflict' && conflicts.has(row.id) || filter === row.source)
    && (!search || `${row.gameVersion ?? ''} ${row.name} ${row.start} ${row.up5.map(item => `${item.name} ${item.id}`).join(' ')}`.includes(search))).sort((a, b) => b.start.localeCompare(a.start));
  const pages = Math.max(1, Math.ceil(filtered.length / 20));
  const activePage = Math.min(page, pages);
  useEffect(() => { setPreview(null); }, [state.accounts, state.bannerLibrary, scope, mode]);
  useEffect(() => { setPage(1); }, [game, search, filter]);
  async function run(action: () => Promise<void>) { setBusy(true); setError(''); setMessage(''); try { await action(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); } }
  function close() { setView(null); setPublicEditor(null); setStage(null); setPreview(null); }
  function editPublic(row?: HistoryBanner) {
    setPublicEditor({ game: row?.game ?? game, original: row, banner: row?.publicData ? structuredClone(row.publicData) : newPublicBanner(game) });
    setError(''); setMessage('');
  }
  async function savePublic(banner: PublicBanner) {
    if (!publicEditor) return;
    setBusy(true);
    try {
      await onCommit(current => ({ ...current, bannerLibrary: savePublicRevision(current.bannerLibrary ?? EMPTY_LIBRARY, publicEditor.game, banner, publicEditor.original) }));
      setGame(publicEditor.game); setPublicEditor(null); setSearch(''); setFilter('all');
      setMessage('完整卡池情报已更新，卡池数据更新会保留本地修订。可导出 public/v1，或预览五星 UP 校准。');
    } finally { setBusy(false); }
  }
  async function saveManual(row: HistoryBanner) {
    setBusy(true);
    try { await onCommit(current => { const lib = current.bannerLibrary ?? EMPTY_LIBRARY; return { ...current, bannerLibrary: { ...lib, manual: [...lib.manual.filter(item => item.id !== row.id), row] } }; }); setGame(row.game); setFilter('all'); setSearch(''); setMessage('已保存卡池并自动校准五星记录。'); } finally { setBusy(false); }
  }
  async function fetchData() {
    await onRefresh();
  }
  const stagedLibrary = stage ? mergeManualBanners(library, stage) : library;
  const stagedConflicts = stage ? bannerConflicts(effectiveBanners(stagedLibrary)) : new Set<string>();
  const existing = new Map(banners.map(row => [row.id, row]));
  const changedRows = preview?.filter(row => row.update) ?? [];
  return <section className="settings-panel">
    <div className="panel-heading"><div className="panel-icon"><Database size={20} /></div><div><h2>历史卡池与 UP 校准</h2><p>使用卡池数据判断五星记录的 UP / 歪</p></div></div>
    <div className="banner-source"><label htmlFor="banner-manifest-url">卡池数据地址</label><p className="banner-note">默认使用 PolyxiaBannerData，可填写兼容的 manifest.json 链接或 public/v1 目录。每次启动检查 SHA-256，内容变化后自动下载；支持 schemaVersion 1。</p><input id="banner-manifest-url" aria-label="卡池数据地址" value={sourceDraft} disabled={disabled || busy || updating} onChange={event => setSourceDraft(event.target.value)} spellCheck={false} /><div className="banner-toolbar"><button className="secondary-button" disabled={disabled || busy || updating} onClick={() => void saveSource(sourceDraft)}>保存并检查</button><button className="secondary-button" disabled={disabled || busy || updating} onClick={() => void saveSource(DEFAULT_BANNER_MANIFEST_URL)}>恢复默认地址</button><button className="secondary-button" disabled={disabled || busy || updating || !window.desktop} onClick={() => void onRefresh()}><RefreshCw size={14} className={updating ? 'spin' : ''} />{updating ? '检查中…' : '立即检查更新'}</button></div><p className="banner-note" role="status">{updateStatus}</p>{sourceError && <p className="banner-error" role="alert">{sourceError}</p>}</div>
    <div className="banner-overview">{(['genshin', 'starrail'] as const).map(id => { const list = banners.filter(row => row.game === id && row.enabled); const { start, end } = bannerDateRange(list); return <div key={id}><strong>{names[id]} <span>{list.length} 个卡池</span></strong><p>{start ? `${start} — ${end ?? '未提供结束日期'}` : '尚未添加历史排期'}</p><p>{library.fetchedAt[id] ? `最近获取 ${new Date(library.fetchedAt[id]!).toLocaleString()}` : '尚未获取卡池数据'}</p></div>; })}</div>
    <div className="banner-source banner-token"><label htmlFor="banner-github-token">GitHub Token（可选）</label><p className="banner-note">可访问已授权的私有卡池仓库并提高 API 额度。建议使用仅授权目标仓库、Contents 只读的 fine-grained Token。仅发送给 GitHub 官方 API，由当前 Windows 用户加密保存；更换电脑或用户后需重新填写。</p><input id="banner-github-token" aria-label="GitHub Token" type="password" autoComplete="new-password" value={tokenDraft} placeholder={tokenConfigured ? '已保存 Token；填写新值可替换' : '未配置，使用匿名访问'} disabled={disabled || busy || updating || !window.desktop} onChange={event => setTokenDraft(event.target.value)} /><div className="banner-toolbar"><button className="secondary-button" disabled={disabled || busy || updating || !window.desktop || !tokenDraft.trim()} onClick={() => void saveToken(tokenDraft)}>保存 Token 并检查</button><button className="secondary-button" disabled={disabled || busy || updating || !window.desktop || !tokenConfigured} onClick={() => void saveToken(null)}>移除 Token</button><span className="banner-note" role="status">{tokenConfigured ? '已加密保存 Token' : '尚未配置 Token'}</span></div></div>
    <div className="setting-row"><div><strong>五星 UP 校准</strong><p>启动更新、导入和同步后自动校准，保留手动标记；也可预览或撤销最近一次校准。</p></div><button className="secondary-button" disabled={disabled} onClick={() => { setError(''); setMessage(''); setScope(currentAccount && state.accounts.some(a => `${a.game}:${a.uid}` === currentAccount) ? currentAccount : 'all'); setView('calibrate'); }}>更新五星记录 UP</button></div>
    {view && <Modal title={publicEditor ? '编辑完整卡池情报' : stage ? '预览卡池更新' : view === 'manage' ? '管理历史卡池' : '更新五星记录 UP'} busy={busy} onClose={close}>
      {error && <p role="alert" className="banner-error">{error}</p>}{message && <p role="status" className="banner-message">{message}</p>}
      {publicEditor ? <PublicBannerEditor initial={publicEditor.banner} game={publicEditor.game} busy={busy} onSave={savePublic} onCancel={() => setPublicEditor(null)} /> : stage ? <>
        <p className="banner-note">取得 {stage.length} 个卡池：新增 {stage.filter(row => !existing.has(row.id)).length} 个，已有 {stage.filter(row => existing.has(row.id)).length} 个，待完善 {stage.filter(row => !(row.complete || row.identityComplete)).length} 个。同编号的本地卡池将被导入内容替换。</p>
        <div className="banner-table-wrap" ref={listRef} tabIndex={0} aria-label="卡池一览"><table className="banner-table banner-version-table"><thead><tr><th>游戏版本</th><th>卡池 / 时间</th><th>五星 UP</th><th>处理</th></tr></thead><tbody>{stage.map(row => <tr key={row.id}><td>{row.gameVersion ?? '版本未知'}</td><td>{names[row.game]} · {row.name}<small>{row.start} — {row.openEnded ? '长期开放' : row.end}</small></td><td>{[...row.up5.map(item => item.name), ...(row.unresolvedUp5 ?? []).map(name => name + '（ID 待核实）')].join(' / ')}</td><td>{existing.has(row.id) ? '更新' : '新增'}<small>{!(row.complete || row.identityComplete) && '待完善 · '}{stagedConflicts.has(row.id) && '存在时间重叠'}</small></td></tr>)}</tbody></table></div>
        <footer className="banner-footer"><button className="secondary-button" disabled={busy} onClick={() => setStage(null)}>取消</button><button className="primary-button" disabled={busy} onClick={() => run(async () => { await onCommit(current => ({ ...current, bannerLibrary: mergeManualBanners(current.bannerLibrary ?? EMPTY_LIBRARY, stage) })); setStage(null); setMessage('卡池更新已保存并自动校准五星记录。'); })}>应用卡池更新</button></footer>
      </> : view === 'manage' ? <>
        <div className="banner-toolbar"><Select label="筛选游戏" disabled={busy} value={game} options={optionsOf(names)} onChange={value => setGame(value as GameId)} /><button className="secondary-button" disabled={busy || updating || !window.desktop} onClick={fetchData}><RefreshCw size={14} className={busy ? 'spin' : ''} />{updating ? '检查中…' : '更新卡池数据'}</button><button className="secondary-button" disabled={busy} onClick={() => editPublic()}><Plus size={14} />添加卡池</button><button className="secondary-button" disabled={busy} onClick={() => fileRef.current?.click()}><Download size={14} />导入文件</button><Select label="卡池导出格式" disabled={busy} value={exportFormat} options={optionsOf({ xlsx: 'Excel（XLSX）', csv: 'CSV' })} onChange={value => setExportFormat(value as BannerFormat)} /><button className="secondary-button" disabled={busy} onClick={() => run(async () => { const bytes = await exportBannerData(banners, exportFormat); if (window.desktop) { if (!await window.desktop.exportBannerFile(bytes, exportFormat)) return; } else { const url = URL.createObjectURL(new Blob([bytes.slice().buffer])); const link = document.createElement('a'); link.href = url; link.download = `CastoriceWish-卡池.${exportFormat}`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); } setMessage(`已导出全部 ${banners.length} 个卡池。`); })}><Upload size={14} />导出全部</button></div>
        <div className="banner-toolbar"><button className="secondary-button" disabled={busy} onClick={() => run(async () => { const bytes = await exportPublicBundle(library); if (window.desktop) { if (!await window.desktop.exportBannerFile(bytes, 'zip')) return; } else { const url = URL.createObjectURL(new Blob([bytes.slice().buffer])); const link = document.createElement('a'); link.href = url; link.download = 'CastoriceWish-public-v1.zip'; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); } setMessage('已导出 public/v1 ZIP（游戏 JSON 与 manifest）。解压核对后可替换卡池数据仓库的 public/v1 中对应文件；发布单游戏时请保留另一游戏的 manifest 条目。'); })}><Upload size={14} />导出 public/v1</button><span className="banner-note">完整情报 {new Set(banners.filter(row => row.publicData).map(row => row.publicData!.id)).size} 张；JSON 通过 public/v1 ZIP 导出，导入时选择解压后的游戏 JSON。</span></div><p className="banner-note">卡池数据按游戏独立发布，校验通过后自动保存；缺失服务器不推算时间，本地修订优先。{updateStatus}</p>
        <div className="banner-toolbar"><Search size={16} /><input aria-label="搜索历史卡池" placeholder="搜索版本、名称、物品或日期" value={search} onChange={e => setSearch(e.target.value)} /><Select label="筛选卡池来源" disabled={busy} value={filter} options={optionsOf({ all: '全部卡池', pending: '待完善', conflict: '时间重叠', ...sourceNames })} onChange={setFilter} /></div>
        <div className="banner-table-wrap" ref={listRef} tabIndex={0} aria-label="卡池一览"><table className="banner-table banner-version-table"><thead><tr><th>游戏版本</th><th>卡池 / 时间</th><th>五星 UP / 区服</th><th>状态</th><th>操作</th></tr></thead><tbody>{filtered.slice((activePage - 1) * 20, activePage * 20).map(row => <tr key={row.id}><td>{row.gameVersion ?? '版本未知'}</td><td><strong>{row.name}</strong><small>{types[row.game][row.gachaType]} · {row.start}<br />至 {row.openEnded ? '长期开放' : row.end}</small></td><td>{[...row.up5.map(item => item.name), ...(row.unresolvedUp5 ?? []).map(name => name + '（ID 待核实）')].join(' / ') || '尚未填写'}<small>{row.identityComplete ? `真实卡池 ID：${row.gachaId} · 日期仅供参考` : REGION_LABELS[row.region]}</small></td><td>{sourceNames[row.source]}<small>{!row.enabled ? '已停用' : !(row.complete || row.identityComplete) ? '待完善' : row.identityComplete ? '可按 ID 校准' : conflicts.has(row.id) ? '时间重叠，需核对' : '可校准'}</small></td><td><div className="banner-row-actions">{row.publicData && <button disabled={busy} onClick={() => editPublic(row)}>编辑</button>}<button disabled={busy} onClick={() => run(() => saveManual({ ...row, enabled: !row.enabled, source: 'manual', updatedAt: new Date().toISOString() }))}>{row.enabled ? '停用' : '启用'}</button>{row.source === 'manual' && <button disabled={busy} onClick={() => run(async () => { await onCommit(current => { const lib = current.bannerLibrary ?? EMPTY_LIBRARY; return { ...current, bannerLibrary: { ...lib, manual: lib.manual.filter(item => row.publicData ? publicGroup(item) !== publicGroup(row) : item.id !== row.id) } }; }); setMessage('已移除本地条目；同编号原始数据如存在则恢复显示。'); })}>{library.network.some(item => item.id === row.id || row.revisionOf === (item.publicData ? `v1:${item.publicData.id}` : item.id)) ? '恢复原始' : '删除'}</button>}</div></td></tr>)}</tbody></table>{!filtered.length && <p className="banner-empty">没有符合条件的卡池。可以获取卡池数据，或手动添加。</p>}</div>
        <footer className="banner-footer"><span>共 {filtered.length} 个 · {activePage} / {pages} 页</span><div><button className="secondary-button" disabled={activePage <= 1} onClick={() => setPage(activePage - 1)}>上一页</button><button className="secondary-button" disabled={activePage >= pages} onClick={() => setPage(activePage + 1)}>下一页</button></div></footer>
      </> : <>
        <p className="banner-note">仅处理五星活动池记录。手动 / 导入的明确标记始终保留；三星、四星和常驻 / 新手记录不参与。卡池信息不足或冲突时保持待确认。</p>
        <div className="banner-toolbar"><Select label="校准账号" disabled={busy} value={scope} options={[{ value: 'all', label: '全部账号' }, ...state.accounts.map(a => ({ value: `${a.game}:${a.uid}`, label: `${names[a.game]} · ${a.uid}${state.settings.accountNames?.[`${a.game}:${a.uid}`] ? `  ${state.settings.accountNames[`${a.game}:${a.uid}`]}` : ''}` }))]} onChange={setScope} /><Select label="校准模式" disabled={busy} value={mode} options={optionsOf({ unknown: '仅补全待确认', all: '重新校准所有自动判定' })} onChange={value => setMode(value as 'unknown' | 'all')} /><button className="secondary-button" disabled={busy} onClick={() => { setPreview(calibrationPreview(state, { account: scope, mode })); setPreviewPage(1); setMessage(''); }}>扫描并预览</button></div>
        {preview && <><p className="banner-message">扫描 {preview.length} 条五星记录 · 状态变化 {preview.filter(row => row.before !== row.after).length} 条 · 更新判定依据 {changedRows.length} 条 · 保留明确标记 {preview.filter(row => row.record.isUp !== undefined).length} 条 · 仍待确认 {preview.filter(row => row.after === 'unknown').length} 条</p><div className="banner-table-wrap" ref={listRef} tabIndex={0} aria-label="卡池一览"><table className="banner-table"><thead><tr><th>账号 / 记录</th><th>原状态 → 新状态</th><th>匹配卡池 / 原因</th></tr></thead><tbody>{preview.slice((previewPage - 1) * 50, previewPage * 50).map(row => <tr key={row.key}><td>{row.record.name}<small>{names[row.record.game]} · {row.record.uid}<br />{row.record.time}</small></td><td>{statuses[row.before]} → <strong>{statuses[row.after]}</strong></td><td>{row.result?.bannerName}<small>{row.reason}</small></td></tr>)}</tbody></table>{!preview.length && <p className="banner-empty">此范围内没有可校准的五星活动池记录。</p>}</div><div className="banner-toolbar"><button className="secondary-button" disabled={previewPage <= 1} onClick={() => setPreviewPage(previewPage - 1)}>上一页</button><span>{previewPage} / {Math.max(1, Math.ceil(preview.length / 50))} 页</span><button className="secondary-button" disabled={previewPage * 50 >= preview.length} onClick={() => setPreviewPage(previewPage + 1)}>下一页</button></div></>}
        <footer className="banner-footer"><button className="secondary-button" disabled={busy || !state.calibrationBackup} onClick={() => run(async () => { let report = ''; await onCommit(current => { const result = undoCalibration(current); report = `已撤销 ${result.restored} 条；跳过随后被修改的 ${result.skipped} 条。`; return result.state; }); setMessage(report); })}>撤销最近一次校准</button><button className="primary-button" disabled={busy || !changedRows.length} onClick={() => run(async () => { await onCommit(current => applyCalibration(current, preview!)); setPreview(null); setMessage('五星校准与恢复快照已保存，记录统计已更新。'); })}>{busy ? '保存中…' : '应用预览结果'}</button></footer>
        {state.calibrationBackup && <p className="banner-note">上次校准：{new Date(state.calibrationBackup.createdAt).toLocaleString()}。撤销仅恢复自动判定，保留后来手动标记及新导入的记录。</p>}
      </>}
      <input ref={fileRef} className="hidden" type="file" accept=".json,.xlsx,.csv,application/json,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={e => { const file = e.target.files?.[0]; if (file) void run(async () => { if (file.size > 10 * 1024 * 1024) throw new Error('卡池文件超过 10 MiB。'); const rows = await importBannerData(await file.arrayBuffer(), file.name); setStage(rows); }); e.target.value = ''; }} />
    </Modal>}
  </section>;
}
