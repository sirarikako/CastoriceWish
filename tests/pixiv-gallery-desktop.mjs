// Development or release EXE/IPC acceptance with isolated synthetic disk cache; no Pixiv search is due.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { remote } from 'webdriverio';
import { emptyState } from '../src/core/index.ts';
import { checkPreviewPan } from './pixiv-preview-pan.mjs';

const root = path.resolve(import.meta.dirname, '..');
const exe = path.resolve(root, process.argv[2] || 'release/CastoriceWish-Portable.exe');
const daily = process.argv.includes('--daily');
const cachePolicy = process.argv.includes('--cache-policy');
const previewPan = process.argv.includes('--preview-pan');
const runRootIndex = process.argv.indexOf('--run-root');
const runBase = runRootIndex < 0 ? path.join(root, '.qa') : path.resolve(root, process.argv[runRootIndex + 1]);
const run = path.join(runBase, `pixiv-desktop-${Date.now()}`);
const application = path.join(run, '中文 空格', 'CastoriceWish.exe');
const data = path.join(path.dirname(application), 'CastoriceWish_Data');
const cache = path.join(data, 'gallery-cache');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const pause = ms => new Promise(r => setTimeout(r, ms));
const json = async file => JSON.parse(await fs.readFile(file, 'utf8'));
async function port() { const server = createServer(); await new Promise(r => server.listen(0, '127.0.0.1', r)); const p = server.address().port; await new Promise(r => server.close(r)); return p; }
async function wait(fn, label) { const end = Date.now() + 30000; while (Date.now() < end) { if (await fn()) return; await pause(50); } throw Error(`${label}超时`); }
const results = { exeSha256: hash(await fs.readFile(exe)), checks: [], passed: false };
let driver, browser, driverLog = '';
const manual = (await fs.readFile(path.join(root, 'pixiv-gallery.txt'), 'utf8')).trim().split(/\s+/).filter(id => /^[1-9]\d{0,14}$/.test(id));
const ids = [...manual, ...Array.from({ length: 12 }, (_, i) => String(900000001 + i))];
const initialRecent = ids.slice(0, 6);
const checked = Math.floor(Date.now() / 1000);
const candidates = ids.slice(manual.length).map((id, i) => ({ id, author: String(100 + i % 4), sources: 1 << (i % 3), first_seen: checked, last_seen: checked, unavailable: false }));
async function visible() { return browser.execute(() => [...document.querySelectorAll('.pixiv-gallery-card > img')].map(img => ({ id: img.closest('[data-artwork-id]').dataset.artworkId, decoded: img.complete && img.naturalWidth > 0 }))); }
async function readyBatch() { await wait(async () => { const rows = await visible(); return rows.length === 3 && rows.every(r => r.decoded) && await browser.$('.pixiv-gallery-grid').getAttribute('aria-busy') === 'false'; }, '缓存批次'); return (await visible()).map(r => r.id); }
async function open() {
  browser = await remote({ hostname: '127.0.0.1', port: results.driverPort, path: '/', logLevel: 'silent', connectionRetryCount: 0, capabilities: { browserName: 'wry', 'wdio:enforceWebDriverClassic': true, 'tauri:options': { application } } });
  await wait(() => browser.execute(() => Boolean(window.__TAURI_INTERNALS__)), '真实 IPC');
  if (await browser.getUrl() === 'about:blank') { results.driverNavigationRecovery = true; await browser.url('http://tauri.localhost/'); }
  await browser.$('.pixiv-gallery').waitForExist({ timeout: 25000 });
}
async function close() {
  try { await browser.execute(() => window.desktop.close()); } catch (e) { if (!/closed|no such window|invalid session/i.test(String(e))) throw e; }
  const pid = Number(await fs.readFile(path.join(data, '.instance.pid'), 'utf8'));
  await wait(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, '正常退出');
  await browser.deleteSession().catch(() => {}); browser = undefined;
}
try {
  await fs.mkdir(cache, { recursive: true }); await fs.copyFile(exe, application);
  const state = emptyState(); state.settings.appearanceIntroSeen = true; state.settings.bannerManifestUrl = 'http://127.0.0.1:0/public/v1/manifest.json';
  await fs.writeFile(path.join(data, 'state.json'), JSON.stringify(state));
  await fs.writeFile(path.join(cache, 'pixiv-gallery.txt'), manual.join('\n'));
  await fs.writeFile(path.join(cache, 'discovery.json'), JSON.stringify({ checked_at: checked, round: 0, candidates }));
  await fs.writeFile(path.join(cache, 'recent.json'), JSON.stringify(initialRecent));
  const png = await fs.readFile(path.join(root, 'public/game-icons/genshin.png'));
  const index = { last_check: checked, entries: {}, works: {} };
  for (const id of ids) {
    const url = `https://i.pximg.net/synthetic-${id}.png`;
    index.works[id] = { id, title: `合成作品 ${id}`, artist: '合成画师', small: url, regular: url, fetched: checked };
    const key = hash(`${id}:false:${url}`);
    index.entries[key] = { bytes: png.length, sha256: hash(png), mime: 'image/png', last_access: checked, width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
    await fs.writeFile(path.join(cache, `${key}.image`), png);
    if (cachePolicy || previewPan) {
      const regular = hash(`${id}:true:${url}`);
      index.entries[regular] = { ...index.entries[key] }; // Both kinds use the old index format.
      await fs.writeFile(path.join(cache, `${regular}.image`), png);
    }
  }
  await fs.writeFile(path.join(cache, 'index.json'), JSON.stringify(index));
  results.driverPort = await port(); const nativePort = await port();
  driver = spawn(path.join(root, '.tools/bin/tauri-driver.exe'), ['--port', String(results.driverPort), '--native-port', String(nativePort), '--native-driver', path.join(root, '.tools/edge-driver/msedgedriver.exe')], { cwd: run, windowsHide: true, env: { ...process.env, CASTORICE_QA_DATA: data } });
  driver.stdout.on('data', b => { driverLog += b; }); driver.stderr.on('data', b => { driverLog += b; });
  await wait(async () => { try { return (await fetch(`http://127.0.0.1:${results.driverPort}/status`)).ok; } catch { return false; } }, '驱动');
  await open();
  const first = await readyBatch(); assert.ok(first.every(id => !initialRecent.includes(id)));
  results.uiVersion = await browser.$('.version span:last-child').getText();
  assert.equal(results.uiVersion, `v${(await json(path.join(root, 'package.json'))).version}`);
  await wait(async () => { const recent = await json(path.join(cache, 'recent.json')); return first.every(id => recent.includes(id)); }, '展示历史落盘');
  let attempted;
  if (daily) {
    await wait(async () => { try { return (await json(path.join(cache, 'refill.json'))).status === 'completed'; } catch { return false; } }, '后台补充门禁落盘');
    const refill = await json(path.join(cache, 'refill.json')); attempted = refill.attempted_at;
    assert.deepEqual(refill.selected, [[], []]); assert.deepEqual(refill.downloaded, [[], []]);
  }
  results.checks.push({ name: '本地候选随机启动、跨会话历史避让、真实缓存协议解码与界面版本', passed: true, first });
  await browser.execute(() => { const button = document.querySelector('.pixiv-gallery-heading button'); for (let i = 0; i < 25; i++) button.click(); });
  await pause(400); const second = await readyBatch(); assert.equal(new Set([...first, ...second]).size, 6);
  await wait(async () => { const recent = await json(path.join(cache, 'recent.json')); return second.every(id => recent.includes(id)); }, '新历史落盘');
  const native = await browser.execute(async () => window.__TAURI_INTERNALS__.invoke('gallery_list', { taskId: crypto.randomUUID(), refresh: false }));
  assert.deepEqual(native.ids, manual); assert.equal(native.candidates.length, 12);
  await browser.saveScreenshot(path.join(run, 'gallery.png'));
  results.checks.push({ name: '连续点击合并换批、精选列表保留、候选和历史经真实 IPC 读取', passed: true, second });
  if (previewPan) {
    await browser.$('.pixiv-gallery-card:first-child').click();
    await wait(() => browser.execute(() => document.querySelector('.pixiv-preview-stage img')?.naturalWidth > 0 && !document.querySelector('.pixiv-preview-stage [role="status"]')), '发行大图解码');
    const detail = await checkPreviewPan(browser);
    await browser.saveScreenshot(path.join(run, 'preview-fit.png'));
    await browser.keys('Escape');
    await browser.$('.pixiv-gallery-card:first-child').click();
    await wait(() => browser.execute(() => document.querySelector('.pixiv-fit')?.naturalWidth > 0), '发行大图重开自适应');
    assert.equal(await browser.$('.pixiv-preview-stage').getAttribute('data-dragging'), 'false');
    await browser.keys('Escape');
    results.checks.push({ name: '最终 EXE 大图双轴拖动、移出松手、边界回拖、失焦取消、自适应、小图与重开', passed: true, detail });
  }
  if (cachePolicy) {
    await browser.$('.pixiv-gallery-card:first-child').click();
    await browser.$('.pixiv-preview[open]').waitForExist();
    await wait(() => browser.execute(() => { const img = document.querySelector('.pixiv-preview-stage img'); return img?.complete && img.naturalWidth > 0; }), '旧格式 regular 缓存预览');
    const migrated = await json(path.join(cache, 'index.json'));
    for (const id of ids) {
      const url = index.works[id].small;
      assert.equal(migrated.entries[hash(`${id}:false:${url}`)].kind, 'thumbnail');
      assert.equal(migrated.entries[hash(`${id}:true:${url}`)].kind, 'regular');
    }
    await browser.$('[aria-label="关闭大图预览"]').click();
    assert.deepEqual(await readyBatch(), second);
    results.checks.push({ name: '旧格式双类型索引自动迁移、真实 regular 协议解码与关闭后缩略图保留', passed: true });
  }
  await close();
  const recent = await json(path.join(cache, 'recent.json'));
  await open(); const restarted = await readyBatch(); assert.ok(restarted.every(id => !recent.includes(id)));
  assert.equal((await json(path.join(cache, 'discovery.json'))).checked_at, checked);
  assert.equal((await json(path.join(cache, 'discovery.json'))).round, 0);
  assert.equal((await fs.readdir(cache)).filter(p => p.endsWith('.image')).length, ids.length * (cachePolicy || previewPan ? 2 : 1));
  if (daily) assert.equal((await json(path.join(cache, 'refill.json'))).attempted_at, attempted);
  await close();
  results.checks.push({ name: '重启优先未展示、24 小时发现标记不变、图片无删减及正常退出', passed: true, restarted });
  const diagnostics = async () => (await fs.readFile(path.join(data, 'diagnostic.jsonl'), 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line));
  const before = await diagnostics();
  const kept = ids.slice(0, 3);
  for (const id of ids.filter(id => !kept.includes(id))) {
    const key = hash(`${id}:false:${index.works[id].small}`);
    await fs.unlink(path.join(cache, `${key}.image`));
  }
  await fs.writeFile(path.join(cache, 'recent.json'), JSON.stringify(kept));
  await open(); const cacheFirst = await readyBatch();
  assert.deepEqual(new Set(cacheFirst), new Set(kept), '近期缓存优先于未展示但未缓存的作品');
  await close();
  const events = (await diagnostics()).slice(before.length);
  assert.equal(events.filter(e => e.event === 'gallery.cache.hit').length, 3);
  assert.equal(events.filter(e => e.event === 'gallery.cache.miss' || e.event === 'gallery.download').length, 0);
  assert.equal(events.filter(e => e.event === 'gallery.serve' && e.metrics.present === 1).length, 3);
  const firstDisplay = events.find(e => e.event === 'gallery.first'); assert.ok(firstDisplay);
  assert.equal((await json(path.join(cache, 'discovery.json'))).checked_at, checked);
  results.checks.push({ name: '仅剩三张近期缓存时真实启动零图片下载、首次供图复用验证字节及关闭', passed: true, cacheFirst, firstMs: firstDisplay.metrics.ms });
  if (daily) {
    // Synthetic successful predownloads, then real renderer onLoad and persistent IPC ack.
    for (const id of ids) await fs.writeFile(path.join(cache, `${hash(`${id}:false:${index.works[id].small}`)}.image`), png);
    await fs.writeFile(path.join(cache, 'index.json'), JSON.stringify(index));
    const pending = ids.slice(5, 11);
    const record = id => ({ id, key: hash(`${id}:false:${index.works[id].small}`), added_at: checked });
    const refill = { attempted_at: checked, finished_at: checked, status: 'completed', selected: [[], []], downloaded: [[], []], pending: pending.map(record) };
    await fs.writeFile(path.join(cache, 'refill.json'), JSON.stringify(refill));
    await fs.writeFile(path.join(cache, 'recent.json'), JSON.stringify(pending));
    await open(); const fresh = await readyBatch(); assert.ok(fresh.every(id => pending.includes(id)));
    await wait(async () => (await json(path.join(cache, 'refill.json'))).pending.length === 3, '第一批待展示消费');
    const remaining = (await json(path.join(cache, 'refill.json'))).pending.map(p => p.id); await close();
    await open(); const rest = await readyBatch(); assert.deepEqual(new Set(rest), new Set(remaining));
    await wait(async () => (await json(path.join(cache, 'refill.json'))).pending.length === 0, '全部待展示消费');
    await close(); await open(); const normal = await readyBatch(); assert.ok(normal.every(id => !pending.includes(id))); await close();
    assert.equal((await json(path.join(cache, 'refill.json'))).attempted_at, checked);
    results.checks.push({ name: '真实开发 EXE 连续三次启动：待展示随机三张、实际 onLoad 消费、耗尽恢复全部缓存及当日门禁不变', passed: true, fresh, rest, normal });
    const [bad, missing, good] = ids.slice(5, 8);
    const corrupt = Buffer.from(png); corrupt[0] ^= 1;
    await fs.writeFile(path.join(cache, `${record(bad).key}.image`), corrupt);
    await fs.unlink(path.join(cache, `${record(missing).key}.image`));
    await fs.writeFile(path.join(cache, 'refill.json'), JSON.stringify({ ...refill, pending: [bad, missing, good].map(record) }));
    await fs.writeFile(path.join(cache, 'recent.json'), '[]');
    const beforeCorrupt = (await diagnostics()).length;
    await open(); const recovered = await readyBatch();
    assert.ok(recovered.includes(good)); assert.ok(!recovered.includes(bad) && !recovered.includes(missing));
    await wait(async () => (await json(path.join(cache, 'refill.json'))).pending.length === 0, '无效记录清理和有效图片消费');
    await close();
    const recoveredEvents = (await diagnostics()).slice(beforeCorrupt);
    assert.equal(recoveredEvents.filter(e => e.event === 'gallery.download').length, 0);
    results.checks.push({ name: '真实 IPC 清理丢失待展示缓存，SHA 识别等长损坏、回退其他有效缓存且零图片下载', passed: true, recovered });
  }
  results.passed = true;
} catch (e) { results.error = e.stack; process.exitCode = 1; if (browser) await browser.saveScreenshot(path.join(run, 'failure.png')).catch(() => {}); }
finally {
  if (browser) await close().catch(() => browser?.deleteSession().catch(() => {}));
  driver?.kill();
  await fs.mkdir(run, { recursive: true });
  await fs.writeFile(path.join(run, 'result.json'), JSON.stringify(results, null, 2));
  await fs.writeFile(path.join(run, 'driver.log'), driverLog);
  console.log(JSON.stringify({ ...results, run }, null, 2));
}
