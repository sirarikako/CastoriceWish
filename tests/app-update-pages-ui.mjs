/** Real Debug EXE and loopback release sources; no replacement of the native update IPC. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'node:http';
import { createServer as netServer } from 'node:net';
import { spawn } from 'node:child_process';
import { emptyState } from '../src/core/index.ts';
import { applyPublicUpdate } from '../src/core/bannerPublic.ts';
import { EMPTY_LIBRARY } from '../src/core/bannerLibrary.ts';

const root = path.resolve(import.meta.dirname, '..');
const source = path.resolve(root, process.argv[2] || 'src-tauri/target/debug/CastoriceWish.exe');
const dir = path.join(root, '.qa', `app-update-pages-${Date.now()}`);
const data = path.join(dir, 'CastoriceWish_Data'), exe = path.join(dir, 'CastoriceWish.exe');
await fs.mkdir(data, { recursive: true });
await fs.copyFile(source, exe);
const version = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')).version;
const next = version.split('.').map(Number); next[2]++;
const target = next.join('.'), repository = 'sirarikako/CastoriceWish.Releases';
const state = emptyState(); state.settings.appearanceIntroSeen = true;
state.settings.bannerManifestUrl = 'http://127.0.0.1:1/manifest.json';
const snapshot = JSON.parse(await fs.readFile(path.join(root, 'src/core/builtin-v1.json'), 'utf8'));
for (const game of ['genshin', 'starrail']) state.bannerLibrary = applyPublicUpdate(state.bannerLibrary ?? EMPTY_LIBRARY,
  { game, sha256: snapshot.manifest.games[game].sha256, data: JSON.parse(snapshot.files[game]) }, snapshot.manifest, snapshot.manifestUrl, snapshot.fetchedAt);
await fs.writeFile(path.join(data, 'state.json'), JSON.stringify(state));
await fs.writeFile(path.join(data, 'sentinel.bin'), 'Pages synthetic sentinel\0');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function wait(fn, label, timeout = 30000) {
  const end = Date.now() + timeout; let error;
  do { try { const value = await fn(); if (value) return value; } catch (caught) { error = caught; } await delay(75); } while (Date.now() < end);
  throw Error(`${label}: ${error || 'timeout'}`);
}
let mode = '403', requests = [], child, socket, sequence = 0;
const callbacks = new Map(), result = { source, dir, version, target, checks: [], passed: false };
const server = createServer(async (req, res) => {
  const current = mode;
  requests.push({ path: req.url, mode: current, authorization: Boolean(req.headers.authorization) });
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/latest') {
    if (current === 'api-timeout') return; // Native 10-second timeout must still leave time for Pages.
    if (current === 'api-ok') return res.end(JSON.stringify({ tag_name: `v${target}`,
      html_url: `https://github.com/${repository}/releases/tag/v${target}`, draft: false, prerelease: false,
      published_at: '2026-10-25T00:00:00Z', body: 'API 正常发行说明' }));
    if (current === 'invalid-api') return res.end('{}');
    res.writeHead(current === '429' ? 429 : current === '404' || current === 'api-404' ? 404 : 403);
    return res.end('{}');
  }
  if (req.url === '/update.json') {
    if (current === 'api-timeout') await delay(2500);
    if (current === 'both-fail') { await delay(600); res.writeHead(500); return res.end('{}'); }
    if (current === '404') { res.writeHead(404); return res.end('{}'); }
    const published = current === 'same' ? version : target;
    return res.end(JSON.stringify({ schemaVersion: 1, product: 'CastoriceWish', version: published, tag: `v${published}`,
      repository: current === 'invalid-pages' ? 'other/repo' : repository, platform: 'windows-x64-portable', signed: false,
      assets: [{ name: 'CastoriceWish-Portable.exe', size: 2048, sha256: '1'.repeat(64) }] }));
  }
  res.writeHead(404); res.end('{}');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const endpoint = `http://127.0.0.1:${server.address().port}`;
function cdp(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++sequence, timer = setTimeout(() => { callbacks.delete(id); reject(Error(`CDP timeout: ${method}`)); }, 30000);
    callbacks.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const response = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (response.exceptionDetails) throw Error(JSON.stringify(response.exceptionDetails));
  return response.result?.value;
}
const exists = selector => evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
const text = () => evaluate('document.querySelector(".app-update-result").innerText');
async function launch() {
  const listener = netServer(); await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port; await new Promise(resolve => listener.close(resolve));
  child = spawn(exe, [], { cwd: dir, stdio: 'ignore', windowsHide: true, env: { ...process.env,
    CASTORICE_QA_DATA: data, CW_P4_TEST_SERVER: endpoint, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` } });
  child.on('error', error => { result.launchError = String(error); });
  const page = await wait(async () => {
    const pages = await fetch(`http://127.0.0.1:${port}/json/list`).then(response => response.json());
    return pages.find(item => item.type === 'page' && item.url.includes('tauri.localhost'));
  }, 'natural WebView page');
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data), callback = callbacks.get(message.id);
    if (callback) { clearTimeout(callback.timer); callbacks.delete(message.id); message.error ? callback.reject(Error(JSON.stringify(message.error))) : callback.resolve(message.result); }
  });
  await wait(() => exists('.home-content'), 'home');
}
async function close() {
  await evaluate('window.desktop.close()');
  await wait(() => child.exitCode !== null, 'normal close');
  assert.equal(child.exitCode, 0); socket.close();
  assert.equal(await fs.readFile(path.join(data, 'sentinel.bin'), 'utf8'), 'Pages synthetic sentinel\0');
}
async function check(name, action) {
  const before = requests.length, detail = await action();
  result.checks.push({ name, passed: true, requests: requests.slice(before), detail });
  console.log(name);
}
async function settings() { await click('.settings-nav:last-of-type'); await wait(() => exists('.app-update-settings'), 'settings'); }
async function manual(nextMode) {
  mode = nextMode; const before = requests.length; await click('.app-update-settings .setting-row button');
  await wait(() => requests.length > before, `request ${nextMode}`);
  await wait(() => evaluate('!document.querySelector(".app-update-settings .setting-row button").disabled'), `manual ${nextMode}`);
}
async function dismiss() { if (await exists('.app-update-dialog[open]')) await click('.app-update-dialog .secondary-button'); }
async function screenshot(name) {
  if (!await exists('.app-update-dialog[open]')) await evaluate('document.querySelector(".app-update-settings").scrollIntoView({ block: "center" })');
  const shot = await cdp('Page.captureScreenshot', { format: 'png' });
  await fs.writeFile(path.join(dir, `${name}.png`), Buffer.from(shot.data, 'base64'));
}
try {
  await check('automatic API 403 falls back to Pages through native IPC', async () => {
    await launch(); await wait(() => exists('.app-update-hint'), 'automatic Pages update'); await settings();
    assert.match(await text(), new RegExp(target.replaceAll('.', '\\.')));
    assert.doesNotMatch(await text(), /检查失败/);
    assert.deepEqual(requests.map(item => item.path), ['/latest', '/update.json']);
    await click('.app-update-reopen'); await wait(() => exists('.app-update-dialog[open]'), 'Pages details');
    assert.equal(await evaluate('document.querySelector(".app-release-notes").innerText'), '此版本暂无更新说明。');
    await screenshot('pages-success'); await dismiss();
  });
  await check('Pages update cache survives real restart without another automatic request', async () => {
    const count = requests.length; await close(); await launch(); await wait(() => exists('.app-update-hint'), 'cached update');
    await settings(); await delay(1500); assert.equal(requests.length, count);
  });
  await check('healthy API keeps release notes and skips Pages', async () => {
    const before = requests.length;
    await manual('api-ok'); assert.equal(await evaluate('document.querySelector(".app-release-notes").innerText'), 'API 正常发行说明');
    assert.equal(requests.length, before + 1); assert.equal(requests.at(-1).path, '/latest'); await dismiss();
  });
  for (const nextMode of ['429', 'invalid-api', 'api-404', 'api-timeout']) await check(`${nextMode} uses Pages without an early error`, async () => {
    const started = Date.now(); await manual(nextMode); assert.doesNotMatch(await text(), /检查失败/);
    assert.equal(requests.at(-1).path, '/update.json'); assert.ok(await exists('.app-update-dialog[open]'));
    await dismiss(); return { elapsedMs: Date.now() - started };
  });
  await check('only both failed sources show an error and keep the known update', async () => {
    mode = 'both-fail'; const before = requests.length; await click('.app-update-settings .setting-row button');
    await wait(() => requests.length >= before + 2, 'Pages requested');
    assert.equal(await evaluate('document.querySelector(".app-update-settings .setting-row button").disabled'), true);
    assert.doesNotMatch(await text(), /检查失败/);
    await wait(async () => /检查失败/.test(await text()), 'combined error');
    assert.match(await text(), /GitHub API.*GitHub Pages/); assert.ok(await exists('.app-update-hint'));
    await screenshot('all-sources-failed');
  });
  await check('invalid Pages identity fails, a retry and matching version recover normally', async () => {
    await manual('invalid-pages'); assert.match(await text(), /检查失败/); assert.ok(await exists('.app-update-hint'));
    await manual('same'); assert.match(await text(), /已是最新版本/); assert.equal(await exists('.app-update-hint'), false);
    await manual('404'); assert.match(await text(), /暂无已发布版本/);
  });
  assert.ok(requests.every(item => !item.authorization));
  await close(); result.passed = true;
} catch (error) {
  result.error = String(error.stack || error); await screenshot('failure').catch(() => {}); process.exitCode = 1;
} finally {
  socket?.close(); if (child && child.exitCode === null) child.kill();
  for (const callback of callbacks.values()) clearTimeout(callback.timer);
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  await fs.writeFile(path.join(dir, 'result.json'), JSON.stringify(result, null, 2)); console.log(path.join(dir, 'result.json'));
}
