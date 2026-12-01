/** Actual source Debug EXEs, loopback HTTP and synthetic data only. No packaging. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as netServer } from 'node:net';
import { emptyState } from '../src/core/index.ts';
import { applyPublicUpdate } from '../src/core/bannerPublic.ts';
import { EMPTY_LIBRARY } from '../src/core/bannerLibrary.ts';

const root = path.resolve(import.meta.dirname, '..');
const binaries = path.resolve(root, process.argv.includes('--binaries') ? process.argv[process.argv.indexOf('--binaries') + 1] : '.qa/no-cache-binaries');
const pair = JSON.parse(await fs.readFile(path.join(binaries, 'pair.json'), 'utf8'));
const old = await fs.readFile(path.join(binaries, `old-${pair.oldVersion}.exe`));
const next = await fs.readFile(path.join(binaries, `new-${pair.newVersion}.exe`));
const base = path.join(root, '.qa/no-cache-' + Date.now());
await fs.mkdir(base, { recursive: true });
const only = process.argv.includes('--only') ? new Set(process.argv[process.argv.indexOf('--only') + 1].split(',')) : null;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const exists = file => fs.access(file).then(() => true, () => false);
async function wait(fn, label, timeout = 45000) {
  const until = Date.now() + timeout; let error;
  do { try { const value = await fn(); if (value) return value; } catch (e) { error = e; } await delay(100); } while (Date.now() < until);
  throw Error(label + ': ' + (error?.stack || error || 'timeout'));
}
async function port() {
  const server = netServer(); await new Promise(r => server.listen(0, '127.0.0.1', r));
  const value = server.address().port; await new Promise(r => server.close(r)); return value;
}
let mode = 'normal', current, socket, sequence = 0;
const callbacks = new Map(), requests = [];
let failed;
if (only?.has('rollback')) {
  const fixtures = path.join(root, '.qa/updater-fixtures');
  const folders = await fs.readdir(fixtures);
  for (const folder of folders.reverse()) {
    try { failed = await fs.readFile(path.join(fixtures, folder, 'fail.exe')); break; } catch {}
  }
  assert.ok(failed, 'run updater test-trust tests first to create synthetic failure EXE');
}
const payload = () => mode === 'rollback' ? failed : next;
const targetVersion = () => mode === 'rollback' ? '1.0.1' : pair.newVersion;
const server = createServer(async (req, res) => {
  requests.push({ scenario: current?.name, url: req.url });
  if (req.url === '/latest') {
    const version = targetVersion();
    res.end(JSON.stringify({ tag_name: 'v' + version, html_url: `https://github.com/sirarikako/CastoriceWish.Releases/releases/tag/v${version}`, draft: false, prerelease: false, published_at: '2026-10-25T00:00:00Z', body: '更新文件清理隔离验收' }));
  } else if (req.url.endsWith('/update.json')) {
    const bytes = payload(), version = targetVersion();
    res.end(JSON.stringify({ schemaVersion: 1, product: 'CastoriceWish', version, tag: 'v' + version, repository: mode === 'manifest' ? 'invalid/repo' : 'sirarikako/CastoriceWish.Releases', platform: 'windows-x64-portable', signed: false,
      assets: [{ name: 'CastoriceWish-Portable.exe', size: bytes.length, sha256: sha(bytes) }, { name: 'CastoriceWish-Portable.zip', size: 1024, sha256: '1'.repeat(64) }] }));
  } else if (req.url.endsWith('.exe')) {
    const bytes = payload(); res.setHeader('Content-Length', bytes.length);
    for (let offset = 0; offset < bytes.length && !res.destroyed; offset += 1024 * 1024) {
      const chunk = Buffer.from(bytes.subarray(offset, offset + 1024 * 1024));
      if (mode === 'hash' && offset === 0) chunk[3] ^= 1;
      res.write(chunk); await delay(15);
    }
    res.end();
  } else { res.writeHead(404); res.end(); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const endpoint = `http://127.0.0.1:${server.address().port}`;

function cdp(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++sequence, timer = setTimeout(() => { callbacks.delete(id); reject(Error(method + ' timeout')); }, 10000);
    callbacks.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails)); return result.result.value;
}
const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
const visible = selector => evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
async function attach() {
  const page = (await fetch(`http://127.0.0.1:${current.port}/json/list`).then(r => r.json())).find(p => p.type === 'page' && p.url.includes('tauri.localhost'));
  if (!page) return false;
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { socket.addEventListener('open', r, { once: true }); socket.addEventListener('error', j, { once: true }); });
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data), callback = callbacks.get(message.id);
    if (!callback) return; clearTimeout(callback.timer); callbacks.delete(message.id);
    message.error ? callback.reject(Error(JSON.stringify(message.error))) : callback.resolve(message.result);
  });
  return true;
}
async function launch() {
  spawn(current.exe, [], { cwd: current.dir, stdio: 'ignore', windowsHide: true, env: current.env });
  await wait(attach, 'natural source WebView'); await wait(() => visible('.home-content'), 'home');
  current.pid = Number(await fs.readFile(path.join(current.data, '.instance.pid'), 'utf8'));
}
async function close() {
  await evaluate('window.desktop.close()'); socket?.close();
  await wait(() => { try { process.kill(current.pid, 0); return false; } catch { return true; } }, 'normal close');
}
async function names(dir) {
  const files = [];
  async function walk(folder, prefix = '') {
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      if (!prefix && entry.name === 'CastoriceWish_Data') continue;
      const relative = prefix + entry.name; files.push(relative + (entry.isDirectory() ? '/' : ''));
      if (entry.isDirectory()) await walk(path.join(folder, entry.name), relative + '/');
    }
  }
  await walk(dir); return files.sort();
}
async function clean() {
  await wait(async () => JSON.stringify(await names(current.dir)) === JSON.stringify(current.before), 'all update files/directories removed');
  assert.equal(await exists(path.join(current.dir, '.update-cache')), false);
  assert.equal(await fs.readFile(path.join(current.data, 'sentinel.bin'), 'utf8'), 'no-cache synthetic sentinel\0');
}
async function begin(background = false) {
  await wait(() => visible('.app-update-hint'), 'release available');
  await click('.app-update-hint'); await click('.app-update-dialog .primary-button');
  await wait(() => visible('.app-update-progress'), 'real download');
  if (background) await click('.app-update-dialog .primary-button');
}
async function installed() {
  socket?.close();
  await wait(async () => sha(await fs.readFile(current.exe)) === sha(next), 'EXE replaced');
  await wait(attach, 'new natural WebView'); await wait(() => visible('.home-content'), 'updated home');
  current.pid = Number(await fs.readFile(path.join(current.data, '.instance.pid'), 'utf8'));
  assert.match(await evaluate('document.querySelector(".sidebar-bottom .version").textContent'), new RegExp('v' + pair.newVersion.replaceAll('.', '\\.')));
  await clean();
}
const legacy = JSON.parse(await fs.readFile(path.join(root, 'tests/fixtures/storage-v1.json'), 'utf8'));
const snapshot = JSON.parse(await fs.readFile(path.join(root, 'src/core/builtin-v1.json'), 'utf8'));
async function setup(name) {
  const dir = path.join(base, name), data = path.join(dir, 'CastoriceWish_Data'), temp = path.join(base, name + '-temp');
  await fs.mkdir(data, { recursive: true }); await fs.mkdir(temp);
  const state = emptyState(); state.settings.appName = '更新文件清理合成档案'; state.settings.appearanceIntroSeen = true; state.settings.bannerManifestUrl = 'http://127.0.0.1:1/manifest.json';
  state.accounts = legacy.accounts.map(a => ({ ...a, records: a.records.map(r => { const { autoUp, ...record } = r; return { ...record, ...(r.rank === 5 ? { isUp: r.game === 'starrail' } : {}) }; }) }));
  state.bannerLibrary = { ...EMPTY_LIBRARY, manual: legacy.bannerLibrary.manual }; state.calibrationBackup = legacy.calibrationBackup;
  for (const game of ['genshin', 'starrail']) state.bannerLibrary = applyPublicUpdate(state.bannerLibrary, { game, sha256: snapshot.manifest.games[game].sha256, data: JSON.parse(snapshot.files[game]) }, snapshot.manifest, snapshot.manifestUrl, snapshot.fetchedAt);
  await fs.writeFile(path.join(data, 'state.json'), JSON.stringify(state)); await fs.writeFile(path.join(data, 'sentinel.bin'), 'no-cache synthetic sentinel\0');
  const exe = path.join(dir, 'CastoriceWish-Portable.exe'); await fs.writeFile(exe, old);
  current = { name, dir, data, temp, exe, state, port: await port() };
  current.env = { ...process.env, CASTORICE_QA_DATA: data, TEMP: temp, TMP: temp, CW_P4_TEST_SERVER: endpoint, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${current.port}` };
  current.before = await names(dir); current.tempBefore = await names(temp); await launch();
}
const result = { base, ...pair, oldSha256: sha(old), newSha256: sha(next), checks: [], passed: false };
try {
  for (const scenario of ['cancel', 'hash', 'manifest', 'defer', 'save-failure', 'close-download', 'success-repeat', ...(only?.has('rollback') ? ['rollback'] : [])]) {
    if (only && !only.has(scenario)) continue;
    console.log('START ' + scenario); mode = ['hash', 'manifest', 'rollback'].includes(scenario) ? scenario : 'normal';
    await setup(scenario); const firstRequest = requests.length;
    if (scenario === 'manifest') {
      await wait(() => visible('.app-update-hint'), 'hint'); await click('.app-update-hint'); await click('.app-update-dialog .primary-button');
    } else await begin(['defer', 'save-failure'].includes(scenario));
    if (scenario === 'cancel') {
      await wait(() => evaluate('document.querySelector(".app-update-progress progress")?.value > 0'), 'downloaded bytes before cancellation');
      await click('.app-update-dialog .secondary-button'); await wait(() => evaluate('!document.querySelector(".app-update-progress")'), 'cancel finished'); await clean(); await close();
    } else if (['hash', 'manifest'].includes(scenario)) {
      await wait(() => visible('.app-update-error'), 'download rejection'); await clean(); await close();
    } else if (scenario === 'defer') {
      await wait(() => visible('.app-update-install-question'), 'background complete'); await click('.app-update-dialog .secondary-button'); await clean();
      await begin(); await wait(() => evaluate('document.querySelector(".app-update-progress progress")?.value > 0'), 'second network download'); await click('.app-update-dialog .secondary-button'); await clean();
      assert.equal(requests.slice(firstRequest).filter(r => r.url.endsWith('.exe')).length, 2); await close();
    } else if (scenario === 'save-failure') {
      await wait(() => visible('.app-update-install-question'), 'ready');
      await evaluate('window.__removeFailure = window.desktop.onBeforeClose(async () => { throw Error("synthetic save failure") })');
      await click('.app-update-dialog .primary-button'); await wait(() => visible('.app-update-error'), 'save rejection'); await clean();
      await evaluate('window.__removeFailure()'); await close();
    } else if (scenario === 'close-download') {
      await wait(() => evaluate('document.querySelector(".app-update-progress progress")?.value > 0'), 'downloaded bytes before close');
      await close(); await clean();
    } else if (scenario === 'rollback') {
      socket?.close();
      await wait(async () => {
        const dirs = (await fs.readdir(current.dir)).filter(n => n.includes('.update-session-'));
        for (const dir of dirs) { try { if (JSON.parse(await fs.readFile(path.join(current.dir, dir, 'transaction/journal.json'), 'utf8')).phase === 'rolledBack') return true; } catch {} }
        return false;
      }, 'real rollback');
      assert.equal(sha(await fs.readFile(current.exe)), sha(old));
      console.log('ROLLBACK_READY ' + current.dir);
      await clean(); // Close the observed native failure window with computer-use.
    } else {
      await installed(); await close();
      await fs.writeFile(current.exe, old); await launch(); await begin(); await installed();
      assert.equal(requests.slice(firstRequest).filter(r => r.url.endsWith('.exe')).length, 2, 'manual downgrade must download again');
      assert.equal(await evaluate('localStorage.getItem("castoricewish-app-update-v1")'), null);
      const saved = JSON.parse(await fs.readFile(path.join(current.data, 'state.json'), 'utf8'));
      assert.deepEqual(saved.accounts, current.state.accounts); assert.deepEqual(saved.bannerLibrary.manual, legacy.bannerLibrary.manual); assert.deepEqual(saved.calibrationBackup, legacy.calibrationBackup);
      await close();
    }
    await clean();
    // WebView keeps its own startup TEMP file open while the app is alive. It is
    // independent of update downloads; include it in the final post-close check.
    await wait(async () => (await names(current.temp)).length === 0, 'WebView and updater TEMP files gone after normal close');
    result.checks.push({ name: scenario, passed: true, before: current.before, after: await names(current.dir), tempBefore: current.tempBefore, tempAfter: await names(current.temp), requests: requests.slice(firstRequest) });
    await fs.writeFile(path.join(base, 'result.json'), JSON.stringify(result, null, 2)); console.log('PASS ' + scenario);
  }
  result.passed = true;
} catch (error) {
  result.error = String(error.stack || error); console.error(error); process.exitCode = 1;
  try { if (socket?.readyState === WebSocket.OPEN) await close(); } catch {}
}
finally {
  socket?.close(); server.closeAllConnections(); server.close();
  await fs.writeFile(path.join(base, 'result.json'), JSON.stringify(result, null, 2) + '\n'); console.log(path.join(base, 'result.json'));
}
