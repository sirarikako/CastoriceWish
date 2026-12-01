/** Exercise the shipped controls through the real P3 UI; no injected update mocks. */
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { mkdir, copyFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { remote } from 'webdriverio';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2), sourceExe = args.includes('--exe') ? path.resolve(args[args.indexOf('--exe') + 1]) : null;
const runRoot = path.join(root, '.qa', `update-test-ui-${sourceExe ? 'exe' : 'web'}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
await mkdir(runRoot, { recursive: true });
const exec = promisify(execFile), children = [], results = { sourceExe, runRoot, checks: [], screenshots: [], passed: false };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function wait(fn, label, ms = 20000) { const end = Date.now() + ms; do { if (await fn()) return; await pause(100); } while (Date.now() < end); throw Error(`${label}超时`); }
async function port() { const server = createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); const value = server.address().port; await new Promise(resolve => server.close(resolve)); return value; }
function start(exe, argv) { const child = spawn(exe, argv, { cwd: root, windowsHide: true, stdio: 'ignore' }); children.push(child); return child; }
let browser, capabilities, driverPort, origin;
const click = async selector => { const element = await browser.$(selector); await element.scrollIntoView(); await element.click(); };
async function scenario(name) { if (await browser.$('.app-update-dialog[open]').isExisting()) await click('.app-update-dialog .modal-close'); await click(`[data-update-scenario="${name}"]`); if (name !== 'checking') await wait(() => browser.$('.app-update-settings .setting-row button').isEnabled(), '检查完成'); }
async function check(name, action) { console.log(name); results.checks.push({ name, detail: await action() }); }
async function screenshot(name) { const file = path.join(runRoot, `${name}.png`); await browser.saveScreenshot(file); results.screenshots.push(file); }
async function connect() {
  browser = await remote({ hostname: '127.0.0.1', port: driverPort, path: '/', logLevel: 'silent', connectionRetryCount: 0, capabilities });
  if (!sourceExe) await browser.url(origin);
  await browser.$('.home-content').waitForExist({ timeout: 25000 });
  if (await browser.$('[aria-label="关闭外观工作台"]').isExisting()) await click('[aria-label="关闭外观工作台"]');
  await click('.settings-nav:last-of-type');
  await browser.$('.update-test-controls').waitForExist();
}
const portable = path.join(runRoot, '中文 空格 单文件');
const sentinel = '{"sentinel":"正式数据不可更改"}\n';
try {
  driverPort = await port();
  if (sourceExe) {
    await mkdir(path.join(portable, 'CastoriceWish_Data'), { recursive: true });
    await writeFile(path.join(portable, 'CastoriceWish_Data/state.json'), sentinel);
    await writeFile(path.join(portable, 'CastoriceWish_Data/state.backup.json'), sentinel);
    const application = path.join(portable, 'CastoriceWish-UpdateTest.exe');
    await copyFile(sourceExe, application);
    start(path.join(root, '.tools/bin/tauri-driver.exe'), ['--port', String(driverPort), '--native-port', String(await port()), '--native-driver', path.join(root, '.tools/edge-driver/msedgedriver.exe')]);
    capabilities = { browserName: 'wry', 'tauri:options': { application } };
  } else {
    const vitePort = await port(); origin = `http://127.0.0.1:${vitePort}/`;
    start(process.execPath, ['--input-type=module', '-e', `import {createServer} from 'vite';const s=await createServer({mode:'update-test',server:{host:'127.0.0.1',port:${vitePort},watch:{ignored:['**/.qa/**','**/src-tauri/target/**']}}});await s.listen();`]);
    start(path.join(root, '.tools/edge-driver/msedgedriver.exe'), [`--port=${driverPort}`]);
    await wait(async () => { try { return (await fetch(origin)).ok; } catch { return false; } }, 'Vite');
    capabilities = { browserName: 'MicrosoftEdge', 'wdio:enforceWebDriverClassic': true, 'ms:edgeOptions': { args: ['--headless=new', `--user-data-dir=${path.join(runRoot, 'browser-profile')}`] } };
  }
  await wait(async () => { try { return (await fetch(`http://127.0.0.1:${driverPort}/status`)).ok; } catch { return false; } }, 'WebDriver');
  await connect();
  await check('默认离线模拟与完整测试控制区，当前界面版本一致', async () => {
    assert.equal((await browser.$$('[data-update-scenario]')).length, 6);
    assert.equal(await browser.$('[data-update-scenario="latest"]').getAttribute('aria-pressed'), 'true');
    results.uiVersion = (await browser.$('.app-update-settings .panel-heading p').getText()).match(/v(\d+\.\d+\.\d+)/)[1];
  });
  await check('模拟新版本与设置标签共用更新弹窗，关闭后提示保留，下载被禁用', async () => {
    await scenario('available');
    await browser.$('.app-update-dialog[open]').waitForExist();
    assert.equal(await browser.$('.app-update-settings .app-release-details').isExisting(), false);
    assert.equal(await browser.$('.app-release-details .primary-button').isEnabled(), false);
    assert.match(await browser.$('.app-release-notes').getText(), /离线模拟/);
    await screenshot('settings');
    await click('.app-update-dialog .secondary-button');
    assert.equal(await browser.$('.app-update-hint').isExisting(), true);
    assert.equal(await browser.$('.app-update-settings .app-release-details').isExisting(), false);
    for (let i = 0; i < 3; i++) {
      await click('.app-update-hint'); await browser.$('.app-update-dialog[open]').waitForExist();
      assert.equal(await browser.$('.app-update-dialog .primary-button').isEnabled(), false);
      if (i === 0) await screenshot('dialog');
      await click('.app-update-dialog .secondary-button');
      assert.equal(await browser.$('.app-update-hint').isExisting(), true);
    }
    await click('.app-update-reopen');
    await browser.$('.app-update-dialog[open]').waitForExist();
    await click('.app-update-dialog .modal-close');
  });
  await check('页面切换保留提示与模拟选择，窗口按钮仍可操作', async () => {
    for (const selector of ['.home-nav', '.game-nav:nth-of-type(2)', '.game-nav:nth-of-type(3)', '.tools-nav', '.settings-nav:last-of-type']) {
      await click(selector);
      assert.equal(await browser.$('.app-update-hint').isExisting(), true);
    }
    assert.equal(await browser.$('[data-update-scenario="available"]').getAttribute('aria-pressed'), 'true');
    if (sourceExe) { await click('[aria-label="最大化"]'); await pause(300); await screenshot('maximized'); await click('[aria-label="最大化"]'); }
  });
  await check('已是最新清除提示，检查中禁用重复检查但仍允许导航与切换场景', async () => {
    await scenario('latest');
    assert.match(await browser.$('.app-update-result').getText(), /已是最新版本/);
    assert.equal(await browser.$('.app-update-hint').isExisting(), false);
    await scenario('checking'); await pause(200);
    assert.equal(await browser.$('.app-update-settings .setting-row button').isEnabled(), false);
    assert.match(await browser.$('.app-update-settings .setting-row button').getText(), /正在检查/);
    await screenshot('checking');
    await click('.home-nav'); await click('.settings-nav:last-of-type');
    assert.equal(await browser.$('.app-update-settings .setting-row button').isEnabled(), false);
    await scenario('available');
    await click('.app-update-dialog .secondary-button');
  });
  await check('网络及 403 错误走真实错误 UI，保留已发现提示并允许重试', async () => {
    for (const mode of ['network', '403']) {
      await scenario(mode);
      assert.match(await browser.$('.app-update-result').getText(), mode === '403' ? /HTTP 403/ : /网络连接失败/);
      assert.equal(await browser.$('.app-update-result').getAttribute('role'), 'alert');
      assert.equal(await browser.$('.app-update-hint').isExisting(), true);
      await click('.app-update-settings .setting-row button');
      await wait(() => browser.$('.app-update-settings .setting-row button').isEnabled(), '重试完成');
    }
    await screenshot('403');
  });
  await check('恢复真实匿名检查后仍可回到模拟，无需登录且禁止更新下载', async () => {
    await scenario('real');
    results.realCheck = await browser.$('.app-update-result').getText();
    assert.match(results.realCheck, /已是最新|检查失败|暂无已发布|已发现新版本/);
    await scenario('available');
    assert.equal(await browser.$('.app-release-details .primary-button').isEnabled(), false);
    await click('.app-update-dialog .secondary-button');
  });
  if (sourceExe) await check('单 EXE 自然启动、正常关闭和重启；正式档案与备份均未触碰', async () => {
    await click('[aria-label="关闭"]'); await pause(1200);
    await browser.deleteSession().catch(() => {}); browser = null;
    await connect();
    await pause(1200);
    assert.equal(await browser.$('[data-update-scenario="latest"]').getAttribute('aria-pressed'), 'true');
    assert.equal(await browser.$('.app-update-hint').isExisting(), false);
    await readFile(path.join(portable, 'CastoriceWish_UpdateTest_Data/state.json'));
    for (const file of ['state.json', 'state.backup.json']) assert.equal(await readFile(path.join(portable, 'CastoriceWish_Data', file), 'utf8'), sentinel);
    await click('[aria-label="关闭"]'); await pause(1200);
  });
  results.passed = true;
} catch (error) { results.error = String(error.stack); if (browser) await screenshot('failure').catch(() => {}); throw error; }
finally {
  if (browser) await browser.deleteSession().catch(() => {});
  for (const child of children.reverse()) if (child.exitCode === null && child.pid) await exec('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }).catch(() => {});
  await writeFile(path.join(runRoot, 'results.json'), JSON.stringify(results, null, 2)); console.log(runRoot);
}
