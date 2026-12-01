/** Real helper replacement/restart and source Debug UI health acknowledgement. All data is synthetic. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { emptyState } from '../src/core/index.ts';
import { applyPublicUpdate } from '../src/core/bannerPublic.ts';
import { EMPTY_LIBRARY } from '../src/core/bannerLibrary.ts';

const root = path.resolve(import.meta.dirname, '..');
const repeat = process.argv.includes('--repeat');
const base = path.join(root, '.qa', (repeat ? 'update-repeat-' : 'update-cleanup-') + Date.now());
const version = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')).version;
const oldDir = path.resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) || path.join(root, 'release/0.3.8'));
const oldVersion = JSON.parse(await fs.readFile(path.join(oldDir, 'release-manifest.json'), 'utf8')).version;
const old = await fs.readFile(path.join(oldDir, 'CastoriceWish-Portable.exe'));
const next = await fs.readFile(path.join(root, 'src-tauri/target/debug/CastoriceWish.exe'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const dir = path.join(base, 'portable'), data = path.join(dir, 'CastoriceWish_Data');
const exe = path.join(dir, 'CastoriceWish-Portable.exe');
const cache = path.join(dir, '.update-cache', version), staged = path.join(cache, 'CastoriceWish-Portable.exe');
const temp = path.join(base, 'temp'), helperDir = path.join(temp, 'cw-update-' + crypto.randomUUID());
const transaction = path.join(dir, '.CastoriceWish-Portable.exe.update');
const lock = transaction + '.lock';
const history = transaction + '.history-' + crypto.randomUUID();
const interrupted = transaction + '.history-' + crypto.randomUUID();
const manual = path.join(dir, '手动保存的旧安装包.exe');
await fs.mkdir(data, { recursive: true });
await fs.mkdir(cache, { recursive: true });
await fs.mkdir(helperDir, { recursive: true });
await fs.writeFile(exe, old); await fs.writeFile(staged, next); await fs.writeFile(manual, old);
await fs.writeFile(path.join(cache, 'update.json'), JSON.stringify({ version }));
const state = emptyState(); state.settings.appName = '更新残留清理合成档案';
state.settings.appearanceIntroSeen = true; state.settings.bannerManifestUrl = 'http://127.0.0.1:1/manifest.json';
const legacy = JSON.parse(await fs.readFile(path.join(root, 'tests/fixtures/storage-v1.json'), 'utf8'));
state.accounts = legacy.accounts.map(a => ({ ...a, records: a.records.map(r => {
  const { autoUp, ...record } = r;
  return { ...record, ...(r.rank === 5 ? { isUp: r.game === 'starrail' } : {}) };
}) }));
state.bannerLibrary = { ...EMPTY_LIBRARY, manual: legacy.bannerLibrary.manual }; state.calibrationBackup = legacy.calibrationBackup;
const snapshot = JSON.parse(await fs.readFile(path.join(root, 'src/core/builtin-v1.json'), 'utf8'));
for (const game of ['genshin', 'starrail']) state.bannerLibrary = applyPublicUpdate(state.bannerLibrary,
  { game, sha256: snapshot.manifest.games[game].sha256, data: JSON.parse(snapshot.files[game]) },
  snapshot.manifest, snapshot.manifestUrl, snapshot.fetchedAt);
await fs.writeFile(path.join(data, 'state.json'), JSON.stringify(state));
await fs.writeFile(path.join(data, 'sentinel.bin'), 'cleanup synthetic sentinel\0');
const job = {
  protocolVersion: 1, currentVersion: oldVersion, targetVersion: version, originalExe: exe,
  stagedExe: staged, sha256: hash(next), process: { pid: 4294967294, creationTime: '1' }, restart: !repeat,
  authorization: { keyId: '', signature: '', payload: {
    product: 'CastoriceWish', platform: 'windows-x86_64', channel: 'production',
    currentVersion: oldVersion, targetVersion: version, currentSha256: hash(old), targetSha256: hash(next), targetSize: next.length,
  } },
};
const helper = path.join(helperDir, 'CastoriceWish-Updater.exe');
await fs.copyFile(path.join(root, '.qa/embedded-updater-test-target/x86_64-pc-windows-msvc/debug/CastoriceWish-Updater.exe'), helper);
await fs.writeFile(path.join(helperDir, 'job.json'), JSON.stringify(job));
const portServer = createServer(); await new Promise(r => portServer.listen(0, '127.0.0.1', r));
const port = portServer.address().port; await new Promise(r => portServer.close(r));
const env = { ...process.env, TEMP: temp, TMP: temp, CASTORICE_QA_DATA: data, CW_P4_TEST_SERVER: 'http://127.0.0.1:1', WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` };
const startHelper = () => spawn(helper, ['--job', path.join(helperDir, 'job.json')], { cwd: base, stdio: 'ignore', windowsHide: true, env });
let child = startHelper();
const delay = ms => new Promise(r => setTimeout(r, ms));
const exists = file => fs.access(file).then(() => true, () => false);
async function wait(fn, label, timeout = 45000) {
  const end = Date.now() + timeout; let error;
  do { try { const value = await fn(); if (value) return value; } catch (e) { error = e; } await delay(100); } while (Date.now() < end);
  throw Error(label + ': ' + (error || 'timeout'));
}
let socket, sequence = 0; const callbacks = new Map();
function cdp(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++sequence, timer = setTimeout(() => { callbacks.delete(id); reject(Error(method + ' timeout')); }, 10000);
    callbacks.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}
const result = { base, repeat, oldVersion, version, oldSha256: hash(old), newSha256: hash(next), helperSha256: hash(await fs.readFile(helper)), checks: [], passed: false };
let pid;
try {
  // Wait for the actual helper exit before reading its atomically replaced journal.
  await wait(() => child.exitCode !== null, 'helper exit');
  assert.equal(child.exitCode, 0);
  assert.equal(JSON.parse(await fs.readFile(path.join(transaction, 'journal.json'), 'utf8')).phase, 'complete');
  let repeatedHistory;
  if (repeat) {
    const firstJournal = await fs.readFile(path.join(transaction, 'journal.json'));
    assert.equal(hash(await fs.readFile(exe)), hash(next));
    await fs.writeFile(exe, old);
    job.restart = true;
    await fs.writeFile(path.join(helperDir, 'job.json'), JSON.stringify(job));
    child = startHelper();
    await wait(() => child.exitCode !== null, 'repeat helper exit');
    assert.equal(child.exitCode, 0);
    assert.equal(hash(await fs.readFile(exe)), hash(next));
    assert.equal(hash(await fs.readFile(staged)), hash(next), 'same cached download reused');
    assert.equal(JSON.parse(await fs.readFile(path.join(transaction, 'journal.json'), 'utf8')).phase, 'complete');
    const archives = (await fs.readdir(dir)).filter(name => name.startsWith('.CastoriceWish-Portable.exe.update.history-'));
    assert.equal(archives.length, 1);
    repeatedHistory = path.join(dir, archives[0]);
    assert.deepEqual(await fs.readFile(path.join(repeatedHistory, 'journal.json')), firstJournal);
    for (const folder of [transaction, repeatedHistory]) {
      assert.equal(hash(await fs.readFile(path.join(folder, 'old.exe'))), hash(old));
      assert.equal(hash(await fs.readFile(path.join(folder, 'displaced.exe'))), hash(old));
    }
    result.checks.push({ name: 'completed update, manual downgrade, same download and second real helper update; historical backups retained', passed: true });
  }
  // Emulate a persistent lock left by the previously shipped helper.
  await fs.writeFile(lock, 'legacy lock');
  await fs.mkdir(history); await fs.mkdir(interrupted);
  const journal = await fs.readFile(path.join(transaction, 'journal.json'));
  for (const folder of [history, interrupted]) {
    await fs.writeFile(path.join(folder, 'journal.json'), folder === history ? journal : JSON.stringify({ ...JSON.parse(journal), phase: 'prepared' }));
    await fs.writeFile(path.join(folder, 'old.exe'), old);
  }
  const page = await wait(async () => (await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json())).find(p => p.type === 'page' && p.url.includes('tauri.localhost')), 'new natural WebView');
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { socket.addEventListener('open', r, { once: true }); socket.addEventListener('error', j, { once: true }); });
  socket.addEventListener('message', e => {
    const message = JSON.parse(e.data), pending = callbacks.get(message.id);
    if (pending) { clearTimeout(pending.timer); callbacks.delete(message.id); message.error ? pending.reject(Error(JSON.stringify(message.error))) : pending.resolve(message.result); }
  });
  await wait(() => evaluate('Boolean(window.desktop && document.querySelector(".home-content"))'), 'home');
  pid = Number(await fs.readFile(path.join(data, '.instance.pid'), 'utf8'));
  assert.ok((await evaluate('document.querySelector(".sidebar-bottom .version").textContent')).endsWith('v' + version));
  assert.ok(await exists(path.join(transaction, 'old.exe')), 'backup retained before three fresh health responses');
  result.checks.push({ name: 'real helper replaces and restarts the source EXE; ready UI still retains backup', passed: true });
  await wait(async () => !(await exists(transaction)) && !(await exists(history)) && !(await exists(helperDir)) && !(await exists(cache)) && !(await exists(lock)) && (!repeatedHistory || !(await exists(repeatedHistory))), 'successful updates, cache, helper and legacy lock cleaned');
  assert.equal(hash(await fs.readFile(exe)), hash(next));
  assert.equal(hash(await fs.readFile(path.join(interrupted, 'old.exe'))), hash(old));
  assert.equal(JSON.parse(await fs.readFile(path.join(interrupted, 'journal.json'))).phase, 'prepared');
  assert.equal(hash(await fs.readFile(manual)), hash(old));
  assert.equal(await fs.readFile(path.join(data, 'sentinel.bin'), 'utf8'), 'cleanup synthetic sentinel\0');
  const saved = JSON.parse(await fs.readFile(path.join(data, 'state.json'), 'utf8'));
  assert.deepEqual(saved.accounts.map(a => a.records.map(r => ({ id: r.id, time: r.time, isUp: r.isUp }))), state.accounts.map(a => a.records.map(r => ({ id: r.id, time: r.time, isUp: r.isUp }))));
  assert.deepEqual(saved.bannerLibrary.manual, legacy.bannerLibrary.manual);
  assert.deepEqual(saved.calibrationBackup, legacy.calibrationBackup);
  result.checks.push({ name: 'health probes clean successful current/history/download/helper/lock; interrupted recovery, manual installer and synthetic archive survive', passed: true });
  await evaluate('window.desktop.close()'); socket.close();
  await wait(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'normal new close');
  result.checks.push({ name: 'updated source EXE closes normally', passed: true }); result.passed = true;
} catch (error) {
  result.error = String(error.stack || error); process.exitCode = 1; console.error(error);
  try { await evaluate('window.desktop.close()'); } catch {}
} finally {
  socket?.close(); await fs.writeFile(path.join(base, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(path.join(base, 'result.json'));
}
