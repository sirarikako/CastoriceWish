/** Final production helper + EXE, synthetic archive, renamed target and real restart/cleanup. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { emptyState } from '../src/core/index.ts';

const root = path.resolve(import.meta.dirname, '..');
const release = path.resolve(process.argv[2] || path.join(root, 'release'));
const oldRelease = path.resolve(process.argv[3] || path.join(root, 'release/0.3.11'));
const manifest = JSON.parse(await fs.readFile(path.join(release, 'release-manifest.json'), 'utf8'));
const oldManifest = JSON.parse(await fs.readFile(path.join(oldRelease, 'release-manifest.json'), 'utf8'));
const binary = await fs.readFile(path.join(release, manifest.executable.name));
const old = await fs.readFile(path.join(oldRelease, oldManifest.executable.name));
const helper = await fs.readFile(path.join(root, '.qa/embedded-updater-target/x86_64-pc-windows-msvc/release/CastoriceWish-Updater.exe'));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
assert.equal(sha(binary), manifest.executable.sha256);
assert.equal(sha(old), oldManifest.executable.sha256);
assert.equal(sha(helper), manifest.updater.sha256);
assert.ok(binary.includes(helper));
const dir = path.join(root, '.qa', 'renamed-update-' + Date.now());
const name = '我的抽卡工具 便携版.exe', exe = path.join(dir, name), data = path.join(dir, 'CastoriceWish_Data');
await fs.mkdir(data, { recursive: true });
const state = emptyState();
state.settings.appName = '改名更新与间距验收';
state.settings.appearanceIntroSeen = true;
state.settings.bannerManifestUrl = 'http://127.0.0.1:1/manifest.json';
await fs.writeFile(path.join(data, 'state.json'), JSON.stringify(state));
await fs.writeFile(path.join(data, 'sentinel.bin'), 'renamed synthetic sentinel\0');
await fs.writeFile(exe, old);
const server = createServer(); await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port; await new Promise(r => server.close(r));
const delay = ms => new Promise(r => setTimeout(r, ms));
async function wait(fn, label, ms = 45000) {
  const until = Date.now() + ms; let error;
  do { try { const value = await fn(); if (value) return value; } catch (e) { error = e; } await delay(100); } while (Date.now() < until);
  throw Error(label + ': ' + (error?.stack || error || 'timeout'));
}
let socket, sequence = 0, child, updater, pid;
const pending = new Map(), result = { dir, exe, version: manifest.version, oldVersion: oldManifest.version, checks: [], passed: false };
function cdp(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(Error(method + ' timeout')); }, 15000);
    pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const response = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (response.exceptionDetails) throw Error(JSON.stringify(response.exceptionDetails)); return response.result.value;
}
async function attach() {
  const pages = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json());
  const page = pages.find(p => p.type === 'page' && p.url.includes('tauri.localhost')); if (!page) return false;
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { socket.addEventListener('open', r, { once: true }); socket.addEventListener('error', j, { once: true }); });
  socket.addEventListener('message', e => {
    const message = JSON.parse(e.data), callback = pending.get(message.id); if (!callback) return;
    pending.delete(message.id); clearTimeout(callback.timer); message.error ? callback.reject(Error(JSON.stringify(message.error))) : callback.resolve(message.result);
  });
  return true;
}
const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
const visible = selector => evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
try {
  child = spawn(exe, [], { cwd: dir, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` } });
  await wait(attach, 'old natural WebView'); await wait(() => visible('.home-content'), 'old home');
  pid = Number(await fs.readFile(path.join(data, '.instance.pid'), 'utf8'));
  const creationTime = execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc().ToString()`], { encoding: 'utf8', windowsHide: true }).trim();
  // Feed the final production helper a verified handoff. Network/download is not simulated as verified here.
  const session = path.join(dir, `.${name}.update-session-${randomUUID()}`);
  await fs.mkdir(session);
  const staged = path.join(session, 'CastoriceWish-Portable.exe'), helperPath = path.join(session, 'CastoriceWish-Updater.exe');
  await fs.writeFile(staged, binary); await fs.writeFile(helperPath, helper);
  const processInfo = { pid, creationTime };
  const job = { protocolVersion: 1, currentVersion: oldManifest.version, targetVersion: manifest.version,
    originalExe: exe, stagedExe: staged, sha256: sha(binary), process: processInfo, restart: true, ephemeral: true,
    authorization: { payload: { product: 'CastoriceWish', platform: 'windows-x86_64', channel: 'production',
      currentVersion: oldManifest.version, targetVersion: manifest.version, currentSha256: sha(old), targetSha256: sha(binary), targetSize: binary.length } } };
  await fs.writeFile(path.join(session, 'session.json'), JSON.stringify({ schema: 1, target: exe, owner: processInfo }));
  const jobPath = path.join(session, 'job.json'); await fs.writeFile(jobPath, JSON.stringify(job));
  const before = JSON.parse(await fs.readFile(path.join(data, 'state.json'), 'utf8'));
  updater = spawn(helperPath, ['--job', jobPath], { cwd: session, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` } });
  await delay(500);
  assert.equal(sha(await fs.readFile(exe)), sha(old), 'running original is retained until normal exit');
  await evaluate('window.desktop.close()'); socket.close();
  await wait(() => child.exitCode !== null, 'old normal close'); assert.equal(child.exitCode, 0);
  await wait(async () => {
    try { const nextPid = Number(await fs.readFile(path.join(data, '.instance.pid'), 'utf8')); return nextPid !== pid && sha(await fs.readFile(exe)) === sha(binary); } catch { return false; }
  }, 'renamed production EXE installed and restarted');
  pid = Number(await fs.readFile(path.join(data, '.instance.pid'), 'utf8'));
  await wait(attach, 'new natural WebView'); await wait(() => visible('.home-content'), 'new home');
  await wait(() => evaluate(`document.querySelector('.version').innerText.includes('v${manifest.version}')`), 'new UI version');
  await wait(async () => JSON.stringify((await fs.readdir(dir)).sort()) === JSON.stringify(['CastoriceWish_Data', name].sort()), 'helper, session, job, transaction, backup and lock removal');
  assert.equal(await fs.readFile(path.join(data, 'sentinel.bin'), 'utf8'), 'renamed synthetic sentinel\0');
  const after = JSON.parse(await fs.readFile(path.join(data, 'state.json'), 'utf8'));
  assert.deepEqual(after.accounts, before.accounts); assert.deepEqual(after.calibrationBackup, before.calibrationBackup);
  result.checks.push({ name: 'final production helper replaces a renamed running EXE, restarts the final package under the same name and removes every update file', passed: true, pid });

  // UI-only fixture: exercise the real dialog with deterministic notes and installation errors.
  const target = manifest.version.split('.').map(Number); target[2]++;
  const version = target.join('.');
  await evaluate(`window.desktop.fetchAppRelease=async()=>({tag_name:'v${version}',html_url:'https://github.com/sirarikako/CastoriceWish.Releases/releases/tag/v${version}',draft:false,prerelease:false,body:'此版本暂无更新说明。',published_at:'2026-10-25T00:00:00Z'});window.desktop.downloadAppUpdate=async()=>({version:'${version}'});window.desktop.installAppUpdate=async()=>{throw Error('模拟安装失败，请稍后重试。')}`);
  await click('.settings-nav:last-of-type'); await wait(() => visible('.app-update-settings'), 'settings');
  await wait(() => evaluate('!document.querySelector(".app-update-settings .setting-row button").disabled'), 'initial check complete');
  await click('.app-update-settings .setting-row button'); await wait(() => visible('.app-update-dialog[open]'), 'dialog');
  await click('.app-update-dialog .primary-button'); await wait(() => visible('.app-update-error'), 'simulated install error');
  result.layouts = [];
  for (const theme of ['canvas', 'sakura']) {
    await click('.app-update-dialog .modal-close'); await click('.appearance-toggle');
    await click(`.preset-option:has(.thumb-${theme})`); await click('[aria-label="关闭外观工作台"]');
    await click('.app-update-hint'); await wait(() => visible('.app-update-dialog[open]'), 'reopened dialog');
    for (const [width, height] of [[1280, 800], [900, 540]]) {
      await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      const layout = await evaluate(`(()=>{const d=document.querySelector('.app-update-dialog'),a=d.querySelector('.setting-actions').getBoundingClientRect(),p=d.querySelector('.app-update-error').getBoundingClientRect(),r=d.getBoundingClientRect();return {gap:a.top-p.bottom,overflow:d.scrollWidth>d.clientWidth,inside:r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight}})()`);
      assert.ok(layout.gap >= 16, JSON.stringify(layout)); assert.equal(layout.overflow, false); assert.equal(layout.inside, true);
      result.layouts.push({ theme, width, height, ...layout });
      const shot = await cdp('Page.captureScreenshot', { format: 'png' }); await fs.writeFile(path.join(dir, `${theme}-${width}-spacing.png`), Buffer.from(shot.data, 'base64'));
    }
  }
  await cdp('Emulation.clearDeviceMetricsOverride');
  result.checks.push({ name: 'real final EXE dialog has 16px text/button spacing in dark/light themes and 1280/900px viewports', passed: true });
  await click('.app-update-dialog .modal-close');
  await evaluate('window.desktop.close()'); socket.close();
  await wait(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'new normal close');
  assert.equal(sha(await fs.readFile(exe)), sha(binary));
  assert.equal(await fs.readFile(path.join(data, 'sentinel.bin'), 'utf8'), 'renamed synthetic sentinel\0');
  result.checks.push({ name: 'normal final EXE close preserves data and renamed filename', passed: true });
  result.passed = true;
} catch (error) { result.error = String(error.stack); process.exitCode = 1; }
finally {
  socket?.close();
  await fs.writeFile(path.join(dir, 'result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  if (!result.passed) console.error('Failure retains isolated evidence; close any remaining acceptance window normally.');
}
