/** Synthetic IPC, real React/browser rendering. No Pixiv pixels or user profiles. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { remote } from 'webdriverio';
import { emptyState } from '../src/core/index.ts';
import { checkPreviewPan } from './pixiv-preview-pan.mjs';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const runRoot = path.join(root, '.qa', `pixiv-ui-${Date.now()}`); await mkdir(runRoot, { recursive: true });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function wait(fn, label, timeout = 10000) { const end = Date.now() + timeout; while (Date.now() < end) { if (await fn()) return; await pause(50); } throw Error(label + '超时'); }
async function port() { const server = createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); const value = server.address().port; await new Promise(resolve => server.close(resolve)); return value; }
const children = [], checks = []; let browser;
function start(exe, args) { const child = spawn(exe, args, { cwd: root, windowsHide: true, stdio: 'ignore' }); children.push(child); }
async function check(name, callback) { const detail = await callback(); checks.push({ name, detail }); console.log(name); }
const fixture = emptyState(); fixture.settings.appearanceIntroSeen = true; fixture.settings.background = '';
try {
  const vitePort = await port(), origin = `http://127.0.0.1:${vitePort}/`;
  start(process.execPath, ['--input-type=module', '-e', `import {createServer} from 'vite';const server=await createServer({server:{host:'127.0.0.1',port:${vitePort},watch:{ignored:['**/.qa/**','**/target/**']}}});await server.listen();`]);
  await wait(async () => { try { return (await fetch(origin)).ok; } catch { return false; } }, '前端服务');
  const args = ['--headless=new', '--window-size=1648,1060', `--user-data-dir=${path.join(runRoot, 'browser')}`];
  const classic = { 'wdio:enforceWebDriverClassic': true };
  if (process.platform === 'win32') {
    const driverPort = await port();
    start(path.join(root, '.tools/edge-driver/msedgedriver.exe'), [`--port=${driverPort}`]);
    await wait(async () => { try { return (await fetch(`http://127.0.0.1:${driverPort}/status`)).ok; } catch { return false; } }, 'Edge WebDriver');
    browser = await remote({
      hostname: '127.0.0.1', port: driverPort, path: '/', logLevel: 'silent',
      capabilities: { browserName: 'MicrosoftEdge', ...classic, 'ms:edgeOptions': { args } },
    });
  } else {
    const binary = process.env.CASTORICE_CHROME_BINARY;
    const chromeOptions = binary ? { args, binary } : { args };
    browser = await remote({
      logLevel: 'silent',
      capabilities: { browserName: 'chrome', ...classic, 'goog:chromeOptions': chromeOptions },
    });
  }
  await browser.sendCommandAndGetResult('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await browser.sendCommandAndGetResult('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__qaErrors=[];addEventListener('error',e=>window.__qaErrors.push(e.message));addEventListener('unhandledrejection',e=>window.__qaErrors.push(String(e.reason)));
    const placeholderCase=new URLSearchParams(location.search).get('placeholder-case');
    window.__mock={calls:[],completed:[],events:[],lists:[],searches:0,shown:[],refills:[],released:[],cancelled:[],regularDelay:750,thumbDelay:20,initialDelays:placeholderCase?[20,20,20]:[50,1300,3200],fail:placeholderCase==='failure',hold:placeholderCase==='loading',pending:[]};
    window.__fixture=${JSON.stringify(fixture)};
    window.desktop={loadState:async()=>window.__fixture,saveState:async s=>{window.__fixture=s},ready:async()=>{},setTitle:async()=>{},fetchBannerUpdates:async()=>{throw Error('离线')},onBeforeClose:()=>()=>{},onSyncProgress:()=>()=>{},onSyncAddress:()=>()=>{},onAppUpdateProgress:()=>()=>{},onAppUpdateInstallError:()=>()=>{},cachedImage:async()=>{throw Error('无合成游戏图片')},fetchAppRelease:async()=>null,openExternal:async url=>{window.__mock.opened=url},fpsStatus:async()=>({available:false}),githubSyncStatus:async()=>({target:{repository:'',branch:'main',path:''},tokenConfigured:false}),githubTokenStatus:async()=>false};
    window.__TAURI_INTERNALS__={convertFileSrc:(key)=>'data:image/svg+xml;charset=utf-8,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="480" height="320"><rect width="480" height="320" fill="#584975"/><circle cx="240" cy="150" r="85" fill="#d0b77d"/><text x="18" y="300" fill="white">Synthetic '+key+'</text></svg>'),invoke:async(command,args)=>{
      const m=window.__mock;
      if(command==='diagnostic_event'){m.events.push({event:args.event,metrics:args.metrics,at:performance.now()});return;}
      if(command==='gallery_list'){window.isTauri=true;m.lists.push(args.refresh);if(args.refresh)await new Promise(r=>setTimeout(r,4000));return {ids:['1','2','3','4','5'],source:'local',cached:['1','2','3','4'],recent:['1']};}
      if(command==='gallery_discover'){m.searches++;await new Promise(r=>setTimeout(r,4000));return {ids:[],source:'local'};}
      if(command==='gallery_record_shown'){m.shown.push(...args.ids);return;}
      if(command==='gallery_replenish'){m.refills.push({at:performance.now(),loaded:[...document.querySelectorAll('.pixiv-gallery-card > img')].filter(i=>i.naturalWidth>0).length});return;}
      if(command==='gallery_cancel'){m.cancelled.push(args.taskId);return;}
      if(command==='gallery_release'){m.released.push(args.lease);return;}
      if(command==='gallery_image'){m.calls.push({...args,at:performance.now()});const delay=args.regular?m.regularDelay:(m.initialDelays.shift()??m.thumbDelay);const fail=m.fail;if(m.hold)await new Promise(r=>m.pending.push(r));else await new Promise(r=>setTimeout(r,delay));if(fail)throw Error('HTTP 403');m.completed.push({...args,at:performance.now()});return {id:args.id,title:'合成作品 '+args.id,artist:'合成画师',key:args.id,lease:crypto.randomUUID(),width:480,height:320};}
      throw Error('unexpected '+command);
    }};
  ` });
  await browser.url(origin); await browser.$('.pixiv-gallery').waitForExist({ timeout: 20000 });
  await check('缓存优先且逐张显示，50ms 图片不等待 3200ms 慢图和后台更新', async () => {
    await wait(() => browser.execute(() => document.querySelectorAll('.pixiv-gallery-card > img').length === 1 && document.querySelector('.pixiv-gallery-card > img').naturalWidth > 0), '首张独立显示');
    const partial = await browser.execute(() => ({ calls: window.__mock.calls, pending: document.querySelectorAll('.pixiv-gallery-card:disabled').length, busy: document.querySelector('.pixiv-gallery-grid').getAttribute('aria-busy'), first: window.__mock.events.find(e => e.event === 'gallery.first') }));
    assert.equal(partial.calls.length, 3); assert.ok(partial.calls.every(c => c.cachedOnly && !c.regular));
    assert.equal(partial.pending, 2); assert.equal(partial.busy, 'true'); assert.ok(partial.first);
    assert.equal(await browser.execute(() => window.__mock.refills.length), 0);
    await wait(() => browser.execute(() => document.querySelectorAll('.pixiv-gallery-card > img').length === 2), '第二张独立显示');
    assert.equal(await browser.$('.pixiv-gallery-grid').getAttribute('aria-busy'), 'true');
    return { firstMs: partial.first.metrics.ms, simulatedDelaysMs: [50, 1300, 3200], cachedOnly: true };
  });
  await wait(() => browser.execute(() => document.querySelectorAll('.pixiv-gallery-card > img').length === 3 && [...document.querySelectorAll('.pixiv-gallery-card > img')].every(img => img.naturalWidth > 0)), '缩略图');
  await check('真实 onLoad 写入展示历史，首批与既有发现完成后才执行一次后台补充', async () => {
    await wait(() => browser.execute(() => window.__mock.refills.length === 1), '后台补充');
    const detail = await browser.execute(() => ({ shown: window.__mock.shown, refill: window.__mock.refills[0], lastReady: Math.max(...window.__mock.completed.map(c => c.at)), first: window.__mock.events.find(e => e.event === 'gallery.first') }));
    assert.equal(detail.shown.length, 3); assert.equal(detail.refill.loaded, 3);
    assert.ok(detail.refill.at > detail.lastReady); assert.ok(detail.refill.at > detail.first.at);
    return detail;
  });
  await check('首批仅三张缩略图，普通重渲染不换图', async () => {
    const before = await browser.execute(() => ({ ids: [...document.querySelectorAll('.pixiv-gallery-card')].map(e => e.dataset.artworkId), calls: window.__mock.calls.length }));
    await browser.execute(() => { dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')); }); await pause(100);
    assert.deepEqual(await browser.execute(() => [...document.querySelectorAll('.pixiv-gallery-card')].map(e => e.dataset.artworkId)), before.ids);
    assert.equal(await browser.execute(() => window.__mock.calls.filter(c => c.regular).length), 0); return before;
  });
  await check('快速点击 25 次只换一批，尾批两件与首批不重复', async () => {
    const first = await browser.execute(() => [...document.querySelectorAll('.pixiv-gallery-card')].map(e => e.dataset.artworkId));
    await browser.execute(() => { window.__mock.thumbDelay = 1200; const button = document.querySelector('.pixiv-gallery-heading button'); for(let i=0;i<25;i++)button.click(); });
    await wait(() => browser.execute(() => document.querySelector('.pixiv-gallery-heading button').getAttribute('aria-busy') === 'true'), '按钮加载状态');
    const loading = await browser.execute(() => {
      const icon = document.querySelector('.pixiv-gallery-heading button svg');
      return { animation: getComputedStyle(icon).animationName, status: !!document.querySelector('.pixiv-gallery-status'), ids: [...document.querySelectorAll('.pixiv-gallery-card')].map(e => e.dataset.artworkId) };
    });
    assert.equal(loading.animation, 'spin'); assert.equal(loading.status, false); assert.deepEqual(loading.ids, first);
    await wait(() => browser.execute(() => document.querySelectorAll('.pixiv-gallery-card').length === 2 && document.querySelector('.pixiv-gallery-grid').getAttribute('aria-busy') === 'false'), '尾批');
    assert.equal(await browser.execute(() => document.querySelector('.pixiv-gallery-heading button').getAttribute('aria-busy')), 'false');
    assert.equal(await browser.execute(() => getComputedStyle(document.querySelector('.pixiv-gallery-heading button svg')).animationName), 'none');
    assert.equal(await browser.$('.pixiv-gallery-status').isExisting(), false);
    await browser.execute(() => { window.__mock.thumbDelay = 20; });
    const second = await browser.execute(() => [...document.querySelectorAll('.pixiv-gallery-card')].map(e => e.dataset.artworkId)); assert.equal(new Set([...first,...second]).size,5);
    assert.equal(await browser.execute(() => window.__mock.calls.filter(c=>!c.regular).length),5); return second;
  });
  await check('大图下载中关闭，晚到响应不重开预览且释放租约', async () => {
    await browser.$('.pixiv-gallery-card:first-child').click(); await browser.$('.pixiv-preview[open]').waitForExist();
    assert.match(await browser.$('.pixiv-preview-stage').getText(), /正在加载/);
    await browser.$('[aria-label="关闭大图预览"]').click(); await pause(950);
    assert.equal(await browser.$('.pixiv-preview').isExisting(), false);
    assert.ok(await browser.execute(() => window.__mock.cancelled.length > 0 && window.__mock.released.length > 0));
  });
  await check('regular 解码、标题画师、缩放、自适应、原作品链接和 Escape', async () => {
    await browser.execute(() => { window.__mock.regularDelay = 20; }); await browser.$('.pixiv-gallery-card:first-child').click();
    await wait(() => browser.execute(() => document.querySelector('.pixiv-preview img')?.naturalWidth > 0 && !document.querySelector('.pixiv-preview-stage [role="status"]')), 'regular 解码');
    assert.match(await browser.$('.pixiv-preview header').getText(), /合成作品.*合成画师/s);
    await browser.$('[aria-label="放大"]').click(); assert.equal(await browser.$('.pixiv-zoom').getAttribute('style').then(s=>s.includes('600px')),true);
    await browser.$('.pixiv-preview-toolbar button:first-child').click(); assert.equal(await browser.$('.pixiv-fit').isExisting(),true);
    await browser.$('.pixiv-source').click(); assert.match(await browser.execute(() => window.__mock.opened), /^https:\/\/www.pixiv.net\/artworks\/\d+$/);
    await browser.keys('Escape'); await wait(async()=>!await browser.$('.pixiv-preview').isExisting(),'Escape 关闭');
  });
  await check('大图双轴拖动、移出松手、边界回拖、失焦取消、自适应和小图', async () => {
    await browser.$('.pixiv-gallery-card:first-child').click();
    await wait(() => browser.execute(() => document.querySelector('.pixiv-preview img')?.naturalWidth > 0 && !document.querySelector('.pixiv-preview-stage [role="status"]')), '拖动前大图解码');
    const detail = await checkPreviewPan(browser);
    await browser.keys('Escape');
    await browser.$('.pixiv-gallery-card:first-child').click();
    await wait(() => browser.execute(() => document.querySelector('.pixiv-fit')?.naturalWidth > 0), '重新打开自适应');
    assert.equal(await browser.$('.pixiv-preview-stage').getAttribute('data-dragging'), 'false');
    await browser.keys('Escape');
    return { ...detail, reopenReset: true };
  });
  await check('失败换批保留当前图，首页其他操作仍响应', async () => {
    const before = await browser.execute(() => [...document.querySelectorAll('.pixiv-gallery-card')].map(e => e.dataset.artworkId)); await browser.execute(() => { window.__mock.fail=true; });
    await browser.$('.pixiv-gallery-heading button').click(); await wait(() => browser.execute(() => document.querySelector('.pixiv-gallery-status').textContent.includes('已保留')), '失败提示');
    assert.equal(await browser.execute(() => getComputedStyle(document.querySelector('.pixiv-gallery-heading button svg')).animationName), 'none');
    assert.deepEqual(await browser.execute(() => [...document.querySelectorAll('.pixiv-gallery-card')].map(e => e.dataset.artworkId)),before);
    await browser.$('.game-nav:nth-of-type(2)').click(); await browser.$('[aria-label="首页"]').click(); await browser.$('.pixiv-gallery').waitForExist();
  });
  await check('深浅主题与 1280/1648 宽度布局、无未处理异常', async () => {
    const layouts=[];
    for(const palette of ['midnight','rose']) for(const width of [1280,1648]) {
      await browser.setWindowSize(width,1000); await browser.execute(p=>{document.querySelector('.app-shell').className=document.querySelector('.app-shell').className.replace(/palette-\w+/, 'palette-'+p);},palette);
      await browser.$('.pixiv-gallery').scrollIntoView();
      layouts.push(await browser.execute(()=>({overflow:document.documentElement.scrollWidth>innerWidth, games:document.querySelectorAll('.home-game').length, gallery:document.querySelector('.pixiv-gallery').getBoundingClientRect().width})));
      await browser.saveScreenshot(path.join(runRoot,`${palette}-${width}.png`));
    }
    assert.ok(layouts.every(row=>!row.overflow&&row.games===2&&row.gallery>0)); assert.deepEqual(await browser.execute(()=>window.__qaErrors),[]);
    assert.deepEqual(await browser.execute(() => window.__mock.lists), [false, true]);
    assert.equal(await browser.execute(() => window.__mock.searches), 1); return layouts;
  });
  const placeholderSelector = '.pixiv-placeholder', characterSelector = '.pixiv-placeholder-character';
  async function capturePlaceholders(state) {
    const layouts = [];
    const closeNotice = await browser.$('.toast [aria-label="关闭提示"]');
    await closeNotice.waitForExist(); await closeNotice.click();
    for (const palette of ['midnight', 'rose']) for (const width of [1648, 1280, 840]) {
      await browser.setWindowSize(width, 1000);
      await browser.execute(p => { const shell = document.querySelector('.app-shell'); shell.className = shell.className.replace(/palette-\w+/, 'palette-' + p); }, palette);
      await browser.$('.pixiv-gallery').scrollIntoView();
      await pause(240); // Let the existing theme transitions settle before the screenshot.
      const layout = await browser.execute(() => ({
        overflow: document.documentElement.scrollWidth > innerWidth,
        columns: getComputedStyle(document.querySelector('.pixiv-gallery-grid')).gridTemplateColumns.split(' ').length,
        cards: [...document.querySelectorAll('.pixiv-gallery-card')].map(card => {
          const character = card.querySelector('.pixiv-placeholder-character');
          if (!character) return { fits: true };
          const c = card.getBoundingClientRect(), a = character.getBoundingClientRect();
          return { fits: a.width > 0 && a.width <= 112.1 && a.height <= 100.1 && a.left >= c.left && a.right <= c.right && a.top >= c.top && a.bottom < c.bottom, character: a.toJSON(), card: c.toJSON() };
        }),
      }));
      assert.equal(layout.overflow, false); assert.ok(layout.cards.every(card => card.fits), JSON.stringify({ palette, width, ...layout }));
      const screenshot = `placeholder-${state}-${palette}-${width}.png`;
      const clip = await browser.execute(() => { const { x, y, width, height } = document.querySelector('.pixiv-gallery').getBoundingClientRect(); return { x, y, width, height, scale: 1 }; });
      const capture = await browser.sendCommandAndGetResult('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, clip });
      await writeFile(path.join(runRoot, screenshot), Buffer.from(capture.data, 'base64'));
      if (width === 1648) await browser.saveScreenshot(path.join(runRoot, `home-${state}-${palette}.png`));
      layouts.push({ palette, width, screenshot, ...layout });
    }
    for (const { width, columns } of layouts) {
      assert.equal(columns, width === 840 ? 2 : 3, `画廊列数，窗口宽度 ${width}px`);
    }
    assert.deepEqual(await browser.execute(() => window.__qaErrors), []);
    return layouts;
  }
  await check('用户指定的本地透明 PNG 占位与逐张替换、深浅主题、两列和三列卡片', async () => {
    await browser.url(origin + '?placeholder-case=loading');
    await browser.$(placeholderSelector).waitForExist();
    assert.equal(await browser.$(placeholderSelector).getText(), '正在加载画作');
    await wait(() => browser.execute(() => window.__mock.pending.length === 3), '挂起缩略图');
    await browser.execute(() => window.__mock.pending.shift()());
    await wait(() => browser.execute(() => document.querySelectorAll('.pixiv-gallery-card > img').length === 1 && document.querySelector('.pixiv-gallery-card > img').naturalWidth > 0 && document.querySelectorAll('.pixiv-placeholder[data-state="loading"]').length === 2), '首图替换后其余继续占位');
    assert.equal(await browser.execute(selector => getComputedStyle(document.querySelector(selector)).animationName, characterSelector), 'pixiv-doze');
    assert.equal(await browser.execute(selector => document.querySelector(selector).getAttribute('aria-hidden'), characterSelector), 'true');
    await wait(() => browser.execute(() => [...document.querySelectorAll('.pixiv-placeholder-character')].every(img => img.complete && img.naturalWidth === 320 && img.naturalHeight === 320)), '占位素材解码');
    const artwork = await browser.execute(selector => {
      const img = document.querySelector(selector), canvas = document.createElement('canvas');
      canvas.width = canvas.height = 320;
      const context = canvas.getContext('2d'); context.drawImage(img, 0, 0);
      return { inline: img.src.startsWith('data:image/png;base64,'), alpha: context.getImageData(0, 0, 1, 1).data[3], fit: getComputedStyle(img).objectFit };
    }, characterSelector);
    assert.deepEqual(artwork, { inline: true, alpha: 0, fit: 'contain' });
    return capturePlaceholders('loading');
  });
  await check('减少动态效果时停止角色浮动，完成后全部占位被正常画作替换', async () => {
    await browser.sendCommandAndGetResult('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    assert.equal(await browser.execute(selector => getComputedStyle(document.querySelector(selector)).animationName, characterSelector), 'none');
    await browser.sendCommandAndGetResult('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await browser.execute(() => { window.__mock.hold = false; window.__mock.pending.splice(0).forEach(resolve => resolve()); });
    await wait(() => browser.execute(() => document.querySelectorAll('.pixiv-gallery-card > img').length === 3 && [...document.querySelectorAll('.pixiv-gallery-card > img')].every(img => img.naturalWidth > 0) && !document.querySelector('.pixiv-placeholder')), '全部替换');
    await browser.$('.pixiv-gallery').saveScreenshot(path.join(runRoot, 'placeholder-completed.png'));
  });
  await check('真实下载失败进入静态角色占位，深浅主题与窄卡片无溢出', async () => {
    await browser.url(origin + '?placeholder-case=failure');
    await wait(() => browser.execute(() => document.querySelectorAll('.pixiv-gallery-card .pixiv-placeholder[data-state="unavailable"]').length === 3), '失败占位');
    assert.equal(await browser.execute(selector => document.querySelector(selector).lastElementChild.textContent, placeholderSelector), '画作暂不可用');
    assert.equal(await browser.execute(selector => getComputedStyle(document.querySelector(selector)).animationName, characterSelector), 'none');
    return capturePlaceholders('unavailable');
  });
  await check('图片解码失败也保留静态角色，成功卡片不受影响', async () => {
    await browser.url(origin);
    await wait(() => browser.execute(() => document.querySelectorAll('.pixiv-gallery-card > img').length === 3 && [...document.querySelectorAll('.pixiv-gallery-card > img')].every(img => img.naturalWidth > 0)), '解码失败前正常画作');
    await browser.execute(() => { document.querySelector('.pixiv-gallery-card > img').src = 'data:image/png;base64,broken'; });
    await wait(() => browser.execute(() => document.querySelector('.pixiv-placeholder[data-state="unavailable"]') && document.querySelectorAll('.pixiv-gallery-card > img').length === 2), '解码失败回退');
    assert.equal(await browser.$(placeholderSelector).getText(), '画作暂不可用');
    assert.equal(await browser.execute(selector => getComputedStyle(document.querySelector(selector)).animationName, characterSelector), 'none');
    assert.deepEqual(await browser.execute(() => window.__qaErrors), []);
  });
  const illustration = await readFile(path.join(root, 'src/assets/castorice-dozing.png'));
  await browser.url('data:text/html;charset=utf-8,' + encodeURIComponent('<style>body{margin:0}img{display:block}</style><img width="400" height="400" src="data:image/png;base64,' + illustration.toString('base64') + '">'));
  await wait(() => browser.execute(() => document.querySelector('img')?.naturalWidth > 0), '插画预览解码');
  await browser.$('img').saveScreenshot(path.join(runRoot, 'castorice-illustration-detail.png'));
  await writeFile(path.join(runRoot,'result.json'),JSON.stringify({passed:true,checks},null,2)); console.log(`通过 ${checks.length} 组 UI 检查；${runRoot}`);
} catch(error) { const page = browser ? await browser.execute(()=>({url:location.href,text:document.body.innerText,errors:window.__qaErrors})).catch(()=>null) : null; await writeFile(path.join(runRoot,'result.json'),JSON.stringify({passed:false,checks,error:String(error),page},null,2)); console.error(page); throw error; }
finally { if(browser)await browser.deleteSession().catch(()=>{}); for(const child of children.reverse())child.kill(); }
