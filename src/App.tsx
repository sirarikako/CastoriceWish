import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowDownToLine, ArrowUpFromLine, ChevronRight, Check, CircleHelp, Clock3, Database, FolderOpen, Gamepad2, House, Layers3, List, LoaderCircle, Minus, Monitor, MoreHorizontal, Search, Settings2, ShieldCheck, Sparkles, Star, Trash2, WandSparkles, Wrench, X, Maximize2, ExternalLink, RefreshCw } from 'lucide-react';
import { DEFAULT_SETTINGS, categories, emptyState, exportRecords, exportRecordsFileName, fromApiRecords, getAvatarUrl, importRecords, mergeAccounts } from './core';
import type { Account, AppSettings, AppState, BannerCategory, BannerStats, FiveStarPull, FpsStatus, GameId, SyncMode, WishRecord } from './core/types';
import { syncCheckpoints } from './core/syncCheckpoints';
import { download, loadState, saveState, validateLoadedState } from './storage';
import AppearancePanel from './AppearancePanel';
import BannerSettings from './BannerSettings';
import GithubSyncPanel from './GithubSyncPanel';
import HomeDashboard from './HomeDashboard';
import { effectiveBanners, matchBanner } from './core/bannerLibrary';
import { prepareBannerRefresh, applyBannerRefresh } from './core/bannerRefresh';
import { autoCalibrate } from './core/calibration';
import { resolveManifestUrl as normalizeManifestUrl } from './core/banner-source.mjs';
import Select from './Select';
import { APP_VERSION } from './version';
import { appearanceStyle, useBackgroundUrl } from './appearance';
import { patchAppearanceSettings } from './core/appearance';
import { decodeMetrics, imageCache, useImage } from './images';
import type { ImageSnapshot } from './imageCache';
import { statsCache } from './core/statsCache';
import { lookupAccountNames } from './accountNames';
import { trace } from './diagnostics';
import { getAppUpdates } from './appUpdates';
import { AppUpdateDialog, AppUpdateSettings, AppUpdateHint } from './AppUpdatePanel';

const GAMES = { genshin: { name: '原神', en: 'GENSHIN IMPACT', icon: './game-icons/genshin.png', color: '#7cbba6' }, starrail: { name: '崩坏：星穹铁道', en: 'HONKAI: STAR RAIL', icon: './game-icons/starrail.png', color: '#a29cdd' } };
const EMPTY_RECORDS: WishRecord[] = [];
// Read-only aggregate diagnostics also allow acceptance against the actual release EXE.
Object.defineProperty(window, '__castoricePerformance', { configurable: true, value: { snapshot: () => ({ images: { ...imageCache.metrics }, decoding: { ...decodeMetrics }, imageUsage: imageCache.usage, statistics: { ...statsCache.metrics } }) } });
type Notice = { text: string; kind: 'success' | 'error' | 'info' };
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const statusNames = { up: 'UP', lost: '歪了', unknown: '待确认', standard: '常驻 / 新手' };
function pityColor(value: number, max: number) {
  const t = Math.min(1, Math.max(0, value / max));
  const start = t < .65 ? [86, 199, 159] : [225, 184, 94];
  const end = t < .65 ? [225, 184, 94] : [232, 110, 112];
  const ratio = t < .65 ? t / .65 : (t - .65) / .35;
  return `rgb(${start.map((v, i) => Math.round(v + (end[i] - v) * ratio)).join(',')})`;
}
const Progress = memo(function Progress({ value, max, large = false }: { value: number; max: number; large?: boolean }) {
  return <div className={`progress ${large ? 'large' : ''}`} role="progressbar" aria-valuenow={value} aria-valuemin={0} aria-valuemax={max} aria-label={`${value} 抽 / ${max} 抽参考上限`}><span style={{ width: `${Math.min(100, value / max * 100)}%`, background: pityColor(value, max) }} /></div>;
});
function PityIndicator({ status, weapon }: { status: BannerStats['nextGuarantee']; weapon: boolean }) {
  if (status !== 'small' && status !== 'large') return <Clock3 className="pity-icon" size={17} aria-label={status === 'unknown' ? '保底状态无法判断' : '已垫抽数'} />;
  return <span className={`pity-status ${status}`} title={weapon ? '根据最近五星判断下一五星是否保证为当期 UP 武器；不包含神铸定轨。' : '根据当前卡池最近一次五星的 UP 结果判断。'}>{status === 'large' ? '大保底' : '小保底'}</span>;
}
const Avatar = memo(function Avatar({ record, overrides }: { record: WishRecord; overrides: Record<string, string> }) {
  const source = overrides[`${record.game}:${record.itemId || record.name}`] || getAvatarUrl(record);
  const image = useImage(source);
  const { url, status } = image;
  const [failed, setFailed] = useState<ImageSnapshot | null>(null);
  const lightCone = record.game === 'starrail' && !overrides[`${record.game}:${record.itemId || record.name}`] && record.itemType === '光锥';
  const officialPortrait = record.game === 'starrail' && source.startsWith('cw-item:');
  return <div className={`avatar rank-${record.rank}${lightCone ? ' light-cone' : ''}${officialPortrait ? ' official-portrait' : ''}`}>{url && failed !== image ? <img src={url} alt={record.name} onError={() => { setFailed(image); imageCache.fail(source, url); }} /> : status === 'loading' ? <span className="avatar-placeholder" aria-label={`${record.name}图片加载中`} /> : <span>{record.name.slice(0, 1) || '✦'}</span>}</div>;
});
function PullStatus({ pull }: { pull: FiveStarPull }) {
  const r = pull.record;
  return <span className={`status-tag ${pull.status}`} title={r.isUp !== undefined ? '手动或导入文件的明确标记' : r.autoUp ? `${r.autoUp.reason}\n${r.autoUp.bannerName}\n${r.autoUp.sourceUrl}` : '当前 v1 卡池证据不足，待确认'}>{statusNames[pull.status]}</span>;
}
function TablePullResult({ pull, category }: { pull?: FiveStarPull; category: BannerCategory }) {
  if (!pull) return <span className="muted">—</span>;
  return <div className="table-pull-result" title="距上一个五星或记录起点的抽数">
    <div><strong style={{ color: pityColor(pull.pity, category.pity) }}>{pull.partial ? '≥' : ''}{pull.pity}<span> 抽</span></strong><PullStatus pull={pull} /></div>
    <Progress value={pull.pity} max={category.pity} large />
  </div>;
}
const PullCard = memo(function PullCard({ pull, category, overrides, occurrence, onMark, onIcon }: { pull: FiveStarPull; category: BannerCategory; overrides: Record<string, string>; occurrence: number; onMark: (r: WishRecord, isUp?: boolean) => void; onIcon: (r: WishRecord) => void }) {
  const [menu, setMenu] = useState(false);
  const r = pull.record;
  return <article className="pull-card">
    <div className="pull-top"><Avatar record={r} overrides={overrides} /><div className="pull-identity"><span className="tiny-stars">★★★★★</span><h3 title={r.name}>{r.name}</h3><span className="muted tiny">{r.itemType || (category.kind === 'weapon' ? '武器 / 光锥' : '角色')} · 累计 {occurrence} 次</span></div><div className="card-menu"><button className="icon-button" aria-label={`${r.name}记录操作`} onClick={() => setMenu(!menu)}><MoreHorizontal size={17} /></button>{menu && <div className="popover"><button onClick={() => { onMark(r, true); setMenu(false); }}>标记为 UP</button><button onClick={() => { onMark(r, false); setMenu(false); }}>标记为歪</button><button onClick={() => { onMark(r, undefined); setMenu(false); }}>恢复自动判断</button><button onClick={() => { onIcon(r); setMenu(false); }}>自定义头像</button></div>}</div></div>
    <div className="pull-result"><div><strong style={{ color: pityColor(pull.pity, category.pity) }}>{pull.partial ? '≥' : ''}{pull.pity}</strong><span> 抽</span></div><PullStatus pull={pull} /></div>
    <Progress value={pull.pity} max={category.pity} />
    <div className="pull-date"><span>{r.time.slice(0, 10)}</span><span>{r.time.slice(11, 16)}</span></div>
  </article>;
});

export default function App() {
  const [state, setState] = useState<AppState>(emptyState);
  const backgroundImageUrl = useBackgroundUrl(state.settings.background);
  useEffect(() => {
    trace('image.render', { present: Number(Boolean(backgroundImageUrl)) });
  }, [backgroundImageUrl]);
  const [loaded, setLoaded] = useState(false);
  const [appUpdates] = useState(getAppUpdates);
  const appUpdateState = useSyncExternalStore(appUpdates.subscribe, appUpdates.getSnapshot);
  useEffect(() => {
    if (!loaded) return;
    // The main view gets a paint before this independent, bounded network task begins.
    const timer = setTimeout(() => { void appUpdates.check('auto'); }, 1000);
    return () => clearTimeout(timer);
  }, [loaded, appUpdates]);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [showFirstLaunchRecommendation, setShowFirstLaunchRecommendation] = useState(false);
  useEffect(() => { trace('intro.render', { present: Number(showFirstLaunchRecommendation) }); }, [showFirstLaunchRecommendation]);
  const closeAppearance = useCallback(() => { setAppearanceOpen(false); setShowFirstLaunchRecommendation(false); }, []);
  const skipFirstLaunchRecommendation = useCallback(() => { trace('intro.skip'); setShowFirstLaunchRecommendation(false); }, []);
  const [loadError, setLoadError] = useState(false);
  const [game, setGame] = useState<GameId>('genshin');
  const [page, setPage] = useState<'home' | 'records' | 'tools' | 'settings'>('home');
  const [accountId, setAccountId] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [view, setView] = useState<'five' | 'all'>('five');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [syncOpen, setSyncOpen] = useState(false);
  const [syncMode, setSyncMode] = useState<SyncMode>('incremental');
  const [syncUrl, setSyncUrl] = useState('');
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncSaving, setSyncSaving] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [syncProgress, setSyncProgress] = useState('');
  const [search, setSearch] = useState('');
  const [rankFilter, setRankFilter] = useState('5');
  const [tablePage, setTablePage] = useState(1);
  const [fivePage, setFivePage] = useState(1);
  const [fps, setFps] = useState<FpsStatus | null>(null);
  const [fpsBusy, setFpsBusy] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [githubBusy, setGithubBusy] = useState(false);
  const githubCompletion = useRef<Promise<unknown> | null>(null);
  const [autoGithubBusy, setAutoGithubBusy] = useState(false);
  const autoGithubCompletion = useRef<Promise<void> | null>(null);
  const autoGithubPending = useRef(false);
  const [bannerUpdating, setBannerUpdating] = useState(false);
  const [bannerUpdateStatus, setBannerUpdateStatus] = useState('每次启动自动检查卡池数据更新。');
  const bannerStarted = useRef(false);
  const bannerCompletion = useRef<Promise<void> | null>(null);
  const recordsRef = useRef<HTMLDivElement>(null);
  const mainScrollRef = useRef<HTMLDivElement>(null);
  const previousTablePage = useRef(tablePage);
  const previousFivePage = useRef(fivePage);
  useEffect(() => { if (previousTablePage.current !== tablePage) recordsRef.current?.scrollIntoView({ block: 'start' }); previousTablePage.current = tablePage; }, [tablePage]);
  useEffect(() => { if (previousFivePage.current !== fivePage) recordsRef.current?.scrollIntoView({ block: 'start' }); previousFivePage.current = fivePage; }, [fivePage]);
  const inputRef = useRef<HTMLInputElement>(null);
  const imageRef = useRef<HTMLInputElement>(null);
  const lastSaved = useRef('');
  const saveQueue = useRef(Promise.resolve());
  const syncCompletion = useRef<Promise<void> | null>(null);
  const importCompletion = useRef<Promise<void> | null>(null);
  const syncSavePhase = useRef(false);
  const pendingArchiveTasks = useRef(0);
  const latestState = useRef(state);
  const closePending = useRef(false);
  const archiveEpoch = useRef(0);
  latestState.current = state;
  const toast = (text: string, kind: Notice['kind'] = 'success') => setNotice({ text, kind });

  useEffect(() => {
    let active = true;
    loadState().then(next => { if (active) {
      lastSaved.current = JSON.stringify(next);
      const firstLaunch = next.settings.appearanceIntroSeen === false;
      trace('intro.loaded', { first: Number(firstLaunch) });
      setState(autoCalibrate(firstLaunch ? { ...next, settings: { ...next.settings, appearanceIntroSeen: true } } : next));
      setAppearanceOpen(firstLaunch); setShowFirstLaunchRecommendation(firstLaunch); setLoaded(true);
    } }).catch(error => { if (active) { setLoadError(true); setLoaded(true); toast(errorText(error), 'error'); } });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!loaded || loadError || githubCompletion.current || !state.settings.appName.trim()) return;
    const serialized = JSON.stringify(state);
    if (serialized === lastSaved.current) return;
    const timer = setTimeout(() => {
      if (githubCompletion.current || closePending.current) return;
      saveQueue.current = saveQueue.current.catch(() => {}).then(async () => {
        if (githubCompletion.current || closePending.current) return;
        const latest = latestState.current;
        const text = JSON.stringify(latest);
        if (text !== lastSaved.current) { await saveState(latest); lastSaved.current = text; }
      }).catch(error => toast(`保存失败：${errorText(error)}`, 'error'));
    }, 250);
    return () => clearTimeout(timer);
  }, [state, loaded, loadError, githubBusy]);
  useEffect(() => {
    const title = state.settings.appName.trim() || DEFAULT_SETTINGS.appName;
    document.title = title;
    window.desktop?.setTitle(title).catch(error => toast(errorText(error), 'error'));
  }, [state.settings.appName]);
  useEffect(() => { mainScrollRef.current?.scrollTo({ top: 0 }); }, [page, game]);
  useEffect(() => { if (!notice) return; const timer = setTimeout(() => setNotice(null), notice.kind === 'error' ? 12000 : 5500); return () => clearTimeout(timer); }, [notice]);
  useEffect(() => { if (page === 'tools' && window.desktop) window.desktop.fpsStatus().then(setFps).catch(error => toast(errorText(error), 'error')); }, [page]);
  useEffect(() => window.desktop?.onSyncProgress(setSyncProgress), []);
  useEffect(() => window.desktop?.onSyncAddress(setSyncUrl), []);
  useEffect(() => {
    const onError = (event: Event) => toast(errorText((event as CustomEvent).detail), 'error');
    window.addEventListener('desktop-error', onError);
    return () => window.removeEventListener('desktop-error', onError);
  }, []);
  useEffect(() => window.desktop?.onBeforeClose(async signal => {
    closePending.current = true;
    autoGithubPending.current = false;
    archiveEpoch.current++;
    signal.addEventListener('abort', () => { closePending.current = false; }, { once: true });
    try {
      // Network-only banner/name requests are isolated by epoch. Already accepted writes
      // stay in the real save queue and must settle before the final snapshot is saved.
      await syncCompletion.current; signal.throwIfAborted();
      await importCompletion.current; signal.throwIfAborted();
      await githubCompletion.current; signal.throwIfAborted();
      if (!loaded || loadError) return;
      await saveQueue.current; signal.throwIfAborted();
      const latest = latestState.current;
      await saveState({ ...latest, settings: { ...latest.settings, appName: latest.settings.appName.trim() || DEFAULT_SETTINGS.appName } });
      signal.throwIfAborted();
    } catch (error) { closePending.current = false; toast(`关闭前保存失败：${errorText(error)}，请备份后重试。`, 'error'); throw error; }
  }), [loaded, loadError]);
  // The close-save subscription above is installed before revealing the native window.
  useEffect(() => { if (loaded) window.desktop?.ready().catch(error => toast(errorText(error), 'error')); }, [loaded]);

  const accounts = useMemo(() => state.accounts.filter(a => a.game === game), [state.accounts, game]);
  const account = accounts.find(a => a.uid === accountId) || accounts[0];
  const bannerCategories = useMemo(() => categories(game), [game]);
  const category = bannerCategories.find(c => c.id === categoryId) || bannerCategories[0];
  const records = account?.records || EMPTY_RECORDS;
  const accountView = useMemo(() => statsCache.get(game, account?.uid || '', records, account?.timezone), [game, account?.uid, records, account?.timezone]);
  const categoryView = accountView.categories.get(category.id)!;
  const { stats, newestRecords: categoryRecords, fiveStarsById, occurrences } = categoryView;
  const totalFive = accountView.totalFive;
  const filteredRecords = useMemo(() => {
    const ranked = categoryView.byRank[rankFilter as keyof typeof categoryView.byRank];
    return search ? ranked.filter(r => r.name.includes(search) || r.time.includes(search)) : ranked;
  }, [categoryView, rankFilter, search]);
  const maxPage = Math.max(1, Math.ceil(filteredRecords.length / 50));
  const activeTablePage = Math.min(tablePage, maxPage);
  const maxFivePage = Math.max(1, Math.ceil(stats.fiveStars.length / 50));
  const activeFivePage = Math.min(fivePage, maxFivePage);
  const assertArchiveAvailable = () => {
    if (closePending.current) throw new Error('正在关闭程序，请等待关闭流程结束。');
    if (githubCompletion.current) throw new Error('GitHub 同步进行中，请完成后再修改档案。');
  };
  const patchSettings = (patch: Partial<AppSettings>) => {
    try { assertArchiveAvailable(); setState(s => ({ ...s, settings: patchAppearanceSettings(s.settings, patch) })); }
    catch (error) { toast(errorText(error), 'info'); }
  };
  async function withArchiveTask<T>(action: () => Promise<T>): Promise<T> {
    assertArchiveAvailable();
    pendingArchiveTasks.current++;
    try { return await action(); }
    finally { pendingArchiveTasks.current--; }
  }
  const commitBannerChange = useCallback(async (change: (current: AppState) => AppState) => {
    assertArchiveAvailable();
    const epoch = archiveEpoch.current;
    if (!loaded || loadError) throw new Error('档案未正常读取，已暂停写入。');
    const run = saveQueue.current.catch(() => {}).then(async () => {
      assertArchiveAvailable();
      if (epoch !== archiveEpoch.current) return;
      const current = latestState.current;
      const changed = change(current);
      const next = changed.bannerLibrary !== current.bannerLibrary ? autoCalibrate(changed) : changed;
      if (next === current) return;
      await saveState(next);
      lastSaved.current = JSON.stringify(next);
      latestState.current = next;
      setState(next);
    });
    saveQueue.current = run;
    await run;
  }, [loaded, loadError]);
  async function refreshBanners() {
    if (!window.desktop || bannerCompletion.current || !loaded || loadError) return;
    setBannerUpdating(true); setBannerUpdateStatus('正在检查卡池数据更新…');
    const started = performance.now(); trace('banner.start');
    const epoch = archiveEpoch.current;
    // Keep GitHub restore from replacing the archive under an in-flight update.
    const task = withArchiveTask(async () => {
      try {
        const result = await prepareBannerRefresh(latestState.current, window.desktop!);
        if (epoch !== archiveEpoch.current || closePending.current) return;
        if (normalizeManifestUrl(latestState.current.settings.bannerManifestUrl) !== result.manifestUrl) return;
        let fallbackGames: string[] = [];
        await commitBannerChange(current => {
          if (normalizeManifestUrl(current.settings.bannerManifestUrl) !== result.manifestUrl) return current;
          const applied = applyBannerRefresh(current, result);
          fallbackGames = applied.fallbackGames;
          return applied.state;
        });
        const status = fallbackGames.length ? '卡池数据更新失败，已使用较新的内置快照并自动校准。' : result.errors.length ? '卡池数据更新失败，保留本地有效卡池；已按本地数据自动校准。' : '已检查卡池数据并自动校准，手动标记和本地修订已保留。';
        const message = [status, ...result.errors].join('\n');
        setBannerUpdateStatus(message);
        if (result.errors.length) toast(message, 'error');
      } catch (error) { const message = errorText(error); setBannerUpdateStatus(message); toast(message, 'error'); }
    });
    bannerCompletion.current = task;
    try { await task; } finally { bannerCompletion.current = null; setBannerUpdating(false); trace('banner.done', { ms: performance.now() - started }); }
  }
  useEffect(() => {
    if (!loaded || loadError || !window.desktop || bannerStarted.current) return;
    bannerStarted.current = true;
    void refreshBanners();
  }, [loaded, loadError]);
  const changeGame = (next: GameId) => { setPage('records'); if (next === game) return; setGame(next); setCategoryId(''); setAccountId(''); setSearch(''); setRankFilter('5'); setTablePage(1); setFivePage(1); };

  async function mergeImport(text: string, fileName: string) {
    assertArchiveAvailable();
    if (importCompletion.current) throw new Error('正在导入记录，请稍候。');
    let finish!: () => void;
    importCompletion.current = new Promise(resolve => { finish = resolve; });
    setActionBusy(true);
    try {
      const updatedAt = new Date().toISOString();
      const incoming = importRecords(text).map(account => ({ ...account, updatedAt }));
      const count = incoming.reduce((n, a) => n + a.records.length, 0);
      if (!incoming.length) { toast('文件中没有原神或星铁账号。', 'info'); return; }
      const merged = mergeAccounts(state.accounts, incoming);
      const oldTotal = state.accounts.reduce((n, a) => n + a.records.length, 0);
      const newTotal = merged.reduce((n, a) => n + a.records.length, 0);
      await commitBannerChange(s => autoCalibrate({ ...s, accounts: mergeAccounts(s.accounts, incoming), updatedAt }));
      setGame(incoming[0].game); setAccountId(incoming[0].uid); setCategoryId(''); setTablePage(1); setFivePage(1);
      if (window.desktop) toast('抽卡记录已保存，正在从 Enka 获取用户名…', 'info');
      const nameWarning = await refreshAccountNames(incoming);
      toast(`${fileName}：读取 ${count} 条，新增 ${newTotal - oldTotal} 条，重复记录已合并。${nameWarning}`, nameWarning ? 'info' : 'success');
      syncGithubAfterRecords();
    } finally { importCompletion.current = null; finish(); setActionBusy(false); }
  }
  async function refreshAccountNames(incoming: Account[]) {
    if (!window.desktop) return '';
    const epoch = archiveEpoch.current;
    const { names, warnings } = await lookupAccountNames(incoming, (target, uid) => window.desktop!.fetchAccountName(target, uid));
    if (epoch !== archiveEpoch.current || closePending.current) return '';
    if (Object.keys(names).length) {
      try { await commitBannerChange(s => ({ ...s, settings: { ...s.settings, accountNames: { ...s.settings.accountNames, ...names } } })); }
      catch (error) { warnings.push(errorText(error)); }
    }
    return warnings.length ? `用户名暂未更新：${warnings.join('；')} 已有名称和抽卡记录保留，下次导入或读取记录时重试。` : '';
  }
  async function onImport() {
    if (loadError) { toast('本地档案未正常读取，已暂停写入，请先备份并恢复数据。', 'error'); return; }
    if (!window.desktop) { inputRef.current?.click(); return; }
    setActionBusy(true);
    try { await withArchiveTask(async () => { const file = await window.desktop!.importFile(); if (file) await mergeImport(file.text, file.name); }); } catch (error) { toast(errorText(error), 'error'); } finally { setActionBusy(false); }
  }
  async function onExport(scope: 'current' | 'all') {
    setActionBusy(true);
    try {
      const data = scope === 'all' ? state.accounts : account ? [account] : [];
      if (!data.some(a => a.records.length)) throw new Error(scope === 'all' ? '还没有可导出的记录。' : '当前游戏和 UID 还没有可导出的记录。');
      const text = exportRecords(data, state.settings.appName);
      const name = exportRecordsFileName(data, new Date(), scope);
      if (window.desktop) { if (!await window.desktop.exportFile(text, name)) return; }
      else download(text, name);
      toast(scope === 'all' ? '已导出全部游戏、账号和星级的 UIGF 文件。' : `已导出${GAMES[game].name} UID ${account!.uid} 的全部卡池和星级记录。`);
    } catch (error) { toast(errorText(error), 'error'); } finally { setActionBusy(false); }
  }
  async function sync() {
    if (githubCompletion.current) { toast('请先完成 GitHub 同步。', 'info'); return; }
    if (!window.desktop) { toast('自动读取日志需要 Windows 桌面版本。浏览器预览支持导入、导出和统计。', 'info'); return; }
    if (loadError) { toast('本地档案未正常读取，已暂停写入。', 'error'); return; }
    if (syncCompletion.current || importCompletion.current) return;
    let finish!: () => void;
    syncCompletion.current = new Promise(resolve => { finish = resolve; });
    setSyncBusy(true); setSyncProgress('正在查找游戏日志与抽卡页面缓存…');
    try {
      const result = await window.desktop.syncGame(game, {
        gamePath: state.settings.gamePaths[game], logPath: state.settings.logPaths[game],
        url: syncUrl.trim() || undefined, mode: syncMode,
        ...(syncMode === 'incremental' ? { checkpoints: syncCheckpoints(state.accounts, game) } : {}),
      });
      if (syncMode === 'incremental' && result.uid && !result.records.length) {
        setSyncOpen(false); setSyncUrl('');
        toast('差分读取完成，没有新的抽卡记录。', 'success');
        return;
      }
      syncSavePhase.current = true; setSyncSaving(true); setSyncProgress('记录读取完成，正在保存…');
      const updatedAt = new Date().toISOString();
      const incoming = fromApiRecords(game, result.records).map(account => ({ ...account, updatedAt }));
      if (!incoming.some(a => a.records.length)) throw new Error('未查到记录。请先在游戏里打开祈愿／跃迁历史页面后重试。');
      await commitBannerChange(s => autoCalibrate({ ...s, accounts: mergeAccounts(s.accounts, incoming), updatedAt }));
      setSyncProgress('抽卡记录已保存，正在从 Enka 获取用户名…');
      const nameWarning = await refreshAccountNames(incoming);
      setGame(result.game); setCategoryId(''); setAccountId(incoming[0].uid); setTablePage(1); setFivePage(1); setSyncOpen(false); setSyncUrl('');
      toast(`同步完成：读取 ${result.records.length} 条全星级记录，已去重保存。${nameWarning}`, nameWarning ? 'info' : 'success');
      syncGithubAfterRecords();
    } catch (error) {
      const message = errorText(error);
      const cancelled = message.includes('同步已取消');
      if (cancelled) setSyncUrl('');
      toast(message, cancelled ? 'info' : 'error');
    } finally { syncSavePhase.current = false; setSyncSaving(false); setSyncBusy(false); setSyncProgress(''); setCancelBusy(false); syncCompletion.current = null; finish(); }
  }
  async function cancelSync() {
    if (!window.desktop || cancelBusy) return;
    if (syncSavePhase.current) { setSyncProgress('记录读取完成，正在保存…'); return; }
    setCancelBusy(true); setSyncProgress('正在取消同步，等待请求结束…');
    try { await window.desktop.cancelSync(); }
    catch (error) { toast(errorText(error), 'error'); }
    finally { setCancelBusy(false); }
  }
  const markRecord = useCallback((record: WishRecord, isUp?: boolean) => {
    setState(s => ({ ...s, accounts: s.accounts.map(a => a.game === record.game && a.uid === record.uid ? { ...a, records: a.records.map(r => r.id === record.id ? { ...r, isUp, ...(isUp === undefined ? { autoUp: matchBanner(r, a.timezone, effectiveBanners(s.bannerLibrary)) } : {}) } : r) } : a) }));
    toast(isUp === undefined ? '已恢复自动判断。' : '已保存 UP 标记，导出时以 is_up 扩展字段保留。');
  }, []);
  const chooseImage = useCallback(async (record?: WishRecord) => {
    if (!window.desktop) { if (record) { toast('自定义单个头像请使用桌面版本。', 'info'); return; } imageRef.current?.click(); return; }
    try { await withArchiveTask(async () => {
      const started = performance.now(); trace('image.request');
      const image = await window.desktop!.chooseImage();
      trace('image.received', { ms: performance.now() - started, bytes: image?.length ?? 0 });
      if (!image) return;
      const committing = performance.now(); trace('image.commit.start');
      await commitBannerChange(s => ({ ...s, settings: patchAppearanceSettings(s.settings, record ? { avatarOverrides: { ...s.settings.avatarOverrides, [`${record.game}:${record.itemId || record.name}`]: image } } : { background: image }) }));
      trace('image.commit.done', { ms: performance.now() - committing });
    }); } catch (error) { toast(errorText(error), 'error'); }
  }, [commitBannerChange]);
  async function choosePath(kind: 'game' | 'log', target: GameId) {
    if (!window.desktop) { toast('选择本地游戏路径需要桌面版本。', 'info'); return; }
    try { await withArchiveTask(async () => { const path = await window.desktop!.choosePath(kind, target); if (path) { const key = kind === 'game' ? 'gamePaths' : 'logPaths'; patchSettings({ [key]: { ...latestState.current.settings[key], [target]: path } }); } }); } catch (error) { toast(errorText(error), 'error'); }
  }
  async function toggleFps(enabled = fps?.fps !== 120) {
    if (!window.desktop) return;
    setFpsBusy(true);
    try { await withArchiveTask(async () => { const result = await window.desktop!.setFps120(enabled); setFps(result); toast(result.message, result.available ? 'success' : 'info'); }); } catch (error) { toast(errorText(error), 'error'); } finally { setFpsBusy(false); }
  }
  async function runGithubTask<T>(action: () => Promise<T>): Promise<T> {
    assertArchiveAvailable();
    if (autoGithubCompletion.current) throw new Error('GitHub 正在后台自动备份，请稍候再进行手动同步。');
    if (!loaded || loadError || syncCompletion.current || importCompletion.current || pendingArchiveTasks.current) throw new Error('请先完成当前档案操作，再进行 GitHub 同步。');
    let finish!: () => void;
    const completion = new Promise<void>(resolve => { finish = resolve; });
    githubCompletion.current = completion;
    setGithubBusy(true);
    try {
      await bannerCompletion.current;
      await saveQueue.current;
      const latest = latestState.current;
      const normalized = { ...latest, settings: { ...latest.settings, appName: latest.settings.appName.trim() || DEFAULT_SETTINGS.appName } };
      await saveState(normalized);
      lastSaved.current = JSON.stringify(normalized); latestState.current = normalized; setState(normalized);
      return await action();
    } finally {
      try { restoreGithubState(await loadState()); }
      catch (error) { setLoadError(true); toast(`同步后档案读取失败，已暂停保存：${errorText(error)}`, 'error'); throw error; }
      finally { githubCompletion.current = null; setGithubBusy(false); finish(); }
    }
  }
  function syncGithubAfterRecords() {
    if (!window.desktop || closePending.current) return;
    autoGithubPending.current = true;
    if (autoGithubCompletion.current) return;
    setAutoGithubBusy(true);
    // Only this worker awaits the network. New record updates request one more
    // pass with the latest saved archive, without holding the archive/UI lock.
    autoGithubCompletion.current = (async () => {
      try {
        while (autoGithubPending.current && !closePending.current) {
          autoGithubPending.current = false;
          try {
            const status = await window.desktop!.githubSyncStatus();
            if (!status.tokenConfigured) continue;
            await bannerCompletion.current;
            if (closePending.current) break;
            const saving = saveQueue.current.catch(() => {}).then(async () => {
              if (closePending.current) return;
              const latest = latestState.current;
              await saveState(latest);
              lastSaved.current = JSON.stringify(latest);
            });
            saveQueue.current = saving;
            await saving;
            if (closePending.current) break;
            const result = await window.desktop!.autoUploadGithubSync();
            if (result.uploaded && !autoGithubPending.current && !closePending.current) toast(`已自动备份到 GitHub：${result.path}。`);
          } catch (error) {
            if (!autoGithubPending.current && !closePending.current) toast(`GitHub 自动备份失败：${errorText(error)} 本地抽卡记录已保留，可稍后重新更新记录或手动备份。`, 'error');
          }
        }
      } finally { autoGithubCompletion.current = null; setAutoGithubBusy(false); }
    })();
  }
  function restoreGithubState(value: AppState) {
    const original = validateLoadedState(value);
    const next = autoCalibrate(original);
    lastSaved.current = JSON.stringify(original); latestState.current = next; setState(next);
    setAccountId(''); setCategoryId(''); setTablePage(1); setFivePage(1);
  }
  function openExternal(url: string) { if (window.desktop) window.desktop.openExternal(url).catch(e => toast(errorText(e), 'error')); else window.open(url, '_blank', 'noopener,noreferrer'); }
  function openStandard() { openExternal('https://uigf.org/'); }

  return <><div inert={githubBusy ? true : undefined} className={`app-shell themed palette-${state.settings.appearance.palette} scope-${state.settings.appearance.scope} ${backgroundImageUrl ? "has-art" : ""} ${appearanceOpen ? "editing-appearance" : ""}`} style={appearanceStyle(state.settings, backgroundImageUrl)}>
    {backgroundImageUrl && <div className="custom-background" aria-hidden="true" />}
    <aside className="sidebar">
      <div className="brand" data-tauri-drag-region><div className="brand-mark" data-tauri-drag-region><img data-tauri-drag-region src="./castorice-buns-icon-simple-32.png" srcSet="./castorice-buns-icon-simple-32.png 1x, ./castorice-buns-icon-simple-64.png 2x" width={32} height={32} alt="CastoriceWish 图标" draggable={false} /></div><div data-tauri-drag-region><strong data-tauri-drag-region>{state.settings.appName}</strong><span data-tauri-drag-region>每一次相遇，都值得记录</span></div></div>
      <button className={`settings-nav home-nav ${page === 'home' ? 'active' : ''}`} aria-label="首页" onClick={() => setPage('home')}><House size={19} /><span>首页</span></button>
      <div className="nav-label">我的游戏 <span>02</span></div>
      {(Object.keys(GAMES) as GameId[]).map(id => <button key={id} className={`game-nav ${game === id && page === 'records' ? 'active' : ''}`} onClick={() => changeGame(id)}><img className="game-symbol" src={GAMES[id].icon} alt="" /><div><strong>{GAMES[id].name}</strong><span>{GAMES[id].en}</span></div><ChevronRight size={15} /></button>)}
      <div className="sidebar-divider" /><button className={`settings-nav tools-nav ${page === 'tools' ? 'active' : ''}`} onClick={() => setPage('tools')}><Wrench size={19} /><span>工具</span></button><button className={`settings-nav ${page === 'settings' ? 'active' : ''}`} onClick={() => setPage('settings')}><Settings2 size={19} /><span>设置</span></button>
      <div className="sidebar-bottom"><div className="version"><span className="version-name">{state.settings.appName.trim() || DEFAULT_SETTINGS.appName}</span><span>v{APP_VERSION}</span></div></div>
    </aside>
    <main className="main-area">
      <div className="titlebar" data-tauri-drag-region><div className="breadcrumb" data-tauri-drag-region><span data-tauri-drag-region>{state.settings.appName}</span><ChevronRight size={12} data-tauri-drag-region /><span data-tauri-drag-region>{page === 'home' ? '首页' : page === 'settings' ? '设置' : page === 'tools' ? '工具' : GAMES[game].name}</span></div><div className="window-actions"><AppUpdateHint state={appUpdateState} store={appUpdates} /><button className="appearance-toggle" aria-label="打开外观工作台" aria-expanded={appearanceOpen} disabled={!loaded || loadError} onClick={() => appearanceOpen ? closeAppearance() : setAppearanceOpen(true)}><WandSparkles size={14} /><span>外观</span></button>{window.desktop && <><button onClick={() => window.desktop?.minimize()} aria-label="最小化"><Minus size={15} /></button><button onClick={() => window.desktop?.maximize()} aria-label="最大化"><Maximize2 size={13} /></button><button className="close-window" onClick={() => window.desktop?.close()} aria-label="关闭"><X size={16} /></button></>}</div></div>
      <div className="main-scroll" ref={mainScrollRef}>
      {!loaded ? <div className="loading-screen"><LoaderCircle className="spin" /> 正在打开本地档案…</div> : page === 'home' ? <HomeDashboard library={state.bannerLibrary} updating={bannerUpdating} loadError={loadError} onGame={changeGame} /> : page === 'records' ? <div className="content">
        <header className="page-header record-header" aria-label="账号与记录操作">
          <div className="account-summary">
            <div className="account-select"><img className="small-game-symbol" src={GAMES[game].icon} alt="" /><strong>{GAMES[game].name}</strong>{account ? <Select label="选择账号" value={account.uid} options={accounts.map(a => ({ value: a.uid, label: `UID ${a.uid}${state.settings.accountNames?.[`${a.game}:${a.uid}`] ? `  ${state.settings.accountNames[`${a.game}:${a.uid}`]}` : ''}` }))} onChange={value => { setAccountId(value); setTablePage(1); setFivePage(1); }} /> : <span className="muted">等待导入账号</span>}</div>
            <span className="sync-time"><Clock3 size={13} />{account?.updatedAt ? `更新于 ${new Date(account.updatedAt).toLocaleString('zh-CN', { hour12: false })}` : '尚未同步'}</span>
          </div>
          <div className="header-actions"><button className="secondary-button" onClick={onImport} disabled={actionBusy || syncBusy || loadError}><ArrowDownToLine size={16} />导入</button><button className="secondary-button" onClick={() => onExport('current')} disabled={actionBusy}><ArrowUpFromLine size={16} />导出</button><button className="primary-button" onClick={() => { setSyncMode('incremental'); setSyncOpen(true); }} disabled={syncBusy || loadError}>{syncBusy ? <LoaderCircle className="spin" size={16} /> : <RefreshCw size={16} />}读取游戏记录</button></div>
        </header>
        {loadError && <div className="error-banner">本地档案读取异常，已暂停保存。请通过数据目录备份并恢复原始文件。</div>}
        <div className="summary-grid"><div className="summary-card"><div className="stat-label">累计抽卡<Layers3 size={17} /></div><div className="stat-value">{records.length.toLocaleString()}<span>抽</span></div></div><div className="summary-card"><div className="stat-label">五星邂逅<Star size={17} /></div><div className="stat-value gold">{totalFive}<span>次</span></div></div><div className="summary-card"><div className="stat-label">平均出金<Sparkles size={17} /></div><div className="stat-value">{stats.averagePity === null ? '—' : stats.averagePity.toFixed(1)}<span>抽</span></div></div><div className="summary-card"><div className="stat-label pity-label"><span>当前卡池已垫</span><PityIndicator status={stats.nextGuarantee} weapon={category.kind === 'weapon' && game === 'genshin'} /></div><div className="stat-value mint">{stats.currentPityPartial || (stats.fiveCount === 0 && stats.total > 0) ? '≥' : ''}{stats.currentPity}<span>/ {category.pity}</span></div><div className="stat-foot"><Progress value={stats.currentPity} max={category.pity} /></div></div></div>
        <div className="record-section" ref={recordsRef}><div className="record-art" aria-hidden="true" /><div className="section-title"><div><h2>抽卡记录</h2><p>每一颗星，都有它的故事</p></div><div className="view-switch"><button className={view === 'five' ? 'active' : ''} onClick={() => setView('five')}><Sparkles size={14} />五星邂逅</button><button className={view === 'all' ? 'active' : ''} onClick={() => setView('all')}><List size={15} />全部记录</button></div></div>
          <div className="banner-tabs">{bannerCategories.map(c => <button key={c.id} className={category.id === c.id ? 'active' : ''} onClick={() => { setCategoryId(c.id); setTablePage(1); setFivePage(1); }}>{c.shortLabel}<span>{accountView.categories.get(c.id)!.stats.total}</span></button>)}</div>
          <div className="pool-caption"><span>{category.label}<span className="caption-dot">·</span>{stats.fiveCount} 个五星<span className="caption-dot">·</span>{stats.fourCount} 个四星<span className="caption-dot">·</span>{stats.threeCount} 个三星</span><span>{view === 'five' ? '按出金时间，最近优先' : rankFilter === 'all' ? '全星级记录，最近优先' : `${rankFilter} 星记录，最近优先`}</span></div>
          {!categoryRecords.length ? <div className="empty-state"><div className="empty-orbit"><Sparkles size={30} /></div><h3>你的下一次相遇，从这里开始</h3><p>{records.length ? '当前分类还没有记录，试试其他卡池。' : '读取游戏记录，或导入 UIGF / SRGF 文件建立你的档案。'}</p><button className="secondary-button" onClick={records.length ? () => setCategoryId(bannerCategories.find(c => accountView.categories.get(c.id)!.stats.total > 0)?.id || '') : onImport}>{records.length ? '查看有记录的卡池' : '导入抽卡记录'}<ChevronRight size={14} /></button></div> : view === 'five' ? <>
            {stats.fiveStars.length ? <div className="pull-grid">{stats.fiveStars.slice((activeFivePage - 1) * 50, activeFivePage * 50).map(p => <PullCard key={p.record.id} pull={p} category={category} overrides={state.settings.avatarOverrides} occurrence={occurrences.get(p.record.itemId || p.record.name) || 1} onMark={markRecord} onIcon={chooseImage} />)}</div> : <div className="empty-state compact"><Star size={25} /><h3>相遇正在路上</h3><p>已保存 {stats.total} 条记录，还没有五星。你可以在“全部记录”查看每一抽。</p></div>}
            {stats.fiveStars.length > 50 && <div className="pagination" aria-label="五星分页"><span>第 {activeFivePage} / {maxFivePage} 页 · 每页 50 个五星 · 共 {stats.fiveStars.length} 个</span><button disabled={activeFivePage <= 1} onClick={() => setFivePage(activeFivePage - 1)}>上一页</button><button disabled={activeFivePage >= maxFivePage} onClick={() => setFivePage(activeFivePage + 1)}>下一页</button></div>}
            <div className="records-hint"><CircleHelp size={14} /><span>无法核实当期 UP 时显示“待确认”，可通过记录右上角手动标记。</span></div>
          </> : <><div className="table-toolbar"><label className="search-field"><Search size={15} /><input placeholder="搜索名称或日期" value={search} onChange={e => { setSearch(e.target.value); setTablePage(1); }} /></label><Select label="筛选星级" value={rankFilter} options={[{ value: 'all', label: '全部星级' }, { value: '5', label: '★★★★★' }, { value: '4', label: '★★★★' }, { value: '3', label: '★★★' }]} onChange={value => { setRankFilter(value); setTablePage(1); }} /><span className="muted tiny">找到 {filteredRecords.length} 条记录</span></div><div className="table-scroll"><table><thead><tr><th>角色 / 装备</th><th>星级</th><th>类型</th><th>五星结果</th><th>抽取时间</th></tr></thead><tbody>{filteredRecords.slice((activeTablePage - 1) * 50, activeTablePage * 50).map(r => <tr key={r.id}><td><div className="table-item"><Avatar record={r} overrides={state.settings.avatarOverrides} /><span>{r.name}</span></div></td><td><span className={`table-stars stars-${r.rank}`}>{r.rank === null ? '未知' : '★'.repeat(r.rank)}</span></td><td>{r.itemType || '—'}</td><td><TablePullResult pull={fiveStarsById.get(r.id)} category={category} /></td><td>{r.time}</td></tr>)}</tbody></table>{!filteredRecords.length && <p className="no-results">没有匹配的记录。</p>}</div><div className="pagination"><span>第 {activeTablePage} / {maxPage} 页 · 每页 50 条</span><button disabled={activeTablePage <= 1} onClick={() => setTablePage(activeTablePage - 1)}>上一页</button><button disabled={activeTablePage >= maxPage} onClick={() => setTablePage(activeTablePage + 1)}>下一页</button></div></>}
        </div><footer className="page-footer"><span><Database size={12} /> 所有记录保存在本机</span><button onClick={openStandard}>支持 UIGF 通用格式<ExternalLink size={12} /></button></footer>
      </div> : page === 'tools' ? <div className="content settings-content"><header className="page-header"><div><div className="eyebrow">游戏助手</div><h1>工具</h1><p>管理游戏相关的实用功能。</p></div><Wrench className="settings-header-icon" size={38} /></header>
        <section className="settings-panel"><div className="panel-heading"><div className="panel-icon violet"><Monitor size={20} /></div><div><h2>星穹铁道 · 120 FPS</h2><p>通过本机图形配置调整帧率上限</p></div><span className="experimental-tag">实验功能</span></div><div className="setting-row"><div><strong>开启 120 FPS</strong><p>{!window.desktop ? '请在 Windows 桌面版中使用此功能。' : fps?.message || '正在读取图形配置…'}</p></div><button role="switch" aria-checked={fps?.fps === 120} aria-label="开启星穹铁道120FPS" className={`toggle ${fps?.fps === 120 ? 'on' : ''}`} disabled={!window.desktop || fpsBusy || !fps?.available} onClick={() => toggleFps()}><span>{fpsBusy && <LoaderCircle className="spin" size={12} />}</span></button></div>{fps?.backupAvailable && <div className="fps-recovery"><button className="secondary-button" disabled={fpsBusy} onClick={() => toggleFps(false)}><RefreshCw size={14} />恢复原帧率</button></div>}<div className="settings-note"><ShieldCheck size={15} /><p>请先关闭游戏。首次开启会备份原始设置；关闭此开关会恢复原来的 FPS。游戏更新或修改帧率可能覆盖此设置，实际帧率取决于设备与当前游戏版本。</p></div></section>
      </div> : <div className="content settings-content"><header className="page-header"><div><div className="eyebrow">属于你的工作台</div><h1>设置<span>你的专属档案。</span></h1><p>调整外观、连接游戏，让记录更合你的习惯。</p></div><Settings2 className="settings-header-icon" size={38} /></header>
        <section className="settings-panel"><div className="panel-heading"><div className="panel-icon"><Gamepad2 size={20} /></div><div><h2>游戏与日志</h2><p>默认自动查找，也可以指定游戏路径与日志文件</p></div></div>{(Object.keys(GAMES) as GameId[]).map(id => <div className="game-path-group" key={id}><h3><img className="small-game-symbol" src={GAMES[id].icon} alt="" />{GAMES[id].name}</h3><div className="path-row"><label>游戏目录</label><input aria-label={`${GAMES[id].name}游戏目录`} placeholder="自动检测 · 或选择游戏安装目录" value={state.settings.gamePaths[id]} onChange={e => patchSettings({ gamePaths: { ...state.settings.gamePaths, [id]: e.target.value } })} /><button className="icon-button" aria-label={`选择${GAMES[id].name}游戏目录`} onClick={() => choosePath('game', id)}><FolderOpen size={17} /></button></div><div className="path-row"><label>日志文件</label><input aria-label={`${GAMES[id].name}日志文件`} placeholder="自动检测 · Player.log / output_log.txt" value={state.settings.logPaths[id]} onChange={e => patchSettings({ logPaths: { ...state.settings.logPaths, [id]: e.target.value } })} /><button className="icon-button" aria-label={`选择${GAMES[id].name}日志文件`} onClick={() => choosePath('log', id)}><FolderOpen size={17} /></button></div></div>)}<div className="settings-note"><CircleHelp size={15} /><p>读取前先在游戏内打开祈愿 / 跃迁历史页面。游戏只提供其仍保留的记录；定期同步可在本地持续累计历史。</p></div></section>

        <BannerSettings state={state} currentAccount={account ? `${account.game}:${account.uid}` : undefined} disabled={!loaded || loadError} onCommit={commitBannerChange} updating={bannerUpdating} updateStatus={bannerUpdateStatus} onRefresh={refreshBanners} />
        <GithubSyncPanel disabled={loadError || actionBusy || syncBusy || bannerUpdating || autoGithubBusy} backgroundBusy={autoGithubBusy} onRun={runGithubTask} onRestored={restoreGithubState} />
        <section className="settings-panel"><div className="panel-heading"><div className="panel-icon"><Database size={20} /></div><div><h2>数据与备份</h2><p>你的记录，随时带走</p></div></div><div className="setting-row"><div><strong>通用格式导入 / 导出</strong><p>支持 UIGF 4.x、旧版原神 UIGF 与星铁 SRGF；导出全部游戏、账号和星级的 UIGF 4.2。</p></div><div className="setting-actions"><button className="secondary-button" onClick={onImport} disabled={actionBusy || loadError}><ArrowDownToLine size={15} />导入</button><button className="secondary-button" onClick={() => onExport('all')} disabled={actionBusy}><ArrowUpFromLine size={15} />导出</button></div></div><div className="setting-row"><div><strong>本地数据目录</strong><p>保存在程序同级的 CastoriceWish_Data，包含档案、图片和恢复备份。</p></div><button className="secondary-button" disabled={!window.desktop} onClick={() => window.desktop?.openDataFolder().catch(e => toast(errorText(e), 'error'))}><FolderOpen size={15} />打开目录</button></div><div className="about-row"><span>数据格式</span><button onClick={openStandard}>UIGF 格式规范<ExternalLink size={12} /></button></div></section>
        <AppUpdateSettings state={appUpdateState} store={appUpdates} onDownload={openExternal} />
      </div>}
      </div>
    </main>
    <AppUpdateDialog state={appUpdateState} store={appUpdates} onDownload={openExternal} />
    {appearanceOpen && <AppearancePanel settings={state.settings} imageUrl={backgroundImageUrl} showFirstLaunchRecommendation={showFirstLaunchRecommendation} onSkipRecommendation={skipFirstLaunchRecommendation} onChange={patchSettings} onChooseImage={() => chooseImage()} onRecommend={openExternal} onClose={closeAppearance} />}
    <input ref={inputRef} className="hidden" type="file" accept=".json,application/json" onChange={async e => { const file = e.target.files?.[0]; if (file) try { if (file.size > 100 * 1024 * 1024) throw new Error('文件超过 100 MB。'); await mergeImport(await file.text(), file.name); } catch (error) { toast(errorText(error), 'error'); } e.target.value = ''; }} />
    <input ref={imageRef} className="hidden" type="file" accept="image/png,image/jpeg,image/webp" onChange={e => { const file = e.target.files?.[0]; if (!file) return; if (file.size > 2 * 1024 * 1024) { toast('浏览器预览的背景图片请小于 2 MB；桌面版支持 10 MB。', 'error'); return; } const reader = new FileReader(); reader.onload = () => patchSettings({ background: String(reader.result) }); reader.readAsDataURL(file); e.target.value = ''; }} />
    {syncOpen && <div className="modal-backdrop" onClick={() => { if (!syncBusy) { setSyncOpen(false); setSyncUrl(''); } }}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="sync-title" onClick={e => e.stopPropagation()}><button className="modal-close icon-button" disabled={syncBusy} aria-label="关闭读取窗口" onClick={() => { setSyncOpen(false); setSyncUrl(''); }}><X size={18} /></button><div className="sync-heading"><div className="modal-symbol"><RefreshCw size={25} /></div><h2 id="sync-title">读取{GAMES[game].name}记录</h2></div><p>先在游戏中打开{game === 'genshin' ? '祈愿' : '跃迁'}历史页面，再点击开始读取。工具将从日志与缓存查找查询地址，并同步所有星级的记录。</p>
      <label className="url-label sync-mode">读取方式
        <select value={syncMode} disabled={syncBusy} onChange={e => setSyncMode(e.target.value === 'full' ? 'full' : 'incremental')}>
          <option value="incremental">差分读取</option>
          <option value="full">读取全部</option>
        </select>
      </label>
      <p className="sync-mode-hint">{syncMode === 'incremental' ? '各卡池读到本地最新记录后停止。首次读取会获取全部可查询记录。' : '重新读取游戏接口当前可查询的所有记录，可用于补齐遗漏。'}</p>
      <label className="url-label">手动查询地址 <span>可选</span><textarea disabled={syncBusy} rows={3} value={syncUrl} onChange={e => setSyncUrl(e.target.value)} placeholder="自动读取失败时，可粘贴官方抽卡记录 URL（含 authkey）。" /></label><div className="settings-note"><ShieldCheck size={14} /><p>查询地址只用于本次请求，不会写入档案或日志。请勿把包含 authkey 的地址分享给他人。</p></div>{syncBusy && <div className="sync-progress"><LoaderCircle className="spin" size={15} />{syncProgress}</div>}<button className="primary-button sync-start" disabled={syncBusy} onClick={sync}>{syncBusy ? <LoaderCircle className="spin" size={17} /> : <RefreshCw size={17} />}{syncSaving ? '正在保存…' : syncBusy ? '正在同步…' : '开始读取'}</button>{syncBusy && <button className="secondary-button sync-cancel" disabled={cancelBusy || syncSaving} onClick={cancelSync}>{syncSaving ? '保存中，暂不可取消' : cancelBusy ? '正在取消…' : '取消同步，保留原记录'}</button>}</section></div>}
    {notice && <div className={`toast ${notice.kind}`} role="status">{notice.kind === 'success' ? <Check size={17} /> : <CircleHelp size={17} />}<span>{notice.text}</span><button className="icon-button" aria-label="关闭提示" onClick={() => setNotice(null)}><X size={14} /></button></div>}
  </div></>;
}
