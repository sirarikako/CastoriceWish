/** EXE acceptance. Every archive and fault file stays below .qa.
 * CLI runs automatic cases; launch() also supports observed native-dialog/keyboard tests.
 * Build: cargo build --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol
 * Use --exe <path> for the final release; native stage fault controls are debug-only.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createPortServer } from 'node:net';
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { remote } from 'webdriverio';
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const exeIndex = process.argv.indexOf('--exe');
if (exeIndex >= 0 && !process.argv[exeIndex + 1]) throw new Error('--exe 后必须提供 EXE 路径。');
const sourceExe = path.resolve(root, exeIndex >= 0 ? process.argv[exeIndex + 1] : 'src-tauri/target/debug/CastoriceWish.exe');
export const runRoot = path.join(root, '.qa', `p0-close-${new Date().toISOString().replace(/[:.]/g, '-')}`);
export const report = { checks: [], build: exeIndex >= 0 ? 'selected EXE; no rebuild' : 'debug + tauri/custom-protocol; version unchanged', sourceExe, originalIntermittentBlackScreenReproduced: false };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function until(action, label, timeout = 20000) {
  const end = Date.now() + timeout;
  do { if (await action().catch(() => false)) return; await delay(100); } while (Date.now() < end);
  throw Error(`等待超时：${label}`);
}
async function port() {
  const server = createPortServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const value = server.address().port; await new Promise(resolve => server.close(resolve)); return value;
}
export async function record(name, details = {}) {
  report.checks.push({ name, passed: true, ...details });
  await writeFile(path.join(runRoot, 'report.json'), JSON.stringify(report, null, 2));
}
export async function launch(name, { bannerStall = false } = {}) {
  const directory = path.join(runRoot, name, 'CastoriceWish_Data');
  await mkdir(directory, { recursive: true });
  const application = path.join(runRoot, name, 'CastoriceWish.exe');
  await copyFile(sourceExe, application);
  const server = createServer((request, response) => {
    if (bannerStall) return; // Controllable non-responding HTTP, never a live data service.
    response.writeHead(404); response.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const fixture = JSON.parse(await readFile(path.join(root, 'tests/fixtures/storage-v1.json'), 'utf8'));
  fixture.settings.background = ''; fixture.settings.appearanceIntroSeen = true;
  fixture.settings.bannerManifestUrl = `http://127.0.0.1:${server.address().port}/public/v1/manifest.json`;
  const bytes = JSON.stringify(fixture);
  await writeFile(path.join(directory, 'state.json'), bytes);
  await writeFile(path.join(directory, 'state.backup.json'), bytes);
  const driverPort = await port(), nativePort = await port();
  const driver = spawn(path.join(root, '.tools/bin/tauri-driver.exe'), ['--port', `${driverPort}`, '--native-port', `${nativePort}`, '--native-driver', path.join(root, '.tools/edge-driver/msedgedriver.exe')], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CASTORICE_QA_DATA: directory },
  });
  let log = ''; driver.stdout.on('data', chunk => { log += chunk; }); driver.stderr.on('data', chunk => { log += chunk; });
  await until(async () => (await fetch(`http://127.0.0.1:${driverPort}/status`)).ok, 'WebDriver');
  const browser = await remote({ hostname: '127.0.0.1', port: driverPort, path: '/', logLevel: 'silent', connectionRetryCount: 0, connectionRetryTimeout: 15000,
    capabilities: { browserName: 'wry', 'tauri:options': { application } } });
  await browser.setTimeout({ script: 10000, pageLoad: 15000, implicit: 0 });
  let driverNavigationRecovery = false;
  try {
    await until(() => browser.execute(() => Boolean(window.desktop && document.querySelector('.summary-grid'))), '合成档案页面');
  } catch (error) {
    const snapshot = await browser.execute(() => ({ url: location.href, desktop: Boolean(window.desktop), bodyBytes: document.body?.innerHTML.length || 0 }));
    if (snapshot.url !== 'about:blank' || snapshot.desktop || snapshot.bodyBytes) throw error;
    // Same EdgeDriver 155 about:blank setup recovery as desktop-smoke.mjs. This is
    // instrumented navigation, never evidence that a natural startup black screen was fixed.
    driverNavigationRecovery = true;
    await browser.url('http://tauri.localhost/');
    await until(() => browser.execute(() => Boolean(window.desktop && document.querySelector('.summary-grid'))), '驱动显式导航后的合成档案页面');
  }
  const pid = Number((await readFile(path.join(directory, '.instance.pid'), 'utf8')).trim());
  const events = async () => (await readFile(path.join(directory, 'diagnostic.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  if (!bannerStall) await until(async () => (await events()).some(e => e.event === 'banner.done'), '初始卡池检查');
  const snapshot = async () => Object.fromEntries(await Promise.all(['state.json', 'state.backup.json'].map(async filename => {
    const data = await readFile(path.join(directory, filename)); JSON.parse(data.toString());
    return [filename, { sha256: createHash('sha256').update(data).digest('hex'), state: JSON.parse(data.toString()) }];
  })));
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  return {
    browser, directory, application, pid, events, snapshot, alive, driverNavigationRecovery,
    async fault(stages) { await writeFile(path.join(directory, 'close-faults.json'), JSON.stringify(Object.fromEntries(stages.map(stage => [stage, true])))); },
    async stage(stage) { await until(async () => (await events()).some(e => e.event === 'close.stage' && e.metrics.stage === stage), stage); },
    async finish() {
      await until(async () => !alive(), '主进程安全退出');
      await browser.deleteSession().catch(() => {}); driver.kill();
      server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
      await writeFile(path.join(runRoot, name, 'driver.log'), log);
      const saved = await snapshot();
      const originals = accounts => accounts.map(account => ({ ...account, records: account.records.map(({ autoUp: _evidence, ...record }) => record) }));
      assert.deepEqual(originals(saved['state.json'].state.accounts), originals(fixture.accounts));
      assert.equal(saved['state.backup.json'].state.version, 1);
      return saved;
    },
  };
}
export async function runAutomatic() {
  for (const bannerStall of [false, true]) {
    const name = bannerStall ? 'stalled-banner' : 'normal-save';
    const session = await launch(name, { bannerStall });
    await session.browser.execute(async () => { await window.desktop.ready(); });
    await session.browser.execute(() => {
      const field = document.querySelector('input[aria-label="程序名称"]');
      if (field) throw Error('验收不依赖设置页输入框');
      window.desktop.close();
    });
    await session.finish();
    await record(name, { bannerStall, realNativeExit: true, driverNavigationRecovery: session.driverNavigationRecovery });
  }
  console.log(JSON.stringify({ runRoot, report }, null, 2));
}
export async function runObserved(name) {
  const nativeFault = ['stop-sync', 'operations-lock', 'flush', 'window-state'].includes(name);
  if (exeIndex >= 0 && nativeFault) throw new Error('原生阶段注入只支持默认调试 EXE；指定发行 EXE 不包含这些控制，不能用于该场景。');
  const session = await launch(name);
  if (nativeFault) await session.fault([name]);
  await session.browser.execute(async () => { await window.desktop.ready(); });
  if (name === 'no-ack') {
    await session.browser.execute(() => {
      let calls = 0;
      window.desktop.onBeforeClose(async signal => {
        if (++calls === 1) { await new Promise(resolve => { window.__p0Release = resolve; }); signal.throwIfAborted(); }
      });
    });
  }
  console.log(JSON.stringify({ directory: session.directory, pid: session.pid, name }));
  if (name.startsWith('renderer-')) await session.browser.execute(milliseconds => { setTimeout(() => { const end = Date.now() + milliseconds; while (Date.now() < end) { /* controllable renderer stall */ } }, 300); }, name === 'renderer-altf4' ? 90000 : 45000);
  else if (name === 'image-dialog') {
    await session.browser.execute(() => { void window.desktop.chooseImage(); });
    await until(async () => (await session.events()).some(e => e.event === 'dialog.open'), '选图对话框已打开');
    await session.browser.execute(() => { window.desktop.close(); });
  }
  else if (name.startsWith('fatal')) {
    await session.browser.execute(() => { window.dispatchEvent(new Event('frontend-fatal')); window.desktop.close(); });
    if (name === 'fatal-recover') {
      await until(async () => (await session.events()).some(e => e.event === 'close.recovery-choice' && e.metrics.recover === false), '选择继续等待', 180000);
      await session.browser.refresh();
      await until(async () => (await session.events()).some(e => e.event === 'frontend.recovered'), '新页面通过连续心跳恢复', 25000);
      await session.browser.execute(() => { window.desktop.close(); });
    }
  }
  else await session.browser.execute(() => { window.desktop.close(); });
  if (name === 'renderer-loop') {
    await until(async () => (await session.events()).some(e => e.event === 'close.recovery-choice' && e.metrics.recover === false), '心跳告警选择继续等待', 180000);
    await until(async () => (await session.events()).some(e => e.event === 'frontend.recovered'), '忙循环结束后连续心跳恢复', 45000);
    await session.browser.execute(() => { window.desktop.close(); });
  }
  await until(async () => !session.alive(), '观察原生交互后关闭', 180000);
  await session.finish();
  await record(name, { realNativeExit: true, driverNavigationRecovery: session.driverNavigationRecovery, nativeInteraction: 'observed separately using computer-use', events: await session.events() });
  console.log(JSON.stringify({ runRoot, passed: name }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv[2] === '--observe') await runObserved(process.argv[3]);
  else await runAutomatic();
}
