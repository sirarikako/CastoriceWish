/** Real EXE diagnostics. No navigation, renderer replacement, GPU flags or watchdog changes.
 * Run with: npx tsx tests/desktop-webview2-diagnostics.mts --mode compare
 *   --main-exe <existing 0.2.49> --experiment-exe <existing 0.2.57>
 *   [--snapshot <builtin-v1.json>] [--image-cache <synthetic test cache>]
 * --mode probe --diagnostic-exe <source test build> leaves one owned instance for
 * separately verified process fault injection and native recovery UI acceptance.
 * Raw reports, screenshots, profiles and process ownership stay under ignored .qa.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createPortServer } from 'node:net';
import { mkdir, readFile, writeFile, copyFile, cp } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { emptyState } from '../src/core/index.ts';
import { applyPublicUpdate } from '../src/core/bannerPublic.ts';
import { EMPTY_LIBRARY } from '../src/core/bannerLibrary.ts';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const option = (name: string) => process.argv[process.argv.indexOf(name) + 1];
const arg = (name: string, fallback = '') => process.argv.includes(name) ? option(name) : fallback;
const mode = arg('--mode', 'compare');
assert.ok(['compare', 'probe'].includes(mode));
const runRoot = path.join(root, '.qa', `webview2-${mode}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
await mkdir(runRoot, { recursive: true });
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
async function wait<T>(fn: () => Promise<T>, label: string, timeout = 30000): Promise<T> {
  const end = Date.now() + timeout; let last: unknown;
  while (Date.now() < end) { try { const value = await fn(); if (value) return value; } catch (error) { last = error; } await delay(100); }
  throw Error(`${label}: ${String(last || 'timeout')}`);
}
async function port() {
  const server = createPortServer(); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const value = (server.address() as { port: number }).port; await new Promise<void>(r => server.close(() => r())); return value;
}
class CDP {
  socket: WebSocket; next = 0;
  pending = new Map<number, { resolve: (v: any) => void, reject: (v: unknown) => void, timer: ReturnType<typeof setTimeout> }>();
  constructor(url: string) {
    this.socket = new WebSocket(url);
    this.socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data)), entry = this.pending.get(message.id);
      if (!entry) return; this.pending.delete(message.id); clearTimeout(entry.timer);
      if (message.error) entry.reject(Error(JSON.stringify(message.error))); else entry.resolve(message.result);
    });
    this.socket.addEventListener('close', () => { for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(Error('CDP closed')); } this.pending.clear(); });
  }
  async open() { await new Promise<void>((resolve, reject) => { this.socket.addEventListener('open', () => resolve(), { once: true }); this.socket.addEventListener('error', reject, { once: true }); }); }
  call(method: string, params = {}): Promise<any> {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(Error(`CDP timeout: ${method}`)); }, 15000);
      this.pending.set(id, { resolve, reject, timer }); this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression: string) {
    const result = await this.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails)); return result.result.value;
  }
}
const snapshot = JSON.parse(await readFile(path.resolve(root, arg('--snapshot', 'src/core/builtin-v1.json')), 'utf8'));
const server = createServer((request, response) => {
  const name = request.url?.split('/').at(-1);
  const body = name === 'manifest.json' ? JSON.stringify(snapshot.manifest) : name === 'genshin.json' ? snapshot.files.genshin : name === 'starrail.json' ? snapshot.files.starrail : undefined;
  response.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' }); response.end(body || '{}');
});
await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
const manifestUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/public/v1/manifest.json`;
const fixture = emptyState(); fixture.settings.appearanceIntroSeen = true;
fixture.settings.bannerManifestUrl = manifestUrl;
for (const game of ['genshin', 'starrail'] as const) {
  fixture.bannerLibrary = applyPublicUpdate(fixture.bannerLibrary ?? EMPTY_LIBRARY, { game, sha256: snapshot.manifest.games[game].sha256, data: JSON.parse(snapshot.files[game]) }, snapshot.manifest, manifestUrl, snapshot.fetchedAt);
}
fixture.accounts = JSON.parse(await readFile(path.join(root, 'tests/fixtures/storage-v1.json'), 'utf8')).accounts;
const seed = JSON.stringify(fixture);
const report: any = { startedAt: new Date().toISOString(), mode, runRoot, fixtureSha256: sha(seed), manifestGeneratedAt: snapshot.manifest.generatedAt,
  instrumentation: 'Owned process launch with loopback CDP port; no Page.navigate, init scripts, GPU/animation/image changes; process-cold, OS cache not cleared', rounds: [], passed: false };
const saveReport = () => writeFile(path.join(runRoot, 'report.json'), JSON.stringify(report, null, 2));
async function prepare(label: string, source: string, debug: boolean) {
  assert.ok(source, 'An explicit existing executable is required');
  const directory = path.join(runRoot, label); const data = path.join(directory, 'CastoriceWish_Data');
  await mkdir(data, { recursive: true }); const exe = path.join(directory, 'CastoriceWish.exe'); await copyFile(path.resolve(source), exe);
  await writeFile(path.join(data, 'state.json'), seed); await writeFile(path.join(data, 'state.backup.json'), seed);
  if (arg('--image-cache')) await cp(path.resolve(arg('--image-cache')), path.join(data, 'image-cache'), { recursive: true, errorOnExist: true });
  return { label, directory, data, exe, debug, exeSha256: sha(await readFile(exe)) };
}
async function events(data: string) {
  return (await readFile(path.join(data, 'diagnostic.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
}
async function launch(instance: Awaited<ReturnType<typeof prepare>>) {
  const debugPort = await port(), started = performance.now();
  const env = { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debugPort}`, ...(instance.debug ? { CASTORICE_QA_DATA: instance.data } : {}) };
  const child = spawn(instance.exe, [], { cwd: instance.directory, windowsHide: true, env, stdio: 'ignore' });
  const errors: string[] = []; child.on('error', error => errors.push(String(error)));
  const targets: any[] = await wait(async () => { assert.equal(child.exitCode, null, `App exited: ${child.exitCode}`); const value = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then(r => r.json()); return value.some((t: any) => t.type === 'page') && value; }, 'CDP target');
  const page = targets.find(t => t.type === 'page'); const cdp = new CDP(page.webSocketDebuggerUrl); await cdp.open();
  await wait(() => cdp.eval(`Boolean(window.desktop && document.querySelector('.home-content, .summary-grid') && !document.querySelector('.loading-screen'))`), 'Natural initial page');
  const readyMs = Math.round(performance.now() - started);
  const owner = Number((await readFile(path.join(instance.data, '.instance.pid'), 'utf8')).trim()); assert.equal(owner, child.pid, 'Archive must belong to spawned test process');
  const version = await cdp.call('Browser.getVersion');
  const viewport = await cdp.eval(`({width:innerWidth,height:innerHeight,dpi:devicePixelRatio,href:location.href})`);
  await wait(() => cdp.eval(`Array.from(document.images).every(i=>i.complete && i.naturalWidth>0)`), 'Images complete', 45000);
  const images = await cdp.eval(`Array.from(document.images).map(i=>({width:i.naturalWidth,height:i.naturalHeight}))`);
  return { child, cdp, started, readyMs, version, viewport, images, errors, instance };
}
async function close(session: Awaited<ReturnType<typeof launch>>) {
  await session.cdp.eval(`document.querySelector('button[aria-label="关闭"]').click(); true`).catch(() => {});
  await wait(async () => session.child.exitCode !== null, 'Normal native exit', 20000); session.cdp.socket.close();
  assert.equal(session.child.exitCode, 0);
  const state = JSON.parse(await readFile(path.join(session.instance.data, 'state.json'), 'utf8'));
  assert.equal(state.version, 1);
  const records = (accounts: any[]) => accounts.map(a => ({ game: a.game, uid: a.uid, records: a.records.map(({ autoUp, ...r }: any) => r) }));
  assert.deepEqual(records(state.accounts), records(fixture.accounts));
  JSON.parse(await readFile(path.join(session.instance.data, 'state.backup.json'), 'utf8'));
  const rows = (await events(session.instance.data)).filter(row => row.pid === session.child.pid);
  assert.ok(rows.some(row => row.event === 'close.frontend.done'), 'Frontend save ACK');
  assert.ok(rows.some(row => row.event === 'close.prepared'), 'Native close prepared');
  return { exitCode: session.child.exitCode, events: rows, stateSha256: sha(await readFile(path.join(session.instance.data, 'state.json'))) };
}
try {
  if (mode === 'probe') {
    const instance = await prepare('diagnostic-probe', arg('--diagnostic-exe'), true);
    const session = await launch(instance);
    await delay(35000); // Cross the existing 30-second health grace without changing it.
    // First prove the same patched EXE can save and close, then reopen for injection.
    report.normal = { readyMs: session.readyMs, version: session.version, viewport: session.viewport, ...await close(session) };
    const probe = await launch(instance);
    await delay(35000);
    report.probe = { pid: probe.child.pid, exe: instance.exe, data: instance.data, exeSha256: instance.exeSha256, readyMs: probe.readyMs, version: probe.version, viewport: probe.viewport };
    await saveReport(); console.log(JSON.stringify({ runRoot, probe: report.probe }));
    probe.cdp.socket.close();
    await wait(async () => probe.child.exitCode !== null, 'Separate native recovery acceptance', 600000);
    report.probe.exitCode = probe.child.exitCode; report.probe.events = await events(instance.data);
    report.probe.savedStateSha256 = sha(await readFile(path.join(instance.data, 'state.json')));
    report.passed = probe.child.exitCode === 0;
  } else {
    const rounds = Number(arg('--rounds', '10'));
    for (let round = 1; round <= rounds; round++) for (const [label, source] of [['main', arg('--main-exe')], ['experiment', arg('--experiment-exe')]]) {
      const instance = await prepare(`${label}-${round}`, source, false);
      const item: any = { label, round, exeSha256: instance.exeSha256, source, starts: [] }; report.rounds.push(item); await saveReport();
      for (let restart = 0; restart < 2; restart++) {
        const session = await launch(instance);
        const start: any = { pid: session.child.pid, restart: Boolean(restart), readyMs: session.readyMs, version: session.version, viewport: session.viewport, images: session.images }; item.starts.push(start);
        if (!restart) {
          await delay(17000); // At least three normal 5-second heartbeat challenges.
          start.initialPage = await session.cdp.eval(`document.querySelector('.home-content') ? 'home' : 'records'`);
          await session.cdp.eval(`document.querySelectorAll('.game-nav')[1].click(); true`);
          await wait(() => session.cdp.eval(`Boolean(document.querySelector('.summary-grid'))`), 'Records page');
          await session.cdp.eval(`(document.querySelector('button[aria-label="首页"]') || document.querySelector('.game-nav')).click(); true`);
          await wait(() => session.cdp.eval(`Boolean(document.querySelector('.home-content, .summary-grid'))`), 'Return initial page');
          await session.cdp.eval(`document.querySelector('button[aria-label="最大化"]').click(); true`);
          await wait(() => session.cdp.eval(`innerWidth > ${session.viewport.width}`), 'Native maximize');
          start.maximized = await session.cdp.eval(`({width:innerWidth,height:innerHeight})`);
          await session.cdp.eval(`document.querySelector('button[aria-label="最大化"]').click(); true`);
          await wait(() => session.cdp.eval(`Math.abs(innerWidth - ${session.viewport.width}) < 3`), 'Native restore');
          const shot = await session.cdp.call('Page.captureScreenshot'); await writeFile(path.join(instance.directory, 'home.png'), Buffer.from(shot.data, 'base64'));
        }
        Object.assign(start, await close(session));
        start.failures = start.events.filter((e: any) => ['webview.process_failed', 'frontend.failed', 'react.error', 'frontend.error', 'frontend.rejection', 'close.watchdog'].includes(e.event));
        assert.deepEqual(start.failures, [], 'Unexpected diagnostic events'); await saveReport();
      }
      item.passed = true; console.log(`${label} round ${round}: ${item.starts.map((s: any) => s.readyMs).join('/')} ms`);
    }
    report.passed = true;
  }
} catch (error) { report.error = String(error); throw error; }
finally { report.finishedAt = new Date().toISOString(); await saveReport(); server.closeAllConnections(); server.close(); console.log(`Evidence: ${runRoot}`); }
