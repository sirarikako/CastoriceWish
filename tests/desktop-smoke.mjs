/** External WebDriver acceptance against the unmodified release executable.
 * Reference: https://v2.tauri.app/develop/tests/webdriver/example/webdriverio/
 * Every process and archive belongs to the unique .qa directory created below.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { promisify } from 'node:util';
import { mkdir, copyFile, readFile, writeFile, access, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { remote, Key } from 'webdriverio';
import { runAutoCalibrationAcceptance } from './desktop-auto-calibration.mjs';
import { runStage27Acceptance } from './desktop-stage27.mjs';
import { runExportAcceptance } from './desktop-export.mjs';
import { runBannerCleanupAcceptance } from './desktop-banner-cleanup.mjs';
import { runPoolPerformanceAcceptance } from './desktop-pool-performance.mjs';
import { runRealImageAcceptance } from './desktop-real-images.mjs';
import { runOfficialRefreshAcceptance } from './desktop-official-refresh.mjs';
import { runStage38Acceptance } from './desktop-stage38.mjs';
import { runFirstLaunchAcceptance } from './desktop-first-launch.mjs';
import { runGithubFeedbackAcceptance } from './desktop-github-feedback.mjs';
import { runAutoGithubAcceptance } from './desktop-auto-github.mjs';

const runFile = promisify(execFile);
const project = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const arguments_ = process.argv.slice(2);
const exeIndex = arguments_.indexOf('--exe');
if (exeIndex >= 0 && !arguments_[exeIndex + 1]) throw new Error('--exe 后必须提供发行 EXE 路径。');
const sourceExe = path.resolve(project, exeIndex >= 0 ? arguments_[exeIndex + 1] : 'src-tauri/target/release/CastoriceWish.exe');
const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
const runRoot = path.join(project, '.qa', `desktop-${timestamp}`);
const portableDirectory = path.join(runRoot, '中文 空格 便携目录');
const workingDirectory = path.join(runRoot, '工作目录');
const application = path.join(portableDirectory, path.basename(sourceExe));
const dataDirectory = path.join(portableDirectory, 'CastoriceWish_Data');
const screenshots = path.join(runRoot, 'screenshots');
const driverExecutable = path.join(project, '.tools', 'bin', 'tauri-driver.exe');
const nativeDriver = path.join(project, '.tools', 'edge-driver', 'msedgedriver.exe');
const versionIndex = arguments_.indexOf('--expected-version');
const expectedVersion = versionIndex >= 0 ? arguments_[versionIndex + 1] : JSON.parse(await readFile(path.join(project, 'package.json'), 'utf8')).version;
const results = {
  startedAt: new Date().toISOString(), sourceExe, copiedExe: application, workingDirectory,
  expectedVersion, checks: [], screenshots: [], startups: [],
  excluded: ['真实账号网络同步', '真实注册表 FPS 写入', '原生导入/导出/迁移文件对话框（格式与文件 I/O 由 TypeScript/Rust 测试覆盖）'],
};
let browser;
let driver;
let mainWindowPid;
let mainWindowHandle;
let sessionDataDirectory = dataDirectory;
let driverLog = '';
const ownedChildren = new Set();
let stopping = false;
let bannerServer;
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const archive = () => readFile(path.join(dataDirectory, 'state.json'), 'utf8').then(JSON.parse);

async function waitFor(action, description, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let error;
  do {
    try { const value = await action(); if (value) return value; } catch (caught) { error = caught; }
    await delay(100);
  } while (Date.now() < deadline);
  if (browser) {
    console.error('超时页面诊断', await browser.execute(() => ({ images: [...document.images].map(image => ({ src: image.src, complete: image.complete, width: image.naturalWidth })).slice(-5), resources: performance.getEntriesByType('resource').filter(entry => entry.name.includes('cw-image')).map(entry => ({ name: entry.name, status: entry.responseStatus, duration: entry.duration })), violations: window.__poolCspViolations })).catch(String));
    console.error('浏览器诊断', await browser.getLogs('browser').catch(String));
  }
  throw new Error(`${description} 超时${error ? `：${error.message}` : ''}`);
}
async function unusedPort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
function ownedSpawn(executable, args = [], options = {}) {
  const child = spawn(executable, args, { windowsHide: true, cwd: workingDirectory, stdio: ['ignore', 'pipe', 'pipe'], ...options });
  ownedChildren.add(child);
  child.once('exit', () => ownedChildren.delete(child));
  child.on('error', error => { driverLog += `spawn error: ${error.message}\n`; });
  return child;
}
async function stopOwnedProcesses() {
  if (stopping) return;
  stopping = true;
  // PID tree cleanup applies only to child processes created by this test.
  for (const child of [...ownedChildren].reverse()) {
    if (child.exitCode !== null || !child.pid) continue;
    await runFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }).catch(() => {});
  }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void stopOwnedProcesses().finally(() => process.exit(130)); });
async function nativeWindow(pid, handle) {
  const command = `[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class CastoriceQaWindow { [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd); [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, System.Text.StringBuilder text, int maximum); [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid); }'; $qaProcess = Get-Process -Id $env:CASTORICE_QA_PID -ErrorAction Stop; $qaHandle = if ($env:CASTORICE_QA_WINDOW_HANDLE) { [IntPtr]([Int64]$env:CASTORICE_QA_WINDOW_HANDLE) } else { $qaProcess.MainWindowHandle }; $qaForegroundPid = [uint32]0; [CastoriceQaWindow]::GetWindowThreadProcessId([CastoriceQaWindow]::GetForegroundWindow(), [ref]$qaForegroundPid) | Out-Null; $qaTitle = New-Object System.Text.StringBuilder 512; [CastoriceQaWindow]::GetWindowText($qaHandle,$qaTitle,512) | Out-Null; @{title=$qaTitle.ToString(); handle=$qaHandle.ToInt64(); minimized=[CastoriceQaWindow]::IsIconic($qaHandle); foregroundPid=$qaForegroundPid} | ConvertTo-Json -Compress`;
  const { stdout } = await runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    windowsHide: true, env: { ...process.env, CASTORICE_QA_PID: String(pid), CASTORICE_QA_WINDOW_HANDLE: handle ? String(handle) : '' }, timeout: 10000,
  });
  return JSON.parse(stdout.trim());
}
async function recordMemory(pid) {
  // Enumerate only PID/parent PID through CIM. Read memory for this app's WebView tree.
  const command = `$qaRows = @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId); $qaFamily = New-Object 'System.Collections.Generic.HashSet[int]'; [void]$qaFamily.Add([int]$env:CASTORICE_QA_PID); do { $qaAdded = $false; foreach ($qaRow in $qaRows) { if ($qaFamily.Contains([int]$qaRow.ParentProcessId) -and $qaFamily.Add([int]$qaRow.ProcessId)) { $qaAdded = $true; } } } while ($qaAdded); $qaMetrics = @(foreach ($qaId in $qaFamily) { $qaProcess = Get-Process -Id $qaId -ErrorAction SilentlyContinue; if ($qaProcess -and ($qaId -eq [int]$env:CASTORICE_QA_PID -or $qaProcess.ProcessName -eq 'msedgewebview2')) { [pscustomobject]@{pid=$qaId; workingSetBytes=$qaProcess.WorkingSet64; privateBytes=$qaProcess.PrivateMemorySize64}; } }); @{rootPid=[int]$env:CASTORICE_QA_PID; processCount=$qaMetrics.Count; workingSetBytes=($qaMetrics | Measure-Object workingSetBytes -Sum).Sum; privateBytes=($qaMetrics | Measure-Object privateBytes -Sum).Sum; processes=$qaMetrics} | ConvertTo-Json -Depth 4 -Compress`;
  const { stdout } = await runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    windowsHide: true, env: { ...process.env, CASTORICE_QA_PID: String(pid) }, timeout: 10000,
  });
  const sampled = JSON.parse(stdout.trim());
  assert.ok(sampled.processes.some(process => process.pid === pid), '内存样本缺少本次主进程。');
  return {
    ...sampled,
    workingSetBytes: sampled.processes.reduce((sum, process) => sum + process.workingSetBytes, 0),
    privateBytes: sampled.processes.reduce((sum, process) => sum + process.privateBytes, 0),
    sampledAt: new Date().toISOString(),
    scope: 'main process plus descendant WebView2 processes; stable first fixture window',
  };
}
async function takeScreenshot(name) {
  await browser.execute(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const filename = path.join(screenshots, `${name}.png`);
  await browser.saveScreenshot(filename);
  results.screenshots.push(path.relative(runRoot, filename));
}
async function check(name, action) {
  if (arguments_.includes('--official-refresh-only') && !name.startsWith('官方图片缺项：')) return;
  if (arguments_.includes('--auto-github-only') && !/GitHub 自动备份专项：|GitHub 提示专项：|不经 WebDriver/.test(name)) return;
  if (arguments_.includes('--summary-label-only') && !/原样 EXE|平均出金标题专项：|不经 WebDriver/.test(name)) return;
  if (arguments_.includes('--github-feedback-only') && !/GitHub 提示专项：|不经 WebDriver/.test(name)) return;
  if (arguments_.includes('--first-launch-only') && !/首次引导专项：|不经 WebDriver/.test(name)) return;
  if (arguments_.includes('--stage38-only') && !/阶段38：|不经 WebDriver/.test(name)) return;
  if (arguments_.some(arg => arg === '--image-performance-only' || arg === '--image-performance-baseline') && !/真实图片专项：|不经 WebDriver/.test(name)) return;
  if (arguments_.includes('--pool-performance-baseline') && !name.startsWith('卡池性能专项：')) return;
  if (arguments_.includes('--pool-performance-only') && !/卡池性能专项：|本地图片缓存通过真实 IPC|不经 WebDriver/.test(name)) return;
  if (arguments_.includes('--natural-only') && !name.startsWith('最终 EXE 不经 WebDriver')) return;
  if (arguments_.includes('--banner-cleanup-only') && !/卡池清理专项：|不经 WebDriver/.test(name)) return;
  if (arguments_.includes('--banner-layout-only') && !/原样 EXE|卡池表格与校准预览|五星名单间距|不经 WebDriver/.test(name)) return;
  if (arguments_.includes('--export-only') && !/导出专项：|不经 WebDriver/.test(name)) return;
  if (arguments_.includes('--stage27-only') && !/阶段27：|不经 WebDriver/.test(name)) return;
  if (arguments_.includes('--auto-calibration-only') && !name.startsWith('v1 自动校准专项：')) return;
  if (arguments_.includes('--background-update-only') && !/原样 EXE|外观设置、|主题参数独立|关闭等待|再次启动保持|public\/v1 启动|PolyxiaBannerData 新默认源|不经 WebDriver/.test(name)) return;
  if (arguments_.includes('--github-only') && !/原样 EXE|双游戏、账号|侧栏移除|GitHub 同步配置/.test(name)) return;
  if (arguments_.includes('--names-only') && !/统计文案/.test(name)) return;
  if (arguments_.includes('--after-names') && !/超过 CSS|旧内置背景|本地图片缓存|public\/v1 启动|完整 Schema|卡池概览|不经 WebDriver/.test(name)) return;
  if (arguments_.includes('--editor-only') && !/完整 Schema|卡池概览|最新 Schema|不经 WebDriver/.test(name)) return;
  const started = Date.now();
  try {
    const detail = await action();
    results.checks.push({ name, passed: true, elapsedMs: Date.now() - started, ...(detail ? { detail } : {}) });
    console.log(`通过：${name}`);
  } catch (error) {
    results.checks.push({ name, passed: false, elapsedMs: Date.now() - started, error: error.stack || String(error) });
    console.error(`失败：${name}：${error.message}`);
    if (browser) await takeScreenshot('failure').catch(() => {});
    throw error;
  }
}
async function visiblePageHealthy() {
  const layout = await browser.execute(() => {
    const element = document.querySelector('.window-actions');
    const rect = element?.getBoundingClientRect();
    return {
      viewport: { width: innerWidth, height: innerHeight, scale: devicePixelRatio },
      width: document.documentElement.scrollWidth,
      rootScrollTop: document.scrollingElement.scrollTop,
      rootHeight: document.documentElement.scrollHeight,
      mainScroll: (() => { const main = document.querySelector('.main-scroll'); const rect = main.getBoundingClientRect(); return { top: rect.top, bottom: rect.bottom, width: main.clientWidth, height: main.clientHeight, scrollTop: main.scrollTop }; })(),
      titlebar: (() => { const rect = document.querySelector('.titlebar').getBoundingClientRect(); return { top: rect.top, bottom: rect.bottom }; })(),
      actions: rect ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } : null,
      errors: window.__castoriceQaErrors || [],
      alerts: [...document.querySelectorAll('[role="alert"], .error-banner')].map(node => node.textContent),
    };
  });
  assert.ok(layout.width <= layout.viewport.width + 2, `页面横向溢出：${JSON.stringify(layout)}`);
  assert.ok(layout.actions && layout.actions.left >= 0 && layout.actions.right <= layout.viewport.width + 2, '窗口操作按钮被裁切。');
  assert.equal(layout.rootScrollTop, 0);
  assert.ok(layout.rootHeight <= layout.viewport.height + 2, '根页面仍有纵向滚动。');
  assert.equal(layout.titlebar.top, 0);
  assert.equal(layout.mainScroll.top, layout.titlebar.bottom, '内容滚动区没有对齐标题栏下沿。');
  assert.ok(Math.abs(layout.mainScroll.bottom - layout.viewport.height) <= 2);
  assert.deepEqual(layout.errors, []);
  assert.deepEqual(layout.alerts, []);
  return layout;
}
async function clickText(selector, text) {
  const elements = await browser.$$(selector);
  for (const element of elements) if ((await element.getText()).includes(text)) { await element.scrollIntoView(); await element.click(); return; }
  throw new Error(`未找到 ${selector} 中的“${text}”。`);
}
async function pityIndicatorLayout(expected) {
  const layout = await browser.execute(() => {
    const label = document.querySelector('.pity-label');
    const indicator = label.querySelector('.pity-status, .pity-icon');
    const rect = element => { const r = element.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
    const style = getComputedStyle(indicator);
    return { label: rect(label), title: rect(label.firstElementChild), indicator: rect(indicator), clock: indicator.classList.contains('pity-icon'), text: indicator.textContent,
      radius: parseFloat(style.borderTopLeftRadius), border: parseFloat(style.borderTopWidth), foot: label.parentElement.querySelector('.stat-foot').textContent };
  });
  assert.equal(layout.clock, expected === null);
  assert.equal(layout.text, expected || '');
  assert.equal(layout.foot, '');
  assert.ok(layout.indicator.left >= layout.title.right && layout.indicator.right <= layout.label.right + 1, '保底标识与标题重叠或超出右侧。');
  assert.ok(layout.indicator.top >= layout.label.top - 1 && layout.indicator.bottom <= layout.label.bottom + 1, '保底标识没有位于右上角标题行。');
  // At 150% scaling Chromium may snap a 1px border to 0.667 CSS pixels.
  if (expected) assert.ok(layout.radius >= 6 && layout.border > 0, `大小保底缺少圆角边框：${JSON.stringify(layout)}`);
  return layout;
}
async function chooseByKeyboard(label, keys) {
  const element = await browser.$(`[role="combobox"][aria-label="${label}"]`);
  await element.scrollIntoView({ block: 'nearest' });
  await browser.execute(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await element.click();
  await browser.waitUntil(async () => await element.getAttribute('aria-expanded') === 'true', { timeout: 3000 });
  // Separate actions let each navigation update commit before Enter selects it.
  for (const key of keys) await browser.keys(key);
  if (keys.at(-1) === Key.Enter) await browser.waitUntil(async () => await element.getAttribute('aria-expanded') === 'false', { timeout: 3000 });
}
async function searchSelect(value) {
  // Element Clear emits a synthetic blur in EdgeDriver; use ordinary user keys.
  await browser.$('.select-menu:popover-open .select-search').click();
  await browser.keys([Key.Control, 'a']);
  await browser.keys(Key.Backspace);
  if (value) await browser.keys(value);
}
async function setViewportSize(width, height) {
  const inner = await browser.execute(() => ({ width: innerWidth, height: innerHeight, scale: devicePixelRatio }));
  // EdgeDriver window/rect only resizes WebView's automation child on this host.
  // Resize our known native parent instead so Tauri actually saves the tested size.
  const type = `using System; using System.Runtime.InteropServices; public static class CastoriceQaResize {
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll", SetLastError=true)] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int width, int height, uint flags);
    public static string Resize(IntPtr hwnd, uint expectedPid, int width, int height) {
      var previous=SetThreadDpiAwarenessContext(new IntPtr(-4));
      try { uint pid; GetWindowThreadProcessId(hwnd,out pid); if(pid!=expectedPid) throw new Exception("窗口不属于本次测试进程");
        Rect outer,client; if(!GetWindowRect(hwnd,out outer)||!GetClientRect(hwnd,out client)) throw new Exception("无法读取原生窗口尺寸");
        int frameWidth=(outer.Right-outer.Left)-(client.Right-client.Left); int frameHeight=(outer.Bottom-outer.Top)-(client.Bottom-client.Top);
        if(!SetWindowPos(hwnd,IntPtr.Zero,0,0,width+frameWidth,height+frameHeight,0x0016)) throw new Exception("原生窗口调整失败: "+Marshal.GetLastWin32Error());
        GetClientRect(hwnd,out client); return (client.Right-client.Left)+","+(client.Bottom-client.Top);
      } finally { SetThreadDpiAwarenessContext(previous); }
    }
  }`;
  const command = `Add-Type -TypeDefinition '${type}'; [CastoriceQaResize]::Resize([IntPtr]([Int64]$env:CASTORICE_QA_HWND),[uint32]$env:CASTORICE_QA_PID,[int]$env:CASTORICE_QA_WIDTH,[int]$env:CASTORICE_QA_HEIGHT)`;
  const native = await runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    windowsHide: true, timeout: 10000, env: { ...process.env,
      CASTORICE_QA_PID: String(mainWindowPid), CASTORICE_QA_HWND: String(mainWindowHandle),
      CASTORICE_QA_WIDTH: String(Math.round(width * inner.scale)), CASTORICE_QA_HEIGHT: String(Math.round(height * inner.scale)),
    },
  });
  (results.windowSizing ??= []).push({ inner, requested: { width, height }, nativeClientPixels: native.stdout.trim() });
  await browser.waitUntil(async () => browser.execute((width, height) => Math.abs(innerWidth - width) <= 2 && Math.abs(innerHeight - height) <= 2, width, height), {
    timeout: 10000, timeoutMsg: `窗口内容区域未达到 ${width} × ${height}。`,
  });
}
async function startSession(executable = application, archiveDirectory = dataDirectory, expectsDamage = false) {
  const started = performance.now();
  let driverNavigationRecovery = false;
  browser = await remote({
    hostname: '127.0.0.1', port: results.driverPort, path: '/', logLevel: 'silent',
    connectionRetryCount: 0, connectionRetryTimeout: 30000,
    capabilities: { browserName: 'wry', 'tauri:options': { application: executable } },
  });
  await browser.setTimeout({ implicit: 0, script: 15000, pageLoad: 15000 });
  try {
    await browser.waitUntil(async () => browser.execute(() => Boolean(window.desktop && document.querySelector('.home-content, .summary-grid') && !document.querySelector('.loading-screen'))), {
      timeout: 20000, timeoutMsg: 'Tauri 页面或真实桌面桥接未就绪。',
    });
  } catch (error) {
    const snapshot = await browser.execute(() => ({ url: location.href, ready: document.readyState, title: document.title, body: document.body?.innerHTML.slice(0, 3000), desktop: Boolean(window.desktop), tauri: Boolean(window.__TAURI_INTERNALS__), scripts: [...document.scripts].map(script => script.src), resources: performance.getEntriesByType('resource').map(entry => ({ name: entry.name, duration: entry.duration, size: entry.transferSize })) })).catch(caught => ({ error: String(caught) }));
    if (snapshot.url !== 'about:blank' || !snapshot.tauri || snapshot.body || snapshot.scripts.length || snapshot.resources.length) {
      (results.startupFailures ??= []).push(snapshot);
      throw error;
    }
    // EdgeDriver 155 sometimes leaves the instrumented WebView at about:blank.
    // Record explicit navigation as test setup, never as natural startup proof.
    (results.driverNavigationRecoveries ??= []).push(snapshot);
    driverNavigationRecovery = true;
    console.log('驱动恢复：空白调试页显式打开内置页面；自然启动须另行原生核验。');
    await browser.url('http://tauri.localhost/');
    await browser.waitUntil(async () => browser.execute(() => Boolean(window.desktop && document.querySelector('.home-content, .summary-grid') && !document.querySelector('.loading-screen'))), { timeout: 20000, timeoutMsg: '打开内置页面后桌面服务仍未就绪。' });
  }
  // Existing record regression cases still begin on Genshin; startup itself is now home.
  if (await browser.$('.home-content').isExisting() && !await browser.$('.appearance-panel').isExisting()) await clickText('.game-nav', '原神');
  results.startups.push({ readyMs: Math.round(performance.now() - started), measuredFrom: 'WebDriver session request through fixture UI ready', driverNavigationRecovery });
  if (expectsDamage) await browser.$('.error-banner').waitForDisplayed({ timeout: 10000 });
  sessionDataDirectory = archiveDirectory;
  mainWindowPid = Number((await readFile(path.join(archiveDirectory, '.instance.pid'), 'utf8')).trim());
  mainWindowHandle = (await nativeWindow(mainWindowPid)).handle;
  await browser.execute(() => {
    window.__castoriceQaErrors = [];
    addEventListener('error', event => window.__castoriceQaErrors.push(event.message));
    addEventListener('unhandledrejection', event => window.__castoriceQaErrors.push(String(event.reason)));
    // Imported synthetic UIDs must never make live Enka requests. Invalid UID
    // validation still exercises native IPC; name-specific checks install their own responses.
    const nativeName = window.desktop.fetchAccountName;
    window.desktop.fetchAccountName = (game, uid) => /^\d{9,10}$/.test(uid)
      ? Promise.reject(Error('模拟 Enka 暂不可用')) : nativeName(game, uid);
  });
  results.capabilities = browser.capabilities;
}
async function closeSession() {
  const pid = Number((await readFile(path.join(sessionDataDirectory, '.instance.pid'), 'utf8')).trim());
  const previousFamily = (await recordMemory(pid)).processes.map(process => process.pid);
  try { await browser.execute(() => window.desktop.close()); } catch (error) {
    if (!/closed|no such window|disconnected|invalid session/i.test(error.message)) throw error;
  }
  await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, '关闭时保存完成并退出');
  await browser.deleteSession().catch(() => {});
  browser = undefined;
  // The main process can exit before its WebView2 children. Reattaching to the
  // same profile while those are shutting down can give EdgeDriver a blank page.
  try {
    await waitFor(() => previousFamily.every(pid => { try { process.kill(pid, 0); return false; } catch { return true; } }), '本次窗口的 WebView2 进程完整退出');
  } catch (error) {
    // Keep exact owned-PID diagnostics; never terminate unrelated WebView sessions.
    const diagnostic = await runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-Process -Id ($env:CASTORICE_QA_FAMILY.Split(",") | ForEach-Object { [int]$_ }) -ErrorAction SilentlyContinue | Select-Object Id,ProcessName,StartTime,HasExited | ConvertTo-Json -Compress'], { windowsHide: true, env: { ...process.env, CASTORICE_QA_FAMILY: previousFamily.join(',') }, timeout: 10000 }).catch(error => ({ stdout: error.message }));
    results.webViewExitDiagnostics = [...(results.webViewExitDiagnostics || []), { previousFamily, remaining: diagnostic.stdout }];
    throw error;
  }
}

try {
  await Promise.all([access(sourceExe), access(driverExecutable), access(nativeDriver)]);
  await Promise.all([mkdir(dataDirectory, { recursive: true }), mkdir(workingDirectory, { recursive: true }), mkdir(screenshots, { recursive: true })]);
  await copyFile(sourceExe, application);
  const fixtureState = JSON.parse(await readFile(path.join(project, 'tests', 'fixtures', 'storage-v1.json'), 'utf8'));
  // Ordinary regression stays offline; the explicit live check below covers the default source.
  fixtureState.settings.bannerManifestUrl = 'http://127.0.0.1:0/public/v1/manifest.json';
  // Synthetic custom background keeps layout regressions independent of the
  // removed default illustration. Legacy builtin archives are checked below.
  fixtureState.settings.background = `data:image/png;base64,${(await readFile(path.join(project, 'public/game-icons/genshin.png'))).toString('base64')}`;
  const fixture = JSON.stringify(fixtureState);
  await writeFile(path.join(dataDirectory, 'state.json'), fixture);
  results.exeSha256 = createHash('sha256').update(await readFile(application)).digest('hex');
  results.exeBytes = (await stat(application)).size;
  assert.equal(createHash('sha256').update(await readFile(sourceExe)).digest('hex'), results.exeSha256);
  const pe = await runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-Item -LiteralPath $env:CASTORICE_QA_EXE).VersionInfo | Select-Object FileVersion,ProductVersion | ConvertTo-Json -Compress'], {
    windowsHide: true, env: { ...process.env, CASTORICE_QA_EXE: application }, timeout: 10000,
  });
  results.peVersion = JSON.parse(pe.stdout.trim());
  if (!arguments_.includes('--pool-performance-baseline') && !arguments_.includes('--image-performance-baseline')) assert.equal(results.peVersion.ProductVersion, expectedVersion);
  results.driverPort = await unusedPort();
  results.nativePort = await unusedPort();
  driver = ownedSpawn(driverExecutable, ['--port', String(results.driverPort), '--native-port', String(results.nativePort), '--native-driver', nativeDriver]);
  driver.stdout.on('data', chunk => { driverLog += chunk; });
  driver.stderr.on('data', chunk => { driverLog += chunk; });
  await waitFor(async () => {
    if (driver.exitCode !== null) throw new Error(`tauri-driver 已退出：${driverLog}`);
    try { return (await fetch(`http://127.0.0.1:${results.driverPort}/status`)).ok; } catch { return false; }
  }, '外部 WebDriver 启动');

  if (!arguments_.includes('--banners-only')) {
  await check('原样 EXE 在中文/空格路径及不同工作目录启动，真实 IPC 读取共享合成档案', async () => {
    await startSession();
    const persisted = await browser.execute(() => window.desktop.loadState());
    const initial = JSON.parse(fixture);
    // Startup may install the v1 snapshot and refresh derived UP evidence.
    const rawAccounts = accounts => accounts.map(account => ({ ...account, records: account.records.map(({ autoUp, ...record }) => record) }));
    assert.equal(persisted.version, initial.version);
    assert.deepEqual(rawAccounts(persisted.accounts), rawAccounts(initial.accounts));
    assert.deepEqual(persisted.settings, initial.settings);
    assert.deepEqual(persisted.bannerLibrary.manual, initial.bannerLibrary.manual);
    results.uiVersion = await browser.$('.version span:last-child').getText();
    assert.equal(results.uiVersion, `v${expectedVersion}`);
    assert.match(await browser.$('[role="combobox"][aria-label="选择账号"]').getText(), /600000001/);
    assert.equal(await browser.$$('.pull-card').length, 1);
    await takeScreenshot('01-default-records');
    results.memory = await recordMemory(mainWindowPid);
    return visiblePageHealthy();
  });
  if (arguments_.includes('--summary-label-only')) await check('平均出金标题专项：双游戏两尺寸、有记录与空卡池及重启', async () => {
    const layouts = [];
    for (const [width, height] of [[1180, 780], [900, 540]]) {
      await setViewportSize(width, height);
      for (const game of ['genshin', 'starrail']) {
        await clickText('.game-nav', game === 'genshin' ? '原神' : '崩坏');
        await clickText('.banner-tabs button', '角色 UP');
        await browser.execute(() => document.querySelector('.main-scroll').scrollTo(0, 0));
        assert.equal(await browser.$('.summary-card:nth-child(3) .stat-label').getText(), '平均出金');
        assert.equal((await browser.$('.summary-card:nth-child(3) .stat-value').getText()).replace(/\s/g, ''), '1.0抽');
        const layout = await browser.execute(() => {
          const label = document.querySelector('.summary-card:nth-child(3) .stat-label');
          const card = label.parentElement.getBoundingClientRect();
          const title = label.getBoundingClientRect();
          return { viewport: { width: innerWidth, height: innerHeight }, label: label.textContent, fits: title.left >= card.left && title.right <= card.right && label.scrollWidth <= label.clientWidth + 1 && title.top >= document.querySelector('.titlebar').getBoundingClientRect().bottom && title.bottom <= innerHeight };
        });
        assert.equal(layout.fits, true);
        layouts.push({ game, width, height, ...layout });
        await takeScreenshot('summary-' + game + '-' + width);
        await clickText('.banner-tabs button', game === 'genshin' ? '武器' : '光锥');
        assert.equal(await browser.$('.summary-card:nth-child(3) .stat-label').getText(), '平均出金');
        assert.equal((await browser.$('.summary-card:nth-child(3) .stat-value').getText()).replace(/\s/g, ''), '—抽');
        await visiblePageHealthy();
      }
    }
    await closeSession(); await startSession();
    assert.equal(await browser.$('.summary-card:nth-child(3) .stat-label').getText(), '平均出金');
    assert.equal(await browser.$('.version span:last-child').getText(), 'v' + expectedVersion);
    await visiblePageHealthy();
    return { layouts, populatedPity: '1.0', emptyPity: '—', restartVerified: true };
  });
  await check('双游戏、账号、分类与全部记录的过滤结果正确', async () => {
    await clickText('.game-nav', '崩坏');
    assert.match(await browser.$('[role="combobox"][aria-label="选择账号"]').getText(), /100000001/);
    assert.match(await browser.$('.pull-card').getText(), /遐蝶/);
    await clickText('.view-switch button', '全部记录');
    assert.equal(await browser.$('[role="combobox"][aria-label="筛选星级"]').getText(), '★★★★★');
    assert.equal(await browser.$$('.table-scroll tbody tr').length, 1);
    await chooseByKeyboard('筛选星级', [Key.End, Key.Enter]);
    assert.equal(await browser.$$('.table-scroll tbody tr').length, 0);
    await chooseByKeyboard('筛选星级', [Key.Home, Key.Enter]);
    const search = await browser.$('input[placeholder="搜索名称或日期"]');
    await search.setValue('无匹配合成数据');
    assert.equal(await browser.$$('.table-scroll tbody tr').length, 0);
    await search.setValue('遐蝶');
    assert.equal(await browser.$$('.table-scroll tbody tr').length, 1);
    await clickText('.banner-tabs button', '光锥');
    assert.equal(await browser.$$('.table-scroll tbody tr').length, 0);
    await clickText('.banner-tabs button', '角色 UP');
    assert.equal(await browser.$$('.table-scroll tbody tr').length, 1);
    await clickText('.game-nav', '原神');
    await clickText('.view-switch button', '全部记录');
    assert.equal(await browser.$$('.table-scroll tbody tr').length, 1);
    await chooseByKeyboard('筛选星级', [Key.Home, Key.Enter]);
    assert.equal(await browser.$$('.table-scroll tbody tr').length, 2);
    assert.doesNotMatch(await browser.$('.table-scroll').getText(), /922337203685477580[56]|记录 ID/);
    assert.equal(await browser.$$('.table-pull-result').length, 1);
    assert.match(await browser.$('.table-pull-result').getText(), /^1 抽.*歪了/s);
    assert.equal((await browser.execute(() => window.desktop.loadState())).accounts.find(account => account.game === 'genshin').records[0].id, '9223372036854775805');
    return visiblePageHealthy();
  });
  await check('侧栏移除说明和示例，工具位于设置上方', async () => {
    assert.equal(await browser.$$('.demo-button, .demo-banner, .local-note').length, 0);
    const nav = await browser.$$('.settings-nav');
    const labels = []; for (const item of nav) labels.push(await item.getText());
    assert.deepEqual(labels, ['首页', '工具', '设置']);
    await browser.$('.tools-nav').click();
    assert.match(await browser.$('.settings-content').getText(), /星穹铁道 · 120 FPS/);
    if (await browser.$('.toast .icon-button').isExisting()) await browser.$('.toast .icon-button').click();
    await takeScreenshot('18-tools');
    await browser.$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
    assert.doesNotMatch(await browser.$('.settings-content').getText(), /开启 120 FPS/);
    assert.equal(await browser.$$('.github-sync-panel').length, 1);
    await takeScreenshot('18-github-sync');
    await clickText('.game-nav', '原神');
  });
  await check('GitHub 同步配置加密保存，预览取消与失效恢复保护通过真实 IPC', async () => {
    await setViewportSize(1180, 780);
    await browser.$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
    await browser.$('[aria-label="GitHub 同步仓库"]').setValue('synthetic-user/private-backup');
    await browser.$('[aria-label="GitHub 同步 Token"]').setValue('synthetic-desktop-sync-token');
    await clickText('.github-sync-panel button', '保存配置');
    await waitFor(async () => (await browser.$('.github-sync-panel').getText()).includes('已加密保存'), '专用 Token 配置');
    assert.equal(await browser.$('[aria-label="GitHub 同步 Token"]').getValue(), '');
    await browser.$('.github-sync-panel').scrollIntoView({ block: 'start' });
    await browser.execute(() => { document.querySelector('.main-scroll').scrollTop -= 65; });
    await takeScreenshot('18-github-sync-config');
    await setViewportSize(900, 540);
    const config = JSON.parse(await readFile(path.join(dataDirectory, 'github-sync.json'), 'utf8'));
    assert.equal(config.repository, 'synthetic-user/private-backup');
    const encrypted = await readFile(path.join(dataDirectory, 'github-sync-token.dpapi'));
    assert.equal(encrypted.includes(Buffer.from('synthetic-desktop-sync-token')), false);
    const before = await archive();
    assert.equal(JSON.stringify(before).includes('synthetic-desktop-sync-token'), false);
    await browser.execute(() => {
      window.__originalGithubPreview = window.desktop.previewGithubSync;
      // UI-only preview: no actual GitHub request or credentials are used.
      window.desktop.previewGithubSync = async direction => {
        const state = await window.desktop.loadState();
        return { id: 'synthetic-ui-preview', direction, target: { repository: 'synthetic-user/private-backup', branch: 'main', path: 'CastoriceWish/snapshot.json' }, local: { accounts: state.accounts.length, records: state.accounts.reduce((n,a) => n+a.records.length,0), appName: state.settings.appName, updatedAt: state.updatedAt }, remote: { accounts: 2, records: 42, appName: '云端合成档案', updatedAt: null }, exportedAt: '2026-10-15T00:00:00Z' };
      };
    });
    await clickText('.github-sync-panel button', '从 GitHub 恢复');
    await browser.$('.github-sync-dialog').waitForDisplayed();
    assert.match(await browser.$('.github-sync-comparison').getText(), /42 条记录/);
    const dialogLayout = await browser.execute(() => { const r = document.querySelector('.github-sync-dialog').getBoundingClientRect(); return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:innerWidth,height:innerHeight}; });
    assert.ok(dialogLayout.left >= 0 && dialogLayout.right <= dialogLayout.width && dialogLayout.top >= 0 && dialogLayout.bottom <= dialogLayout.height);
    await takeScreenshot('18-github-sync-preview');
    await browser.keys(Key.Escape);
    assert.equal(await browser.$$('.github-sync-dialog').length, 0);
    assert.deepEqual(await archive(), before);
    await clickText('.github-sync-panel button', '从 GitHub 恢复');
    await browser.$('.github-sync-dialog').waitForDisplayed();
    await clickText('.github-sync-dialog button', '备份并恢复');
    // Apply uses the real backend and rejects the synthetic plan; the adapter must reload.
    await waitFor(async () => (await browser.$('.github-sync-panel').getText()).includes('同步预览已失效'), '失效预览拒绝恢复');
    assert.deepEqual(await archive(), before);
    await browser.execute(() => { window.desktop.previewGithubSync = window.__originalGithubPreview; delete window.__originalGithubPreview; });
    const restored = await browser.execute(() => window.desktop.githubSyncStatus());
    assert.equal(restored.target.repository, config.repository);
    assert.equal(restored.tokenConfigured, true);
    await clickText('.github-sync-panel button', '移除 Token');
    await waitFor(async () => !(await browser.execute(() => window.desktop.githubSyncStatus())).tokenConfigured, '移除同步 Token');
    await clickText('.game-nav', '原神');
    await visiblePageHealthy();
    return { dialogLayout, syntheticOnly: true, liveGithubRequests: 0 };
  });
  // Retain historical manager checks for older EXEs; the current UI closes that entry.
  if (arguments_.includes('--legacy-banner-manager')) await check('卡池表格与校准预览、下拉键盘在最小窗口完整显示', async () => {
    await setViewportSize(900, 540);
    await browser.$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
    await clickText('.settings-panel button', '管理历史卡池');
    await browser.$('dialog.banner-dialog').waitForDisplayed();
    await chooseByKeyboard('筛选游戏', [Key.End, Key.Enter]);
    await chooseByKeyboard('筛选卡池来源', [Key.End, Key.Enter]);
    assert.match(await browser.$('.banner-table').getText(), /合成卡池/);
    const filter = await browser.$('[aria-label="筛选卡池来源"][role="combobox"]');
    await filter.click();
    const rect = await browser.execute(() => {
      const r = document.querySelector('.select-menu:popover-open').getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: innerWidth, height: innerHeight };
    });
    assert.ok(rect.left >= 0 && rect.top >= 0 && rect.right <= rect.width + 1 && rect.bottom <= rect.height + 1, `下拉裁切：${JSON.stringify(rect)}`);
    await takeScreenshot('02-small-banner-dropdown');
    await browser.keys(Key.Escape);
    await browser.$('[aria-label="关闭卡池窗口"]').click();
    await clickText('.settings-panel button', '更新五星记录 UP');
    await chooseByKeyboard('校准账号', [Key.Home, Key.Enter]);
    await clickText('dialog button', '扫描并预览');
    assert.match(await browser.$('dialog.banner-dialog').getText(), /扫描 2 条五星记录/);
    await takeScreenshot('03-small-calibration-preview');
    await browser.$('[aria-label="关闭卡池窗口"]').click();
    await takeScreenshot('04-small-settings');
    return visiblePageHealthy();
  });
  if (arguments_.includes('--legacy-banner-manager')) await check('五星名单间距、搜索与选项分区、菜单自适应宽度及手动填写在两种窗口正常', async () => {
    await setViewportSize(1180, 780);
    await clickText('.settings-panel button', '管理历史卡池');
    await chooseByKeyboard('筛选游戏', [Key.End, Key.Enter]);
    await browser.$('[aria-label="搜索历史卡池"]').setValue('合成卡池');
    await clickText('dialog button', '添加卡池');
    const item = await browser.$('[aria-label="五星目录物品"][role="combobox"]');
    await item.scrollIntoView(); await item.click();
    await searchSelect('1503');
    assert.match(await browser.$('.select-menu:popover-open .select-options').getText(), /真珠/);
    await browser.keys(Key.Enter);
    await clickText('.banner-items button', '添加目录物品');
    const layouts = [];
    for (const [width, height] of [[1180, 780], [900, 540]]) {
      await setViewportSize(width, height);
      await item.scrollIntoView({ block: 'center' });
      await browser.execute(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await item.click();
      await browser.waitUntil(async () => await item.getAttribute('aria-expanded') === 'true', { timeout: 3000 });
      const readLayout = () => browser.execute(() => {
        const rect = selector => { const r = document.querySelector(selector).getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width }; };
        const menu = document.querySelector('.select-menu:popover-open');
        const list = menu.querySelector('.select-options');
        return {
          viewport: { width: innerWidth, height: innerHeight },
          card: rect('.banner-items .public-card'), toolbar: rect('.banner-items > .banner-toolbar'), trigger: rect('[aria-label="五星目录物品"][role="combobox"]'),
          menu: rect('.select-menu:popover-open'), search: rect('.select-menu:popover-open .select-search'),
          list: rect('.select-menu:popover-open .select-options'),
          menuOverflow: menu.scrollWidth - menu.clientWidth, listOverflow: list.scrollWidth - list.clientWidth,
          searchOverflow: menu.querySelector('.select-search').getBoundingClientRect().right - menu.getBoundingClientRect().right,
          menuScrollTop: menu.scrollTop, listScrollTop: list.scrollTop,
          clippedLabels: [...list.querySelectorAll('.select-option > span')].filter(node => node.scrollWidth > node.clientWidth + 1).length,
        };
      });
      const before = await readLayout();
      assert.ok(before.toolbar.top - before.card.bottom >= 11, `名单和选择框间距不足：${JSON.stringify(before)}`);
      assert.ok(before.list.top - before.search.bottom >= 4, '搜索框与选项列表重叠。');
      assert.ok(before.menu.width >= before.trigger.width - 1, '菜单宽度小于选择框。');
      assert.ok(before.menu.left >= 0 && before.menu.top >= 0 && before.menu.right <= width + 1 && before.menu.bottom <= height + 1, '菜单超出窗口。');
      assert.ok(before.menuOverflow <= 1 && before.listOverflow <= 1 && before.searchOverflow <= 0 && before.clippedLabels === 0, `菜单横向溢出或标签裁切：${JSON.stringify(before)}`);
      await browser.keys(Key.End);
      const after = await readLayout();
      assert.ok(after.listScrollTop > 0, '长名单没有滚动至末项。');
      assert.equal(after.search.top, before.search.top, '滚动选项移动了搜索框。');
      assert.equal(after.menuScrollTop, 0, '整个菜单发生滚动。');
      await searchSelect('1503');
      assert.equal(await browser.$$('.select-menu:popover-open [role="option"]').length, 1);
      assert.match(await browser.$('.select-menu:popover-open .select-options').getText(), /真珠/);
      await searchSelect('没有匹配的合成物品');
      assert.equal(await browser.$$('.select-menu:popover-open [role="option"]').length, 0);
      assert.match(await browser.$('.select-menu:popover-open .select-empty').getText(), /没有匹配/);
      await searchSelect('');
      await takeScreenshot(`02-up-items-${width}x${height}`);
      await browser.keys(Key.Escape);
      assert.equal(await browser.$('.banner-editor').isExisting(), true, '关闭搜索菜单同时关闭了卡池编辑窗口。');
      const items = await browser.$$('.banner-items[aria-label="五星名单编辑"] .public-card');
      await clickText('.banner-items[aria-label="五星名单编辑"] button', '手动添加物品');
      await browser.$(`[aria-label="五星物品 ID ${items.length + 1}"]`).scrollIntoView();
      await takeScreenshot(`02-up-manual-${width}x${height}`);
      const remove = await browser.$$('.banner-items[aria-label="五星名单编辑"] .public-card > button');
      await remove[remove.length - 1].click();
      layouts.push({ before, after });
    }
    await browser.$('[aria-label="关闭卡池窗口"]').click();
    return { layouts, ...await visiblePageHealthy() };
  });
  let appearance;
  let appearanceProfiles;
  let backgroundOpacity;
  await check('外观设置、内置离线资源和默认窗口布局正常', async () => {
    await browser.$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
    assert.doesNotMatch(await browser.$('.settings-content').getText(), /自定义背景|外观工作台|选择图片|图片不透明度/);
    assert.equal(await browser.$$('.background-controls').length, 0);
    await setViewportSize(1180, 780);
    await browser.$('[aria-label="打开外观工作台"]').click();
    assert.equal(await browser.$('.appearance-image img').isExisting(), true);
    assert.equal(await browser.$$('.preset-option').length, 5);
    await browser.$('.preset-list > .preset-option:first-child').click();
    await takeScreenshot('05-appearance-default-size');
    await browser.$('[aria-label="关闭外观工作台"]').click();
    await waitFor(async () => (await archive()).settings.appearance.scope === 'records', '外观自动保存');
    appearance = (await archive()).settings.appearance;
    const embedded = await browser.execute(async () => {
      const paths = ['./castorice-buns-icon-simple-32.png', './game-icons/genshin.png', './game-icons/starrail.png'];
      return Promise.all(paths.map(src => new Promise(resolve => { const image = new Image(); image.onload = () => resolve({ src, width: image.naturalWidth }); image.onerror = () => resolve({ src, width: 0 }); image.src = src; })));
    });
    assert.ok(embedded.every(image => image.width > 0));
    await takeScreenshot('06-settings-default-size');
    await setViewportSize(900, 540);
    assert.equal(await browser.$('[aria-label="程序名称"]').isExisting(), false);
    await browser.$('.github-sync-panel').scrollIntoView({ block: 'center' });
    await takeScreenshot('06a-settings-without-background');
    return visiblePageHealthy();
  });
  await check('主题参数独立自动保存、当前主题重置及浅色滚动条匹配', async () => {
    const presets = JSON.parse(await readFile(path.join(project, 'appearance.presets.json'), 'utf8'));
    const selectTheme = name => clickText('.preset-option', name);
    const setSlider = async (index, value) => {
      const sliders = await browser.$$('.appearance-slider input');
      const slider = sliders[index];
      await slider.scrollIntoView(); await slider.click();
      await browser.keys([Key.Home, ...Array(value).fill(Key.ArrowRight)]);
      assert.equal(Number(await slider.getValue()), value);
    };
    const controls = () => browser.execute(() => ({
      theme: document.querySelector('.preset-option[aria-pressed="true"] strong').textContent.replace(/0\d$/, ''),
      values: [...document.querySelectorAll('.appearance-slider input')].map(input => Number(input.value)),
      scope: document.querySelector('[aria-label="图片显示区域"]').textContent,
      palette: document.querySelector('[aria-label="界面配色"]').textContent,
    }));
    await browser.$('[aria-label="打开外观工作台"]').click();
    await browser.$('.appearance-panel details summary').click();
    const values = [27, 38, 49, 6, 61, 72];
    for (const [index, value] of values.entries()) await setSlider(index, value);
    await chooseByKeyboard('图片显示区域', [Key.End, Key.Enter]);
    await chooseByKeyboard('界面配色', [Key.End, Key.Enter]);
    const canvas = await controls();
    assert.equal(canvas.theme, '蝶影画布');
    assert.deepEqual(canvas.values, values);
    await selectTheme('暮紫玻璃');
    await setSlider(0, 21); await setSlider(1, 55);
    const glass = await controls();
    await selectTheme('蝶影画布');
    assert.deepEqual(await controls(), canvas);
    await selectTheme('蝶影画布');
    assert.deepEqual(await controls(), canvas);
    await selectTheme('樱雾来信');
    await setSlider(0, 17); await setSlider(3, 9);
    const light = await browser.execute(() => ({
      scheme: getComputedStyle(document.documentElement).colorScheme,
      root: getComputedStyle(document.documentElement).scrollbarColor,
      panel: getComputedStyle(document.querySelector('.appearance-panel')).scrollbarColor,
      track: getComputedStyle(document.documentElement, '::-webkit-scrollbar-track').backgroundColor,
      thumb: getComputedStyle(document.documentElement, '::-webkit-scrollbar-thumb').backgroundColor,
      scrollable: document.querySelector('.main-scroll').scrollHeight > document.querySelector('.main-scroll').clientHeight,
    }));
    assert.equal(light.scheme, 'light');
    assert.equal(light.root, 'rgb(193, 168, 188) rgb(246, 237, 242)');
    assert.equal(light.panel, light.root);
    assert.equal(light.track, 'rgb(246, 237, 242)');
    assert.equal(light.thumb, 'rgb(193, 168, 188)');
    assert.ok(light.scrollable);
    await takeScreenshot('05a-light-appearance-scrollbars');
    await clickText('.appearance-bottom button', '恢复默认');
    const sakura = presets.find(preset => preset.id === 'sakura');
    assert.deepEqual((await controls()).values, [sakura.opacity, sakura.appearance.panelOpacity, sakura.appearance.cardOpacity, sakura.appearance.blur, sakura.appearance.positionX, sakura.appearance.positionY]);
    assert.equal((await controls()).theme, '樱雾来信');
    await selectTheme('暮紫玻璃');
    assert.deepEqual(await controls(), glass);
    await selectTheme('樱雾来信');
    assert.equal((await controls()).values[0], sakura.opacity);
    await browser.$('[aria-label="关闭外观工作台"]').click();
    await takeScreenshot('05b-light-main-scrollbar');
    await browser.$('[aria-label="打开外观工作台"]').click();
    await selectTheme('蝶影画布');
    await browser.$('[aria-label="关闭外观工作台"]').click();
    await browser.$('[aria-label="打开外观工作台"]').click();
    await setSlider(0, 29);
    await browser.$('[aria-label="关闭外观工作台"]').click();
    await waitFor(async () => {
      const settings = (await archive()).settings;
      return settings.appearanceTheme === 'canvas' && settings.appearanceProfiles?.canvas.backgroundOpacity === 29 && settings.appearanceProfiles?.glass.backgroundOpacity === 21;
    }, '各主题参数通过真实 IPC 自动落盘');
    const saved = (await archive()).settings;
    appearance = saved.appearance;
    appearanceProfiles = saved.appearanceProfiles;
    backgroundOpacity = saved.backgroundOpacity;
    assert.deepEqual(saved.appearanceProfiles.sakura, { backgroundOpacity: sakura.opacity, appearance: sakura.appearance });
    return { light, profiles: appearanceProfiles, ...await visiblePageHealthy() };
  });
  const changedName = JSON.parse(fixture).settings.appName;
  await check('关闭等待外观落盘，兼容已有名称并保存窗口尺寸', async () => {
    await setViewportSize(900, 540);
    assert.equal(await browser.$('[aria-label="程序名称"]').isExisting(), false);
    assert.equal(await browser.$('.version-name').getText(), changedName);
    assert.equal(await browser.getTitle(), changedName);
    await takeScreenshot('18-footer-compatible-name');
    await closeSession();
    const saved = await archive();
    assert.equal(saved.settings.appName, changedName);
    assert.deepEqual(saved.settings.appearance, appearance);
    assert.deepEqual(saved.settings.appearanceProfiles, appearanceProfiles);
    assert.equal(saved.settings.backgroundOpacity, backgroundOpacity);
    assert.deepEqual(saved.accounts, JSON.parse(fixture).accounts);
    results.savedWindow = JSON.parse(await readFile(path.join(dataDirectory, 'window-state.json'), 'utf8'));
    assert.ok(Math.abs(results.savedWindow.width - 900) <= 2);
    assert.ok(Math.abs(results.savedWindow.height - 540) <= 2);
  });
  await check('再次启动保持档案、外观及窗口尺寸，覆盖 EXE 后继续读原档', async () => {
    await copyFile(sourceExe, application);
    await startSession();
    assert.equal(await browser.getTitle(), changedName);
    assert.equal(await browser.$('.version-name').getText(), changedName);
    assert.equal((await nativeWindow(mainWindowPid, mainWindowHandle)).title, changedName);
    const current = await browser.execute(() => window.desktop.loadState());
    assert.equal(current.settings.appName, changedName);
    assert.deepEqual(current.settings.appearance, appearance);
    assert.deepEqual(current.settings.appearanceProfiles, appearanceProfiles);
    assert.equal(current.settings.appearanceTheme, 'canvas');
    assert.equal(current.settings.backgroundOpacity, backgroundOpacity);
    await browser.$('[aria-label="打开外观工作台"]').click();
    await clickText('.preset-option', '暮紫玻璃');
    assert.equal(Number(await browser.$('.appearance-panel > label.appearance-slider:first-of-type input').getValue()), 21);
    await clickText('.preset-option', '蝶影画布');
    assert.equal(Number(await browser.$('.appearance-panel > label.appearance-slider:first-of-type input').getValue()), backgroundOpacity);
    assert.match(await browser.$('.preset-option[aria-pressed="true"] strong').getText(), /^蝶影画布\s*01$/);
    await browser.$('[aria-label="关闭外观工作台"]').click();
    assert.deepEqual(current.accounts, JSON.parse(fixture).accounts);
    const dimensions = await browser.execute(() => ({ width: innerWidth, height: innerHeight }));
    assert.ok(Math.abs(dimensions.width - 900) <= 2 && Math.abs(dimensions.height - 540) <= 2, `重启窗口尺寸错误：${JSON.stringify(dimensions)}`);
    await takeScreenshot('07-restarted-small-records');
    await visiblePageHealthy();
  });
  await check('第二实例恢复并聚焦已有窗口，数据只存在 EXE 同级', async () => {
    const pid = Number((await readFile(path.join(dataDirectory, '.instance.pid'), 'utf8')).trim());
    results.nativeWindowBeforeMinimize = await nativeWindow(pid);
    const mainHandle = results.nativeWindowBeforeMinimize.handle;
    await browser.execute(() => window.__TAURI_INTERNALS__.invoke('window_minimize'));
    await waitFor(async () => {
      const value = await nativeWindow(pid, mainHandle);
      results.nativeWindowAfterMinimize = value;
      return value.minimized;
    }, '主窗口最小化');
    const second = ownedSpawn(application);
    const finished = once(second, 'exit');
    const [code] = await Promise.race([finished, delay(10000).then(() => { throw new Error('第二实例未及时退出。'); })]);
    assert.equal(code, 0);
    const restored = await waitFor(async () => {
      const value = await nativeWindow(pid, mainHandle);
      results.nativeWindowAfterSecondInstance = value;
      return !value.minimized && (value.foregroundPid === pid || arguments_.includes('--foreground-unavailable') && value.foregroundPid === 0) ? value : false;
    }, '第二实例聚焦原窗口');
    if (restored.foregroundPid === 0) {
      assert.equal(results.nativeWindowBeforeMinimize.foregroundPid, 0);
      results.excluded.push('当前 Windows 会话断开，前台窗口不可观察；第二实例恢复通过，前台焦点未核验。');
      console.log('环境限制：第二实例已恢复主窗口；断开会话的前台焦点未核验。');
    }
    assert.equal(Number((await readFile(path.join(dataDirectory, '.instance.pid'), 'utf8')).trim()), pid);
    assert.equal((await browser.execute(() => window.desktop.loadState())).accounts.length, 2);
    assert.equal((await readdir(workingDirectory)).includes('CastoriceWish_Data'), false);
    assert.equal((await readdir(portableDirectory)).includes('CastoriceWish_App'), false);
    return restored;
  });
  if (browser) await closeSession();
  await check('主档与备份双损坏时只读显示且可关闭，原始字节保持不变', async () => {
    const brokenDirectory = path.join(runRoot, '损坏 双备份 只读目录');
    const brokenData = path.join(brokenDirectory, 'CastoriceWish_Data');
    const brokenExe = path.join(brokenDirectory, path.basename(sourceExe));
    await mkdir(brokenData, { recursive: true });
    await copyFile(sourceExe, brokenExe);
    const brokenMain = Buffer.from('合成损坏主档：{invalid JSON}\n', 'utf8');
    const brokenBackup = Buffer.from('合成损坏备份：not JSON\n', 'utf8');
    await writeFile(path.join(brokenData, 'state.json'), brokenMain);
    await writeFile(path.join(brokenData, 'state.backup.json'), brokenBackup);
    await startSession(brokenExe, brokenData, true);
    assert.match(await browser.$('.error-banner').getText(), /暂停保存/);
    const readError = await browser.execute(async () => { try { await window.desktop.loadState(); return ''; } catch (error) { return String(error); } });
    assert.match(readError, /本地数据及备份无法读取/);
    assert.equal(await browser.$('.header-actions .primary-button').isEnabled(), false);
    await takeScreenshot('08-damaged-archive-read-only');
    // Do not submit a write; Rust unit tests separately verify rejected writes.
    // This scenario proves that merely opening a damaged archive can still exit safely.
    await closeSession();
    assert.deepEqual(await readFile(path.join(brokenData, 'state.json')), brokenMain);
    assert.deepEqual(await readFile(path.join(brokenData, 'state.backup.json')), brokenBackup);
    const files = await readdir(brokenData);
    assert.ok(files.some(filename => filename.startsWith('state.corrupt-')));
    results.damagedArchive = { directory: brokenData, mainSha256: createHash('sha256').update(brokenMain).digest('hex'), backupSha256: createHash('sha256').update(brokenBackup).digest('hex'), originalBytesUnchanged: true };
  });
  await check('55 个五星按50项分页，末条按齐全显示抽数与时间并计入平均值，分类切换复位', async () => {
    const manyDirectory = path.join(runRoot, '长记录 五星 分页目录');
    const manyData = path.join(manyDirectory, 'CastoriceWish_Data');
    const manyExe = path.join(manyDirectory, path.basename(sourceExe));
    const manyState = JSON.parse(fixture);
    const account = manyState.accounts.find(account => account.game === 'starrail');
    const template = account.records[0];
    account.records = Array.from({ length: 55 }, (_, index) => ({ ...template, id: String(1700000000000000000n + BigInt(index)) }));
    manyState.accounts = [account];
    delete manyState.calibrationBackup;
    await mkdir(manyData, { recursive: true });
    await copyFile(sourceExe, manyExe);
    await writeFile(path.join(manyData, 'state.json'), JSON.stringify(manyState));
    await startSession(manyExe, manyData);
    await clickText('.game-nav', '崩坏');
    assert.equal(await browser.$$('.pull-card').length, 50);
    assert.match(await browser.$('.pull-card:first-child').getText(), /累计 55 次/);
    const pagination = await browser.$('[aria-label="五星分页"]');
    assert.match(await pagination.getText(), /共 55 个/);
    await clickText('[aria-label="五星分页"] button', '下一页');
    assert.equal(await browser.$$('.pull-card').length, 5);
    assert.match(await browser.$('[aria-label="五星分页"]').getText(), /第 2 \/ 2 页/);
    const pagePosition = await browser.execute(() => ({ recordTop: document.querySelector('.record-section').getBoundingClientRect().top, scrollTop: document.querySelector('.main-scroll').scrollTop, contentTop: document.querySelector('.main-scroll').getBoundingClientRect().top }));
    assert.ok(pagePosition.scrollTop > 0);
    assert.ok(Math.abs(pagePosition.recordTop - pagePosition.contentTop) <= 2, '五星翻页没有定位到内容滚动区中的记录顶部。');
    const pities = await browser.$$('.pull-result strong').map(element => element.getText());
    assert.equal(pities.filter(value => value.includes('≥')).length, 0);
    assert.equal(await browser.execute(() => [...document.querySelectorAll('.pull-date')].some(node => /缺失|不全/.test(node.textContent))), false);
    assert.match(await browser.$('.summary-card:nth-child(3) .stat-value').getText(), /1\.0/);
    await takeScreenshot('09-five-star-second-page');
    await clickText('.banner-tabs button', '光锥');
    await clickText('.banner-tabs button', '角色 UP');
    assert.equal(await browser.$$('.pull-card').length, 50);
    assert.match(await browser.$('[aria-label="五星分页"]').getText(), /第 1 \/ 2 页/);
    await visiblePageHealthy();
    await closeSession();
    assert.deepEqual(JSON.parse(await readFile(path.join(manyData, 'state.json'), 'utf8')).accounts, manyState.accounts);
  });
  await check('放大记录文字，列表五星结果跨筛选和分页保持一致，浅色及最小窗口可读', async () => {
    const layoutDirectory = path.join(runRoot, '记录 字号 与五星结果目录');
    const layoutData = path.join(layoutDirectory, 'CastoriceWish_Data');
    const layoutExe = path.join(layoutDirectory, path.basename(sourceExe));
    const layoutState = JSON.parse(fixture);
    const account = layoutState.accounts.find(account => account.game === 'starrail');
    const template = account.records[0];
    account.records = Array.from({ length: 105 }, (_, index) => {
      const five = [0, 36, 81, 104].includes(index);
      const record = { ...template, id: String(1700000000000000000n + BigInt(index)), gachaId: '', rank: five ? 5 : 3, itemId: five ? '1407' : '20000', name: five ? '遐蝶' : '锋镝', itemType: five ? '角色' : '光锥' };
      delete record.autoUp;
      if (five && index > 0) record.isUp = index !== 81;
      if (index === 0) { record.itemId = '999999'; record.name = '合成待确认五星'; }
      return record;
    });
    account.records.push({ ...account.records[81], id: '1700000000000000105', gachaType: '12', itemId: '23001', itemType: '光锥', name: '合成五星光锥' });
    const standard = { ...account.records[0], id: '1700000000000000106', gachaType: '1', itemId: '1003', name: '姬子' };
    account.records.push(standard);
    layoutState.accounts = [account];
    layoutState.settings.avatarOverrides = {};
    layoutState.settings.appearance.palette = 'rose';
    layoutState.settings.appearance.scope = 'full';
    delete layoutState.calibrationBackup;
    await mkdir(layoutData, { recursive: true });
    await copyFile(sourceExe, layoutExe);
    await writeFile(path.join(layoutData, 'state.json'), JSON.stringify(layoutState));
    await startSession(layoutExe, layoutData);
    await clickText('.game-nav', '崩坏');
    await setViewportSize(1180, 780);
    await browser.$('.record-section').scrollIntoView();
    const cardProgress = await browser.execute(() => [...document.querySelectorAll('.pull-card .progress')].map(node => ({ value: node.getAttribute('aria-valuenow'), max: node.getAttribute('aria-valuemax'), color: node.firstElementChild.style.backgroundColor, width: node.firstElementChild.style.width })));
    await takeScreenshot('11-record-fonts-cards');
    await clickText('.view-switch button', '全部记录');
    const tableProgress = () => browser.execute(() => [...document.querySelectorAll('.table-pull-result .progress')].map(node => ({ value: node.getAttribute('aria-valuenow'), max: node.getAttribute('aria-valuemax'), color: node.firstElementChild.style.backgroundColor, width: node.firstElementChild.style.width })));
    assert.equal(await browser.$$('.table-scroll tbody tr').length, 4);
    assert.deepEqual(await tableProgress(), cardProgress);
    await chooseByKeyboard('筛选星级', [Key.Home, Key.Enter]);
    assert.deepEqual(await tableProgress(), cardProgress.slice(0, 2));
    assert.equal(await browser.$$('.table-scroll tbody tr').length, 50);
    assert.doesNotMatch(await browser.$('.table-scroll').getText(), /记录 ID|1700000000000000/);
    const typography = await browser.execute(() => Object.fromEntries(['.stat-label', '.banner-tabs>button', '.banner-tabs>button>span', '.pool-caption', '.table-scroll table', '.table-stars'].map(selector => [selector, parseFloat(getComputedStyle(document.querySelector(selector)).fontSize)])));
    assert.ok(typography['.stat-label'] >= 14 && typography['.banner-tabs>button'] >= 14 && typography['.table-scroll table'] >= 14);
    assert.ok(typography['.pool-caption'] >= 12 && typography['.banner-tabs>button>span'] >= 12 && typography['.table-stars'] >= 12);
    await takeScreenshot('12-record-fonts-table');
    await clickText('.pagination button', '下一页');
    assert.deepEqual(await tableProgress(), cardProgress.slice(2, 3));
    await clickText('.pagination button', '下一页');
    assert.deepEqual(await tableProgress(), cardProgress.slice(3));
    assert.match(await browser.$('.table-pull-result').getText(), /^1 抽.*待确认/s);
    await chooseByKeyboard('筛选星级', [Key.Home, Key.ArrowDown, Key.Enter]);
    assert.equal(await browser.$$('.table-scroll tbody tr').length, 4);
    assert.deepEqual(await tableProgress(), cardProgress);
    assert.deepEqual(await browser.$$('.table-pull-result .status-tag').map(element => element.getText()), ['UP', '歪了', 'UP', '待确认']);
    const search = await browser.$('input[placeholder="搜索名称或日期"]');
    await search.setValue('合成待确认');
    assert.deepEqual(await tableProgress(), cardProgress.slice(3));
    await search.click();
    await browser.keys([Key.Control, 'a']);
    await browser.keys(Key.Backspace);
    assert.equal(await browser.$$('.table-scroll tbody tr').length, 4);
    await setViewportSize(900, 540);
    await browser.$('.record-section').scrollIntoView();
    const minimumLayout = await visiblePageHealthy();
    const overflow = await browser.execute(() => ({ viewport: innerWidth, scroll: document.querySelector('.table-scroll').scrollWidth, client: document.querySelector('.table-scroll').clientWidth }));
    await takeScreenshot('13-record-fonts-table-minimum');
    await clickText('.banner-tabs button', '光锥 UP');
    assert.equal(await browser.$('.table-pull-result .progress').getAttribute('aria-valuemax'), '80');
    assert.match(await browser.$('.table-pull-result').getText(), /歪了/);
    await clickText('.banner-tabs button', '常驻');
    assert.match(await browser.$('.table-pull-result').getText(), /常驻 \/ 新手/);
    await clickText('.banner-tabs button', '角色 UP');
    await chooseByKeyboard('筛选星级', [Key.End, Key.Enter]);
    assert.equal(await browser.$$('.table-pull-result').length, 0);
    await clickText('.view-switch button', '五星邂逅');
    const cardFonts = await browser.execute(() => Object.fromEntries(['.pull-identity h3', '.pull-identity .tiny', '.tiny-stars'].map(selector => [selector, parseFloat(getComputedStyle(document.querySelector(selector)).fontSize)])));
    assert.ok(cardFonts['.pull-identity h3'] >= 16 && cardFonts['.pull-identity .tiny'] >= 12 && cardFonts['.tiny-stars'] >= 10);
    await takeScreenshot('14-record-fonts-cards-minimum');
    await closeSession();
    assert.deepEqual(JSON.parse(await readFile(path.join(layoutData, 'state.json'), 'utf8')).accounts, layoutState.accounts);
    return { typography, cardFonts, minimumLayout, overflow, fiveStarPities: cardProgress };
  });
  await check('同步完整读取后进入保存阶段，取消禁用且释放后通过真实 IPC 持久化', async () => {
    const savingDirectory = path.join(runRoot, '同步 保存阶段 互斥目录');
    const savingData = path.join(savingDirectory, 'CastoriceWish_Data');
    const savingExe = path.join(savingDirectory, path.basename(sourceExe));
    await mkdir(savingData, { recursive: true });
    await copyFile(sourceExe, savingExe);
    await writeFile(path.join(savingData, 'state.json'), fixture);
    await startSession(savingExe, savingData);
    let patched = false;
    const newId = '9223372036854775808';
    try {
      await browser.execute(newId => {
        const desktop = window.desktop;
        const original = { syncGame: desktop.syncGame, saveState: desktop.saveState, cancelSync: desktop.cancelSync, fetchAccountName: desktop.fetchAccountName };
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        const mock = window.__castoriceQaSaving = { original, release, entered: false, persisted: false, cancelCalls: 0 };
        desktop.syncGame = async game => ({ game, source: '合成完整同步结果', records: [{
          id: newId, uid: '600000001', gacha_type: '301', item_id: '10000016', name: '迪卢克',
          item_type: '角色', rank_type: '5', time: '2024-03-02 12:00:00', count: '1', lang: 'en-us',
        }] });
        desktop.saveState = async state => {
          mock.entered = true;
          await gate;
          await original.saveState.call(desktop, state);
          mock.persisted = true;
        };
        desktop.cancelSync = async () => { mock.cancelCalls++; await original.cancelSync.call(desktop); };
      }, newId);
      patched = true;
      await browser.$('.header-actions .primary-button').click();
      await browser.$('.sync-start').click();
      await browser.waitUntil(async () => browser.execute(() => window.__castoriceQaSaving.entered), { timeout: 10000, timeoutMsg: '同步未进入延迟保存阶段。' });
      assert.match(await browser.$('.sync-progress').getText(), /记录读取完成，正在保存/);
      assert.equal(await browser.$('.sync-cancel').isEnabled(), false);
      assert.match(await browser.$('.sync-cancel').getText(), /保存中，暂不可取消/);
      assert.equal(await browser.execute(() => window.__castoriceQaSaving.cancelCalls), 0);
      assert.deepEqual(JSON.parse(await readFile(path.join(savingData, 'state.json'), 'utf8')), JSON.parse(fixture));
      await takeScreenshot('10-sync-saving-cancel-disabled');
      await browser.execute(() => window.__castoriceQaSaving.release());
      await browser.waitUntil(async () => !(await browser.$$('.sync-start').length), { timeout: 10000, timeoutMsg: '保存完成后同步窗口没有关闭。' });
      const persisted = JSON.parse(await readFile(path.join(savingData, 'state.json'), 'utf8'));
      assert.ok(persisted.accounts.find(account => account.game === 'genshin').records.some(record => record.id === newId));
      assert.equal(await browser.execute(() => window.__castoriceQaSaving.persisted), true);
      assert.equal(await browser.execute(() => window.__castoriceQaSaving.cancelCalls), 0);
      await visiblePageHealthy();
    } finally {
      if (patched && browser) await browser.execute(() => {
        const mock = window.__castoriceQaSaving;
        if (!mock) return;
        mock.release();
        Object.assign(window.desktop, mock.original);
        delete window.__castoriceQaSaving;
      }).catch(() => {});
    }
    await closeSession();
  });
  await check('顶部账号与操作兼容五主题，花间序章按钮位于文字下方，内容滚动区对齐标题栏下沿', async () => {
    const headerDirectory = path.join(runRoot, '顶部 合并 与主题目录');
    const headerData = path.join(headerDirectory, 'CastoriceWish_Data');
    const headerExe = path.join(headerDirectory, path.basename(sourceExe));
    const headerState = JSON.parse(fixture);
    headerState.settings.accountNames = { 'starrail:100000001': '合成长名称'.repeat(16), 'starrail:100000002': '第二个开拓者' };
    const account = headerState.accounts.find(account => account.game === 'starrail');
    headerState.accounts.push({ ...account, uid: '100000002', records: account.records.map(record => ({ ...record, uid: '100000002' })) });
    await mkdir(headerData, { recursive: true });
    await copyFile(sourceExe, headerExe);
    await writeFile(path.join(headerData, 'state.json'), JSON.stringify(headerState));
    await startSession(headerExe, headerData);
    await clickText('.game-nav', '崩坏');
    await chooseByKeyboard('选择账号', [Key.End, Key.Enter]);
    assert.match(await browser.$('.account-select .select-trigger').getText(), /100000002/);
    await chooseByKeyboard('选择账号', [Key.Home, Key.Enter]);
    assert.match(await browser.$('.account-select .select-trigger').getText(), /100000001/);
    const layouts = [];
    const presets = JSON.parse(await readFile(path.join(project, 'appearance.presets.json'), 'utf8'));
    for (const preset of presets) {
      await setViewportSize(1180, 780);
      await browser.$('[aria-label="打开外观工作台"]').click();
      await clickText('.preset-option', preset.name);
      if (preset.id === 'banner') await clickText('.appearance-bottom button', '恢复默认');
      await browser.$('[aria-label="关闭外观工作台"]').click();
      for (const [width, height] of [[1180, 780], [900, 540]]) {
        await setViewportSize(width, height);
        await browser.execute(() => document.querySelector('.main-scroll').scrollTo(0, 0));
        const layout = await browser.execute(() => {
          const header = document.querySelector('.record-header');
          const rect = element => { const r = element.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, height: r.height }; };
          return {
            header: rect(header), account: rect(header.querySelector('.account-select')), name: rect(header.querySelector('.account-select .select-trigger')), time: rect(header.querySelector('.sync-time')),
            actions: [...header.querySelectorAll('.header-actions button')].map(rect),
            text: header.textContent, image: getComputedStyle(header, '::before').backgroundImage,
            imagePosition: getComputedStyle(header, '::before').backgroundPosition,
            minimumHeight: getComputedStyle(header).minHeight,
          };
        });
        assert.ok(layout.header.height <= (preset.id === 'banner' ? 185 : 155), `${preset.name} 顶部过高：${JSON.stringify(layout)}`);
        for (const rect of [layout.account, layout.name, layout.time, ...layout.actions]) {
          assert.ok(rect.left >= layout.header.left && rect.right <= layout.header.right && rect.top >= layout.header.top && rect.bottom <= layout.header.bottom, `${preset.name} 顶部内容被裁切：${JSON.stringify(layout)}`);
        }
        const firstAction = layout.actions[0];
        assert.ok(firstAction.left >= layout.account.right || firstAction.top >= layout.account.bottom, `${preset.name} 账号与操作重叠`);
        assert.doesNotMatch(layout.text, /让每一份幸运|收藏旅途|银河 · 跃迁档案/);
        if (preset.id === 'banner') {
          assert.ok(firstAction.top >= layout.time.bottom, '花间序章按钮没有放在更新时间下方。');
          assert.equal(firstAction.left, layout.account.left, '花间序章按钮没有与账号信息左对齐。');
          assert.notEqual(layout.image, 'none');
          assert.equal(layout.imagePosition, '72% 35%');
          assert.notEqual(layout.minimumHeight, '245px');
        }
        await visiblePageHealthy();
        layout.pity = await pityIndicatorLayout('小保底');
        layouts.push({ theme: preset.id, width, ...layout });
        await takeScreenshot(`15-header-${preset.id}-${width}`);
        await browser.execute(() => { const main = document.querySelector('.main-scroll'); main.scrollTo(0, main.scrollHeight); });
        const scrolled = await visiblePageHealthy();
        assert.ok(scrolled.mainScroll.scrollTop > 0, `${preset.name} 内容区没有发生滚动。`);
        if (preset.id === 'banner' || preset.id === 'sakura') await takeScreenshot(`16-content-scroll-${preset.id}-${width}`);
        await browser.execute(() => document.querySelector('.main-scroll').scrollTo(0, 0));
      }
    }
    // Popover top-layer placement must also work within the clipped banner artwork.
    await browser.$('[aria-label="打开外观工作台"]').click();
    await clickText('.preset-option', '花间序章');
    await browser.$('[aria-label="关闭外观工作台"]').click();
    await browser.$('[role="combobox"][aria-label="选择账号"]').click();
    assert.equal(await browser.$$('.select-menu:popover-open [role="option"]').length, 2);
    await takeScreenshot('15-header-banner-account-menu');
    await browser.keys(Key.Escape);
    await browser.$('[role="combobox"][aria-label="选择账号"]').click();
    await browser.execute(() => document.querySelector('.main-scroll').scrollBy(0, 60));
    await browser.waitUntil(async () => (await browser.$$('.select-menu:popover-open')).length === 0, { timeout: 3000, timeoutMsg: '内容区域滚动没有关闭账号菜单。' });
    await browser.execute(() => document.querySelector('.main-scroll').scrollTo(0, 0));
    await browser.$('.header-actions .primary-button').click();
    assert.equal(await browser.$('.modal').isDisplayed(), true);
    await browser.$('.modal-close').click();
    await clickText('.game-nav', '原神');
    assert.match(await browser.$('.account-select').getText(), /原神.*600000001/s);
    assert.equal(await browser.execute(() => document.querySelector('.main-scroll').scrollTop), 0);
    await closeSession();
    assert.deepEqual(JSON.parse(await readFile(path.join(headerData, 'state.json'), 'utf8')).accounts, headerState.accounts);
    const emptyDirectory = path.join(runRoot, '顶部 无账号目录');
    const emptyData = path.join(emptyDirectory, 'CastoriceWish_Data');
    const emptyExe = path.join(emptyDirectory, path.basename(sourceExe));
    await mkdir(emptyData, { recursive: true });
    await copyFile(sourceExe, emptyExe);
    await writeFile(path.join(emptyData, 'state.json'), JSON.stringify({ ...headerState, accounts: [], updatedAt: '' }));
    await startSession(emptyExe, emptyData);
    assert.match(await browser.$('.record-header').getText(), /等待导入账号.*尚未同步/s);
    assert.equal(await browser.$$('.record-header [role="combobox"]').length, 0);
    await takeScreenshot('15-header-empty');
    await visiblePageHealthy();
    await closeSession();
    return layouts;
  });
  await check('统计文案、保底及 Enka 名称更新、失败保留、跨游戏账号下拉与重启恢复', async () => {
    const namesDirectory = path.join(runRoot, '账号 名称 与保底目录');
    const namesData = path.join(namesDirectory, 'CastoriceWish_Data');
    const namesExe = path.join(namesDirectory, path.basename(sourceExe));
    const namesState = JSON.parse(fixture);
    const sr = namesState.accounts.find(account => account.game === 'starrail');
    sr.uid = '600000001';
    sr.records = sr.records.map(record => ({ ...record, uid: sr.uid, gachaId: '', isUp: true }));
    sr.records.push({ ...sr.records[0], id: '9223372036854775808', rank: 3, itemId: '20000', itemType: '光锥', name: '合成低星', isUp: undefined, autoUp: undefined });
    namesState.accounts.push({ ...sr, uid: '600000002', records: sr.records.map(record => ({ ...record, uid: '600000002' })) });
    for (const a of namesState.accounts) if (a.uid === '600000001') a.updatedAt = a.game === 'genshin' ? '2026-10-14T01:02:03.000Z' : '2026-10-15T04:05:06.000Z';
    await mkdir(namesData, { recursive: true });
    await copyFile(sourceExe, namesExe);
    await writeFile(path.join(namesData, 'state.json'), JSON.stringify(namesState));
    const savedNames = () => readFile(path.join(namesData, 'state.json'), 'utf8').then(JSON.parse).then(state => state.settings.accountNames || {});
    await startSession(namesExe, namesData);
    await setViewportSize(1180, 780);
    assert.equal(await browser.$('.pity-status').getText(), '大保底');
    await pityIndicatorLayout('大保底');
    const summaryText = await browser.$('.summary-grid').getText();
    assert.match(summaryText, /五星邂逅/);
    assert.doesNotMatch(summaryText, /所有卡池|全部星级|角色与武器|仅计算已知|参考保底进度|五星相遇/);
    await clickText('.view-switch button', '全部记录');
    assert.equal(await browser.$('[role="combobox"][aria-label="筛选星级"]').getText(), '★★★★★');
    assert.equal(await browser.$$('.table-scroll tbody tr').length, 1);
    const accountLabel = () => browser.$('[role="combobox"][aria-label="选择账号"]').getText();
    const expectUpdateTime = async time => {
      const expected = await browser.execute(time => time ? `更新于 ${new Date(time).toLocaleString('zh-CN', { hour12: false })}` : '尚未同步', time);
      assert.equal(await browser.$('.sync-time').getText(), expected);
    };
    const savedAccountTime = async game => JSON.parse(await readFile(path.join(namesData, 'state.json'), 'utf8')).accounts.find(a => a.game === game && a.uid === '600000001').updatedAt;
    await expectUpdateTime('2026-10-14T01:02:03.000Z');
    assert.equal(await browser.$$('[aria-label="账号名称"]').length, 0);
    assert.equal(await accountLabel(), 'UID 600000001');
    await assert.rejects(browser.execute(() => window.desktop.fetchAccountName('genshin', '../invalid')), /UID/);
    await browser.execute(() => {
      const desktop = window.desktop;
      const mock = window.__namesQa = { calls: [], mode: '旅行者测试', record: 0 };
      desktop.syncGame = async game => ({ game, source: '合成抽卡记录', records: [{
        id: String(900000 + ++mock.record), uid: '600000001', gacha_type: game === 'genshin' ? '301' : '11',
        item_id: game === 'genshin' ? '10000016' : '1003', name: '合成五星', item_type: '角色',
        rank_type: '5', time: '2026-10-16 12:00:00', count: '1', lang: 'zh-cn',
      }] });
      desktop.fetchAccountName = async (game, uid) => {
        const state = await desktop.loadState();
        const saved = state.accounts.find(a => a.game === game && a.uid === uid);
        if (!saved.records.some(r => r.id === String(900000 + mock.record))) throw new Error('名称查询早于抽卡保存');
        mock.calls.push({ game, uid });
        if (mock.mode === 'error') throw new Error('模拟 Enka 限流');
        return mock.mode;
      };
    });
    const syncName = async mode => {
      await browser.execute(mode => { window.__namesQa.mode = mode; }, mode);
      await browser.execute(() => document.querySelector('.main-scroll').scrollTo(0, 0));
      await browser.$('.header-actions .primary-button').click();
      await browser.$('.sync-start').click();
      await browser.waitUntil(async () => !(await browser.$$('.sync-start').length), { timeout: 10000 });
    };
    await syncName('旅行者测试');
    const firstUpdateTime = await savedAccountTime('genshin');
    assert.notEqual(firstUpdateTime, '2026-10-14T01:02:03.000Z');
    await expectUpdateTime(firstUpdateTime);
    assert.equal(await savedAccountTime('starrail'), '2026-10-15T04:05:06.000Z');
    assert.equal(await accountLabel(), 'UID 600000001  旅行者测试');
    assert.equal((await savedNames())['genshin:600000001'], '旅行者测试');
    await syncName('旅行者新名称');
    assert.equal(await accountLabel(), 'UID 600000001  旅行者新名称');
    await syncName('error');
    assert.equal(await accountLabel(), 'UID 600000001  旅行者新名称');
    assert.match(await browser.$('.toast').getText(), /已去重保存.*用户名暂未更新/s);
    await syncName('   ');
    assert.equal(await accountLabel(), 'UID 600000001  旅行者新名称');
    await clickText('.game-nav', '崩坏');
    assert.equal(await accountLabel(), 'UID 600000001');
    await expectUpdateTime('2026-10-15T04:05:06.000Z');
    assert.equal(await browser.$('.pity-status').getText(), '小保底');
    await pityIndicatorLayout('小保底');
    await syncName('error');
    assert.equal(await accountLabel(), 'UID 600000001');
    await syncName('开拓者测试');
    const genshinUpdateTime = await savedAccountTime('genshin');
    const starrailUpdateTime = await savedAccountTime('starrail');
    await expectUpdateTime(starrailUpdateTime);
    assert.equal(await accountLabel(), 'UID 600000001  开拓者测试');
    assert.equal((await savedNames())['genshin:600000001'], '旅行者新名称');
    assert.equal((await savedNames())['starrail:600000001'], '开拓者测试');
    await browser.$('[role="combobox"][aria-label="选择账号"]').click();
    assert.deepEqual(await browser.$$('.select-menu:popover-open [role="option"] span').map(e => e.getText()), ['UID 600000001  开拓者测试', 'UID 600000002']);
    await takeScreenshot('17-enka-account-menu');
    await browser.keys(Key.Escape);
    await chooseByKeyboard('选择账号', [Key.End, Key.Enter]);
    assert.equal(await accountLabel(), 'UID 600000002');
    await expectUpdateTime(undefined);
    await chooseByKeyboard('选择账号', [Key.Home, Key.Enter]);
    assert.equal(await accountLabel(), 'UID 600000001  开拓者测试');
    await expectUpdateTime(starrailUpdateTime);
    const calls = await browser.execute(() => window.__namesQa.calls);
    assert.deepEqual(calls.map(c => c.game), ['genshin', 'genshin', 'genshin', 'genshin', 'starrail', 'starrail']);
    assert.ok(calls.every(c => c.uid === '600000001'));
    await clickText('.view-switch button', '五星邂逅');
    await browser.$('.pull-card:first-child .card-menu .icon-button').click();
    await clickText('.pull-card .popover button', '标记为歪');
    assert.equal(await browser.$('.pity-status').getText(), '大保底');
    await pityIndicatorLayout('大保底');
    await browser.execute(() => document.querySelector('.main-scroll').scrollTo(0, 0));
    await takeScreenshot('17-enka-account-name');
    await closeSession();
    await startSession(namesExe, namesData);
    assert.equal(await accountLabel(), 'UID 600000001  旅行者新名称');
    await expectUpdateTime(genshinUpdateTime);
    await clickText('.game-nav', '崩坏');
    assert.equal(await accountLabel(), 'UID 600000001  开拓者测试');
    await expectUpdateTime(starrailUpdateTime);
    await chooseByKeyboard('选择账号', [Key.End, Key.Enter]);
    assert.equal(await accountLabel(), 'UID 600000002');
    assert.equal(await browser.$$('[aria-label="账号名称"]').length, 0);
    const persisted = JSON.parse(await readFile(path.join(namesData, 'state.json'), 'utf8'));
    assert.ok(persisted.accounts.find(a => a.game === 'genshin').records.some(r => r.id === '900004'));
    assert.ok(persisted.accounts.find(a => a.game === 'starrail' && a.uid === '600000001').records.some(r => r.id === '900005'));
    await visiblePageHealthy();
    await closeSession();
    return { names: await savedNames(), calls, sharedUidAcrossGames: '600000001', isolatedData: namesData };
  });
  await check('超过 CSS 变量长度限制的大背景在四种区域显示，替换释放临时地址且重启恢复', async () => {
    const imageDirectory = path.join(runRoot, '大图 背景验收');
    const imageData = path.join(imageDirectory, 'CastoriceWish_Data');
    const imageExe = path.join(imageDirectory, path.basename(sourceExe));
    await mkdir(imageData, { recursive: true });
    await copyFile(sourceExe, imageExe);
    await writeFile(path.join(imageData, 'state.json'), fixture);
    // PNG decoders ignore bytes after IEND. Pad a real PNG beyond Blink's CSS
    // custom-property limit without introducing a private external fixture.
    const png = await readFile(path.join(project, 'public', 'castorice-buns-icon-simple.png'));
    const large = `data:image/png;base64,${Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024)]).toString('base64')}`;
    const small = `data:image/png;base64,${png.toString('base64')}`;
    const largeCopy = path.join(imageData, 'images', `${createHash('sha256').update(Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024)])).digest('hex')}.png`);
    const smallCopy = path.join(imageData, 'images', `${createHash('sha256').update(png).digest('hex')}.png`);
    await startSession(imageExe, imageData);
    // Show that this runtime reproduces the old failure before checking the fix.
    const oversizedAccepted = await browser.execute(value => {
      const node = document.createElement('div');
      node.style.setProperty('--probe-large-image', `url("${value}")`);
      return Boolean(node.style.getPropertyValue('--probe-large-image'));
    }, large);
    assert.equal(oversizedAccepted, false, '当前浏览器未复现旧版 CSS 变量长度限制。');
    await browser.$('[aria-label="打开外观工作台"]').click();
    await browser.execute(value => {
      window.desktop.chooseImage = async () => value;
      window.__revokedBackgroundUrls = [];
      const original = URL.revokeObjectURL;
      URL.revokeObjectURL = url => { window.__revokedBackgroundUrls.push(url); original.call(URL, url); };
    }, large);
    await clickText('.appearance-image button', '更换图片');
    const imageReady = async () => browser.execute(() => {
      const image = document.querySelector('.appearance-image img');
      const property = document.querySelector('.app-shell').style.getPropertyValue('--art-image');
      return image?.src.startsWith('blob:') && image.complete && image.naturalWidth > 0 && property.includes(image.src) && property.length < 256;
    });
    await waitFor(async () => JSON.parse(await readFile(path.join(imageData, 'state.json'), 'utf8')).settings.background === large, '选图事务实际落盘');
    await waitFor(imageReady, '大图预览与 CSS 背景共享短地址');
    assert.ok(await access(largeCopy).then(() => true, () => false));
    const originalUrl = await browser.$('.appearance-image img').getAttribute('src');
    const areas = [];
    for (const [theme, selector, pseudo] of [
      ['banner', '.page-header', '::before'], ['canvas', '.record-art', null],
      ['glass', '.custom-background', null], ['gallery', '.custom-background', null],
    ]) {
      await browser.$(`.preset-option:has(.thumb-${theme})`).click();
      const area = await browser.execute((selector, pseudo) => {
        const style = getComputedStyle(document.querySelector(selector), pseudo);
        const preview = document.querySelector('.appearance-image img');
        return { image: style.backgroundImage, display: style.display, preview: preview.src, thumbs: [...document.querySelectorAll('.preset-thumb')].every(node => node.style.backgroundImage.includes(preview.src)) };
      }, selector, pseudo);
      assert.ok(area.image.includes(originalUrl));
      assert.notEqual(area.display, 'none');
      assert.equal(area.thumbs, true);
      areas.push({ theme, ...area });
    }
    await browser.$('.preset-option:has(.thumb-banner)').click();
    await takeScreenshot('18-large-background');
    await waitFor(async () => JSON.parse(await readFile(path.join(imageData, 'state.json'), 'utf8')).settings.background === large, '大图原数据落盘');
    assert.equal((await readFile(path.join(imageData, 'state.json'), 'utf8')).includes('blob:'), false);
    await closeSession();
    await startSession(imageExe, imageData);
    await browser.$('[aria-label="打开外观工作台"]').click();
    await waitFor(imageReady, '大图重启恢复');
    const reloadedUrl = await browser.$('.appearance-image img').getAttribute('src');
    assert.notEqual(reloadedUrl, originalUrl);
    await browser.execute(value => {
      window.desktop.chooseImage = async () => value;
      window.__revokedBackgroundUrls = [];
      const original = URL.revokeObjectURL;
      URL.revokeObjectURL = url => { window.__revokedBackgroundUrls.push(url); original.call(URL, url); };
    }, small);
    await clickText('.appearance-image button', '更换图片');
    await waitFor(async () => await imageReady() && (await browser.$('.appearance-image img').getAttribute('src')) !== reloadedUrl, '再次选图更新所有显示');
    assert.ok(await browser.execute(url => window.__revokedBackgroundUrls.includes(url), reloadedUrl));
    assert.equal(await access(largeCopy).then(() => true, () => false), false, '旧背景副本已清理');
    assert.ok(await access(smallCopy).then(() => true, () => false), '只保留当前背景副本');
    const currentBackground = await browser.$('.appearance-image img').getAttribute('src');
    await browser.execute(() => { window.desktop.chooseImage = async () => null; });
    await clickText('.appearance-image button', '更换图片');
    assert.equal(await browser.$('.appearance-image img').getAttribute('src'), currentBackground);
    await browser.execute(value => {
      window.desktop.chooseImage = async () => value;
      window.__qaImageSave = window.desktop.saveState;
      window.desktop.saveState = async () => { throw new Error('模拟选图保存失败'); };
    }, large);
    await clickText('.appearance-image button', '更换图片');
    await waitFor(async () => (await browser.$('.toast').getText()).includes('模拟选图保存失败'), '保存失败提示');
    assert.equal(await browser.$('.appearance-image img').getAttribute('src'), currentBackground);
    assert.equal(JSON.parse(await readFile(path.join(imageData, 'state.json'), 'utf8')).settings.background, small);
    assert.equal(await access(largeCopy).then(() => true, () => false), false);
    await browser.execute(() => { window.desktop.saveState = window.__qaImageSave; });
    await clickText('.appearance-bottom button', '关闭背景图片');
    assert.equal(await browser.execute(() => document.querySelector('.app-shell').style.getPropertyValue('--art-image')), 'none');
    assert.equal(await browser.$$('.appearance-image img').length, 0);
    await waitFor(async () => JSON.parse(await readFile(path.join(imageData, 'state.json'), 'utf8')).settings.background === '', '关闭背景保存后退出');
    await closeSession();
    assert.deepEqual(JSON.parse(await readFile(path.join(imageData, 'state.json'), 'utf8')).accounts, JSON.parse(fixture).accounts);
    return { dataUrlLength: large.length, oversizedCssRejected: !oversizedAccepted, areas, reloaded: true, replaced: true, originalRecordsUnchanged: true };
  });
  }
  await check('旧内置背景标记无素材显示，推荐按钮地址正确，五主题切换和重置保持无图', async () => {
    const directory = path.join(runRoot, '无内置图 推荐入口');
    const data = path.join(directory, 'CastoriceWish_Data');
    const exe = path.join(directory, path.basename(sourceExe));
    const state = JSON.parse(fixture);
    state.settings.background = 'builtin:castorice';
    await mkdir(data, { recursive: true }); await copyFile(sourceExe, exe);
    await writeFile(path.join(data, 'state.json'), JSON.stringify(state));
    await startSession(exe, data);
    assert.equal(await browser.execute(() => document.querySelector('.app-shell').classList.contains('has-art')), false);
    await browser.$('[aria-label="打开外观工作台"]').click();
    assert.equal(await browser.$$('.appearance-image img').length, 0);
    assert.equal(await browser.$$('.appearance-image-empty').length, 1);
    await browser.execute(() => { window.desktop.openExternal = async url => { window.__recommendedUrl = url; }; });
    await clickText('.appearance-image button', '获取推荐主题图片');
    assert.equal(await browser.execute(() => window.__recommendedUrl), 'https://x.com/yashiro_seika/status/1974444435686748276/photo/1');
    for (const theme of ['banner', 'canvas', 'glass', 'sakura', 'gallery']) {
      await browser.$(`.preset-option:has(.thumb-${theme})`).click();
      await clickText('.appearance-bottom button', '恢复默认');
      assert.equal(await browser.execute(() => document.querySelector('.app-shell').style.getPropertyValue('--art-image')), 'none');
      assert.equal(await browser.$$('.appearance-image img').length, 0);
    }
    await setViewportSize(900, 540);
    await browser.execute(() => document.querySelector('.appearance-panel').scrollTo(0, 0));
    await takeScreenshot('21-no-builtin-recommended');
    await visiblePageHealthy();
    await closeSession();
    assert.deepEqual(JSON.parse(await readFile(path.join(data, 'state.json'), 'utf8')).accounts, state.accounts);
    return { legacyMarkerAccepted: true, recommendation: 'https://x.com/yashiro_seika/status/1974444435686748276/photo/1', fiveThemesWithoutImage: true };
  });
  await check('本地图片缓存通过真实 IPC 离线读取，头像和远程背景跨重启恢复', async () => {
    const directory = path.join(runRoot, '图片 缓存 离线重启');
    const data = path.join(directory, 'CastoriceWish_Data');
    const cache = path.join(data, 'image-cache');
    const exe = path.join(directory, path.basename(sourceExe));
    const source = 'https://castorice-synthetic.invalid/cached-image.png';
    const png = await readFile(path.join(project, 'public/game-icons/genshin.png'));
    const cacheFile = path.join(cache, `${createHash('sha256').update(source).digest('hex')}.image`);
    const expected = `http://cw-image.localhost/${createHash('sha256').update(source).digest('hex')}`;
    const state = JSON.parse(fixture);
    // Isolate image persistence from the normal startup recalibration of derived evidence.
    for (const account of state.accounts) for (const record of account.records) {
      if (record.rank === 5 && record.isUp === undefined) record.isUp = record.autoUp?.status === 'up';
    }
    state.settings.background = source;
    const item = state.accounts.find(a => a.game === 'genshin').records[0];
    state.settings.avatarOverrides[`${item.game}:${item.itemId || item.name}`] = source;
    await mkdir(cache, { recursive: true }); await copyFile(sourceExe, exe);
    await writeFile(cacheFile, png);
    const before = (await stat(cacheFile)).mtimeMs;
    await writeFile(path.join(data, 'state.json'), JSON.stringify(state));
    for (let round = 0; round < 2; round++) {
      await startSession(exe, data);
      assert.equal(await browser.execute(source => window.desktop.cachedImage(source), source), expected);
      await browser.$('[aria-label="打开外观工作台"]').click();
      await waitFor(() => browser.execute(() => {
        const image = document.querySelector('.appearance-image img');
        return image?.complete && image.naturalWidth > 0 && image.src.startsWith('http://cw-image.localhost/');
      }), '无网络域名的背景从本地缓存显示');
      await browser.$('[aria-label="关闭外观工作台"]').click();
      await waitFor(() => browser.execute(() => {
        const image = document.querySelector('.pull-card .avatar img');
        return image?.complete && image.naturalWidth > 0 && image.src.startsWith('http://cw-image.localhost/');
      }), '无网络域名的头像从本地缓存显示');
      if (round === 0) await takeScreenshot('21-offline-image-cache');
      await closeSession();
    }
    assert.equal((await stat(cacheFile)).mtimeMs, before, '读取缓存不应重新下载或改写');
    const saved = JSON.parse(await readFile(path.join(data, 'state.json'), 'utf8'));
    assert.equal(saved.settings.background, source);
    assert.equal(JSON.stringify(saved).includes('blob:'), false);
    assert.deepEqual(saved.accounts, state.accounts);
    return { offlineDomain: source, restarts: 1, cacheUnchanged: true, originalRecordsUnchanged: true };
  });
  if (arguments_.includes('--images-live')) await check('两款游戏 Enka 远程图片首次下载、落盘与下次读取通过最终 EXE', async () => {
    const directory = path.join(runRoot, 'Enka 图片 联网');
    const data = path.join(directory, 'CastoriceWish_Data');
    const exe = path.join(directory, path.basename(sourceExe));
    await mkdir(data, { recursive: true }); await copyFile(sourceExe, exe);
    await writeFile(path.join(data, 'state.json'), fixture);
    await startSession(exe, data);
    const sources = ['https://enka.network/ui/UI_AvatarIcon_Ayaka.png', 'https://enka.network/ui/hsr/SpriteOutput/AvatarRoundIcon/Avatar/1004.png', 'https://enka.network/ui/hsr/SpriteOutput/LightConeMaxFigures/20002.png'];
    const details = [];
    for (const source of sources) {
      const first = await browser.execute(source => window.desktop.cachedImage(source), source);
      assert.ok(first.startsWith('data:image/png;base64,'));
      const filename = path.join(data, 'image-cache', `${createHash('sha256').update(source).digest('hex')}.image`);
      const before = await stat(filename);
      assert.equal(await browser.execute(source => window.desktop.cachedImage(source), source), first);
      assert.equal((await stat(filename)).mtimeMs, before.mtimeMs);
      details.push({ source, bytes: before.size, sha256: createHash('sha256').update(await readFile(filename)).digest('hex') });
    }
    await closeSession();
    return details;
  });
  await runAutoGithubAcceptance({ check, runRoot, sourceExe, fixture, startSession, closeSession, waitFor, clickText, takeScreenshot, setViewportSize, browser: () => browser });
  await runGithubFeedbackAcceptance({ check, runRoot, sourceExe, fixture, startSession, closeSession, waitFor, clickText, takeScreenshot, setViewportSize, browser: () => browser });
  await runStage27Acceptance({ check, project, runRoot, sourceExe, fixture, startSession, closeSession, waitFor, clickText, takeScreenshot, setViewportSize, visiblePageHealthy, browser: () => browser });
  await runExportAcceptance({ check, runRoot, sourceExe, expectedVersion, fixture, startSession, closeSession, waitFor, clickText, browser: () => browser });
  await runAutoCalibrationAcceptance({ check, project, runRoot, sourceExe, fixture, startSession, closeSession, waitFor, clickText, takeScreenshot, setViewportSize, visiblePageHealthy, chooseByKeyboard, Key, browser: () => browser });
  if (arguments_.includes('--legacy-banner-manager')) await runBannerCleanupAcceptance({ check, project, runRoot, sourceExe, expectedVersion, fixture, startSession, closeSession, waitFor, clickText, takeScreenshot, browser: () => browser });
  await runPoolPerformanceAcceptance({ check, project, runRoot, sourceExe, fixture, startSession, closeSession, waitFor, clickText, takeScreenshot, visiblePageHealthy, browser: () => browser });
  await runRealImageAcceptance({ check, project, runRoot, sourceExe, fixture, startSession, closeSession, waitFor, clickText, takeScreenshot, browser: () => browser });
  await runOfficialRefreshAcceptance({ check, runRoot, sourceExe, fixture, startSession, closeSession, waitFor, clickText, takeScreenshot, browser: () => browser });
  await runStage38Acceptance({ check, project, runRoot, sourceExe, expectedVersion, fixture, startSession, closeSession, waitFor, clickText, takeScreenshot, setViewportSize, browser: () => browser });
  await runFirstLaunchAcceptance({ check, project, runRoot, sourceExe, expectedVersion, fixture, startSession, closeSession, waitFor, clickText, takeScreenshot, setViewportSize, browser: () => browser });
  await check('public/v1 启动检查、摘要缓存、换源持久化和错误隔离通过真实 IPC', async () => {
    let mode = 'initial';
    const paths = [];
    const authHeaders = [];
    const names = { 'zh-CN': '合成公开角色' };
    const banner = { id: 'gi-000001', gameVersion: '1.0', phase: 1, category: 'character', poolType: 'character_event', names: { 'zh-CN': '合成公开卡池' }, gachaTypes: { raw: null, uigf: ['301'] }, featured: { fiveStar: [{ itemId: '10000022', type: 'character', names }], fourStar: [] }, regions: [{ server: 'cn_official', startAt: '2026-10-01T10:00:00+08:00', endAt: '2026-10-21T18:00:00+08:00' }], sources: [{ provider: 'synthetic', url: 'https://example.com/evidence' }] };
    const permanent = { ...banner, id: 'gi-000003', gameVersion: null, phase: null, category: 'standard', poolType: 'standard', names: { 'zh-CN': '合成长期卡池' }, gachaTypes: { raw: ['200'], uigf: ['200'] }, featured: { fiveStar: null, fourStar: null }, regions: [{ server: 'cn_official', startAt: '2020-09-15T00:00:00+08:00', endAt: null }] };
    // Isolate failed-update retention from the separately tested newer-builtin fallback.
    const payload = () => JSON.stringify({ schemaVersion: mode === 'data-version' ? 2 : 1, game: 'genshin', generatedAt: '2099-10-15T20:00:00+08:00', banners: [{ ...banner, names: { 'zh-CN': mode === 'changed' ? '合成新版卡池' : '合成公开卡池' }, ...(mode === 'bad-schema' ? { phase: '1' } : {}) }, { ...banner, id: 'gi-000002', names: { 'zh-CN': '合成缺少ID卡池' }, featured: { fiveStar: [{ itemId: null, type: 'character', names }], fourStar: [] } }, permanent] });
    bannerServer = createHttpServer((request, response) => {
      paths.push(request.url);
      authHeaders.push(request.headers.authorization ?? null);
      if (mode === 'redirect-loop' || mode === 'redirect-host') {
        response.writeHead(301, { Location: mode === 'redirect-loop' ? request.url : `http://localhost:${bannerServer.address().port}${request.url}` }); response.end(); return;
      }
      if (mode === 'http-failure') { response.writeHead(503); response.end(); return; }
      if (!request.url.startsWith('/canonical/')) {
        response.writeHead(request.url.endsWith('manifest.json') ? 301 : 307, { Location: `/canonical${request.url}` }); response.end(); return;
      }
      const bytes = payload();
      if (request.url.endsWith('/manifest.json')) response.end(JSON.stringify({ schemaVersion: mode === 'manifest-version' ? 2 : 1, generatedAt: '2099-10-15T20:00:00+08:00', games: { genshin: { path: 'genshin.json', sha256: mode === 'hash' ? '0'.repeat(64) : createHash('sha256').update(bytes).digest('hex'), bannerCount: 3 } } }));
      else if (request.url.endsWith('/genshin.json')) response.end(bytes);
      else { response.writeHead(404); response.end(); }
    });
    await new Promise(resolve => bannerServer.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${bannerServer.address().port}`;
    const source = `${base}/public/v1/manifest.json`;
    const directory = path.join(runRoot, '卡池公开接口');
    const exe = path.join(directory, path.basename(sourceExe));
    const dataDirectory = path.join(directory, 'CastoriceWish_Data');
    await mkdir(dataDirectory, { recursive: true }); await copyFile(sourceExe, exe);
    const state = JSON.parse(fixture); state.settings.bannerManifestUrl = source;
    state.bannerLibrary.manual.push({ id: 'v1:gi-000001:cn_official', game: 'genshin', name: '保留本地修订', gachaType: '301', gachaId: '', region: 'cn_official', timezone: 8, start: '2026-10-01 10:00:00', end: '2026-10-21 17:59:59', precision: 'exact', complete: true, enabled: true, up5: [{ id: '10000022', name: '合成公开角色' }], source: 'manual', sourceUrl: '', updatedAt: '2026-10-15', notes: '' });
    await writeFile(path.join(dataDirectory, 'state.json'), JSON.stringify(state));
    const current = () => readFile(path.join(dataDirectory, 'state.json'), 'utf8').then(JSON.parse);
    await startSession(exe, dataDirectory);
    await waitFor(async () => (await current()).bannerLibrary.publicCache?.genshin, '启动卡池更新原子保存');
    const first = await current();
    const sourceRecords = accounts => accounts.map(account => ({ ...account, records: account.records.map(({ autoUp, ...record }) => record) }));
    assert.deepEqual(sourceRecords(first.accounts), sourceRecords(state.accounts)); assert.deepEqual(first.bannerLibrary.manual, state.bannerLibrary.manual);
    assert.deepEqual(paths, ['/public/v1/manifest.json', '/canonical/public/v1/manifest.json', '/public/v1/genshin.json', '/canonical/public/v1/genshin.json']);
    await browser.$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
    for (const [width, height] of [[1180, 780], [900, 540]]) {
      await setViewportSize(width, height);
      const overview = await browser.$('.banner-overview > div:first-child');
      await overview.scrollIntoView({ block: 'center' });
      assert.equal(await overview.$('p:first-of-type').getText(), '2020-09-15 — 2026-10-21');
      assert.match(await overview.getText(), /3 个卡池/);
      assert.doesNotMatch(await overview.getText(), /9999|可能有空档/);
      await takeScreenshot(`banner-overview-${width}`);
      await visiblePageHealthy();
    }
    assert.equal(await browser.$('[aria-label="卡池数据地址"]').getValue(), source);
    await setViewportSize(900, 540); await browser.$('[aria-label="卡池数据地址"]').scrollIntoView({ block: 'center' }); await takeScreenshot('banner-v1-source-settings'); await visiblePageHealthy();
    assert.equal(await browser.$('button=管理历史卡池').isExisting(), false);
    assert.deepEqual(first.bannerLibrary.network.map(row => row.gameVersion), ['1.0', '1.0', null]);
    assert.ok(first.bannerLibrary.network.some(row => row.unresolvedUp5?.includes('合成公开角色')));
    await closeSession(); await startSession(exe, dataDirectory);
    await waitFor(() => paths.length === 6, '重启通过重定向检查 manifest');
    await browser.$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
    assert.equal(await browser.$('.banner-overview > div:first-child p:first-of-type').getText(), '2020-09-15 — 2026-10-21');
    await browser.waitUntil(async () => await browser.$('button=立即检查更新').isEnabled(), { timeout: 10000 });
    assert.equal(paths.filter(p => p.endsWith('genshin.json')).length, 2, '同摘要不重复下载（首次请求及其重定向）');
    assert.deepEqual((await current()).bannerLibrary.network.map(row => row.gameVersion), ['1.0', '1.0', null]);
    // This source publishes Genshin only; Star Rail may independently install its builtin snapshot.
    const genshinLibrary = library => ({ network: library.network.filter(row => row.game === 'genshin'), cache: library.publicCache?.genshin, fetchedAt: library.fetchedAt.genshin, manual: library.manual });
    for (const scenario of ['manifest-version', 'data-version', 'hash', 'bad-schema', 'http-failure', 'redirect-loop', 'redirect-host']) {
      mode = scenario; const before = genshinLibrary((await current()).bannerLibrary);
      await clickText('.banner-source button', '立即检查更新');
      await waitFor(async () => await browser.$('.banner-source:not(.banner-token) [role="status"]').getText().then(text => /schemaVersion|SHA-256|Schema|503|重定向/.test(text)), `${scenario} 错误提示`);
      assert.deepEqual(genshinLibrary((await current()).bannerLibrary), before, `${scenario} 不改变当前游戏缓存和本地修订`);
    }
    mode = 'changed';
    await clickText('.banner-source button', '立即检查更新');
    await waitFor(async () => (await current()).bannerLibrary.network.some(row => row.name === '合成新版卡池'), '摘要变更后更新卡池');
    assert.deepEqual((await current()).bannerLibrary.manual, state.bannerLibrary.manual);
    const beforeChange = paths.filter(p => p.endsWith('genshin.json')).length;
    const input = await browser.$('[aria-label="卡池数据地址"]'); await input.setValue(`${base}/mirror/public/v1/`);
    await clickText('.banner-source button', '保存并检查');
    await waitFor(async () => (await current()).settings.bannerManifestUrl.includes('/mirror/') && paths.filter(p => p.endsWith('genshin.json')).length > beforeChange, '换源时重新下载相同摘要');
    const syntheticToken = 'synthetic-desktop-token-not-a-real-credential';
    await waitFor(async () => await browser.$('button=立即检查更新').isEnabled(), '换源检查结束');
    await browser.$('[aria-label="GitHub Token"]').setValue(syntheticToken);
    await clickText('.banner-token button', '保存 Token 并检查');
    await waitFor(async () => await browser.$('.banner-token [role="status"]').getText().then(text => text.includes('已加密保存')), 'Token 加密保存');
    assert.equal(await browser.$('[aria-label="GitHub Token"]').getValue(), '');
    const encrypted = await readFile(path.join(dataDirectory, 'github-token.dpapi'));
    assert.equal(encrypted.includes(Buffer.from(syntheticToken)), false);
    assert.equal(JSON.stringify(await current()).includes(syntheticToken), false);
    await browser.$('[aria-label="GitHub Token"]').scrollIntoView({ block: 'center' });
    await takeScreenshot('banner-v1-token-settings');
    await closeSession(); await startSession(exe, dataDirectory);
    await browser.$('.settings-nav:not(.tools-nav):not(.home-nav)').click(); assert.equal(await browser.$('[aria-label="卡池数据地址"]').getValue(), `${base}/mirror/public/v1/manifest.json`);
    await waitFor(async () => await browser.$('.banner-token [role="status"]').getText().then(text => text.includes('已加密保存')), '重启识别已保存 Token');
    assert.equal(await browser.$('[aria-label="GitHub Token"]').getValue(), '');
    await waitFor(async () => await browser.$('button=立即检查更新').isEnabled(), '重启 manifest 检查完成');
    await clickText('.banner-token button', '移除 Token');
    await waitFor(async () => await browser.$('.banner-token [role="status"]').getText().then(text => text.includes('尚未配置')), '移除 Token');
    assert.equal(await access(path.join(dataDirectory, 'github-token.dpapi')).then(() => true, () => false), false);
    assert.ok(authHeaders.every(header => header === null), '自定义镜像不得收到 GitHub Token');
    await closeSession();
    assert.deepEqual(sourceRecords((await current()).accounts), sourceRecords(state.accounts));
    await new Promise(resolve => bannerServer.close(resolve)); bannerServer = undefined;
    return { paths, errorsIgnored: 7, startupAndManualRedirects: true, recordsUnchanged: true, manualOverridesPreserved: true, sourceRemembered: true, tokenEncryptedAndRemoved: true, mirrorNeverReceivesToken: true };
  });
  if (arguments_.includes('--legacy-banner-manager')) await check('完整 Schema 卡池编辑、稳定 ID、语言及枚举下拉、整池修订、发布导出和重启恢复', async () => {
    const directory = path.join(runRoot, '完整卡池编辑');
    const exe = path.join(directory, path.basename(sourceExe));
    const data = path.join(directory, 'CastoriceWish_Data');
    await mkdir(data, { recursive: true }); await copyFile(sourceExe, exe);
    const dataset = JSON.parse(await readFile(path.join(project, 'tests/fixtures/banner-data-v1.json'), 'utf8'));
    const metadata = dataset.banners[0];
    // Keep editor fixtures on a valid isolated v1 source. An offline cache without
    // a full manifest is intentionally replaced by the bundled snapshot on startup.
    const raw = JSON.stringify(dataset);
    const editorManifest = { schemaVersion: 1, generatedAt: '2099-10-17T12:00:00+08:00', games: { genshin: { path: 'genshin.json', sha256: createHash('sha256').update(raw).digest('hex'), bannerCount: dataset.banners.length } } };
    if (bannerServer) await new Promise(resolve => bannerServer.close(resolve));
    bannerServer = createHttpServer((request, response) => response.end(request.url.endsWith('manifest.json') ? JSON.stringify(editorManifest) : raw));
    await new Promise(resolve => bannerServer.listen(0, '127.0.0.1', resolve));
    const nameInput = async (label, lang) => {
      const fields = await browser.$$(`[aria-label^="${label}语言 "]`);
      for (const field of fields) if ((await field.getText()).endsWith(` · ${lang}`)) {
        const index = (await field.getAttribute('aria-label')).split(' ').at(-1);
        return browser.$(`[aria-label="${label}内容 ${index}"]`);
      }
      throw new Error(`缺少 ${label} ${lang}`);
    };
    const state = JSON.parse(fixture);
    state.settings.bannerManifestUrl = `http://127.0.0.1:${bannerServer.address().port}/public/v1/manifest.json`;
    // Explicit synthetic marks isolate editor persistence from automatic calibration.
    for (const account of state.accounts) for (const record of account.records) if (record.rank === 5) record.isUp ??= record.autoUp?.status === 'up';
    state.bannerLibrary = { network: metadata.regions.map(region => ({ id: `v1:${metadata.id}:${region.server}`, game: 'genshin', name: metadata.names['zh-CN'], gameVersion: metadata.gameVersion, gachaType: '400', gachaId: '', region: region.server, timezone: region.server === 'america' ? -5 : 8,
      start: '2026-10-01 10:00:00', end: '2026-10-21 17:59:59', precision: 'exact', complete: true, enabled: true, up5: [{ id: '10000022', name: '合成五星' }], source: 'network', sourceUrl: 'https://example.com/evidence', updatedAt: dataset.generatedAt, notes: '桌面合成情报', publicData: metadata })), manual: [], fetchedAt: {}, publicCache: { genshin: { manifestUrl: state.settings.bannerManifestUrl, sha256: editorManifest.games.genshin.sha256, manifest: editorManifest } } };
    await writeFile(path.join(data, 'state.json'), JSON.stringify(state));
    const current = () => readFile(path.join(data, 'state.json'), 'utf8').then(JSON.parse);
    const commit = async (selector, label, predicate, description) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const before = await current();
        await clickText(selector, label);
        const outcome = await waitFor(async () => {
          if (await predicate()) return 'saved';
          for (const alert of await browser.$$('.banner-error')) {
            if (/原子替换档案失败.*拒绝访问/.test(await alert.getText())) return 'retry';
          }
          return false;
        }, description);
        if (outcome === 'saved') return;
        // Windows scanners can briefly lock the file. A retry is permitted only
        // after proving the failed write left the complete archive untouched.
        assert.deepEqual(await current(), before);
        (results.atomicSaveRetries ??= []).push({ description, attempt: attempt + 1, archiveUnchanged: true });
        await delay(150);
      }
      throw new Error(`${description}：三次原子替换均被 Windows 拒绝`);
    };
    await startSession(exe, data);
    await browser.$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
    await waitFor(async () => await browser.$('button=立即检查更新').isEnabled(), '离线检查结束');
    if (await browser.$('[aria-label="关闭提示"]').isExisting()) await browser.$('[aria-label="关闭提示"]').click();
    await clickText('.settings-panel button', '管理历史卡池');
    await clickText('.banner-row-actions button', '编辑');
    assert.equal(await browser.$('[aria-label="内部卡池 ID"]').getValue(), 'gi-000042');
    assert.equal(await browser.$('[aria-label="内部卡池 ID"]').getAttribute('readonly'), 'true');
    assert.equal(await (await nameInput('卡池名称', 'en-US')).getValue(), 'Synthetic banner');
    assert.equal(await browser.$('[aria-label="四星物品 ID 1"]').getValue(), '');
    assert.equal(await browser.$('[aria-label="来源编号 1"]').getValue(), 'source-42');
    const layouts = [];
    for (const [width, height] of [[1180, 780], [900, 540]]) {
      await setViewportSize(width, height);
      const phase = await browser.$('[role="combobox"][aria-label="卡池期数"]'); await phase.scrollIntoView(); await phase.click();
      const rect = await browser.execute(() => { const popup = document.querySelector('.select-menu:popover-open').getBoundingClientRect(); const form = document.querySelector('.public-editor'); return { left: popup.left, top: popup.top, right: popup.right, bottom: popup.bottom, width: innerWidth, height: innerHeight, formWidth: form.clientWidth, formScrollWidth: form.scrollWidth }; });
      assert.ok(rect.left >= 0 && rect.top >= 0 && rect.right <= rect.width + 1 && rect.bottom <= rect.height + 1);
      assert.ok(rect.formScrollWidth <= rect.formWidth + 2);
      layouts.push(rect); await takeScreenshot(`banner-editor-basic-${width}`); await browser.keys(Key.Escape);
    }
    const chooseByMouse = async (label, text) => {
      const trigger = await browser.$(`[role="combobox"][aria-label="${label}"]`);
      await trigger.scrollIntoView({ block: 'center' }); await trigger.click();
      await clickText('.select-menu:popover-open [role="option"]', text);
      await waitFor(async () => await trigger.getAttribute('aria-expanded') === 'false', '鼠标选中后自动关闭');
      assert.equal(await browser.$$('.select-menu:popover-open').length, 0);
    };
    await chooseByMouse('卡池期数', '第 2 期');
    await chooseByMouse('卡池期数', '第 2 期');
    const englishLanguageLabel = await browser.execute(() => [...document.querySelectorAll('[role="combobox"][aria-label^="卡池名称语言 "]')].find(node => node.textContent.endsWith(' · en-US')).getAttribute('aria-label'));
    await chooseByMouse(englishLanguageLabel, 'ja-JP');
    assert.equal(await (await nameInput('卡池名称', 'ja-JP')).getValue(), 'Synthetic banner');
    assert.equal(await (await nameInput('卡池名称', 'zh-CN')).getValue(), metadata.names['zh-CN']);
    await chooseByMouse(englishLanguageLabel, 'en-US');
    await (await nameInput('卡池名称', 'zh-CN')).setValue('桌面修订完整卡池');
    await chooseByKeyboard('卡池期数', [Key.Home, Key.ArrowDown, Key.ArrowDown, Key.Enter]);
    await chooseByKeyboard('四星名单状态', [Key.Home, Key.ArrowDown, Key.Enter]);
    const removes = await browser.$$('button=移除此服务器'); await removes[1].scrollIntoView(); await removes[1].click();
    await clickText('.public-editor button', '添加服务器');
    assert.equal(await browser.$('[aria-label="情报开始时间 2"]').getValue(), '', '新服务器不猜测时间');
    const removeAdded = await browser.$$('button=移除此服务器'); await removeAdded[1].scrollIntoView(); await removeAdded[1].click();
    await takeScreenshot('banner-editor-regions-small');
    await commit('.public-editor button', '保存并更新卡池情报', async () => (await current()).bannerLibrary.manual.length === 1, '整池修订原子保存');
    let saved = await current();
    const edited = saved.bannerLibrary.manual[0].publicData;
    assert.equal(edited.names['zh-CN'], '桌面修订完整卡池'); assert.equal(edited.names['en-US'], 'Synthetic banner');
    assert.equal(edited.phase, 3); assert.deepEqual(edited.featured.fourStar, []); assert.equal(edited.regions.length, 1);
    assert.deepEqual(edited.images, metadata.images); assert.deepEqual(edited.sources, metadata.sources);
    assert.equal(await browser.$$('.banner-table tbody tr').length, 1);
    // Capture export bytes at the dialog boundary; native file dialogs remain an explicit exclusion.
    await browser.execute(() => { window.__qaExportOriginal = window.desktop.exportBannerFile; window.desktop.exportBannerFile = async (bytes, format) => { window.__qaPublicExport = { bytes: Array.from(bytes), format }; return true; }; });
    await clickText('dialog button', '导出 public/v1');
    await waitFor(async () => await browser.execute(() => Boolean(window.__qaPublicExport)), '发布 ZIP 生成');
    const exported = await browser.execute(() => window.__qaPublicExport);
    assert.equal(exported.format, 'zip');
    const { default: JSZip } = await import('jszip');
    const zip = await JSZip.loadAsync(new Uint8Array(exported.bytes));
    const manifest = JSON.parse(await zip.file('manifest.json').async('string'));
    const text = await zip.file('genshin.json').async('string');
    assert.equal(manifest.games.genshin.sha256, createHash('sha256').update(text).digest('hex'));
    assert.equal(manifest.games.genshin.bannerCount, 1); assert.deepEqual(JSON.parse(text).banners, [edited]);
    await writeFile(path.join(directory, '发布情报.zip'), new Uint8Array(exported.bytes));
    await browser.execute(() => { window.desktop.exportBannerFile = window.__qaExportOriginal; });
    await clickText('dialog button', '添加卡池');
    assert.equal(await browser.$('[aria-label="内部卡池 ID"]').getValue(), '');
    await browser.$('[aria-label="内部卡池 ID"]').setValue('gi-000042');
    await browser.$('[aria-label="卡池名称内容 1"]').setValue('桌面新增溯光池');
    await clickText('.public-editor button', '保存并更新卡池情报');
    assert.match(await browser.$('.public-editor [role="alert"]').getText(), /ID 已存在/);
    assert.equal(await browser.$('[aria-label="内部卡池 ID"]').getValue(), 'gi-000042');
    await browser.$('[aria-label="内部卡池 ID"]').setValue('gi-000050');
    await chooseByKeyboard('情报池种', [Key.End, Key.Enter]);
    await chooseByKeyboard('祈愿变体', [Key.End, Key.Enter]);
    await chooseByKeyboard('命定值上限', [Key.Home, Key.ArrowDown, Key.ArrowDown, Key.Enter]);
    await takeScreenshot('banner-editor-chronicled-small');
    await commit('.public-editor button', '保存并更新卡池情报', async () => (await current()).bannerLibrary.manual.some(row => row.publicData.id === 'gi-000050'), '自定义编号和溯光保存');
    const chronicled = (await current()).bannerLibrary.manual.find(row => row.publicData.id === 'gi-000050').publicData;
    assert.equal(chronicled.variant, 'special_recollection'); assert.equal(chronicled.fatePointLimit, 1);
    assert.equal(chronicled.featured.fiveStar, null); assert.equal(chronicled.gachaTypes.raw, null); assert.deepEqual(chronicled.gachaTypes.uigf, ['500']);
    await clickText('dialog button', '添加卡池'); assert.equal(await browser.$('[aria-label="内部卡池 ID"]').getValue(), ''); await clickText('.public-editor button', '返回列表');
    await chooseByKeyboard('筛选游戏', [Key.End, Key.Enter]); await clickText('dialog button', '添加卡池');
    assert.equal(await browser.$('[aria-label="内部卡池 ID"]').getValue(), '');
    await browser.$('[aria-label="内部卡池 ID"]').setValue('hsr-100003');
    assert.equal(await browser.$('[aria-label="官方 gacha_id"]').getValue(), '');
    await browser.$('[aria-label="卡池名称内容 1"]').setValue('桌面星铁联动光锥');
    await browser.$('[aria-label="官方 gacha_id"]').setValue('5001, 5002');
    assert.equal(await browser.$('[aria-label="官方 gacha_id"]').getValue(), '5001, 5002');
    await chooseByKeyboard('情报池种', [Key.End, Key.Enter]);
    assert.equal(await browser.$('[aria-label="祈愿变体"]').isExisting(), false);
    await chooseByKeyboard('结束方式 1', [Key.End, Key.Enter]);
    assert.equal(await browser.$('[aria-label="情报结束时间 1"]').isExisting(), false);
    await takeScreenshot('banner-editor-starrail-small');
    await commit('.public-editor button', '保存并更新卡池情报', async () => (await current()).bannerLibrary.manual.some(row => row.game === 'starrail'), '星铁多官方 ID 保存');
    saved = await current();
    assert.deepEqual(saved.bannerLibrary.manual.find(row => row.game === 'starrail').publicData.gachaIds, ['5001', '5002']);
    assert.equal(saved.bannerLibrary.manual.find(row => row.game === 'starrail').publicData.regions[0].endAt, null);
    assert.deepEqual(saved.accounts, state.accounts); assert.deepEqual(saved.calibrationBackup, state.calibrationBackup);
    await browser.$('[aria-label="关闭卡池窗口"]').click(); await closeSession(); await startSession(exe, data);
    assert.deepEqual((await current()).bannerLibrary.manual, saved.bannerLibrary.manual);
    assert.deepEqual((await browser.execute(() => window.desktop.loadState())).bannerLibrary.manual, saved.bannerLibrary.manual);
    await browser.$('.settings-nav:not(.tools-nav):not(.home-nav)').click(); await clickText('.settings-panel button', '管理历史卡池');
    await chooseByKeyboard('筛选游戏', [Key.Home, Key.Enter]);
    await browser.$('[aria-label="搜索历史卡池"]').setValue('桌面修订完整卡池');
    await clickText('.banner-row-actions button', '编辑');
    assert.equal(await browser.$('[aria-label="内部卡池 ID"]').getValue(), 'gi-000042'); assert.equal(await (await nameInput('卡池名称', 'en-US')).getValue(), 'Synthetic banner');
    await clickText('.public-editor button', '返回列表');
    await commit('.banner-row-actions button', '恢复原始', async () => !(await current()).bannerLibrary.manual.some(row => row.revisionOf === 'v1:gi-000042'), '恢复原始整池');
    await browser.$('[aria-label="搜索历史卡池"]').setValue('合成完整卡池');
    assert.equal(await browser.$$('.banner-table tbody tr').length, 2);
    await closeSession();
    return { layouts, metadataPreserved: true, officialIdsNeverGenerated: true, stableIdsAndManualAssignment: true, wholeGroupReplacedAndRestored: true, zipSha256Verified: true, restartVerified: true, recordsAndUndoUnchanged: true };
  });
  await check('卡池概览仅有长期池时显示未提供结束日期，停用卡池不参与日期范围', async () => {
    const directory = path.join(runRoot, '长期卡池概览');
    const exe = path.join(directory, path.basename(sourceExe));
    const data = path.join(directory, 'CastoriceWish_Data');
    await mkdir(data, { recursive: true }); await copyFile(sourceExe, exe);
    const state = JSON.parse(fixture);
    state.settings.bannerManifestUrl = `http://127.0.0.1:${bannerServer.address().port}/public/v1/manifest.json`;
    for (const account of state.accounts) for (const record of account.records) if (record.rank === 5) record.isUp ??= record.autoUp?.status === 'up';
    const permanent = { id: 'manual:permanent', game: 'starrail', gameVersion: null, name: '合成长期池', gachaType: '1', gachaId: '', region: 'cn_official', timezone: 8, start: '2023-04-26 00:00:00', end: '9999-12-31 23:59:59', openEnded: true, precision: 'exact', complete: false, enabled: true, up5: [], source: 'manual', sourceUrl: '', updatedAt: '2026-10-15', notes: '' };
    state.bannerLibrary = { network: [], manual: [permanent, { ...permanent, id: 'manual:disabled', start: '2020-01-01 00:00:00', end: '2030-01-01 00:00:00', openEnded: false, enabled: false }], fetchedAt: {} };
    await writeFile(path.join(data, 'state.json'), JSON.stringify(state));
    await startSession(exe, data);
    results.uiVersion = await browser.$('.version span:last-child').getText();
    assert.equal(results.uiVersion, `v${expectedVersion}`);
    await browser.$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
    await setViewportSize(900, 540);
    await waitFor(async () => await browser.$('button=立即检查更新').isEnabled(), '离线卡池检查结束');
    if (await browser.$('[aria-label="关闭提示"]').isExisting()) await browser.$('[aria-label="关闭提示"]').click();
    const overview = await browser.$('.banner-overview > div:last-child');
    await browser.execute(() => document.querySelector('.banner-overview > div:last-child').scrollIntoView({ block: 'center', behavior: 'instant' }));
    assert.equal(await overview.$('p:first-of-type').getText(), '2023-04-26 — 未提供结束日期');
    assert.match(await overview.getText(), /1 个卡池/);
    await takeScreenshot('banner-overview-open-ended');
    await visiblePageHealthy(); await closeSession();
    const after = JSON.parse(await readFile(path.join(data, 'state.json'), 'utf8'));
    assert.deepEqual(after.accounts, state.accounts); assert.deepEqual(after.bannerLibrary.manual, state.bannerLibrary.manual);
    return { allOpenEnded:true, disabledExcluded:true, recordsAndManualUnchanged:true };
  });
  if (arguments_.includes('--legacy-banner-manager') && (arguments_.includes('--polycia-live') || arguments_.includes('--polyxia-live'))) await check('PolyxiaBannerData 新默认源与旧地址迁移、游戏版本列表通过最终 EXE 联网验收', async () => {
    const directory = path.join(runRoot, '新默认卡池源');
    const exe = path.join(directory, path.basename(sourceExe));
    const data = path.join(directory, 'CastoriceWish_Data');
    await mkdir(data, { recursive: true }); await copyFile(sourceExe, exe);
    const state = JSON.parse(fixture);
    state.settings.bannerManifestUrl = 'https://github.com/sirarikako/CastoriceWishBannerData/blob/main/public/v1/manifest.json';
    await writeFile(path.join(data, 'state.json'), JSON.stringify(state));
    const current = () => readFile(path.join(data, 'state.json'), 'utf8').then(JSON.parse);
    await startSession(exe, data);
    await waitFor(async () => (await current()).bannerLibrary.publicCache?.genshin?.manifestUrl.includes('/PolyxiaBannerData/'), '新源首次真实更新', 45000);
    results.uiVersion = await browser.$('.version span:last-child').getText();
    assert.equal(results.uiVersion, `v${expectedVersion}`);
    const first = await current();
    assert.equal(first.settings.bannerManifestUrl, 'https://raw.githubusercontent.com/sirarikako/PolyxiaBannerData/main/public/v1/manifest.json');
    assert.ok(first.bannerLibrary.network.length >= 303);
    assert.ok(first.bannerLibrary.network.some(row => row.gameVersion === '月之一'));
    assert.ok(first.bannerLibrary.network.some(row => row.gameVersion === null));
    assert.deepEqual(first.accounts, state.accounts); assert.deepEqual(first.bannerLibrary.manual, state.bannerLibrary.manual);
    await browser.$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
    assert.equal(await browser.$('[aria-label="卡池数据地址"]').getValue(), first.settings.bannerManifestUrl);
    const overview = await browser.$('.banner-overview > div:first-child');
    const overviewDateRange = await overview.$('p:first-of-type').getText();
    assert.doesNotMatch(overviewDateRange, /9999|可能有空档|未提供结束日期/);
    await overview.scrollIntoView({ block: 'center' }); await takeScreenshot('banner-overview-polycia');
    await clickText('.settings-panel button', '管理历史卡池');
    const input = await browser.$('[aria-label="搜索历史卡池"]');
    await input.setValue('月之一');
    assert.ok((await browser.$$('.banner-table tbody tr')).length > 0);
    for (const [width, height] of [[1180,780],[900,540]]) {
      await setViewportSize(width,height);
      assert.equal(await browser.$('.banner-table th:first-child').getText(), '游戏版本');
      const versions = await browser.$$('.banner-table tbody tr td:first-child').map(cell => cell.getText());
      assert.ok(versions.every(version => version === '月之一'));
      const statusLayout = await browser.execute(() => [...document.querySelectorAll('.banner-table tbody tr td:nth-child(4) small')].filter(node => node.textContent === '可校准').map(node => ({ height: node.getBoundingClientRect().height, lineHeight: parseFloat(getComputedStyle(node).lineHeight) })));
      assert.ok(statusLayout.length > 0 && statusLayout.every(row => row.height <= row.lineHeight + 1), '可校准状态应完整显示在一行');
      await takeScreenshot(`polycia-version-${width}`);
      await visiblePageHealthy();
    }
    await input.setValue('奔行世间');
    assert.equal(await browser.$('.banner-table tbody tr td:first-child').getText(), '版本未知');
    await takeScreenshot('polycia-version-unknown');
    await browser.$('[aria-label="关闭卡池窗口"]').click();
    await closeSession(); await startSession(exe,data);
    const second = await browser.execute(() => window.desktop.loadState());
    assert.equal(second.settings.bannerManifestUrl, first.settings.bannerManifestUrl);
    assert.deepEqual(second.bannerLibrary.network, first.bannerLibrary.network);
    await closeSession();
    return { source:first.settings.bannerManifestUrl, rows:first.bannerLibrary.network.length, overviewDateRange, versionsRemembered:true, oldDefaultMigrated:true, recordsUnchanged:true };
  });
  if (arguments_.includes('--schema-live')) await check('最新 Schema 公开双游戏卡池通过最终 EXE 下载校验并保留联动长期池', async () => {
    const directory = path.join(runRoot, '最新Schema公开数据');
    const exe = path.join(directory, path.basename(sourceExe));
    const data = path.join(directory, 'CastoriceWish_Data');
    const source = JSON.parse(await readFile(path.join(project, 'src/core/schemas/source.json'), 'utf8'));
    const state = JSON.parse(fixture);
    for (const account of state.accounts) for (const record of account.records) if (record.rank === 5) record.isUp ??= record.autoUp?.status === 'up';
    state.settings.bannerManifestUrl = `https://raw.githubusercontent.com/${source.repository}/${source.commit}/public/v1/manifest.json`;
    await mkdir(data, { recursive: true }); await copyFile(sourceExe, exe);
    await writeFile(path.join(data, 'state.json'), JSON.stringify(state));
    const current = () => readFile(path.join(data, 'state.json'), 'utf8').then(JSON.parse);
    await startSession(exe, data);
    await waitFor(async () => (await current()).bannerLibrary.publicCache?.starrail?.manifestUrl === state.settings.bannerManifestUrl, '最新双游戏公开卡池保存', 60000);
    const saved = await current();
    const metadata = new Map(saved.bannerLibrary.network.map(row => [row.publicData.id, row.publicData]));
    assert.equal([...metadata.keys()].filter(id => id.startsWith('gi-')).length, 303);
    assert.equal([...metadata.keys()].filter(id => id.startsWith('hsr-')).length, 286);
    assert.equal(metadata.get('hsr-100003').poolType, 'collab_character');
    assert.ok(metadata.get('hsr-100003').regions.some(region => region.endAt === null));
    assert.deepEqual(saved.accounts, state.accounts);
    await closeSession(); await startSession(exe, data);
    assert.deepEqual((await browser.execute(() => window.desktop.loadState())).bannerLibrary.network, saved.bannerLibrary.network);
    await closeSession();
    return { source: state.settings.bannerManifestUrl, genshin: 303, starrail: 286, openEndedCollaborationAccepted: true, restartVerified: true };
  });
  await check('最终 EXE 不经 WebDriver 直接启动，读取合成名称后显示主窗口并自然关闭', async () => {
    const directory = path.join(runRoot, '自然 启动 独立验收');
    const data = path.join(directory, 'CastoriceWish_Data');
    const exe = path.join(directory, path.basename(sourceExe));
    const state = JSON.parse(fixture);
    state.settings.appName = `自然启动验收 ${expectedVersion}`;
    state.settings.background = '';
    await mkdir(data, { recursive: true }); await copyFile(sourceExe, exe);
    await writeFile(path.join(data, 'state.json'), JSON.stringify(state));
    const natural = ownedSpawn(exe);
    const window = await waitFor(async () => {
      const current = await nativeWindow(natural.pid);
      return current.handle && current.title === state.settings.appName ? current : false;
    }, '未经驱动导航的主窗口读取名称并显示', 25000);
    const closed = once(natural, 'exit');
    const { stdout } = await runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-Process -Id $env:CASTORICE_QA_PID).CloseMainWindow()'], { windowsHide: true, env: { ...process.env, CASTORICE_QA_PID: String(natural.pid) }, timeout: 10000 });
    assert.match(stdout, /True/);
    const [code] = await Promise.race([closed, delay(15000).then(() => { throw new Error('自然关闭未完成'); })]);
    assert.equal(code, 0);
    const saved = JSON.parse(await readFile(path.join(data, 'state.json'), 'utf8'));
    // Startup calibration may refresh derived evidence, while source records,
    // server times and explicit marks must remain byte-for-byte equivalent.
    const originalRecords = accounts => accounts.map(account => ({ ...account, records: account.records.map(({ autoUp, ...record }) => record) }));
    assert.deepEqual(originalRecords(saved.accounts), originalRecords(state.accounts));
    assert.equal(saved.settings.appName, state.settings.appName);
    return { pid: natural.pid, ...window, noWebDriver: true, recordsUnchanged: true, gracefulClose: true };
  });
  results.passed = true;
} catch (error) {
  results.passed = false;
  results.error = error.stack || String(error);
  process.exitCode = 1;
} finally {
  bannerServer?.close();
  if (browser) await browser.deleteSession().catch(() => {});
  await stopOwnedProcesses();
  results.finishedAt = new Date().toISOString();
  await mkdir(runRoot, { recursive: true });
  await writeFile(path.join(runRoot, 'driver.log'), driverLog);
  await writeFile(path.join(runRoot, 'results.json'), JSON.stringify(results, null, 2));
  console.log(`桌面验收${results.passed ? '通过' : '失败'}，记录：${path.join(runRoot, 'results.json')}`);
}
