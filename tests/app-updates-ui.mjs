/** P3/P4-2 acceptance. Only injected transports simulate downloads/installers; no real replacement. */
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { remote } from 'webdriverio';
import { emptyState } from '../src/core/index.ts';
import { applyPublicUpdate } from '../src/core/bannerPublic.ts';
import { EMPTY_LIBRARY } from '../src/core/bannerLibrary.ts';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const toolsRoot = process.env.CASTORICE_QA_TOOLS || path.join(root, '.tools');
const args = process.argv.slice(2), sourceExe = args.includes('--exe') ? path.resolve(args[args.indexOf('--exe') + 1]) : null;
const runRoot = path.join(root, '.qa', `app-updates-${sourceExe ? 'exe' : 'dev'}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
await mkdir(runRoot, { recursive: true });
const exec = promisify(execFile), children = [], result = { sourceExe, runRoot, checks: [], screenshots: [], passed: false };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function wait(fn, label, ms = 15000) { const end = Date.now() + ms; let error; do { try { if (await fn()) return; } catch (e) { error = e; } await pause(75); } while (Date.now() < end); throw Error(`${label}：${error || '超时'}`); }
async function port() { const s = createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; }
function start(exe, argv, options = {}) { const p = spawn(exe, argv, { cwd: root, windowsHide: true, stdio: 'ignore', ...options }); children.push(p); return p; }
let browser;
async function click(selector) { await (await browser.$$(selector))[0].click(); }
async function check(name, action) { console.log(name); result.checks.push({ name, detail: await action() }); }
async function screenshot(name) { const file = path.join(runRoot, `${name}.png`); await browser.saveScreenshot(file); result.screenshots.push(file); }
const snapshot = JSON.parse(await readFile(path.join(root, 'src/core/builtin-v1.json'), 'utf8'));
const fixture = emptyState(); fixture.settings.appearanceIntroSeen = true; fixture.settings.background = ''; fixture.settings.bannerManifestUrl = 'http://127.0.0.1:0/manifest.json';
for (const game of ['genshin', 'starrail']) fixture.bannerLibrary = applyPublicUpdate(fixture.bannerLibrary ?? EMPTY_LIBRARY, { game, sha256: snapshot.manifest.games[game].sha256, data: JSON.parse(snapshot.files[game]) }, snapshot.manifest, snapshot.manifestUrl, snapshot.fetchedAt);
const appVersion = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).version;
const future = appVersion.split('.').map(Number); future[2] += 1;
const version = future.join('.');
const release = { tag_name: `v${version}`, html_url: `https://github.com/sirarikako/CastoriceWish.Releases/releases/tag/v${version}`, draft: false, prerelease: false, body: '改善体验\n修复问题\n<script>不会执行</script>', published_at: '2026-10-24T00:00:00Z' };
const data = path.join(runRoot, '中文 空格 便携目录', 'CastoriceWish_Data');
let application;
// The native IPC implementation is never called by mock scenarios, including startup.
const mockSource = `(() => {
  localStorage.removeItem('castoricewish-app-update-v1');
  window.__qaUpdates = { calls: 0, mode: 'pending', downloads: [], errors: [], transfers: 0, installs: 0, cancels: 0, cancelledTasks: [], installedBeforeApp: !document.querySelector('.app-shell') };
  const q = window.__qaUpdates;
  addEventListener('error', e => q.errors.push(e.message)); addEventListener('unhandledrejection', e => q.errors.push(String(e.reason)));
  function install(api) {
    api.fetchAppRelease = async () => { q.calls++; if(q.mode === 'error') throw Error('模拟网络失败'); if(q.mode === 'pending') return new Promise(resolve => {q.resolve=resolve}); return q.response; };
    api.fetchBannerUpdates = async () => { throw Error('模拟卡池离线'); };
    api.cachedImage = async () => { throw Error('模拟无图片缓存'); };
    api.openExternal = async url => { q.downloads.push(url); };
    api.onAppUpdateProgress = callback => { q.progress = received => callback({taskId:q.taskId,phase:'downloading',received,total:100}); return ()=>{}; };
    api.onAppUpdateInstallError = callback => { q.installError = callback; return ()=>{}; };
    api.downloadAppUpdate = (version,taskId) => { q.transfers++; q.taskId=taskId; return new Promise((resolve,reject)=>{q.complete=()=>resolve({version});q.fail=()=>reject(Error('模拟下载中断'));q.cancel=()=>reject(Error('更新已取消'));}); };
    api.cancelAppUpdate = async taskId => {q.cancels++;q.cancelledTasks.push(taskId);q.cancel();};
    api.installAppUpdate = async () => {q.installs++;throw Error('模拟助手未就绪，需重新下载');};
    return api;
  }
  let desktop;
  Object.defineProperty(window, 'desktop', {configurable:true,get:()=>desktop,set:api=>{desktop=install(api)}});
  ${sourceExe ? '' : `window.desktop={loadState:async()=>(${JSON.stringify(fixture)}),saveState:async()=>{},ready:async()=>{},setTitle:async()=>{},onBeforeClose:()=>()=>{},onSyncProgress:()=>()=>{},onSyncAddress:()=>()=>{},minimize:()=>{},maximize:()=>{},close:()=>{},fpsStatus:async()=>({available:false}),githubSyncStatus:async()=>({target:{repository:'',branch:'main',path:''},tokenConfigured:false}),githubTokenStatus:async()=>false};`}
})()`;
async function size(width, height) {
  if (!sourceExe) { const outer = await browser.getWindowSize(), inner = await browser.execute(() => ({ w: innerWidth, h: innerHeight })); await browser.setWindowSize(outer.width + width - inner.w, outer.height + height - inner.h); }
  else {
    // Same native client sizing used by the existing home-dashboard acceptance harness.
    const pid = Number(await readFile(path.join(data, '.instance.pid'), 'utf8')), scale = await browser.execute(() => devicePixelRatio);
    const type = 'using System; using System.Runtime.InteropServices; public static class UpdateResize { [StructLayout(LayoutKind.Sequential)] public struct R {public int L,T,X,Y;} [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c); [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h,out R r); [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h,out R r); [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h,IntPtr a,int x,int y,int w,int z,uint f); public static void Go(IntPtr h,int w,int z){SetThreadDpiAwarenessContext(new IntPtr(-4));R a,b;GetWindowRect(h,out a);GetClientRect(h,out b);SetWindowPos(h,IntPtr.Zero,0,0,w+a.X-a.L-b.X+b.L,z+a.Y-a.T-b.Y+b.T,0x0016);}}';
    await exec('powershell.exe', ['-NoProfile', '-Command', `Add-Type -TypeDefinition '${type}'; [UpdateResize]::Go((Get-Process -Id ${pid}).MainWindowHandle,${Math.round(width * scale)},${Math.round(height * scale)})`], { windowsHide: true });
  }
  await wait(() => browser.execute((w, h) => Math.abs(innerWidth - w) < 3 && Math.abs(innerHeight - h) < 3, width, height), '窗口尺寸');
}
async function manual(response, mode = 'response') {
  await browser.execute((response, mode) => { window.__qaUpdates.response = response; window.__qaUpdates.mode = mode; }, response, mode);
  await click('.app-update-settings .setting-row button');
  await wait(() => browser.$('.app-update-settings .setting-row button').isEnabled(), '手动检查完成');
}
try {
  const driverPort = await port(); let origin;
  if (sourceExe) {
    await mkdir(data, { recursive: true }); application = path.join(path.dirname(data), 'CastoriceWish-Portable.exe');
    await copyFile(sourceExe, application); await writeFile(path.join(data, 'state.json'), JSON.stringify(fixture));
    start(path.join(toolsRoot, 'bin/tauri-driver.exe'), ['--port', String(driverPort), '--native-port', String(await port()), '--native-driver', path.join(toolsRoot, 'edge-driver/msedgedriver.exe')], { env: { ...process.env, CASTORICE_QA_DATA: data } });
  } else {
    const vitePort = await port(); origin = `http://127.0.0.1:${vitePort}/`;
    start(process.execPath, ['--input-type=module', '-e', `import {createServer} from 'vite';const s=await createServer({server:{host:'127.0.0.1',port:${vitePort},watch:{ignored:['**/.qa/**','**/src-tauri/target/**']}}});await s.listen();`]);
    start(path.join(toolsRoot, 'edge-driver/msedgedriver.exe'), [`--port=${driverPort}`]);
    await wait(async () => (await fetch(origin)).ok, 'Vite');
  }
  await wait(async () => (await fetch(`http://127.0.0.1:${driverPort}/status`)).ok, 'WebDriver');
  browser = await remote({ hostname: '127.0.0.1', port: driverPort, path: '/', logLevel: 'silent', connectionRetryCount: 0, capabilities: sourceExe ? { browserName: 'wry', 'tauri:options': { application } } : { browserName: 'MicrosoftEdge', 'wdio:enforceWebDriverClassic': true, 'ms:edgeOptions': { args: ['--headless=new', `--user-data-dir=${path.join(runRoot, 'browser-profile')}`] } } });
  if (sourceExe && await browser.getUrl() !== 'about:blank') {
    // A natural initial load is a separate, deliberate live-service preflight.
    // Finish it before installing mocks; the reloaded App below uses only simulated responses.
    await browser.$('.home-content').waitForExist({ timeout: 20000 });
    await click('.settings-nav:last-of-type');
    await pause(1500);
    await wait(() => browser.$('.app-update-settings .setting-row button').isEnabled(), '真实启动检查结束');
    await click('.app-update-settings .setting-row button');
    await wait(() => browser.$('.app-update-settings .setting-row button').isEnabled(), '真实手动检查结束');
    result.livePreflight = { intentional: true, checkedAt: new Date().toISOString(), text: await browser.$('.app-update-result').getText(), topHint: await browser.$('.app-update-hint').isExisting() };
    result.nativeInstallGate = await browser.execute(async () => {
      // No download is requested: this checks the native one-shot install gate
      // without relying on an obsolete signature policy or a live HTTP error.
      try { await window.desktop.installAppUpdate('99.0.0'); return 'UNEXPECTED_SUCCESS'; }
      catch(error) { return error?.message || String(error); }
    });
    assert.match(result.nativeInstallGate, /本次下载已结束或已清理/, '没有本次有效下载时原生层拒绝安装');
  }
  await browser.sendCommandAndGetResult('Page.addScriptToEvaluateOnNewDocument', { source: mockSource });
  await browser.url(sourceExe ? 'http://tauri.localhost/' : origin);
  await browser.$('.home-content').waitForExist({ timeout: 20000 });
  await check('自动请求挂起期间首页可加载和导航，设置按钮显示检查中且不允许重复请求', async () => {
    assert.equal(await browser.execute(() => window.__qaUpdates.installedBeforeApp), true);
    await wait(() => browser.execute(() => window.__qaUpdates.calls === 1), '首次自动检查');
    assert.equal(await browser.$('.app-update-hint').isExisting(), false);
    assert.equal((await browser.$$('.home-game')).length, 2);
    await click('.game-nav'); await browser.$('.record-header').waitForExist();
    await click('.settings-nav:last-of-type'); await browser.$('.app-update-settings').waitForExist();
    assert.equal(await browser.$('.app-update-settings .setting-row button').isEnabled(), false);
    assert.equal(await browser.$('.app-update-settings .setting-row button').getText(), '正在检查…');
    await click('.app-update-settings .app-update-github');
    assert.deepEqual(await browser.execute(() => window.__qaUpdates.downloads), ['https://github.com/sirarikako/CastoriceWish.Releases/releases/latest']);
    await browser.execute(() => {window.__qaUpdates.downloads=[]});
    await browser.execute(r => window.__qaUpdates.resolve(r), release);
    await browser.$('.app-update-hint').waitForExist();
    assert.equal(await browser.$('.app-update-settings .app-release-details').isExisting(), false, '自动检查不弹详情');
    assert.equal(await browser.$('.app-update-dialog[open]').isExisting(), false);
    assert.match(await browser.$('.app-update-reopen').getText(), /已发现新版本.*查看详情/);
  });
  await check('手动检查、设置标签和标题栏共用弹窗；关闭后保留提示并可反复打开', async () => {
    await manual(release);
    await browser.$('.app-update-dialog[open]').waitForExist();
    assert.equal(await browser.$('.app-update-settings .app-release-details').isExisting(), false);
    assert.match(await browser.$('.app-release-versions').getText(), new RegExp(appVersion.replaceAll('.', '\\.')));
    assert.equal(await browser.$('.app-release-notes').getText(), release.body);
    assert.equal(await browser.$('.app-release-notes script').isExisting(), false);
    await click('.app-update-dialog .secondary-button');
    assert.equal(await browser.$('.app-update-settings .app-release-details').isExisting(), false);
    assert.equal(await browser.$('.app-update-hint').isExisting(), true);
    await click('.app-update-hint'); await browser.$('.app-update-dialog[open]').waitForExist();
    await click('.app-update-dialog .app-update-github');
    assert.deepEqual(await browser.execute(() => window.__qaUpdates.downloads), [release.html_url]);
    await click('.app-update-dialog .secondary-button');
    assert.equal(await browser.$('.app-update-dialog[open]').isExisting(), false);
    await click('.app-update-hint'); await browser.$('.app-update-dialog[open]').waitForExist();
    await browser.keys('Escape'); await wait(() => browser.execute(() => !document.querySelector('.app-update-dialog[open]')), 'Escape 关闭');
    for (let i = 0; i < 3; i++) {
      await click('.app-update-reopen'); await browser.$('.app-update-dialog[open]').waitForExist();
      assert.equal((await browser.$$('.app-release-details')).length, 1, '只有弹窗内一份详情');
      assert.equal(await browser.$('.app-release-notes').getText(), release.body);
      await click('.app-update-dialog .modal-close');
      await wait(() => browser.execute(() => document.activeElement?.classList.contains('app-update-reopen')), '关闭后焦点返回设置标签');
      assert.equal(await browser.$('.app-update-hint').isExisting(), true);
    }
    await browser.keys('Enter'); await browser.$('.app-update-dialog[open]').waitForExist();
    await browser.keys('Escape'); await wait(() => browser.execute(() => !document.querySelector('.app-update-dialog[open]')), '设置弹窗 Escape 关闭');
  });
  await check('错误保留提示；404、同版、旧版、Draft 和 Prerelease 均不显示更新', async () => {
    await manual(null, 'error'); assert.match(await browser.$('.app-update-result').getText(), /检查失败.*模拟网络失败/); assert.equal(await browser.$('.app-update-hint').isExisting(), true);
    await manual(null); assert.match(await browser.$('.app-update-result').getText(), /暂无已发布版本/); assert.equal(await browser.$('.app-update-hint').isExisting(), false); await screenshot('unpublished');
    for (const tag of [`v${appVersion}`, 'v0.1.0']) { await manual({ ...release, tag_name: tag, html_url: release.html_url.replace(`v${version}`, tag) }); assert.match(await browser.$('.app-update-result').getText(), /已是最新版本/); assert.equal(await browser.$('.app-update-hint').isExisting(), false); }
    for (const flag of ['draft', 'prerelease']) { await manual({ ...release, [flag]: true }); assert.match(await browser.$('.app-update-result').getText(), /暂无已发布版本/); }
    await manual({}); assert.match(await browser.$('.app-update-result').getText(), /检查失败/);
    await manual(release);
    await click('.app-update-dialog .secondary-button');
  });
  await check('手动挂起和超时只请求一次，超时后保留更新并允许重试', async () => {
    const before = await browser.execute(() => window.__qaUpdates.calls);
    await browser.execute(() => { window.__qaUpdates.mode = 'pending'; document.querySelector('.app-update-settings .setting-row button').click(); });
    await wait(() => browser.$('.app-update-settings .setting-row button').isEnabled().then(v => !v), '检查中');
    await browser.execute(() => { for(let i=0;i<5;i++) document.querySelector('.app-update-settings .setting-row button').click(); });
    await wait(() => browser.$('.app-update-settings .setting-row button').isEnabled(), '超时恢复', 26000);
    assert.equal(await browser.execute(() => window.__qaUpdates.calls), before + 1);
    assert.match(await browser.$('.app-update-result').getText(), /超时/); assert.equal(await browser.$('.app-update-hint').isExisting(), true);
    await manual(release);
    await click('.app-update-dialog .secondary-button');
  });
  await check('首页、记录页和设置页全局提示；深浅主题及窄窗口控制按钮无重叠', async () => {
    const layouts = [];
    for (const theme of ['canvas', 'sakura']) {
      await click('.appearance-toggle'); await click(`.preset-option:has(.thumb-${theme})`); await click('[aria-label="关闭外观工作台"]');
      for (const [w, h] of [[1648, 927], [1280, 800], [900, 540]]) {
        await size(w, h);
        for (const selector of ['.home-nav', '.game-nav', '.settings-nav:last-of-type']) {
          await click(selector);
          const layout = await browser.execute(() => { const nodes = [...document.querySelectorAll('.window-actions>button')]; return { viewport: innerWidth, labels: nodes.map(n => n.getAttribute('aria-label')), bounds: nodes.map(n => { const r=n.getBoundingClientRect();return {x:r.x,right:r.right,y:r.y,bottom:r.bottom,width:r.width,height:r.height} }), overflow: document.documentElement.scrollWidth > innerWidth }; });
          assert.equal(layout.bounds.length, 5); assert.equal(layout.overflow, false);
          for (let i = 0; i < layout.bounds.length; i++) { const b = layout.bounds[i]; assert.ok(b.x >= 0 && b.right <= layout.viewport + 1 && b.width > 0); if(i) assert.ok(b.x >= layout.bounds[i-1].right - .5); }
          assert.deepEqual(layout.labels.slice(-4), ['打开外观工作台', '最小化', '最大化', '关闭']);
          layouts.push({ theme, w, h, page: selector, ...layout });
        }
        await click('.app-update-reopen'); await browser.$('.app-update-dialog[open]').waitForExist();
        const dialog = await browser.execute(() => { const r = document.querySelector('.app-update-dialog').getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, width: innerWidth, height: innerHeight, overflow: document.querySelector('.app-update-dialog').scrollWidth > document.querySelector('.app-update-dialog').clientWidth }; });
        assert.ok(dialog.x >= 0 && dialog.y >= 0 && dialog.right <= dialog.width && dialog.bottom <= dialog.height);
        assert.equal(dialog.overflow, false);
        assert.equal(await browser.$('.app-update-dialog .primary-button').isDisplayed({ withinViewport: true }), true);
        if (w === 1280) await screenshot(`settings-dialog-${theme}-${w}`);
        await click('.app-update-dialog .secondary-button');
        await click('.home-nav'); await screenshot(`titlebar-${theme}-${w}`);
      }
    }
    await click('.settings-nav:last-of-type'); await browser.$('.app-update-settings').scrollIntoView(); await screenshot('settings-update');
    await click('.app-update-reopen'); await browser.$('.app-update-dialog[open]').waitForExist(); await screenshot('update-dialog'); await click('.app-update-dialog .secondary-button');
    return layouts;
  });
  await check('下载 X 转后台、旋转标题进度、后台安装确认与稍后清理后重新下载', async () => {
    await click('.app-update-hint'); await click('.app-update-dialog .primary-button');
    await wait(() => browser.execute(() => window.__qaUpdates.transfers === 1), '下载启动');
    await browser.execute(() => window.__qaUpdates.progress(35));
    assert.equal(await browser.$('.app-update-progress progress').getAttribute('value'), '35');
    assert.equal(await browser.$('.app-update-hint svg.spin').isExisting(), true);
    await screenshot('download-foreground');
    await click('[aria-label="关闭更新详情"]');
    assert.equal(await browser.$('.app-update-dialog[open]').isExisting(), false);
    assert.equal(await browser.execute(() => window.__qaUpdates.cancels), 0);
    assert.match(await browser.$('.app-update-hint').getText(), /35%/);
    await screenshot('download-background-titlebar');
    await click('.game-nav'); await click('.app-update-hint');
    assert.match(await browser.$('.app-update-progress').getText(), /35%/);
    await click('.app-update-dialog .primary-button'); // 后台下载
    await browser.execute(() => window.__qaUpdates.complete());
    await browser.$('.app-update-install-question').waitForExist();
    assert.equal(await browser.execute(() => window.__qaUpdates.installs), 0);
    const deferredTask = await browser.execute(() => window.__qaUpdates.taskId);
    await screenshot('download-background-confirm');
    await click('.app-update-dialog .secondary-button');
    await wait(() => browser.execute(() => window.__qaUpdates.cancels === 1), '稍后清理本次下载');
    assert.deepEqual(await browser.execute(() => window.__qaUpdates.cancelledTasks), [deferredTask]);
    assert.equal(await browser.$('.app-update-hint svg.spin').isExisting(), false);
    await click('.app-update-hint'); assert.equal(await browser.$('.app-update-dialog .primary-button').getText(), '立即更新');
    await click('.app-update-dialog .primary-button');
    await wait(() => browser.execute(() => window.__qaUpdates.transfers === 2), '稍后再次更新重新下载');
    assert.notEqual(await browser.execute(() => window.__qaUpdates.taskId), deferredTask);
    await browser.execute(() => window.__qaUpdates.complete());
    await browser.$('.app-update-error').waitForExist();
    await click('.app-update-dialog .primary-button');
    await wait(() => browser.execute(() => window.__qaUpdates.transfers === 3), '助手失败重试重新下载');
    assert.equal(await browser.execute(() => window.__qaUpdates.installs), 1);
    await browser.execute(() => window.__qaUpdates.complete());
    await browser.$('.app-update-error').waitForExist();
    assert.deepEqual(await browser.execute(() => [window.__qaUpdates.transfers,window.__qaUpdates.installs]), [3,2]);
    await click('.app-update-dialog .secondary-button');
  });
  await check('失败重试、取消更新及前台验证完成直接进入模拟助手', async () => {
    await browser.refresh(); await browser.$('.home-content').waitForExist();
    await wait(() => browser.execute(() => window.__qaUpdates.calls === 1), '重载自动检查');
    await browser.execute(r => window.__qaUpdates.resolve(r), release);
    await browser.$('.app-update-hint').waitForExist(); await click('.app-update-hint');
    await click('.app-update-dialog .primary-button'); await browser.execute(() => window.__qaUpdates.fail());
    await browser.$('.app-update-error').waitForExist(); assert.match(await browser.$('.app-update-dialog .primary-button').getText(), /重试/);
    await click('.app-update-dialog .primary-button'); await click('.app-update-dialog .secondary-button');
    await wait(() => browser.execute(() => !document.querySelector('.app-update-progress')), '取消完成');
    assert.equal(await browser.execute(() => window.__qaUpdates.cancels), 1);
    await click('.app-update-dialog .primary-button'); await browser.execute(() => window.__qaUpdates.complete());
    await browser.$('.app-update-error').waitForExist();
    assert.deepEqual(await browser.execute(() => [window.__qaUpdates.transfers,window.__qaUpdates.installs]), [3,1]);
    assert.equal(await browser.$('.app-update-install-question').isExisting(), false);
    await screenshot('download-helper-boundary'); await click('.app-update-dialog .secondary-button');
  });
  assert.deepEqual(await browser.execute(() => window.__qaUpdates.errors), []);
  result.mockCalls = await browser.execute(() => window.__qaUpdates.calls);
  if (sourceExe) { await size(1280, 800); assert.equal(await browser.$('.version span:last-child').getText(), `v${appVersion}`); await browser.execute(() => window.desktop.close()); }
  result.passed = true;
} catch (error) { result.error = String(error.stack); if(browser) await screenshot('failure').catch(() => {}); throw error; }
finally {
  if (browser) await browser.deleteSession().catch(() => {});
  for (const child of children.reverse()) if (child.exitCode === null && child.pid) await exec('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }).catch(() => {});
  await writeFile(path.join(runRoot, 'results.json'), JSON.stringify(result, null, 2)); console.log(runRoot);
}
