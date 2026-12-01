/** Development and final-EXE acceptance; all profiles and processes are test-owned. */
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, copyFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { remote, Key } from 'webdriverio';
import { emptyState, getAvatarUrl } from '../src/core/index.ts';
import { applyPublicUpdate } from '../src/core/bannerPublic.ts';
import { EMPTY_LIBRARY } from '../src/core/bannerLibrary.ts';
import { currentHomeBanners, homeItemImage, homeTime, publicName } from '../src/core/homeBanners.ts';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2), option = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const sourceExe = option('--exe'), snapshot = JSON.parse(await readFile(path.resolve(root, option('--snapshot') || 'src/core/builtin-v1.json'), 'utf8'));
const runRoot = path.join(root, '.qa', `home-ui-${new Date().toISOString().replace(/[:.]/g, '-')}`);
await mkdir(runRoot, { recursive: true });
const runFile = promisify(execFile), children = [];
const results = { mode: sourceExe ? '最终便携 EXE' : 'Vite StrictMode', checks: [], screenshots: [], passed: false };
let browser;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function wait(fn, label, timeout = 20000) { const end = Date.now() + timeout; while (Date.now() < end) { try { if (await fn()) return; } catch {} await pause(100); } throw Error(label + '超时'); }
async function port() { const s = createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; }
function start(exe, argv, opts = {}) { const p = spawn(exe, argv, { cwd: root, windowsHide: true, stdio: 'ignore', ...opts }); children.push(p); return p; }
async function check(name, fn) { console.log(name); const detail = await fn(); results.checks.push({ name, detail }); }
async function click(selector) { await browser.$(selector).click(); }
async function screenshot(name) { const file = path.join(runRoot, name + '.png'); await browser.saveScreenshot(file); results.screenshots.push(file); }
// Test-only alpha masks from the same native cache bytes; no production image processing.
async function prepareArtMasks() {
  const assets = Object.values(expected).flatMap(value => value.cards.flatMap(card => card.featured
    .filter(item => card.game === 'starrail' || card.game === 'genshin' && item.type === 'weapon')
    .map(item => ({ name: publicName(item.names), game: card.game, source: homeItemImage(card.game, item) }))));
  for (const asset of assets) {
    if (!sourceExe) asset.url = previewImages[asset.source];
    else {
      const bytes = await readFile(path.join(dataDirectory, 'image-cache', createHash('sha256').update(asset.source).digest('hex') + '.image'));
      asset.url = `data:image/png;base64,${bytes.toString('base64')}`;
    }
    assert.ok(asset.url, `${asset.name} 必须使用真实图片验收`);
  }
  await browser.execute(async images => {
    window.__qaArtMasks = [];
    for (const asset of images) {
      const image = new Image(); image.src = asset.url; await image.decode();
      const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
      const rgba = context.getImageData(0, 0, canvas.width, canvas.height).data, pixels = [];
      for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) if (rgba[(y * canvas.width + x) * 4 + 3]) pixels.push([x, y]);
      window.__qaArtMasks.push({ name: asset.name, game: asset.game, width: image.naturalWidth, height: image.naturalHeight, pixels });
    }
  }, assets);
}
const fixture = emptyState(); fixture.settings.appearanceIntroSeen = true; fixture.settings.background = ''; fixture.settings.bannerManifestUrl = 'http://127.0.0.1:0/manifest.json';
for (const game of ['genshin', 'starrail']) {
  const meta = snapshot.manifest.games[game];
  fixture.bannerLibrary = applyPublicUpdate(fixture.bannerLibrary ?? EMPTY_LIBRARY, { game, sha256: meta.sha256, data: JSON.parse(snapshot.files[game]) }, snapshot.manifest, snapshot.manifestUrl, snapshot.fetchedAt);
}
fixture.accounts = ['genshin', 'starrail'].flatMap(game => ['100000001', '100000002'].map(uid => ({ game, uid, timezone: 8, lang: 'zh-cn', records: [{ game, uid, id: '9223372036854775807', itemId: game === 'genshin' ? '10000022' : '1308', itemType: '角色', name: '合成角色', rank: 5, gachaType: game === 'genshin' ? '301' : '11', time: '2026-10-01 12:00:00', isUp: true }] })));
const expected = Object.fromEntries(['genshin', 'starrail'].map(game => [game, currentHomeBanners(fixture.bannerLibrary, game)]));
// Development previews can reuse actual native cache bytes without changing any image source.
const previewImages = {};
if (!sourceExe && option('--image-cache')) {
  const sources = new Set([...Object.values(expected).flatMap(value => value.cards.flatMap(card => card.featured.map(item => homeItemImage(card.game, item)))), ...fixture.accounts.flatMap(account => account.records.map(getAvatarUrl))]);
  for (const source of sources) {
    try {
      const bytes = await readFile(path.join(path.resolve(root, option('--image-cache')), createHash('sha256').update(source).digest('hex') + '.image'));
      const type = bytes[0] === 255 ? 'image/jpeg' : bytes.toString('ascii', 0, 4) === 'RIFF' ? 'image/webp' : 'image/png';
      previewImages[source] = `data:${type};base64,${bytes.toString('base64')}`;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  results.previewCacheItems = Object.keys(previewImages).length;
}
const dataDirectory = path.join(runRoot, '便携 测试', 'CastoriceWish_Data');
let exe, origin, driverPort;
async function openSession() {
  if (sourceExe) {
    browser = await remote({ hostname: '127.0.0.1', port: driverPort, path: '/', logLevel: 'silent', connectionRetryCount: 0, capabilities: { browserName: 'wry', 'tauri:options': { application: exe } } });
    await browser.setTimeout({ script: 15000 });
    try { await browser.$('.home-content').waitForExist({ timeout: 20000 }); }
    catch {
      assert.equal(await browser.getUrl(), 'about:blank'); results.driverBlankRecovery = true;
      await browser.url('http://tauri.localhost/'); await browser.$('.home-content').waitForExist({ timeout: 20000 });
    }
  } else {
    browser = await remote({ hostname: '127.0.0.1', port: driverPort, path: '/', logLevel: 'silent', connectionRetryCount: 0, capabilities: { browserName: 'MicrosoftEdge', 'wdio:enforceWebDriverClassic': true, 'ms:edgeOptions': { args: ['--headless=new', '--window-size=1640,1100', `--user-data-dir=${path.join(runRoot, 'browser-profile')}`] } } });
    await browser.sendCommandAndGetResult('Page.addScriptToEvaluateOnNewDocument', { source: `window.__qaState=${JSON.stringify(fixture)};window.__previewImages=${JSON.stringify(previewImages)}; window.desktop={loadState:async()=>window.__qaState,saveState:async s=>{window.__qaState=s},ready:async()=>{},setTitle:async()=>{},fetchBannerUpdates:async()=>{throw Error('模拟离线')},onBeforeClose:()=>()=>{},onSyncProgress:()=>()=>{},onSyncAddress:()=>()=>{},cachedImage:async source=>{const image=window.__previewImages[source];if(!image)throw Error('预览无此图片缓存');return image},minimize:()=>{},maximize:()=>{},close:()=>{},fpsStatus:async()=>({available:false,message:"模拟无游戏配置"}),githubSyncStatus:async()=>({target:{repository:"",branch:"main",path:""},tokenConfigured:false}),githubTokenStatus:async()=>false};` });
    await browser.url(origin); await browser.$('.home-content').waitForExist({ timeout: 20000 });
  }
  await browser.execute(() => { window.__qaErrors = []; addEventListener('error', e => window.__qaErrors.push(e.message)); addEventListener('unhandledrejection', e => window.__qaErrors.push(String(e.reason))); });
}
async function closeSession() {
  if (!browser) return;
  if (sourceExe) { const pid = Number(await readFile(path.join(dataDirectory, '.instance.pid'), 'utf8')); await browser.execute(() => window.desktop.close()).catch(() => {}); await wait(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, '保存关闭'); }
  await browser.deleteSession().catch(() => {}); browser = undefined;
}
async function size(width, height) {
  if (!sourceExe) { const outer = await browser.getWindowSize(), inner = await browser.execute(() => ({ width: innerWidth, height: innerHeight })); await browser.setWindowSize(outer.width + width - inner.width, outer.height + height - inner.height); }
  else {
    const pid = Number(await readFile(path.join(dataDirectory, '.instance.pid'), 'utf8')), scale = await browser.execute(() => devicePixelRatio);
    const type = 'using System; using System.Runtime.InteropServices; public static class HomeResize { [StructLayout(LayoutKind.Sequential)] public struct R {public int L,T,X,Y;} [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c); [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h,out R r); [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h,out R r); [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h,IntPtr a,int x,int y,int w,int z,uint f); public static void Go(IntPtr h,int w,int z){SetThreadDpiAwarenessContext(new IntPtr(-4));R a,b;GetWindowRect(h,out a);GetClientRect(h,out b);SetWindowPos(h,IntPtr.Zero,0,0,w+a.X-a.L-b.X+b.L,z+a.Y-a.T-b.Y+b.T,0x0016);}}';
    await runFile('powershell.exe', ['-NoProfile', '-Command', `Add-Type -TypeDefinition '${type}'; [HomeResize]::Go((Get-Process -Id ${pid}).MainWindowHandle,${Math.round(width * scale)},${Math.round(height * scale)})`], { windowsHide: true });
  }
  await wait(() => browser.execute((w, h) => Math.abs(innerWidth - w) < 3 && Math.abs(innerHeight - h) < 3, width, height), '窗口尺寸');
}
try {
  driverPort = await port();
  if (sourceExe) {
    await mkdir(dataDirectory, { recursive: true }); exe = path.join(path.dirname(dataDirectory), 'CastoriceWish-Portable.exe');
    await copyFile(path.resolve(root, sourceExe), exe); await writeFile(path.join(dataDirectory, 'state.json'), JSON.stringify(fixture));
    start(path.join(root, '.tools/bin/tauri-driver.exe'), ['--port', String(driverPort), '--native-port', String(await port()), '--native-driver', path.join(root, '.tools/edge-driver/msedgedriver.exe')]);
  } else {
    const vitePort = await port(); origin = `http://127.0.0.1:${vitePort}/`;
    start(process.execPath, ['--input-type=module', '-e', `import {createServer} from 'vite';const s=await createServer({server:{host:'127.0.0.1',port:${vitePort},watch:{ignored:['**/.qa/**','**/src-tauri/target/**']}}});await s.listen();`]);
    start(path.join(root, '.tools/edge-driver/msedgedriver.exe'), ['--port=' + driverPort]);
    await wait(async () => (await fetch(origin)).ok, 'Vite');
  }
  await wait(async () => (await fetch(`http://127.0.0.1:${driverPort}/status`)).ok, '驱动'); await openSession();
  await check('默认首页及两个游戏的真实当前名称、UP、国服排期与三张上限', async () => {
    assert.equal(await browser.$('.home-nav.active').isExisting(), true);
    const headings = await browser.execute(() => [...document.querySelectorAll('.home-game-heading')].map(e => ({ text: e.textContent, extras: e.querySelectorAll('p,svg,.home-game-status').length, images: e.querySelectorAll('img').length, nameBottom: e.querySelector('h2').getBoundingClientRect().bottom, englishTop: e.querySelector('.home-game-en').getBoundingClientRect().top })));
    assert.equal(headings.length, 2);
    for (const heading of headings) {
      assert.equal(heading.extras, 0, '标题区仅保留头像、英文和游戏名');
      assert.equal(heading.images, 1);
      assert.ok(heading.englishTop >= heading.nameBottom, '英文位于中文游戏名下方');
      assert.doesNotMatch(heading.text, /角色祈愿 · 武器祈愿|角色跃迁 · 光锥跃迁|当前开放/);
    }
    assert.equal(await browser.$('.home-timezone').isExisting(), false, '整个国服时间组件已移除');
    assert.doesNotMatch(await browser.$('.home-header').getText(), /国服时间|UTC\+8/);
    for (const game of ['genshin', 'starrail']) for (const card of expected[game].cards) {
      const text = await browser.$(`[data-banner-id="${card.id}"]`).getText();
      const displayName = game === 'starrail' ? card.name.split(/[•·・]/, 1)[0].trim() || card.name : card.name;
      for (const label of [displayName, card.type, ...card.featured.map(item => publicName(item.names))]) assert.ok(text.includes(label), label);
      assert.equal(await browser.$(`[data-banner-id="${card.id}"] h3`).getAttribute('title'), card.name);
      const times = await browser.$(`[data-banner-id="${card.id}"]`).$$('time');
      for (const [index, value] of [card.start, card.end].filter(value => value !== null).entries()) {
        assert.equal(await times[index].getText(), homeTime(value).slice(5, 16).replace('-', '/'));
        assert.ok((await times[index].getAttribute('title')).includes(homeTime(value)), '完整年份可查询');
      }
    }
    assert.equal((await browser.$$('.home-banner')).length, expected.genshin.cards.length + expected.starrail.cards.length);
    assert.equal((await browser.$$('.home-featured-weapon')).length, 2);
    assert.equal(await browser.$('.home-more').isExisting(), false);
    assert.doesNotMatch(await browser.$('.home-content').getText(), /另有.*进行中的卡池|仅展示前三个/);
    assert.doesNotMatch(await browser.$('.home-content').getText(), /首页实验版|沿用本地有效 v1 卡池数据与人工修订|结束时间不包含该时刻/);
    return expected;
  });
  await check('深浅主题六尺寸：首页与抽卡页对齐，双游戏图片按高度定尺寸且加宽不缩放', async () => {
    await wait(() => browser.execute(() => window.__castoricePerformance.snapshot().imageUsage.running === 0), '首轮图片加载稳定', 120000);
    if (await browser.$('.toast .icon-button').isExisting()) await click('.toast .icon-button');
    if (sourceExe) await wait(() => browser.execute(() => [...document.querySelectorAll('.home-game-heading img')].every(img => img.complete && img.naturalWidth > 0)), '保留的游戏头像加载');
    await prepareArtMasks();
    const layouts = [];
    for (const theme of ['canvas', 'sakura']) {
      let fixedImages;
      await click('[aria-label="打开外观工作台"]'); await click(`.preset-option:has(.thumb-${theme})`); await click('[aria-label="关闭外观工作台"]');
      for (const [w, h] of [[1648, 927], [1280, 800], [1800, 1000], [900, 540], [2200, 1100], [720, 640]]) {
        await size(w, h);
        await browser.execute(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const layout = await browser.execute(() => {
          const main = document.querySelector('.main-scroll');
          return { width: innerWidth, height: innerHeight, palette: document.querySelector('.app-shell').className, overflow: main.scrollWidth > main.clientWidth + 1,
            rows: [...document.querySelectorAll('.home-game')].map(e => ({ left: e.getBoundingClientRect().left, top: e.getBoundingClientRect().top, cards: [...e.querySelectorAll('.home-banner')].map(card => { const r = card.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; }) })),
            escaped: [...document.querySelectorAll('.home-banner h3,.home-up,.home-dates')].some(e => { const r=e.getBoundingClientRect(), p=e.closest('.home-banner').getBoundingClientRect();return r.left<p.left || r.right>p.right+1 || r.bottom>p.bottom || !e.matches('h3') && e.scrollWidth>e.clientWidth+1; }),
            overlap: [...document.querySelectorAll('.home-banner')].some(card => card.querySelector('.home-visual').getBoundingClientRect().bottom > card.querySelector('.home-banner-info').getBoundingClientRect().top + 1),
            logos: [...document.querySelectorAll('.home-game-heading img')].map(img => ({ ready: img.complete && img.naturalWidth > 0, source: img.getAttribute('src') })),
            frames: [...document.querySelectorAll('.home-banner')].map(card => {
              const visual = card.querySelector('.home-visual').getBoundingClientRect(), art = card.querySelector('.home-featured-list').getBoundingClientRect(), up = card.querySelector('.home-up').getBoundingClientRect(), dates = card.querySelector('.home-dates').getBoundingClientRect();
              return { height: visual.height, artHeight: art.height, artTop: art.top - visual.top, upTop: up.top, datesGap: dates.top - up.bottom, labelLayer: Number(getComputedStyle(card.querySelector('.home-pool-type')).zIndex) };
            }),
            titles: [...document.querySelectorAll('.home-banner h3')].map(e => { const s = getComputedStyle(e); return { text: e.textContent, full: e.title, starrail: Boolean(e.closest('.home-game-starrail')), width: e.getBoundingClientRect().width, textWidth: e.firstElementChild.getBoundingClientRect().width, height: e.getBoundingClientRect().height, font: parseFloat(s.fontSize), maximum: parseFloat(s.getPropertyValue('--home-title-max')), whiteSpace: s.whiteSpace, overflow: s.textOverflow }; }),
            upNames: [...document.querySelectorAll('.home-up p')].map(e => { const s = getComputedStyle(e); return { text: e.textContent, full: e.title, height: e.getBoundingClientRect().height, lineHeight: parseFloat(s.lineHeight), whiteSpace: s.whiteSpace, overflow: s.overflow, textOverflow: s.textOverflow }; }),
            backgrounds: [...document.querySelectorAll('.home-game')].map(panel => ({ background: getComputedStyle(panel).background, glow: getComputedStyle(panel).getPropertyValue('--home-glow').trim(), themeLine: getComputedStyle(panel).getPropertyValue('--line').trim() })),
            images: [...document.querySelectorAll('.home-art img')].map(img => ({ name: img.alt, source: img.src, fit: getComputedStyle(img).objectFit, width: parseFloat(getComputedStyle(img).width), height: parseFloat(getComputedStyle(img).height), naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight, genshinCharacter: Boolean(img.closest('.home-game-genshin .home-featured-character')) })),
            art: window.__qaArtMasks.map(mask => {
              const img = [...document.querySelectorAll('.home-art img')].find(image => image.alt === mask.name);
              if (!img) return { name: mask.name, missing: true };
              const style = getComputedStyle(img), rect = img.getBoundingClientRect(), visual = img.closest('.home-visual').getBoundingClientRect();
              const w = parseFloat(style.width), h = parseFloat(style.height), pl = parseFloat(style.paddingLeft), pr = parseFloat(style.paddingRight), pt = parseFloat(style.paddingTop), pb = parseFloat(style.paddingBottom);
              const scale = (style.objectFit === 'cover' ? Math.max : Math.min)((w - pl - pr) / img.naturalWidth, (h - pt - pb) / img.naturalHeight);
              const scaleX = style.objectFit === 'fill' ? (w - pl - pr) / img.naturalWidth : scale;
              const scaleY = style.objectFit === 'fill' ? (h - pt - pb) / img.naturalHeight : scale;
              const position = style.objectPosition.split(' ').map(parseFloat), matrix = new DOMMatrix(style.transform);
              const ox = pl + (w - pl - pr - img.naturalWidth * scaleX) * position[0] / 100 - w / 2;
              const oy = pt + (h - pt - pb - img.naturalHeight * scaleY) * position[1] / 100 - h / 2;
              const points = mask.pixels.map(([x, y]) => {
                // Native views may use a thumbnail while the mask comes from the original disk cache.
                const dx = (x + .5) / mask.width * img.naturalWidth * scaleX + ox, dy = (y + .5) / mask.height * img.naturalHeight * scaleY + oy;
                return [rect.left + rect.width / 2 + matrix.a * dx + matrix.c * dy, rect.top + rect.height / 2 + matrix.b * dx + matrix.d * dy];
              });
              const bounds = points.reduce((b, [x, y]) => ({ left: Math.min(b.left, x), right: Math.max(b.right, x), top: Math.min(b.top, y), bottom: Math.max(b.bottom, y) }), { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity });
              const stars = img.closest('.home-visual').querySelector('.home-stars').getBoundingClientRect(), stage = img.closest('.home-featured-list').getBoundingClientRect();
              return { name: mask.name, game: mask.game, fit: style.objectFit, scaleX, scaleY, position: style.objectPosition, width: bounds.right - bounds.left, height: bounds.bottom - bounds.top,
                coverage: { width: img.naturalWidth * scaleX - (w - pl - pr), height: img.naturalHeight * scaleY - (h - pt - pb), clippedByFrame: getComputedStyle(img.closest('.home-visual')).overflow },
                stageGaps: { left: rect.left - visual.left, right: visual.right - rect.right, top: rect.top - visual.top, bottom: visual.bottom - rect.bottom - parseFloat(getComputedStyle(img.closest('.home-visual')).borderBottomWidth) },
                clearance: { left: bounds.left - visual.left, right: visual.right - bounds.right, top: bounds.top - visual.top, bottom: visual.bottom - bounds.bottom },
                stageClippedPixels: points.filter(([x, y]) => x < stage.left || x > stage.right || y < stage.top || y > stage.bottom).length,
                weaponDecorationOverlap: img.closest('.home-featured-weapon') ? points.filter(([x, y]) => x >= stars.left && x <= stars.right && y >= stars.top && y <= stars.bottom).length : 0,
                clippedPixels: points.filter(([x, y]) => x < visual.left || x > visual.right || y < visual.top || y > visual.bottom).length };
            }) };
        });
        assert.equal(layout.overflow, false); assert.equal(layout.escaped, false);
        assert.equal(layout.overlap, false);
        assert.equal(layout.backgrounds[0].background, layout.backgrounds[1].background, '双游戏大面板使用同一主题背景');
        for (const background of layout.backgrounds) assert.equal(background.glow, background.themeLine, '装饰颜色跟随当前主题');
        if (!fixedImages) fixedImages = layout.images;
        assert.equal(layout.images.length, Object.values(expected).reduce((total, selection) => total + selection.cards.reduce((count, card) => count + card.featured.length, 0), 0), '所有真实 UP 图片加载成功');
        for (const image of layout.images) {
          const initial = fixedImages.find(value => value.name === image.name);
          assert.ok(Math.abs(image.width - initial.width) < .1 && Math.abs(image.height - initial.height) < .1, `${image.name} 随窗口变化保持图片尺寸`);
          assert.ok(Math.abs(image.width / image.height - image.naturalWidth / image.naturalHeight) < .001, `${image.name} 保持原图比例`);
          if (image.genshinCharacter) assert.ok(image.height >= 160 && image.height <= 170, '原神人物略微缩小');
        }
        for (const art of layout.art) {
          assert.equal(art.missing, undefined, `${art.name} 图片存在`);
          assert.equal(art.fit, 'contain', `${art.name} 按高度等比显示`);
          assert.ok(Math.abs(art.scaleX - art.scaleY) < 1e-9, `${art.name} 横纵使用同一缩放比例`);
          if (art.game === 'starrail') {
            assert.ok(Math.abs(art.stageGaps.top) < .1 && Math.abs(art.stageGaps.bottom) < .1, `${art.name} 保持星铁原有图片高度`);
            assert.equal(art.coverage.clippedByFrame, 'hidden', '超出图片框的部分由卡面裁切');
            assert.equal(art.position, '50% 0%', '顶部对齐保留人物头部');
          } else {
            assert.equal(art.stageClippedPixels, 0, `${art.name} 完整位于统一内部绘图区`);
            assert.equal(art.clippedPixels, 0, `${art.name} 所有非透明像素完整位于卡片图片区`);
          }
          assert.equal(art.weaponDecorationOverlap, 0, `${art.name} 武器不被星级装饰遮挡`);
        }
        for (const frame of layout.frames) {
          assert.ok(Math.abs(frame.height - layout.frames[0].height) < .1 && Math.abs(frame.height - 184) < 1, '四类卡片统一使用星铁现有的 184px 图片框');
          assert.ok(frame.artHeight >= frame.height - 4 && frame.artHeight <= frame.height, '内部绘图区使用完整图片区高度');
          assert.equal(frame.artTop, 0, '图片从卡片顶部开始，类型标签不占据图片空间');
          assert.ok(Math.abs(frame.datesGap - 8) < .1, '日期紧接 UP 名单，允许 DPI 换算的亚像素误差');
          assert.ok(frame.labelLayer > 0, '类型标签叠加在图片上方');
        }
        for (const title of layout.titles) {
          assert.equal(title.whiteSpace, 'nowrap'); assert.equal(title.overflow, 'ellipsis');
          assert.equal(title.text, title.starrail ? title.full.split(/[•·・]/, 1)[0].trim() || title.full : title.full); assert.ok(title.font >= 11 && title.font <= title.maximum);
          assert.equal(title.height, 24, '统一单行标题区高度');
          if (title.textWidth > title.width) assert.equal(title.font, 11, '先缩至可读下限，再省略超长文字');
        }
        for (const up of layout.upNames) {
          assert.equal(up.whiteSpace, 'nowrap'); assert.equal(up.overflow, 'hidden'); assert.equal(up.textOverflow, 'ellipsis');
          assert.ok(up.height <= up.lineHeight + 1, 'UP 名称始终单行，超长省略，悬停保留完整名称');
          assert.equal(up.full, up.text);
        }
        for (let index = 0; index < 6; index += 3) assert.ok(layout.frames.slice(index, index + 3).every(frame => Math.abs(frame.upTop - layout.frames[index].upTop) < .1), 'UP 行不随标题长度错位');
        for (const row of layout.rows) {
          assert.equal(row.cards.length, 3);
          assert.ok(row.cards.every(card => Math.abs(card.top - row.cards[0].top) < 1), '三卡必须横排');
          assert.ok(row.cards.every(card => Math.abs(card.width - row.cards[0].width) < 1 && card.height >= 280 && card.height <= 340), '三卡等宽且高度紧凑');
        }
        if (w >= 1280) { assert.equal(layout.rows[0].top, layout.rows[1].top); assert.ok(layout.rows.flatMap(row => row.cards).every(card => card.bottom <= h && card.right <= w), '六卡首屏完整可见'); }
        const measureContent = () => browser.execute(() => {
          const content = document.querySelector('.content'), rect = content.getBoundingClientRect(), style = getComputedStyle(content), header = content.querySelector('.page-header').getBoundingClientRect();
          return { left: rect.left, right: rect.right, width: rect.width, maxWidth: style.maxWidth, paddingTop: style.paddingTop, paddingLeft: style.paddingLeft, paddingRight: style.paddingRight, headerTop: header.top - rect.top };
        });
        await browser.execute(() => { document.querySelector('.main-scroll').scrollTop = 0; });
        const home = await measureContent();
        await click('[aria-label="进入原神"]');
        const records = await measureContent();
        for (const key of ['left', 'right', 'width', 'headerTop']) assert.ok(Math.abs(home[key] - records[key]) < .1, `${w}px 首页与抽卡页 ${key} 相同`);
        for (const key of ['maxWidth', 'paddingTop', 'paddingLeft', 'paddingRight']) assert.equal(home[key], records[key], `${w}px 首页与抽卡页 ${key} 相同`);
        assert.equal(home.maxWidth, '1600px');
        await click('.home-nav');
        layout.pageAlignment = { home, records };
        layouts.push(layout);
        await screenshot(`${theme}-${w}`);
      }
    }
    return layouts;
  });
  await check('标题按可用宽度缩字：最低 11px 后省略，恢复空间自动恢复字号', async () => {
    const before = await browser.execute(() => {
      const title = document.querySelector('.home-banner h3');
      const initial = { width: title.style.width, name: title.title };
      title.style.width = '28px'; return initial;
    });
    try {
      await wait(() => browser.execute(() => parseFloat(getComputedStyle(document.querySelector('.home-banner h3')).fontSize) === 11), '标题缩至可读下限');
      assert.equal(await browser.$('.home-game-genshin .home-banner:first-child h3').getAttribute('title'), before.name);
    } finally { await browser.execute(width => { document.querySelector('.home-banner h3').style.width = width; }, before.width); }
    await wait(() => browser.execute(() => { const s = getComputedStyle(document.querySelector('.home-banner h3')); return parseFloat(s.fontSize) === parseFloat(s.getPropertyValue('--home-title-max')); }), '恢复可用宽度后恢复字号');
    return { minimumFont: 11, restored: true, fullNamePreserved: true };
  });
  await check('首页往返保留账号、卡池、视图、搜索与星级，并可进入星铁和工具设置', async () => {
    await click('[aria-label="进入原神"]'); await click('.banner-tabs button:first-child'); await click('.view-switch button:last-child');
    await browser.$('[role="combobox"][aria-label="选择账号"]').scrollIntoView({ block: 'nearest' });
    await browser.execute(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await click('[role="combobox"][aria-label="选择账号"]');
    await browser.keys(Key.ArrowDown); await browser.keys(Key.Enter);
    assert.match(await browser.$('[role="combobox"][aria-label="选择账号"]').getText(), /100000002/);
    await browser.$('.search-field input').setValue('合成');
    const before = await browser.$('.content').getText();
    await click('.home-nav'); await click('[aria-label="进入原神"]');
    assert.equal(await browser.$('.search-field input').getValue(), '合成'); assert.equal(await browser.$('.content').getText(), before);
    await click('.home-nav'); await click('[aria-label="进入崩坏：星穹铁道"]'); await browser.$('.summary-grid').waitForExist();
    await click('.tools-nav'); assert.match(await browser.$('h1').getText(), /工具/);
    await click('.settings-nav:not(.home-nav):not(.tools-nav)'); assert.match(await browser.$('h1').getText(), /设置/);
    await click('.home-nav');
  });
  await check('首页已打开时跨越开始与结束边界，焦点恢复立即重算', async () => {
    const end = Math.min(...expected.genshin.cards.map(card => card.end).filter(Boolean));
    const atEnd = currentHomeBanners(fixture.bannerLibrary, 'genshin', end);
    await browser.execute(time => { window.__realNow = Date.now; Date.now = () => time; dispatchEvent(new Event('focus')); }, end);
    await wait(() => browser.execute(total => document.querySelectorAll('.home-game:first-child .home-banner').length === total, atEnd.cards.length), '结束边界移除卡池');
    const start = Math.min(...expected.genshin.cards.map(card => card.start));
    const atStart = currentHomeBanners(fixture.bannerLibrary, 'genshin', start);
    await browser.execute(time => { Date.now = () => time; dispatchEvent(new Event('focus')); }, start);
    await wait(() => browser.execute(total => document.querySelectorAll('.home-game:first-child .home-banner').length === total, atStart.cards.length), '开始边界出现卡池');
    await browser.execute(() => { Date.now = window.__realNow; dispatchEvent(new Event('focus')); });
    await browser.$('.home-game:first-child .home-banner:first-child').waitForExist();
  });
  await check('异步图片就绪后反复快速切换，缓存复用且没有新增解码或黑屏', async () => {
    await wait(() => browser.execute(() => !document.querySelector('.home-placeholder') || [...document.querySelectorAll('.home-placeholder')].every(e => !e.textContent.includes('加载中'))), '图片完成或正常回退', 120000);
    await click('[aria-label="进入原神"]');
    await wait(() => browser.execute(() => window.__castoricePerformance.snapshot().imageUsage.running === 0), '记录页冷加载完成', 120000);
    await click('.home-nav');
    await wait(() => browser.execute(() => window.__castoricePerformance.snapshot().imageUsage.running === 0), '其他页面在途图片完成', 120000);
    const before = await browser.execute(() => window.__castoricePerformance.snapshot());
    const initialReady = (await browser.$$('.home-art img')).length;
    const frames = [];
    for (let i = 0; i < 8; i++) {
      await click('[aria-label="进入原神"]'); await click('.home-nav');
      const frame = await browser.execute(() => new Promise(resolve => requestAnimationFrame(() => resolve({ total: document.querySelectorAll('.home-art').length, ready: [...document.querySelectorAll('.home-art img')].filter(img => img.complete && img.naturalWidth > 0).length }))));
      assert.equal(frame.ready, initialReady, '返回首页的首帧复用已解码图片'); frames.push(frame);
    }
    await pause(200);
    const after = await browser.execute(() => window.__castoricePerformance.snapshot());
    // Failures may retry on mount; successful cached resources must not decode again.
    assert.equal(after.decoding.count, before.decoding.count);
    assert.equal(await browser.$('.home-content').isDisplayed(), true);
    assert.deepEqual(await browser.execute(() => window.__qaErrors), []);
    await size(1648, 927); await screenshot('final-current');
    await click('[aria-label="打开外观工作台"]'); await click('.preset-option:has(.thumb-canvas)'); await click('[aria-label="关闭外观工作台"]');
    await screenshot('current-dark');
    await browser.execute(() => { const main = document.querySelector('.main-scroll'); main.scrollTop = main.scrollHeight; });
    await screenshot('current-bottom');
    await browser.execute(() => { document.querySelector('.main-scroll').scrollTop = 0; });
    return { before, after, frames, readyImages: (await browser.$$('.home-art img')).length };
  });
  await check('现有背景设置继续生效：面板图片透明度与柔焦随滑块变化', async () => {
    const background = `data:image/png;base64,${(await readFile(path.join(root, 'public/game-icons/genshin.png'))).toString('base64')}`;
    await browser.execute(image => { window.desktop.chooseImage = async () => image; }, background);
    await click('[aria-label="打开外观工作台"]'); await click('.preset-option:has(.thumb-canvas)');
    await click('.appearance-image button:first-of-type');
    await wait(() => browser.execute(() => document.querySelector('.app-shell').classList.contains('has-art')), '背景加载');
    const sliders = await browser.$$('.appearance-slider input');
    await sliders[0].scrollIntoView({ block: 'nearest' }); await sliders[0].click(); await browser.keys(Key.Home);
    await wait(() => browser.execute(() => Number(getComputedStyle(document.querySelector('.home-game'), '::after').opacity) === 0), '图片透明度为零');
    await browser.keys(Key.End);
    await wait(() => browser.execute(() => Number(getComputedStyle(document.querySelector('.home-game'), '::after').opacity) === 1), '图片透明度恢复');
    await sliders[3].scrollIntoView({ block: 'nearest' }); await sliders[3].click(); await browser.keys(Key.Home);
    for (let n = 0; n < 5; n++) await browser.keys(Key.ArrowRight);
    await wait(() => browser.execute(() => getComputedStyle(document.querySelector('.home-game'), '::after').filter === 'blur(5px)'), '图片柔焦');
    await click('[aria-label="关闭外观工作台"]');
    return { opacityChanges: [0, 1], blur: 5 };
  });
  if (sourceExe) await check('卡池离线时重启复用原生磁盘图片缓存，缓存文件不重写', async () => {
    const cache = path.join(dataDirectory, 'image-cache');
    const files = (await readdir(cache)).filter(file => file.endsWith('.image'));
    const times = await Promise.all(files.map(async file => [file, (await stat(path.join(cache, file))).mtimeMs]));
    const ready = (await browser.$$('.home-art img')).length;
    await closeSession(); await pause(1000); await openSession();
    await wait(() => browser.execute(count => document.querySelectorAll('.home-art img').length >= count, ready), '磁盘缓存图片', 20000);
    for (const [file, time] of times) assert.equal((await stat(path.join(cache, file))).mtimeMs, time);
    return { files: files.length, readyImages: ready };
  });
  await check('断网且无图片缓存时保留所有名称和时间，并显示默认占位', async () => {
    await click('.settings-nav:not(.home-nav):not(.tools-nav)');
    await browser.execute(() => { window.desktop.cachedImage = async () => { throw Error('模拟完全离线且无图片缓存'); }; });
    // Reloading the renderer clears only memory cache, retaining the test archive.
    if (sourceExe) {
      // Install the fault before React loads using the WebDriver CDP preload command.
      await browser.sendCommandAndGetResult('Page.addScriptToEvaluateOnNewDocument', { source: `Object.defineProperty(window,'desktop',{configurable:true,get(){return this.__offlineDesktop},set(v){v.cachedImage=async()=>{throw Error('模拟离线')};this.__offlineDesktop=v}});` });
      await browser.refresh(); await browser.$('.home-content').waitForExist();
    } else {
      await browser.sendCommandAndGetResult('Page.addScriptToEvaluateOnNewDocument', { source: `window.desktop.cachedImage=async()=>{throw Error('模拟离线')};` });
      await browser.refresh(); await browser.$('.home-content').waitForExist();
    }
    await wait(() => browser.execute(() => document.querySelectorAll('.home-art .home-placeholder').length === document.querySelectorAll('.home-art').length), '缺图占位');
    assert.equal((await browser.$$('.home-banner')).length, expected.genshin.cards.length + expected.starrail.cards.length);
    await screenshot('offline-placeholders');
  });
  if (sourceExe) {
    await check('最终 EXE 内部版本与界面一致，合成档案保存后记录未丢失', async () => {
      const manifest = JSON.parse(await readFile(path.join(path.dirname(path.resolve(root, sourceExe)), 'release-manifest.json'), 'utf8'));
      await browser.$('.version').scrollIntoView({ block: 'nearest' });
      assert.equal(await browser.$('.version span:last-child').getText(), 'v' + manifest.version);
      await closeSession(); const saved = JSON.parse(await readFile(path.join(dataDirectory, 'state.json'), 'utf8'));
      assert.deepEqual(saved.accounts.map(a => a.records.map(r => [r.id, r.isUp, r.time])), fixture.accounts.map(a => a.records.map(r => [r.id, r.isUp, r.time])));
      const cache = await readdir(path.join(dataDirectory, 'image-cache')).catch(() => []);
      return { version: manifest.version, imageCacheFiles: cache.length, accountCount: saved.accounts.length };
    });
  }
  results.passed = true;
} catch (error) { results.error = String(error.stack); if (browser) await screenshot('failure').catch(() => {}); throw error; }
finally {
  await closeSession().catch(() => {});
  for (const child of children.reverse()) if (child.exitCode === null && child.pid) await runFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }).catch(() => {});
  await writeFile(path.join(runRoot, 'results.json'), JSON.stringify(results, null, 2)); console.log(runRoot);
}
