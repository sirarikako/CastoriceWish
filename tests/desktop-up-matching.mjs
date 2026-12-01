/** Real Debug EXE regression using isolated synthetic accounts and loopback v1 HTTP. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as netServer } from 'node:net';
import { spawn } from 'node:child_process';
import { emptyState } from '../src/core/index.ts';
import { parsePublicData } from '../src/core/bannerPublic.ts';
import { recordSignature } from '../src/core/bannerLibrary.ts';
import { validateLoadedState } from '../src/storage.ts';

const root = path.resolve(import.meta.dirname, '..');
const source = path.resolve(root, process.argv[2] || 'src-tauri/target/debug/CastoriceWish.exe');
const dir = path.join(root, '.qa', `up-matching-${Date.now()}`);
const data = path.join(dir, 'CastoriceWish_Data'), exe = path.join(dir, 'CastoriceWish.exe');
await fs.mkdir(data, { recursive: true });
await fs.copyFile(source, exe);
const specs = [
  ['genshin', '301', 'character_event', 'character', '10000022', '角色 UP'],
  ['genshin', '400', 'character_event_2', 'character', '10000046', '角色 UP'],
  ['genshin', '302', 'weapon_event', 'weapon', '11501', '武器 UP'],
  ['genshin', '500', 'chronicled', 'character', '10000022', '集录'],
  ['starrail', '11', 'character_event', 'character', '1308', '角色 UP'],
  ['starrail', '12', 'light_cone_event', 'light_cone', '23024', '光锥 UP'],
  ['starrail', '21', 'collab_character', 'character', '1006', '联动角色'],
  ['starrail', '22', 'collab_light_cone', 'light_cone', '23001', '联动光锥'],
];
const datasets = Object.fromEntries(['genshin', 'starrail'].map(game => [game, {
  schemaVersion: 1, game, generatedAt: '2099-11-11T08:00:00+08:00',
  banners: specs.filter(s => s[0] === game).flatMap(([, type, poolType, itemType, itemId], i) => [0, 1].map(j => ({
    id: `${game === 'genshin' ? 'gi' : 'hsr'}-${String(i * 2 + j + 1).padStart(6, '0')}`,
    gameVersion: null, phase: 1, category: type === '500' ? 'chronicled' : itemType, poolType,
    names: { 'zh-CN': `合成 ${type} 并行池 ${j + 1}` },
    gachaTypes: { raw: [type], uigf: [type === '400' ? '301' : type] },
    ...(type === '500' ? { variant: 'chronicled', fatePointLimit: 1 } : {}),
    ...(game === 'starrail' ? { gachaIds: [j === 0 ? '1001' : '1002'] } : {}),
    featured: { fiveStar: [{ itemId: j === 0 ? '90001' : itemId, type: itemType, names: { 'zh-CN': `合成五星 ${type}-${j}` } }], fourStar: null },
    regions: [{ server: 'cn_official', startAt: '2026-10-01T06:00:00+08:00', endAt: '2026-10-21T12:00:00+08:00' }],
    sources: [{ provider: 'synthetic', url: 'https://example.invalid/evidence' }],
  }))),
}]));
const files = Object.fromEntries(Object.entries(datasets).map(([game, value]) => [game, JSON.stringify(value)]));
const manifest = { schemaVersion: 1, generatedAt: '2099-11-11T08:00:00+08:00', games: Object.fromEntries(Object.entries(files).map(([game, raw]) => [game, { path: `${game}.json`, sha256: createHash('sha256').update(raw).digest('hex'), bannerCount: 8 }])) };
const server = createServer((req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(req.url.endsWith('manifest.json') ? JSON.stringify(manifest) : files[req.url.endsWith('starrail.json') ? 'starrail' : 'genshin']); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const manifestUrl = `http://127.0.0.1:${server.address().port}/manifest.json`;
const state = emptyState();
Object.assign(state.settings, { appearanceIntroSeen: true, bannerManifestUrl: manifestUrl });
state.bannerLibrary = { network: [], manual: [], fetchedAt: {}, publicCache: {} };
const icon = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
for (const game of ['genshin', 'starrail']) {
  state.bannerLibrary.network.push(...parsePublicData(datasets[game], game, 8, manifestUrl));
  state.bannerLibrary.publicCache[game] = { manifest, manifestUrl, sha256: manifest.games[game].sha256 };
  const account = { game, uid: '100000001', timezone: 8, lang: 'zh-cn', records: [] };
  for (const [, type, , itemType, itemId] of specs.filter(s => s[0] === game)) for (const status of ['up', 'lost']) {
    const record = { game, uid: account.uid, id: String(account.records.length + 1), rank: 5,
      itemId: status === 'up' ? itemId : '99999999', name: `合成 ${type} ${status}`, itemType: { character: '角色', weapon: '武器', light_cone: '光锥' }[itemType],
      gachaType: type, gachaId: '1001', time: '2026-10-12 10:20:15' };
    record.autoUp = { status: 'unknown', reason: '旧规则：并行池待确认', bannerId: '', bannerName: '', sourceUrl: '', checkedAt: '2026-11-11T08:00:00Z', signature: recordSignature(record, 8) };
    account.records.push(record);
    state.settings.avatarOverrides[`${game}:${record.itemId}`] = icon;
  }
  state.accounts.push(account);
}
const manual = { ...state.accounts[1].records[0], id: '900', name: '合成手动标记', isUp: false };
delete manual.autoUp;
state.accounts[1].records.push(manual);
validateLoadedState(state);
await fs.writeFile(path.join(data, 'state.json'), JSON.stringify(state));
await fs.writeFile(path.join(data, 'sentinel.txt'), '独立合成档案');
const result = { source, dir, checks: [], screenshots: [], passed: false };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function wait(fn, label, timeout = 30000) { const end = Date.now() + timeout; let error; do { try { const value = await fn(); if (value) return value; } catch (caught) { error = caught; } await delay(100); } while (Date.now() < end); throw Error(`${label}: ${error || 'timeout'}`); }
let child, socket, sequence = 0;
const callbacks = new Map();
function cdp(method, params = {}) { return new Promise((resolve, reject) => { const id = ++sequence, timer = setTimeout(() => { callbacks.delete(id); reject(Error(method)); }, 30000); callbacks.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params })); }); }
async function evaluate(expression) { const response = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (response.exceptionDetails) throw Error(JSON.stringify(response.exceptionDetails)); return response.result?.value; }
const archive = () => evaluate('window.desktop.loadState()');
async function clickText(selector, label) { await evaluate(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => e.textContent.includes(${JSON.stringify(label)})); if (!e) throw Error('缺少按钮'); e.click(); })()`); }
async function screenshot(name) { const shot = await cdp('Page.captureScreenshot', { format: 'png' }); const file = path.join(dir, `${name}.png`); await fs.writeFile(file, Buffer.from(shot.data, 'base64')); result.screenshots.push(file); }
async function check(name, fn) { await fn(); result.checks.push(name); console.log(`通过：${name}`); }
async function launch() {
  const listener = netServer(); await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve)); const port = listener.address().port; await new Promise(resolve => listener.close(resolve));
  child = spawn(exe, [], { cwd: dir, windowsHide: true, stdio: 'ignore', env: { ...process.env, CASTORICE_QA_DATA: data, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` } });
  const target = await wait(async () => { try { return (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === 'page' && t.url.includes('tauri')); } catch { return false; } }, '桌面 WebView');
  socket = new WebSocket(target.webSocketDebuggerUrl); await new Promise(resolve => socket.addEventListener('open', resolve, { once: true }));
  socket.addEventListener('message', event => { const message = JSON.parse(event.data), pending = callbacks.get(message.id); if (!pending) return; clearTimeout(pending.timer); callbacks.delete(message.id); if (message.error) pending.reject(Error(JSON.stringify(message.error))); else pending.resolve(message.result); });
  await wait(() => evaluate('Boolean(window.desktop && document.querySelector(".home-content"))'), '真实界面');
}
async function close() { await evaluate('window.desktop.close()'); await wait(() => child.exitCode !== null, '正常保存退出'); assert.equal(child.exitCode, 0); socket.close(); }
try {
  await launch();
  await check('启动重校准原神与星铁的八类卡池，保留手动标记', async () => {
    await wait(async () => (await archive()).accounts.every(a => a.records.filter(r => r.id !== '900').every(r => r.autoUp?.status === (Number(r.id) % 2 ? 'up' : 'lost'))), '启动校准');
    assert.deepEqual((await archive()).accounts[1].records.find(r => r.id === '900'), manual);
  });
  for (const [game, type, , , , tab] of specs) await check(`${game} ${type} 的真实记录卡显示 UP／歪`, async () => {
    await clickText('.game-nav', game === 'genshin' ? '原神' : '崩坏');
    await clickText('.banner-tabs button', tab);
    for (const [status, label] of [['up', 'UP'], ['lost', '歪了']]) {
      await wait(() => evaluate(`(() => { const card = [...document.querySelectorAll('.pull-card')].find(e=>e.textContent.includes(${JSON.stringify(`合成 ${type} ${status}`)})); return card?.querySelector('.status-tag')?.textContent === ${JSON.stringify(label)}; })()`), `${type} ${label}`);
    }
    if (type === '500') assert.equal(await evaluate('Boolean(document.querySelector(".pity-icon[aria-label=保底状态无法判断]"))'), true);
    assert.deepEqual(await evaluate('[...document.querySelectorAll(".toast.error, .error-banner")].map(e=>e.textContent)'), []);
    await screenshot(`${game}-${type}`);
  });
  await check('导入和同步记录立即使用新规则校准', async () => {
    await evaluate(`(() => {
      window.desktop.fetchAccountName = async () => '合成测试';
      window.desktop.importFile = async () => ({ name:'synthetic.json', text:JSON.stringify({info:{version:'v4.2'},hkrpg:[{uid:'100000001',timezone:8,lang:'zh-cn',list:[{id:'901',gacha_type:'22',gacha_id:'1001',item_id:'23001',name:'合成导入联动光锥',item_type:'光锥',rank_type:'5',count:'1',time:'2026-10-13 12:00:00'}]}]}) });
    })()`);
    await clickText('.header-actions button', '导入');
    await wait(async () => (await archive()).accounts[1].records.some(r => r.id === '901' && r.autoUp?.status === 'up'), '导入即时校准');
    await wait(() => evaluate('[...document.querySelectorAll(".header-actions button")].some(e=>e.textContent.includes("导入") && !e.disabled)'), '导入完成');
    await evaluate(`window.desktop.syncGame = async game => ({game,source:'合成同步',records:[{id:'902',uid:'100000001',gacha_type:'21',gacha_id:'1001',item_id:'1006',name:'合成同步联动角色',item_type:'角色',rank_type:'5',time:'2026-10-14 12:00:00',lang:'zh-cn'}]})`);
    await clickText('.header-actions button', '读取游戏记录');
    await wait(() => evaluate('Boolean(document.querySelector("[role=dialog] .sync-start:not(:disabled)"))'), '同步弹窗');
    await evaluate('document.querySelector(".sync-start").click()');
    await wait(async () => (await archive()).accounts[1].records.some(r => r.id === '902' && r.autoUp?.status === 'up'), '同步即时校准');
  });
  await check('完整 manifest、校准结果与手动标记在正常退出和重启后保持', async () => {
    const before = await archive();
    await close(); await launch();
    await wait(async () => (await archive()).accounts[1].records.length === 11, '重启恢复');
    const after = await archive();
    assert.deepEqual(after.accounts, before.accounts);
    assert.deepEqual(after.calibrationBackup, before.calibrationBackup);
    assert.deepEqual(after.bannerLibrary, before.bannerLibrary);
    assert.equal(await fs.readFile(path.join(data, 'sentinel.txt'), 'utf8'), '独立合成档案');
    await close();
  });
  result.passed = true;
} catch (error) { result.error = error.stack || String(error); process.exitCode = 1; console.error(result.error); if (socket?.readyState === WebSocket.OPEN) await screenshot('failure').catch(() => {}); }
finally {
  if (socket?.readyState === WebSocket.OPEN) socket.close();
  if (child?.exitCode === null) { child.kill(); await delay(500); }
  await new Promise(resolve => server.close(resolve));
  await fs.writeFile(path.join(dir, 'results.json'), JSON.stringify(result, null, 2));
  console.log(`验收记录：${path.join(dir, 'results.json')}`);
}
