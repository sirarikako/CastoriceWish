/** Desktop EXE regression, synthetic accounts, loopback v1 and real public item images. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as netServer } from 'node:net';
import { spawn } from 'node:child_process';
import { emptyState, getAvatarUrl } from '../src/core/index.ts';
import { parsePublicData } from '../src/core/bannerPublic.ts';

const root = path.resolve(import.meta.dirname, '..');
const source = path.resolve(root, process.argv[2] || 'src-tauri/target/debug/CastoriceWish.exe');
const retryMode = process.argv.includes('--image-retry');
const expectedVersion = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')).version;
const dir = path.join(root, '.qa', `record-metadata-${Date.now()}`);
const data = path.join(dir, 'CastoriceWish_Data'), exe = path.join(dir, 'CastoriceWish.exe');
await fs.mkdir(data, { recursive: true });
await fs.copyFile(source, exe);
const fixture = JSON.parse(await fs.readFile(path.join(root, 'tests/fixtures/banner-data-v1.json'), 'utf8'));
const specs = [
  ['genshin', '301', 'character_event', 'character', '10000136', '米提亚', '角色', '角色 UP'],
  ['genshin', '302', 'weapon_event', 'weapon', '14525', '秘星典谕', '武器', '武器 UP'],
  ['starrail', '11', 'character_event', 'character', '1308', '合成未来角色', '角色', '角色 UP'],
  ['starrail', '12', 'light_cone_event', 'light_cone', '23024', '合成未来光锥', '光锥', '光锥 UP'],
];
const datasets = Object.fromEntries(['genshin', 'starrail'].map(game => [game, { ...fixture, game, generatedAt: '2099-10-16T18:00:00+08:00',
  banners: specs.filter(s => s[0] === game).map(([, gachaType, poolType, type, itemId, name], i) => ({ ...structuredClone(fixture.banners[0]),
    id: `${game === 'genshin' ? 'gi' : 'hsr'}-00000${i + 1}`, category: type, poolType,
    gachaTypes: { raw: [gachaType], uigf: [gachaType] }, featured: { fiveStar: [{ itemId, type, names: { 'zh-CN': name } }], fourStar: [] },
  })),
}]));
const files = Object.fromEntries(Object.entries(datasets).map(([game, value]) => [game, JSON.stringify(value)]));
const manifest = { schemaVersion: 1, generatedAt: '2099-10-16T18:00:00+08:00', games: Object.fromEntries(Object.entries(files).map(([game, raw]) => [game, { path: `${game}.json`, sha256: createHash('sha256').update(raw).digest('hex'), bannerCount: 2 }])) };
const server = createServer((req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(req.url.endsWith('manifest.json') ? JSON.stringify(manifest) : files[req.url.endsWith('starrail.json') ? 'starrail' : 'genshin']); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const manifestUrl = `http://127.0.0.1:${server.address().port}/manifest.json`;
const state = emptyState();
Object.assign(state.settings, { appearanceIntroSeen: true, bannerManifestUrl: manifestUrl });
state.bannerLibrary = { network: [], manual: [], fetchedAt: {}, publicCache: {} };
for (const game of ['genshin', 'starrail']) {
  state.bannerLibrary.network.push(...parsePublicData(datasets[game], game, 2, manifestUrl));
  state.bannerLibrary.publicCache[game] = { manifest, manifestUrl, sha256: manifest.games[game].sha256 };
}
const first = { game: 'genshin', uid: '100000001', timezone: 8, lang: 'zh-cn', records: [{ game: 'genshin', uid: '100000001', id: '1', rank: 5, itemId: '10000046', name: '胡桃', itemType: '角色', gachaType: '301', time: '2026-10-12 12:00:00', isUp: true }] };
state.accounts = [first, ...['genshin', 'starrail'].map(game => {
  const uid = game === 'genshin' ? '300000001' : '100000001';
  return { game, uid, timezone: 8, lang: 'zh-cn', records: specs.filter(s => s[0] === game).map(([, gachaType, , , , name, itemType], i) => ({ game, uid, id: `${i + 2}`, rank: 5, itemId: '', name, itemType, gachaType, time: '2026-10-12 12:00:00' })) };
})];
if (retryMode) for (const account of state.accounts.slice(1)) for (const record of account.records) {
  record.itemId = specs.find(spec => spec[0] === record.game && spec[1] === record.gachaType)[4];
}
await fs.writeFile(path.join(data, 'state.json'), JSON.stringify(state));
await fs.writeFile(path.join(data, 'sentinel.txt'), '独立合成档案');
const result = { source, dir, expectedVersion, retryMode, recordsStartedWithCompleteIds: retryMode, checks: [], screenshots: [], passed: false };
// Native IPC serializes reads against accepted saves. Polling this file directly on
// Windows can deny the application's atomic replacement while a Node read is open.
const archive = async () => socket?.readyState === WebSocket.OPEN && child?.exitCode === null
  ? evaluate('window.desktop.loadState()') : JSON.parse(await fs.readFile(path.join(data, 'state.json'), 'utf8'));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function wait(fn, label, timeout = 30000) { const end = Date.now() + timeout; let error; do { try { const value = await fn(); if (value) return value; } catch (caught) { error = caught; } await delay(100); } while (Date.now() < end); throw Error(`${label}: ${error || 'timeout'}`); }
let child, socket, sequence = 0, virtualClock = false;
const callbacks = new Map();
function cdp(method, params = {}) { return new Promise((resolve, reject) => { const id = ++sequence, timer = setTimeout(() => { callbacks.delete(id); reject(Error(method)); }, 30000); callbacks.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params })); }); }
async function evaluate(expression) { const response = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (response.exceptionDetails) throw Error(JSON.stringify(response.exceptionDetails)); return response.result?.value; }
async function launch() {
  const listener = netServer(); await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve)); const port = listener.address().port; await new Promise(resolve => listener.close(resolve));
  child = spawn(exe, [], { cwd: dir, windowsHide: true, stdio: 'ignore', env: { ...process.env, CASTORICE_QA_DATA: data, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` } });
  const target = await wait(async () => { try { return (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === 'page' && t.url.includes('tauri')); } catch { return false; } }, '桌面 WebView');
  socket = new WebSocket(target.webSocketDebuggerUrl); await new Promise(resolve => socket.addEventListener('open', resolve, { once: true }));
  socket.addEventListener('message', event => { const message = JSON.parse(event.data), pending = callbacks.get(message.id); if (!pending) return; clearTimeout(pending.timer); callbacks.delete(message.id); if (message.error) pending.reject(Error(JSON.stringify(message.error))); else pending.resolve(message.result); });
  await wait(() => evaluate('Boolean(window.desktop && document.querySelector(".home-content"))'), '真实界面');
  virtualClock = false;
}
async function close() { const closing = evaluate('window.desktop.close()'); if (virtualClock) await cdp('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 5000 }); await closing; await wait(() => child.exitCode !== null, '正常保存退出'); assert.equal(child.exitCode, 0); socket.close(); }
async function clickText(selector, label) { await evaluate(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => e.textContent.includes(${JSON.stringify(label)})); if (!e) throw Error('缺少按钮'); e.click(); })()`); }
async function screenshot(name) { assert.deepEqual(await evaluate('[...document.querySelectorAll(".toast.error, .error-banner")].map(e=>e.textContent)'), []); const shot = await cdp('Page.captureScreenshot', { format: 'png' }); const file = path.join(dir, `${name}.png`); await fs.writeFile(file, Buffer.from(shot.data, 'base64')); result.screenshots.push(file); }
async function check(name, fn) { const detail = await fn(); result.checks.push({ name, detail }); console.log(`通过：${name}`); }
try {
  await launch();
  if (retryMode) await evaluate(`(() => {
    const native = window.desktop.cachedImage, sources = ${JSON.stringify(specs.map(([game, , , , itemId, name, itemType]) => getAvatarUrl({ game, itemId, name, itemType })))};
    window.__imageRetryAttempts = {};
    window.desktop.cachedImage = async (...args) => {
      const source = args[0];
      if (sources.includes(source)) { const attempts = window.__imageRetryAttempts[source] = (window.__imageRetryAttempts[source] || 0) + 1; if (attempts === 1) throw Error('合成首次图片请求失败，ID 完整'); }
      return native(...args);
    };
  })()`);
  await check(retryMode ? '完整 ID 的三组合成账号启动与校准' : '启动修复第二个原神 UID 及双游戏缺失 ID，四类物品均校准', async () => {
    assert.ok(await evaluate(`document.querySelector('.sidebar-bottom .version')?.textContent.includes(${JSON.stringify(`v${expectedVersion}`)})`), '实际界面版本与项目版本一致');
    await wait(async () => (await archive()).accounts.slice(1).every(a => a.records.every(r => r.itemId && r.autoUp?.status === 'up')), '记录补全并原子保存');
    assert.deepEqual((await archive()).accounts[0], first);
    await clickText('.game-nav', '原神');
    return { allFourUp: true, firstAccountPreserved: true };
  });
  // Select through the same custom combobox options as the application UI.
  const accountLabel = await evaluate('[...document.querySelectorAll("[role=combobox]")].find(e=>e.textContent.includes("100000001"))?.getAttribute("aria-label")');
  await evaluate(`document.querySelector('[aria-label=${JSON.stringify(accountLabel)}]').click()`);
  await clickText('[role=option]', '300000001');
  for (const [game, , , , itemId, name, itemType, tab] of specs) {
    await check(`${game} ${tab} 真实头像、UP 和小保底`, async () => {
      if (game === 'starrail') await clickText('.game-nav', '崩坏');
      await clickText('.banner-tabs button', tab);
      if (retryMode) {
        const imageSource = getAvatarUrl({ game, itemId, name, itemType });
        await wait(() => evaluate(`window.__imageRetryAttempts[${JSON.stringify(imageSource)}] === 1 && ![...document.querySelectorAll('.pull-card')].find(e=>e.textContent.includes(${JSON.stringify(name)}))?.querySelector('img')`), '完整 ID 图片首次失败');
        // Advance only renderer time. Native image requests and persisted cache
        // remain real; the injected first failure never touches the native gate.
        await cdp('Emulation.setVirtualTimePolicy', { policy: 'pause', initialVirtualTime: await evaluate('Date.now()') });
        virtualClock = true;
        await cdp('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 600001 });
      }
      await wait(() => evaluate(`(() => { const c = [...document.querySelectorAll('.pull-card')].find(e=>e.textContent.includes(${JSON.stringify(name)})); const i=c?.querySelector('img'); return i?.complete && i.naturalWidth>0 && i.src.includes('cw-image') && c.querySelector('.status-tag')?.textContent==='UP'; })()`), `${name} 官方图片`, 60000);
      assert.equal(await evaluate('document.querySelector(".pity-status")?.textContent'), '小保底');
      await screenshot(`${game}-${tab === '角色 UP' ? 'character' : 'weapon'}`);
      if (retryMode) assert.equal(await evaluate(`window.__imageRetryAttempts[${JSON.stringify(getAvatarUrl({ game, itemId, name, itemType }))}]`), 2);
      return { name, realCachedImage: true, up: true, guarantee: 'small', ...(retryMode ? { validId: itemId, retriedOnSamePage: true, rendererCooldownAdvancedMs: 600001 } : {}) };
    });
  }
  if (retryMode) await check('同页图片恢复后正常退出，重启恢复真实渲染器时钟', async () => {
    await close(); await launch(); return { gracefulClose: true, realRendererClockRestored: true };
  });
  await check('导入和同步的新记录缺少物品 ID 时立即补全、校准且保持另一账号', async () => {
    await clickText('.game-nav', '原神');
    await evaluate(`(() => {
      window.desktop.fetchAccountName = async () => '合成测试';
      window.desktop.importFile = async () => ({name:'synthetic.json', text:JSON.stringify({info:{uigf_version:'v2.3',uid:'300000001',lang:'zh-cn',region_time_zone:8},list:[{id:'40',gacha_type:'302',item_id:'',name:'秘星典谕',item_type:'武器',rank_type:'5',time:'2026-10-13 12:00:00'}]})});
    })()`);
    await clickText('.header-actions button', '导入');
    await wait(async () => (await archive()).accounts[1].records.some(r => r.id === '40' && r.itemId === '14525' && r.autoUp?.status === 'up'), '导入立即补全');
    await wait(() => evaluate('[...document.querySelectorAll(".header-actions button")].some(e=>e.textContent.includes("导入") && !e.disabled)'), '导入名称保存完成');
    await evaluate(`window.desktop.syncGame = async game => ({game,source:'合成同步',records:[{id:'41',uid:'300000001',gacha_type:'301',item_id:'',name:'米提亚',item_type:'角色',rank_type:'5',time:'2026-10-14 12:00:00',lang:'zh-cn'}]})`);
    await clickText('.header-actions button', '读取游戏记录');
    await wait(() => evaluate('Boolean(document.querySelector("[role=dialog] .sync-start:not(:disabled)"))'), '导入收尾及同步按钮就绪');
    await evaluate('document.querySelector(".sync-start").click()');
    await wait(async () => (await archive()).accounts[1].records.some(r => r.id === '41' && r.itemId === '10000136' && r.autoUp?.status === 'up'), '同步立即补全');
    assert.deepEqual((await archive()).accounts[0], first);
    return { importedWeapon: true, syncedCharacter: true, otherAccountPreserved: true, accountNameRequestMocked: true };
  });
  await check('设置再次刷新及重启保持记录、图片与校准证据', async () => {
    const before = await archive();
    await clickText('.settings-nav:not(.tools-nav):not(.home-nav)', '设置');
    await clickText('.banner-source button', '立即检查更新');
    await wait(() => evaluate('document.querySelector(".banner-source:not(.banner-token) [role=status]")?.textContent.includes("已检查卡池数据")'), '设置刷新');
    assert.deepEqual((await archive()).accounts, before.accounts);
    await close(); await launch();
    await wait(async () => JSON.stringify((await archive()).accounts) === JSON.stringify(before.accounts), '重启保持');
    await close();
    assert.equal(await fs.readFile(path.join(data, 'sentinel.txt'), 'utf8'), '独立合成档案');
    return { refreshAndRestartStable: true, sentinelPreserved: true, gracefulClose: true };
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
