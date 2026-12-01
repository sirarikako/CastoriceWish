/** Targeted development/StrictMode and renderer-DPI acceptance. No real profile or game configuration. */
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { remote } from 'webdriverio';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const runRoot = path.join(root, '.qa', `first-launch-browser-${new Date().toISOString().replace(/[:.]/g, '-')}`);
await mkdir(runRoot, { recursive: true });
const results = { mode: 'Vite development with React.StrictMode', runs: [], passed: false };
const children = []; let browser; let serverLog = '', driverLog = '';
const runFile = promisify(execFile);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function port() { const server = createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port; }
async function wait(action, label, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { try { if (await action()) return; } catch {} await delay(100); }
  throw Error(`${label}超时`);
}
function start(exe, args) { const child = spawn(exe, args, { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); children.push(child); return child; }
try {
  const vitePort = await port(), driverPort = await port();
  const origin = `http://127.0.0.1:${vitePort}/`;
  // Exclude locked browser Cookie databases and compiler outputs from Vite's watcher.
  const vite = start(process.execPath, ['--input-type=module', '-e', `import {createServer} from 'vite'; const server=await createServer({server:{host:'127.0.0.1',port:${vitePort},strictPort:true,watch:{ignored:['**/.qa/**','**/src-tauri/target/**','**/CastoriceWish_Data/**']}}}); await server.listen();`]);
  vite.stdout.on('data', data => { serverLog += data; }); vite.stderr.on('data', data => { serverLog += data; });
  const driver = start(path.join(root, '.tools/edge-driver/msedgedriver.exe'), ['--port=' + driverPort]);
  driver.stdout.on('data', data => { driverLog += data; }); driver.stderr.on('data', data => { driverLog += data; });
  await wait(async () => (await fetch(origin)).ok && (await fetch(`http://127.0.0.1:${driverPort}/status`)).ok, '开发服务器与驱动就绪');
  const presets = JSON.parse(await readFile(path.join(root, 'appearance.presets.json'), 'utf8'));
  for (const scale of [1, 1.25, 1.5, 2]) {
    console.log(`开始 ${scale * 100}% 渲染缩放开发验证`);
    browser = await remote({ hostname: '127.0.0.1', port: driverPort, path: '/', logLevel: 'silent', connectionRetryCount: 0, connectionRetryTimeout: 20000,
      capabilities: { browserName: 'MicrosoftEdge', 'wdio:enforceWebDriverClassic': true, 'ms:edgeOptions': { args: ['--headless=new', `--force-device-scale-factor=${scale}`, '--window-size=1400,1000', `--user-data-dir=${path.join(runRoot, 'profile-' + scale)}`] } } });
    await browser.setTimeout({ pageLoad: 20000, script: 10000, implicit: 0 });
    await browser.sendCommandAndGetResult('Page.addScriptToEvaluateOnNewDocument', { source: `window.__firstLaunchReads=0; const original=Storage.prototype.getItem; Storage.prototype.getItem=function(key){if(key==='astral-wish-state-v1') window.__firstLaunchReads++;return original.call(this,key);};` });
    await browser.url(origin);
    await browser.$('.appearance-recommendation').waitForDisplayed({ timeout: 20000 });
    const initial = await browser.execute(() => ({ reads: window.__firstLaunchReads, cards: document.querySelectorAll('.appearance-recommendation').length, dpi: devicePixelRatio }));
    assert.ok(initial.reads >= 2, `开发 StrictMode 未重复初始化：${JSON.stringify(initial)}`);
    assert.equal(initial.cards, 1); assert.ok(Math.abs(initial.dpi - scale) < .02);
    await wait(() => browser.execute(() => JSON.parse(localStorage.getItem('astral-wish-state-v1') || '{}').settings?.appearanceIntroSeen === true), '首次标记保存');
    assert.equal(await browser.$('.appearance-recommendation').isExisting(), true);
    const layouts = [];
    for (const [width, height] of [[1180, 780], [900, 540]]) {
      const outer = await browser.getWindowSize(), inner = await browser.execute(() => ({ width: innerWidth, height: innerHeight }));
      await browser.setWindowSize(Math.round(outer.width + width - inner.width), Math.round(outer.height + height - inner.height));
      await wait(() => browser.execute(({ width, height }) => Math.abs(innerWidth - width) <= 2 && Math.abs(innerHeight - height) <= 2, { width, height }), '逻辑窗口尺寸');
      for (const preset of presets) {
        await browser.execute(id => document.querySelector(`.preset-option .thumb-${id}`).closest('button').click(), preset.id);
        const layout = await browser.execute(() => {
          const panel = document.querySelector('.appearance-panel'), button = document.querySelector('.recommendation-actions .primary-button');
          button.scrollIntoView({ block: 'nearest' });
          const rect = button.getBoundingClientRect(), title = document.querySelector('.titlebar').getBoundingClientRect();
          const skip = document.querySelector('.recommendation-skip').getBoundingClientRect();
          const style = getComputedStyle(button);
          return { overflow: panel.scrollWidth > panel.clientWidth + 1, accessible: rect.top >= title.bottom && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth,
            skipFits: skip.left >= 0 && skip.right <= innerWidth, titleSize: parseFloat(getComputedStyle(document.querySelector('.recommendation-heading h3')).fontSize),
            introSize: parseFloat(getComputedStyle(document.querySelector('.appearance-intro')).fontSize), color: style.color, background: style.backgroundColor };
        });
        assert.equal(layout.overflow, false); assert.equal(layout.accessible, true); assert.equal(layout.skipFits, true);
        assert.ok(layout.titleSize > layout.introSize); assert.notEqual(layout.color, layout.background);
        layouts.push({ width, height, theme: preset.id, ...layout });
        if (preset.id === 'sakura' && width === 900) { await browser.execute(() => document.querySelector('.appearance-panel').scrollTo(0, 0)); await browser.saveScreenshot(path.join(runRoot, `light-${scale}.png`)); }
      }
    }
    await browser.$('button=暂时跳过').click();
    assert.equal(await browser.$('.appearance-panel').isExisting(), true);
    assert.equal(await browser.$('.appearance-recommendation').isExisting(), false);
    await browser.$('[aria-label="关闭外观工作台"]').click(); await browser.$('[aria-label="打开外观工作台"]').click();
    assert.equal(await browser.$('.appearance-recommendation').isExisting(), false);
    assert.equal(await browser.$('button=获取推荐主题图片').isExisting(), true);
    await browser.refresh(); await browser.$('.summary-grid').waitForDisplayed({ timeout: 20000 });
    assert.equal(await browser.$('.appearance-panel').isExisting(), false);
    const valid = JSON.parse(await browser.execute(() => localStorage.getItem('astral-wish-state-v1')));
    await browser.execute(() => localStorage.setItem('astral-wish-state-v1', '{synthetic invalid archive'));
    await browser.refresh(); await browser.$('.error-banner').waitForDisplayed({ timeout: 20000 });
    assert.equal(await browser.$('.appearance-panel').isExisting(), false);
    assert.equal(await browser.$('[aria-label="打开外观工作台"]').isEnabled(), false);
    await browser.pause(350);
    assert.equal(await browser.execute(() => localStorage.getItem('astral-wish-state-v1')), '{synthetic invalid archive');
    valid.settings.appearanceIntroSeen = false;
    const retryArchive = JSON.stringify(valid);
    await browser.execute(raw => localStorage.setItem('astral-wish-state-v1', raw), retryArchive);
    await browser.sendCommandAndGetResult('Page.addScriptToEvaluateOnNewDocument', { source: `const originalSet=Storage.prototype.setItem; Storage.prototype.setItem=function(key,value){if(key==='astral-wish-state-v1') throw new DOMException('合成保存失败','QuotaExceededError');return originalSet.call(this,key,value);};` });
    await browser.refresh(); await browser.$('.appearance-recommendation').waitForDisplayed({ timeout: 20000 });
    await wait(async () => (await browser.$('.toast').getText()).includes('保存失败'), '保存失败提示');
    assert.equal(await browser.execute(() => localStorage.getItem('astral-wish-state-v1')), retryArchive);
    assert.equal(await browser.$$('.appearance-recommendation').length, 1);
    results.runs.push({ scale, initial, layouts, strictMode: true, loadFailurePreserved: true, saveFailurePreserved: true });
    await browser.deleteSession(); browser = undefined;
    console.log(`通过：开发 StrictMode、${scale * 100}% 渲染缩放、五主题两尺寸、跳过/重启及加载失败`);
  }
  results.passed = true;
} catch (error) { results.error = error.stack || String(error); process.exitCode = 1; console.error(error); if (browser) await browser.saveScreenshot(path.join(runRoot, 'failure.png')).catch(() => {}); }
finally {
  if (browser) await browser.deleteSession().catch(() => {});
  for (const child of children.reverse()) if (child.exitCode === null && child.pid) await runFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }).catch(() => {});
  await writeFile(path.join(runRoot, 'results.json'), JSON.stringify(results, null, 2));
  await writeFile(path.join(runRoot, 'vite.log'), serverLog); await writeFile(path.join(runRoot, 'driver.log'), driverLog);
  console.log(`首次引导浏览器验收${results.passed ? '通过' : '失败'}：${path.join(runRoot, 'results.json')}`);
}
