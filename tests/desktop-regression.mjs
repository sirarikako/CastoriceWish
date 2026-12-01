/** Existing release EXE only. Native dialogs/keys require an operator (or the
 * documented Computer Use bridge); no replacement of window.desktop functions. */
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile, copyFile, readdir, appendFile, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makePlan, sha256, bounded, classifyEvents, originalRecords, closeOverlap } from './desktop-regression-core.mjs';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
const arg = (key, fallback) => { const i = args.indexOf(key); if (i < 0) return fallback; assert.ok(args[i + 1] && !args[i + 1].startsWith('--'), `${key} 缺少值`); return args[i + 1]; };
if (args.includes('--help')) {
  console.log('node tests/desktop-regression.mjs --mode light|special --exe <EXE> --provenance <release-manifest.json> --target-branch <branch> [--repeats 20 --mixed 100 --seed 20261023] [--replay <plan.json>] [--bridge] [--native-timeout 90] [--observe-only (不计桌面通过)]'); process.exit(0);
}
const mode = arg('--mode', 'light');
const observationOnly = args.includes('--observe-only');
const nativeTimeout = Number(arg('--native-timeout', 90));
assert.ok(Number.isSafeInteger(nativeTimeout) && nativeTimeout >= 10 && nativeTimeout <= 600, 'native-timeout 必须为10～600秒');
const plan = observationOnly ? ['renderer-observation'] : args.includes('--replay') ? JSON.parse(await readFile(path.resolve(arg('--replay')), 'utf8')).actions : makePlan(mode, Number(arg('--repeats', 20)), Number(arg('--mixed', 100)), Number(arg('--seed', 20261023)));
assert.ok(Array.isArray(plan) && plan.length > 0 && plan.every(a => (observationOnly ? ['renderer-observation'] : makePlan('light')).includes(a)), '重放计划含未知动作或仅渲染观测动作，不能冒充桌面计划');
const sourceExe = path.resolve(arg('--exe', ''));
assert.ok(args.includes('--exe') && args.includes('--provenance') && args.includes('--target-branch'), '必须显式固定 EXE、provenance 和 target-branch');
const provenance = JSON.parse(await readFile(path.resolve(arg('--provenance')), 'utf8'));
const exec = promisify(execFile);
const git = async (...a) => (await exec('git', a, { cwd: root, windowsHide: true, timeout: 10000 })).stdout.trim();
const runRoot = path.join(root, '.qa', `desktop-regression-${mode}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
await mkdir(runRoot, { recursive: true });
const report = { startedAt: new Date().toISOString(), mode, runRoot, targetBranch: arg('--target-branch'), sourceCommit: provenance.sourceCommit, sourceTreeSha256: provenance.sourceTreeSha256, sourceExe,
  harnessCommit: await git('rev-parse', 'HEAD'), harnessWorktree: await git('status', '--porcelain=v1'),
  instrumentation: '实际 EXE + 本机 CDP 输入/只读观测；不导航、不重载、不替换 desktop 函数；原生对话框和按键由人工或 Computer Use 操作。CDP 可能影响时序。',
  normal: { status: 'running' }, injection: { status: 'not-executed', reason: '本入口不注入 renderer/browser 故障；独立复用 desktop-p0 与诊断 probe' }, historical: { status: 'not-observed', anomalies: [] }, steps: [], sessions: [], collection: [] };
const save = () => writeFile(path.join(runRoot, 'report.json'), JSON.stringify(report, null, 2));
const operation = details => appendFile(path.join(runRoot, 'operations.jsonl'), JSON.stringify({ at: new Date().toISOString(), stepIndex: report.steps.at(-1)?.index, ...details }) + '\n');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let current, lastSuccess = null, pending = null, terminal;
const token = randomBytes(24).toString('hex');
let sequence = 0;
async function until(fn, label, timeout = 20000, signal) {
  const end = Date.now() + timeout; let error;
  do { signal?.throwIfAborted(); try { const value = await fn(); if (value) return value; } catch (e) { error = e; } await sleep(100); } while (Date.now() < end);
  throw Error(`${label}：${error || '超时'}`);
}
const helper = async (action, out = '', session = current) => {
  const command = ['-NoProfile', '-File', path.join(root, 'scripts/desktop-regression-evidence.ps1'), '-Action', action, '-ExpectedExe', session?.exe || sourceExe];
  if (session?.child.pid) command.push('-OwnerPid', String(session.child.pid));
  if (out) command.push('-OutputDirectory', out);
  const result = await exec('pwsh.exe', command, { windowsHide: true, timeout: action === 'Dump' ? 20000 : 12000, maxBuffer: 1024 * 1024 });
  return JSON.parse(result.stdout.replace(/^\uFEFF/, ''));
};
class CDP {
  next = 0; pending = new Map();
  async open(url) {
    this.ws = new WebSocket(url);
    this.ws.addEventListener('message', event => { const message = JSON.parse(String(event.data)), entry = this.pending.get(message.id); if (!entry) return; this.pending.delete(message.id); clearTimeout(entry.timer); message.error ? entry.reject(Error(JSON.stringify(message.error))) : entry.resolve(message.result); });
    this.ws.addEventListener('close', () => { for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(Error('CDP 已断开')); } this.pending.clear(); });
    await bounded(() => new Promise((r, j) => { this.ws.addEventListener('open', r, { once: true }); this.ws.addEventListener('error', j, { once: true }); }), 10000, 'CDP 连接');
  }
  call(method, params = {}) { return new Promise((resolve, reject) => { const id = ++this.next; const timer = setTimeout(() => { this.pending.delete(id); reject(Error(`CDP 超时：${method}`)); }, 8000); this.pending.set(id, { resolve, reject, timer }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(expression) { const result = await this.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: false }); if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails)); return result.result.value; }
}
async function events(session = current) {
  const rows = [];
  for (const file of ['diagnostic.previous.jsonl', 'diagnostic.jsonl']) {
    try { for (const line of (await readFile(path.join(session.data, file), 'utf8')).split('\n').filter(Boolean)) { try { const row = JSON.parse(line); if (row.pid === session.child.pid) rows.push(row); } catch { /* final partial writer line is retried */ } } } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  return rows;
}
async function native(instruction) {
  const id = ++sequence, start = Date.now();
  await operation({ type: 'native.request', id, instruction });
  console.log(`\n原生操作 ${id}：${instruction}\n请核对真实画面与后续交互。Enter=已完成，u=未执行，f=异常；并发动作可填 miss=未命中在途窗口。`);
  let result;
  if (args.includes('--bridge')) {
    result = await bounded(() => new Promise(resolve => { pending = { id, instruction, pid: current.child.pid, exe: current.exe, data: current.data, resolve }; }), nativeTimeout * 1000, '原生操作');
  } else {
    terminal ??= createInterface({ input: process.stdin, output: process.stdout });
    console.log('在终端确认后，请在 3 秒内点回本次测试窗口，以采集其真实画面。');
    const answer = (await bounded(() => terminal.question('> '), nativeTimeout * 1000, '人工确认')).trim();
    assert.ok(['', 'u', 'f', 'miss'].includes(answer), '只接受 Enter/u/f/miss，未识别输入不计通过');
    result = { status: answer === 'u' ? 'not-executed' : answer === 'f' ? 'failed' : 'passed', observation: answer === 'miss' ? '操作者确认未命中在途窗口；不能计作并发覆盖' : '操作者确认真实桌面画面和操作结果' };
    if (result.status === 'passed') await sleep(3000);
  }
  pending = null;
  report.steps.at(-1).native ??= [];
  report.steps.at(-1).native.push({ id, instruction, elapsedMs: Date.now() - start, ...result });
  await operation({ type: 'native.result', id, ...result });
  if (result.status === 'failed') report.historical.anomalies.push({ at: new Date().toISOString(), event: 'operator.abnormal-observation', id, instruction, observation: result.observation });
  if (result.status !== 'passed') throw Error(`原生项目 ${result.status}：${result.observation || instruction}`);
}

const snapshot = JSON.parse(await readFile(path.resolve(arg('--snapshot', 'src/core/builtin-v1.json')), 'utf8'));
for (const [game, item] of Object.entries(snapshot.manifest.games)) assert.equal(sha256(Buffer.from(snapshot.files[game])), item.sha256, `模拟数据摘要 ${game}`);
let networkStall = false;
const server = createServer(async (req, res) => {
  try {
    if (req.url?.startsWith('/control/')) {
      if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(403); res.end(); return; }
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET') { const { resolve, ...view } = pending || {}; res.end(JSON.stringify({ pending: pending ? view : null, runRoot, lastSuccess, active: report.steps.at(-1), finished: Boolean(report.finishedAt) })); return; }
      let body = ''; for await (const part of req) { body += part; if (body.length > 16384) throw Error('请求过大'); }
      const result = JSON.parse(body); assert.equal(result.id, pending?.id); assert.ok(['passed', 'failed', 'not-executed'].includes(result.status)); assert.ok(result.observation?.length);
      pending.resolve(result); res.end('{}'); return;
    }
    if (networkStall) return;
    const name = req.url?.split('/').at(-1);
    const body = name === 'manifest.json' ? JSON.stringify(snapshot.manifest) : snapshot.files[name?.replace('.json', '')];
    res.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' }); res.end(body || '{}');
  } catch (e) { res.writeHead(400); res.end(JSON.stringify({ error: String(e) })); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
await writeFile(path.join(runRoot, 'control.json'), JSON.stringify({ url: `${base}/control/`, token }));
await writeFile(path.join(runRoot, 'plan.json'), JSON.stringify({ mode, seed: Number(arg('--seed', 20261023)), actions: plan }, null, 2));
console.log(`现场目录：${runRoot}`);

const fixture = JSON.parse(await readFile(path.join(root, 'tests/fixtures/storage-v1.json'), 'utf8'));
Object.assign(fixture.settings, { appName: 'CastoriceWish 桌面回归', background: '', appearanceIntroSeen: true, avatarOverrides: {}, gamePaths: { genshin: '', starrail: '' }, logPaths: { genshin: '', starrail: '' }, bannerManifestUrl: `${base}/public/v1/manifest.json` });
for (const game of ['genshin', 'starrail']) {
  const account = fixture.accounts.find(a => a.game === game), record = account.records[0];
  for (const [type, itemId, name] of game === 'starrail' ? [['12','23001','夜色流光溢彩'],['1','1003','姬子']] : [['200','10000003','琴'],['302','11501','风鹰剑']]) account.records.push({ ...record, id: String(BigInt(record.id) - BigInt(account.records.length + 100)), gachaType: type, itemId, name, itemType: type === '12' ? '光锥' : type === '302' ? '武器' : '角色', autoUp: undefined });
}
const expectedAccounts = originalRecords(fixture);
const images = path.join(runRoot, 'images'); await mkdir(images);
const normalImage = path.join(images, 'normal.jpg'), largeImage = path.join(images, 'large.png'), invalidImage = path.join(images, 'unreadable.png');

async function prepare(label, intro = false) {
  const directory = path.join(runRoot, `${String(report.sessions.length + 1).padStart(3, '0')}-${label}`), data = path.join(directory, 'CastoriceWish_Data'), exe = path.join(directory, 'CastoriceWish.exe');
  await mkdir(data, { recursive: true }); await copyFile(sourceExe, exe); assert.equal(sha256(await readFile(exe)), report.exeSha256);
  const state = structuredClone(fixture); state.settings.appearanceIntroSeen = !intro;
  const bytes = JSON.stringify(state); await writeFile(path.join(data, 'state.json'), bytes); await writeFile(path.join(data, 'state.backup.json'), bytes);
  await writeFile(path.join(data, 'window-state.json'), JSON.stringify({ width: 1180, height: 780, maximized: false }));
  return { directory, data, exe, expectedBackground: '' };
}
async function launch(instance) {
  const probe = createServer(); await new Promise(r => probe.listen(0, '127.0.0.1', r)); const port = probe.address().port; await new Promise(r => probe.close(r));
  const env = { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1` }; delete env.CASTORICE_QA_DATA; delete env.WEBVIEW2_USER_DATA_FOLDER;
  const cacheInitiallyEmpty = (await readdir(path.join(instance.data, 'image-cache')).catch(() => [])).length === 0;
  const child = spawn(instance.exe, [], { cwd: instance.directory, windowsHide: true, stdio: 'ignore', env });
  await operation({ type: 'process.launch', pid: child.pid, exe: instance.exe });
  const row = { pid: child.pid, exe: instance.exe, data: instance.data, startedAt: new Date().toISOString(), error: null, cacheInitiallyEmpty }; report.sessions.push(row);
  child.on('error', error => { row.error = String(error); }); child.on('exit', (code, signal) => { row.exitCode = code; row.signal = signal; row.exitedAt = new Date().toISOString(); });
  current = { ...instance, child, row, cdp: new CDP(), lastVisual: null }; await save();
  const page = await until(async () => { assert.equal(child.exitCode, null); return (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) }).then(r => r.json())).find(t => t.type === 'page'); }, '自然启动 CDP');
  await current.cdp.open(page.webSocketDebuggerUrl);
  await until(() => current.cdp.eval(`Boolean(window.desktop && document.querySelector('.home-content, .summary-grid') && !document.querySelector('.loading-screen'))`), '实际首页自然就绪');
  assert.equal(Number(await readFile(path.join(instance.data, '.instance.pid'), 'utf8')), child.pid, '隔离档案必须归本次主进程所有');
  row.runtime = await current.cdp.call('Browser.getVersion');
  row.uiVersion = await current.cdp.eval(`document.querySelector('.version span:last-child').textContent`); assert.equal(row.uiVersion, `v${provenance.version}`);
  await until(async () => (await events()).some(r => r.event === 'webview.observer' && r.metrics.success), 'WebView2 observer');
}
const evaluate = expression => current.cdp.eval(expression);
async function click(selector, text = '') {
  const point = await evaluate(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(selector)})].find(e=>!e.disabled && e.textContent.includes(${JSON.stringify(text)}));if(!e)throw Error('找不到按钮');e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
  await operation({ type: 'pointer.click', selector, text, point });
  await current.cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
  await current.cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
}
async function appearance() { if (!await evaluate(`Boolean(document.querySelector('.appearance-panel'))`)) await click('[aria-label="打开外观工作台"]'); }
async function dismissAppearance() { if (await evaluate(`Boolean(document.querySelector('.appearance-panel'))`)) await click('[aria-label="关闭外观工作台"]'); }
async function state() { return JSON.parse(await readFile(path.join(current.data, 'state.json'), 'utf8')); }
async function imageDialog(file, followup, { interleave, alreadyOpenedAt } = {}) {
  if (!alreadyOpenedAt) await appearance(); const requestedAt = alreadyOpenedAt || Date.now();
  if (!alreadyOpenedAt) await click('.appearance-image button', '更换图片');
  await until(async () => (await events()).some(e => e.event === 'dialog.open' && Date.parse(e.at) >= requestedAt), '真实系统选图对话框');
  const abort = new AbortController(); let interleaved, interleaveError;
  const watcher = interleave ? until(async () => (await events()).find(e => e.event === 'dialog.selected' && Date.parse(e.at) >= requestedAt), '交错选择结果', nativeTimeout * 1000, abort.signal).then(async selected => {
    abort.signal.throwIfAborted();
    const nextOpenedAt = Date.now();
    if (interleave === 'page') { await dismissAppearance(); await click('.game-nav', '原神'); }
    else await click('.appearance-image button', '更换图片');
    interleaved = { kind: interleave, selectedAt: selected.at, nextOpenedAt, actionCompletedAt: new Date().toISOString(), delayMs: Date.now() - Date.parse(selected.at) };
    report.steps.at(-1).interleaves ??= []; report.steps.at(-1).interleaves.push(interleaved); await operation({ type: 'image.interleave', ...interleaved });
  }).catch(error => { interleaveError = error; }) : null;
  try {
    await native(file ? `在“选择背景或头像”系统对话框选择 ${file} 并打开；${followup || '确认图片显示后继续'}` : '在“选择背景或头像”系统对话框点击取消；确认回到外观工作台');
    if (watcher) { await watcher; if (interleaveError) throw interleaveError; }
  } finally { abort.abort(); if (watcher) await watcher; }
  await until(async () => (await events()).some(e => e.event === (file ? 'dialog.selected' : 'dialog.cancel') && Date.parse(e.at) >= requestedAt), '系统对话框实际选择／取消结果');
  if (file && file !== invalidImage) {
    const bytes = await readFile(file); const prefix = file.endsWith('.jpg') ? 'data:image/jpeg;base64,' : 'data:image/png;base64,';
    current.expectedBackground = prefix + bytes.toString('base64');
    if (!followup) {
      await until(async () => (await state()).settings.background === current.expectedBackground, '选图保存', 25000);
      await until(() => evaluate(`(()=>{const i=document.querySelector('.appearance-image img');return Boolean(i?.complete && i.naturalWidth>0)})()`), '背景实际解码显示', 25000);
    }
  }
  return interleaved;
}
async function assertArchive() {
  const saved = await state(); JSON.parse(await readFile(path.join(current.data, 'state.backup.json'), 'utf8'));
  assert.deepEqual(originalRecords(saved), expectedAccounts); assert.equal(saved.version, 1);
  if (current.allowedBackgrounds) {
    assert.ok(current.allowedBackgrounds.includes(saved.settings.background), '关闭期间只能保留之前已提交背景或本次完整提交背景');
    current.expectedBackground = saved.settings.background; delete current.allowedBackgrounds;
  } else assert.equal(saved.settings.background, current.expectedBackground);
  assert.equal(saved.settings.bannerManifestUrl, fixture.settings.bannerManifestUrl);
  return { stateSha256: sha256(await readFile(path.join(current.data, 'state.json'))), backgroundBytes: saved.settings.background.length, introSeen: saved.settings.appearanceIntroSeen };
}
async function closed() {
  await until(async () => current.child.exitCode !== null, '正常退出', 25000); assert.equal(current.child.exitCode, 0);
  current.cdp.ws?.close(); const rows = await events();
  assert.ok(rows.some(r => r.event === 'close.prepared'), '原生关闭完成'); assert.ok(rows.some(r => r.event === 'close.frontend.done'), '前端保存完成');
  const anomalies = classifyEvents(rows).filter(r => !r.expectedShutdown);
  if (anomalies.length) { report.historical.anomalies.push(...anomalies); throw Error('检测到异常诊断；即使自动恢复也计异常'); }
  current.row.archive = await assertArchive(); current.row.diagnostics = classifyEvents(rows); await save();
}
async function closeButton() { await click('[aria-label="关闭"]'); await closed(); }
async function restart() { const instance = current; await launch(instance); await assertArchive(); }
async function pages(rendererOnly = false) {
  await dismissAppearance();
  if (await evaluate(`Boolean(document.querySelector('[aria-label="首页"]'))`)) { await click('[aria-label="首页"]'); await until(() => evaluate(`Boolean(document.querySelector('.home-content'))`), '首页'); }
  for (const game of ['原神', '崩坏：星穹铁道']) {
    await click('.game-nav', game); await until(() => evaluate(`Boolean(document.querySelector('.summary-grid'))`), game);
    for (const category of game === '原神' ? ['武器', '常驻'] : ['光锥', '常驻']) {
      await click('.banner-tabs button', category); await until(() => evaluate(`document.querySelector('.banner-tabs .active')?.textContent.includes(${JSON.stringify(category)})`), category);
      await visual(`page-${game}-${category}`, rendererOnly);
    }
  }
}
async function visual(label, rendererOnly = false) {
  const out = path.join(current.directory, 'evidence', `${String(report.steps.length).padStart(3, '0')}-${label.replace(/[^\w\u4e00-\u9fff-]/g, '_')}`); await mkdir(out, { recursive: true });
  const shot = await current.cdp.call('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'webview.png'), Buffer.from(shot.data, 'base64'));
  const frame = await evaluate(`({text:document.body.innerText.slice(0,600),viewKey:document.querySelector('.home-content')?'home':(document.querySelector('.game-nav.active')?.textContent||'')+'|'+(document.querySelector('.banner-tabs .active')?.textContent||''),width:innerWidth,height:innerHeight,hasShell:!!document.querySelector('.app-shell'),loading:!!document.querySelector('.loading-screen'),images:[...document.images].map(i=>({loaded:i.complete,width:i.naturalWidth,height:i.naturalHeight}))})`);
  assert.ok(frame.hasShell && !frame.loading && frame.text.length > 40, '页面结构和可见文字');
  const desktop = rendererOnly ? { status: 'not-executed', reason: '仅补充 WebView 渲染观测，不替代 Windows 合成画面与原生操作验收' } : await helper('Snapshot', out);
  if (!rendererOnly) desktop.sha256 = sha256(await readFile(path.join(out, 'desktop.png')));
  await writeFile(path.join(out, 'frame.json'), JSON.stringify({ frame, desktop }, null, 2));
  report.steps.at(-1).evidence ??= []; report.steps.at(-1).evidence.push(out);
  if (desktop.suspiciousSolid) { report.historical.anomalies.push({ step: report.steps.at(-1).action, event: 'desktop.suspicious-solid', desktop }); throw Error('真实桌面接近纯色，必须留证人工确认'); }
  if (!rendererOnly) assert.ok(desktop.foregroundOwned, '真实窗口不在前台，画面不能可靠验收；请激活本次窗口后重跑');
  if (!rendererOnly && (current.lastVisual?.text !== frame.text || current.lastVisual?.viewKey !== frame.viewKey) && current.lastVisual?.sha256 === desktop.sha256) {
    report.historical.anomalies.push({ step: report.steps.at(-1).action, event: 'desktop.possibly-stale', evidence: out });
    throw Error('页面文字已改变但真实桌面截图完全相同，疑似画面停滞；保留现场人工确认');
  }
  if (!rendererOnly) current.lastVisual = { text: frame.text, viewKey: frame.viewKey, sha256: desktop.sha256 };
}
async function collect(error) {
  const step = report.steps.at(-1);
  if (step) step.elapsedMs = Date.now() - Date.parse(step.startedAt);
  const item = { time: new Date().toISOString(), error: String(error), lastSuccess, timeoutMs: 20000 }; report.collection.push(item); await save();
  if (!current) return;
  const out = path.join(current.directory, 'failure'); await mkdir(out, { recursive: true });
  // Each collector has its own deadline. A dead renderer must not block native evidence.
  const results = await Promise.allSettled([
    helper('Snapshot', out), helper('Dump', out),
    bounded(async () => { const shot = await current.cdp.call('Page.captureScreenshot'); await writeFile(path.join(out, 'webview.png'), Buffer.from(shot.data, 'base64')); return 'saved'; }, 9000, 'WebView 截图'),
    (async () => { const files = (await readdir(current.data)).filter(f => /^diagnostic.*\.jsonl$/.test(f)); for (const file of files.slice(0, 3)) await copyFile(path.join(current.data, file), path.join(out, file)); return classifyEvents(await events()); })(),
    bounded(async () => {
      const collected = [], skipped = [];
      // Unique test WebView profile + this process time window; never scan global WER.
      for (const relative of ['WebView2/EBWebView/Crashpad/reports', 'WebView2/EBWebView/Crashpad/pending']) {
        const folder = path.join(current.data, relative);
        for (const file of (await readdir(folder).catch(e => { if (e.code === 'ENOENT') return []; throw e; })).filter(f => f.endsWith('.dmp')).slice(0, 20)) {
          const source = path.join(folder, file), info = await stat(source);
          if (info.mtimeMs < Date.parse(current.row.startedAt)) continue;
          if (collected.length >= 2 || info.size > 50 * 1024 * 1024) { skipped.push({ file, reason: '最多2个，每个50MiB' }); continue; }
          await copyFile(source, path.join(out, `crashpad-${file}`)); collected.push({ file, bytes: info.size, association: '本次隔离WebView目录和启动时间；未推测崩溃PID' });
        }
      }
      return { collected, skipped, absentMeaning: '没有对应文件不代表没有崩溃' };
    }, 5000, '已有测试Crashpad转储'),
  ]);
  item.results = results.map(r => r.status === 'fulfilled' ? { status: r.status, value: r.value } : { status: r.status, error: String(r.reason) });
  item.dumpNote = '直接请求最多两个 MiniDumpNormal，不依赖窗口挂起检测；进程已退出或权限不足时明确记录失败，不收集其他软件 WER。';
  await writeFile(path.join(out, 'failure.json'), JSON.stringify({ ...item, step: report.steps.at(-1), metadata: report.metadata, sourceCommit: report.sourceCommit, exeSha256: report.exeSha256 }, null, 2));
  await save();
}

try {
  report.exeSha256 = sha256(await readFile(sourceExe)); assert.equal(report.exeSha256, provenance.executable.sha256, 'EXE 必须匹配构建清单');
  assert.match(provenance.sourceCommit, /^[0-9a-f]{40}$/); await git('merge-base', '--is-ancestor', provenance.sourceCommit, report.targetBranch);
  report.targetHead = await git('rev-parse', report.targetBranch); report.metadata = await helper('Metadata'); assert.equal(report.metadata.exeVersion, provenance.version);
  const exeBytes = await readFile(sourceExe); report.extendedDiagnosticsEmbedded = ['extendedAvailable','exitCode','webview.process_failed'].every(key => exeBytes.includes(Buffer.from(key)));
  assert.ok(report.extendedDiagnosticsEmbedded, '此 EXE 不包含扩展诊断；请先生成版本递增的独立测试包');
  for (const [source, target] of [[arg('--normal-image', '外部测试用/G2aihlWawAAG0I1.jpg'), normalImage], [arg('--large-image', '外部测试用/4.png'), largeImage]]) { const bytes = await readFile(path.resolve(source)); await writeFile(target, bytes); report.images ??= []; report.images.push({ source: path.resolve(source), testCopy: target, bytes: bytes.length, sha256: sha256(bytes) }); }
  await writeFile(invalidImage, 'synthetic unreadable image; no valid signature');
  for (const [index, action] of plan.entries()) {
    const step = { index, action, startedAt: new Date().toISOString(), status: 'running', lastSuccess }; report.steps.push(step); await save(); const started = Date.now();
    try {
      if (action === 'renderer-observation') {
        step.coverage = 'renderer-only; native desktop not executed';
        await launch(await prepare('renderer-observation')); await visual('initial-renderer', true);
        await pages(true); await closeButton(); await restart(); await visual('restarted-renderer', true); await assertArchive();
        report.rendererObservation = { status: 'passed', starts: 2, pages: ['首页', '原神武器', '原神常驻', '星铁光锥', '星铁常驻'], nativeDesktop: 'not-executed' };
      } else if (action.startsWith('intro-')) {
        if (current?.child.exitCode === null) await closeButton();
        await launch(await prepare(action, true));
        await native('确认首次推荐卡片和真实窗口正常显示；激活本次窗口后继续');
        assert.ok(await evaluate(`Boolean(document.querySelector('.appearance-recommendation'))`));
        if (action === 'intro-skip') { await click('.recommendation-skip'); assert.equal(await evaluate(`Boolean(document.querySelector('.appearance-recommendation'))`), false); }
        if (action === 'intro-cancel') await imageDialog(null);
        if (action === 'intro-select') await imageDialog(normalImage);
        await visual(action); await closeButton(); await restart();
        assert.equal(await evaluate(`Boolean(document.querySelector('.appearance-recommendation'))`), false); assert.equal((await state()).settings.appearanceIntroSeen, true);
      } else {
        if (!current || current.child.exitCode !== null) { await launch(await prepare('normal')); await native('激活本次测试窗口，确认页面和图片可见'); }
        if (action === 'normal-image') await imageDialog(normalImage);
        if (action === 'large-image') await imageDialog(largeImage);
        if (action === 'same-image') {
          const normal = 'data:image/jpeg;base64,' + (await readFile(normalImage)).toString('base64');
          const repeated = current.expectedBackground === normal ? normalImage : largeImage;
          if (!current.expectedBackground) await imageDialog(repeated);
          await imageDialog(repeated);
        }
        if (action === 'cancel-image') { const before = (await state()).settings.background; await imageDialog(null); assert.equal((await state()).settings.background, before); }
        if (action === 'image-then-page') { await imageDialog(normalImage, '测试在观察到原生选中事件后自动切页，请核对实际画面再确认', { interleave: 'page' }); await pages(); }
        if (action === 'image-then-image') {
          const next = await imageDialog(largeImage, '测试会自动再次打开系统选图；看到第二个对话框后先回终端确认本步骤，再按下一步要求选图', { interleave: 'image' });
          await imageDialog(normalImage, undefined, { alreadyOpenedAt: next.nextOpenedAt });
        }
        if (action === 'pages') await pages();
        if (action === 'window-restore') { await native('依次最小化→从任务栏恢复、最大化→还原，并拖动窗口边缘调整大小。每次确认画面刷新和按钮可交互'); await pages(); }
        if (action === 'invalid-image') { const before = (await state()).settings.background; await imageDialog(invalidImage); await until(() => evaluate(`document.querySelector('.toast.error')?.textContent.includes('有效')`), '读取失败提示'); assert.equal((await state()).settings.background, before); await dismissAppearance(); }
        if (action === 'close-during-image' || action === 'close-during-save') {
          await appearance(); const requestedAt = Date.now(); await click('.appearance-image button', '更换图片');
          await until(async () => (await events()).some(e => e.event === 'dialog.open' && Date.parse(e.at) >= requestedAt), '真实系统选图对话框');
          current.allowedBackgrounds = [current.expectedBackground, 'data:image/png;base64,' + (await readFile(largeImage)).toString('base64')];
          await native(`在系统对话框打开 ${largeImage}，立即按 Alt+F4；观察关闭与保存。如未赶上图片读取／保存，说明“未命中在途窗口”，不要声称覆盖了并发关闭`);
          await closed(); step.overlap = closeOverlap(await events(), action === 'close-during-save' ? 'save' : 'image'); await restart();
          if (step.overlap.status !== 'hit') step.coverage = 'needs-manual-confirmation';
        }
        if (action === 'network-timeout') {
          await closeButton(); networkStall = true; await launch(await prepare('network-timeout'));
          await native('本次模拟卡池 HTTP 不响应、图片缓存为空。确认首页占位／文本和切页可用'); await pages();
          await until(async () => (await events()).some(r => r.event === 'banner.done'), '模拟网络超时完成', 45000);
          await closeButton(); networkStall = false; await restart();
        }
        if (['close-button','close-altf4','close-taskbar'].includes(action)) {
          await dismissAppearance(); await visual('before-close');
          if (action === 'close-button') await closeButton();
          else { await native(action === 'close-altf4' ? '按 Alt+F4 正常关闭本次测试窗口' : '在任务栏右击本次测试窗口图标，选择“关闭窗口”；不要选择其他程序'); await closed(); }
          await restart(); await native('重启后核对页面、背景和合成记录可读取，并激活窗口');
        }
        await visual(action); await assertArchive();
      }
      const anomalies = classifyEvents(await events()).filter(r => !r.expectedShutdown);
      if (anomalies.length) { report.historical.anomalies.push(...anomalies); throw Error('意外诊断事件（恢复仍计异常）'); }
      step.status = step.coverage === 'needs-manual-confirmation' ? 'needs-manual-confirmation' : 'passed'; lastSuccess = { index, action, time: new Date().toISOString() };
    } catch (error) { step.status = String(error).includes('not-executed') ? 'not-executed' : 'failed'; step.error = String(error); await collect(error); throw error; }
    finally { step.elapsedMs = Date.now() - started; step.finishedAt = new Date().toISOString(); await save(); }
  }
  await closeButton(); report.normal.status = observationOnly ? 'not-executed' : report.steps.some(s => s.status === 'needs-manual-confirmation') ? 'needs-manual-confirmation' : 'passed';
} catch (error) {
  report.error = String(error); report.normal.status = 'incomplete'; if (!report.steps.length) await collect(error); process.exitCode = 1;
} finally {
  pending = null; terminal?.close();
  if (current?.child.exitCode === null) {
    report.cleanupStartedAt = new Date().toISOString(); await save();
    try { report.cleanup = await helper('Cleanup', path.join(current.directory, 'cleanup')); } catch (e) { report.cleanup = { error: String(e), status: 'not-cleaned' }; }
    current.cdp?.ws?.close();
    report.cleanupEvents = (await events().catch(() => [])).filter(e => Date.parse(e.at) >= Date.parse(report.cleanupStartedAt));
    report.cleanupNote = '清理开始后的退出来自本测试主动终止，另列为测试清理，不作为自然故障或故障注入通过。';
  }
  report.finishedAt = new Date().toISOString(); report.elapsedMs = Date.parse(report.finishedAt) - Date.parse(report.startedAt);
  report.notExecuted = plan.slice(report.steps.length);
  report.historical.status = !report.sessions.length ? 'not-executed' : report.historical.anomalies.length ? 'anomaly-observed-needs-classification' : '本轮未复现';
  await save(); server.closeAllConnections(); server.close(); console.log(JSON.stringify({ report: path.join(runRoot, 'report.json'), normal: report.normal, historical: report.historical.status, elapsedMs: report.elapsedMs }));
  if (!process.exitCode && report.normal.status === 'needs-manual-confirmation') process.exitCode = 2;
}
