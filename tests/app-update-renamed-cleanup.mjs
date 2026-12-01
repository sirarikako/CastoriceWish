/** Cross-version cleanup: the installed 0.3.13 still rejects renamed jobs.
 * Use real production EXEs and an explicitly selected helper in an isolated
 * directory. No packaging, network/download simulation or user profiles.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { emptyState } from '../src/core/index.ts';

const root = path.resolve(import.meta.dirname, '..');
const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const source = path.resolve(root, option('--source', 'release'));
const target = path.resolve(root, option('--target', 'release/0.3.13'));
const helperPath = path.resolve(root, option('--helper', '.qa/embedded-updater-target/x86_64-pc-windows-msvc/debug/CastoriceWish-Updater.exe'));
const name = option('--name', 'Casold.exe');
assert.equal(path.basename(name), name);
const retained = process.argv.includes('--expect-retained');
const sourceManifest = JSON.parse(await fs.readFile(path.join(source, 'release-manifest.json'), 'utf8'));
const targetManifest = JSON.parse(await fs.readFile(path.join(target, 'release-manifest.json'), 'utf8'));
const old = await fs.readFile(path.join(source, sourceManifest.executable.name));
const next = await fs.readFile(path.join(target, targetManifest.executable.name));
const helper = await fs.readFile(helperPath);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
assert.equal(sha(old), sourceManifest.executable.sha256);
assert.equal(sha(next), targetManifest.executable.sha256);
const dir = path.join(root, '.qa', 'renamed-cleanup-' + Date.now());
const exe = path.join(dir, name), data = path.join(dir, 'CastoriceWish_Data');
const temp = dir + '-temp';
await fs.mkdir(data, { recursive: true });
await fs.mkdir(temp);
const state = emptyState();
const legacy = JSON.parse(await fs.readFile(path.join(root, 'tests/fixtures/storage-v1.json'), 'utf8'));
state.accounts = legacy.accounts.map(a => ({ ...a, records: a.records.map(r => {
  const { autoUp, ...record } = r;
  return { ...record, ...(r.rank === 5 ? { isUp: r.game === 'starrail' } : {}) };
}) }));
state.bannerLibrary = legacy.bannerLibrary;
state.calibrationBackup = legacy.calibrationBackup;
state.settings.appName = '改名更新跨版本清理验收';
state.settings.appearanceIntroSeen = true;
state.settings.bannerManifestUrl = 'http://127.0.0.1:1/manifest.json';
await fs.writeFile(path.join(data, 'state.json'), JSON.stringify(state));
await fs.writeFile(path.join(data, 'sentinel.bin'), 'synthetic renamed cleanup sentinel\0');
await fs.writeFile(exe, old);
const listener = createServer();
await new Promise(r => listener.listen(0, '127.0.0.1', r));
const port = listener.address().port;
await new Promise(r => listener.close(r));
const env = { ...process.env, TEMP: temp, TMP: temp, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` };
const delay = ms => new Promise(r => setTimeout(r, ms));
async function wait(fn, label, ms = 45000) {
  const until = Date.now() + ms; let error;
  do { try { const value = await fn(); if (value) return value; } catch (e) { error = e; } await delay(100); } while (Date.now() < until);
  throw Error(label + ': ' + (error?.stack || error || 'timeout'));
}
let socket, sequence = 0, pid, updater;
const pending = new Map();
function cdp(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(Error(method + ' timeout')); }, 15000);
    pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}
async function attach() {
  const pages = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json());
  const page = pages.find(p => p.type === 'page' && p.url.includes('tauri.localhost'));
  if (!page) return false;
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { socket.addEventListener('open', r, { once: true }); socket.addEventListener('error', j, { once: true }); });
  socket.addEventListener('message', e => {
    const message = JSON.parse(e.data), callback = pending.get(message.id);
    if (!callback) return;
    pending.delete(message.id); clearTimeout(callback.timer);
    message.error ? callback.reject(Error(JSON.stringify(message.error))) : callback.resolve(message.result);
  });
  return true;
}
async function files() { return (await fs.readdir(dir)).sort(); }
const expected = ['CastoriceWish_Data', name].sort();
const result = { dir, name, sourceVersion: sourceManifest.version, targetVersion: targetManifest.version,
  sourceSha256: sha(old), targetSha256: sha(next), helperSha256: sha(helper), expectedRetained: retained, passed: false };
try {
  result.before = await files();
  assert.deepEqual(result.before, expected);
  const child = spawn(exe, [], { cwd: dir, stdio: 'ignore', windowsHide: true, env });
  await wait(attach, 'old natural WebView');
  await wait(() => evaluate('Boolean(document.querySelector(".home-content"))'), 'old home');
  pid = Number(await fs.readFile(path.join(data, '.instance.pid'), 'utf8'));
  const creationTime = execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc().ToString()`], { encoding: 'utf8', windowsHide: true }).trim();
  const session = path.join(dir, `.${name}.update-session-${randomUUID()}`);
  await fs.mkdir(session);
  const staged = path.join(session, 'CastoriceWish-Portable.exe'), helperExe = path.join(session, 'CastoriceWish-Updater.exe');
  await fs.writeFile(staged, next); await fs.writeFile(helperExe, helper);
  const owner = { pid, creationTime };
  const job = { protocolVersion: 1, currentVersion: sourceManifest.version, targetVersion: targetManifest.version,
    originalExe: exe, stagedExe: staged, sha256: sha(next), process: owner, restart: true, ephemeral: true,
    authorization: { payload: { product: 'CastoriceWish', platform: 'windows-x86_64', channel: 'production',
      currentVersion: sourceManifest.version, targetVersion: targetManifest.version, currentSha256: sha(old), targetSha256: sha(next), targetSize: next.length } } };
  await fs.writeFile(path.join(session, 'session.json'), JSON.stringify({ schema: 1, target: exe, owner }));
  await fs.writeFile(path.join(session, 'job.json'), JSON.stringify(job));
  const before = JSON.parse(await fs.readFile(path.join(data, 'state.json'), 'utf8'));
  updater = spawn(helperExe, ['--job', path.join(session, 'job.json')], { cwd: session, stdio: 'ignore', windowsHide: true, env });
  await delay(500);
  assert.equal(sha(await fs.readFile(exe)), sha(old));
  await evaluate('window.desktop.close()'); socket.close();
  await wait(() => child.exitCode !== null, 'old normal close');
  assert.equal(child.exitCode, 0);
  await wait(async () => {
    const nextPid = Number(await fs.readFile(path.join(data, '.instance.pid'), 'utf8'));
    return nextPid !== pid && sha(await fs.readFile(exe)) === sha(next);
  }, 'original name replaced and restarted');
  pid = Number(await fs.readFile(path.join(data, '.instance.pid'), 'utf8'));
  await wait(attach, 'new natural WebView');
  await wait(() => evaluate(`document.querySelector('.version')?.innerText.includes('v${targetManifest.version}')`), 'installed UI version');
  await wait(() => updater.exitCode !== null, 'helper exit');
  assert.equal(updater.exitCode, 0);
  if (retained) {
    // The legacy cleaner exhausts its 30s retry window; the app also retries.
    await delay(32000);
    assert.ok((await files()).includes(path.basename(session)));
    result.retainedFiles = (await fs.readdir(session)).sort();
    assert.ok(result.retainedFiles.includes('transaction'));
  } else {
    await wait(async () => JSON.stringify(await files()) === JSON.stringify(expected), 'no added update files or directories');
    console.log('CLEANUP_READY ' + dir);
    const hold = Number(option('--hold-ms', '0'));
    assert.ok(Number.isFinite(hold) && hold >= 0 && hold <= 60000);
    if (hold) await delay(hold);
  }
  assert.equal(await fs.readFile(path.join(data, 'sentinel.bin'), 'utf8'), 'synthetic renamed cleanup sentinel\0');
  const after = JSON.parse(await fs.readFile(path.join(data, 'state.json'), 'utf8'));
  assert.deepEqual(after.accounts, before.accounts);
  assert.deepEqual(after.bannerLibrary.manual, before.bannerLibrary.manual);
  assert.deepEqual(after.calibrationBackup, before.calibrationBackup);
  await evaluate('window.desktop.close()'); socket.close();
  await wait(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'installed normal close');
  await wait(async () => (await fs.readdir(temp)).length === 0, 'TEMP empty after close');
  result.after = await files(); result.tempAfter = await fs.readdir(temp);
  result.passed = true;
} catch (error) { result.error = String(error.stack); process.exitCode = 1; }
finally {
  if (!result.passed && socket?.readyState === WebSocket.OPEN) {
    try { await evaluate('window.desktop.close()'); } catch { /* Preserve failed-run evidence. */ }
  }
  socket?.close();
  await fs.writeFile(path.join(root, '.qa', path.basename(dir) + '.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
}
