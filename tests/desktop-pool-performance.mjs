import assert from 'node:assert/strict';
import { mkdir, copyFile, readFile, writeFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

export async function runPoolPerformanceAcceptance(ctx) {
  const baseline = process.argv.includes('--pool-performance-baseline');
  const { check, project, runRoot, sourceExe, fixture, startSession, closeSession, waitFor, clickText, takeScreenshot, visiblePageHealthy } = ctx;
  await check('卡池性能专项：双游戏大量记录切换动画、缓存头像无文字闪烁且不重复 IPC、分页及自定义头像', async () => {
    const directory = path.join(runRoot, '卡池性能 合成档案');
    const data = path.join(directory, 'CastoriceWish_Data');
    const cache = path.join(data, 'image-cache');
    const exe = path.join(directory, path.basename(sourceExe));
    const state = JSON.parse(fixture);
    state.accounts = [];
    state.settings.background = '';
    state.settings.avatarOverrides = {};
    const cacheFiles = [];
    await mkdir(cache, { recursive: true }); await copyFile(sourceExe, exe);
    const custom = `data:image/png;base64,${(await readFile(path.join(project, 'public/game-icons/genshin.png'))).toString('base64')}`;
    const expected = {};
    for (const game of ['genshin', 'starrail']) {
      const types = game === 'genshin' ? ['301', '302', '200'] : ['11', '12', '1'];
      const account = { game, uid: '100000001', timezone: 8, lang: 'zh-cn', records: [] };
      expected[game] = [];
      for (let category = 0; category < 3; category++) {
        const itemId = `9000${category}`;
        const source = `https://pool-performance.invalid/${game}/${category}.png`;
        const png = await readFile(path.join(project, 'public/game-icons', `${game}.png`));
        const file = path.join(cache, `${createHash('sha256').update(source).digest('hex')}.image`);
        await writeFile(file, png); cacheFiles.push({ file, mtime: (await stat(file)).mtimeMs });
        state.settings.avatarOverrides[`${game}:${itemId}`] = source;
        let pity = 0;
        for (let i = 0; i < 12000 + category; i++) {
          const rank = i % 29 === 0 ? 5 : i % 10 === 0 ? 4 : 3;
          pity = rank === 5 ? 0 : pity + 1;
          account.records.push({ game, uid: account.uid, id: String(9000000000000000000n + BigInt(category * 20000 + i)), gachaType: types[category], itemId, name: `${game === 'genshin' ? '原神' : '星铁'}合成物品${category}`, itemType: category === 1 ? '光锥' : '角色', rank, time: '2026-10-01 12:00:00', ...(rank === 5 ? { isUp: i % 2 === 0 } : {}) });
        }
        expected[game].push({ pity, max: category === 1 ? 80 : 90, count: 12000 + category });
      }
      state.accounts.push(account);
    }
    await writeFile(path.join(data, 'state.json'), JSON.stringify(state));
    await startSession(exe, data);
    const browser = ctx.browser();
    if (!baseline) {
      const version = JSON.parse(await readFile(path.join(project, 'package.json'), 'utf8')).version;
      assert.ok((await browser.$('.version').getText()).includes(`v${version}`));
    }
    const motion = await browser.execute(() => {
      // The QA host requests reduced motion. Exercise normal width transitions without
      // changing Windows preferences or injecting an override for the progress being tested.
      const initialTransition = getComputedStyle(document.querySelector('.summary-card:last-child .progress > span')).transitionDuration;
      let disabledRules = 0;
      for (const sheet of document.styleSheets) for (const rule of sheet.cssRules) {
        if (rule instanceof CSSMediaRule && rule.conditionText.includes('prefers-reduced-motion')) { rule.media.mediaText = 'not all'; disabledRules++; }
      }
      window.__poolImageCalls = [];
      const native = window.desktop.cachedImage;
      window.desktop.cachedImage = (...args) => { window.__poolImageCalls.push(args); return native(...args); };
      return { systemReducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches, initialTransition, disabledRules };
    });
    if (motion.systemReducedMotion) assert.equal(motion.initialTransition, '0s', '尊重系统减少动态效果设置');
    const samples = [];
    for (const game of ['genshin', 'starrail']) {
      await clickText('.game-nav', game === 'genshin' ? '原神' : '崩坏：星穹铁道');
      for (let round = 0; round < 3; round++) {
        for (const category of [0, 1, 2, 0]) {
          const target = expected[game][category];
          const sample = await browser.execute(async (category, target) => {
            const calls = window.__poolImageCalls.length;
            const start = performance.now();
            let fallbackText = false;
            const observer = new MutationObserver(() => {
              if ([...document.querySelectorAll('.pull-card .avatar > span')].some(span => span.textContent.trim())) fallbackText = true;
            });
            observer.observe(document.querySelector('.record-section'), { subtree: true, childList: true });
            document.querySelectorAll('.banner-tabs button')[category].click();
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            observer.disconnect();
            const progress = document.querySelector('.summary-card:last-child .progress');
            const span = progress.firstElementChild;
            const images = [...document.querySelectorAll('.pull-card .avatar img')];
            return { elapsedMs: performance.now() - start, value: Number(progress.getAttribute('aria-valuenow')), transition: getComputedStyle(span).transitionDuration, widthPercent: parseFloat(span.style.width), paintedPercent: span.getBoundingClientRect().width / progress.getBoundingClientRect().width * 100, widthAnimationActive: span.getAnimations().some(animation => animation.transitionProperty === 'width' && animation.playState === 'running'), imageCount: images.length, readyImages: images.filter(image => image.complete && image.naturalWidth > 0).length, fallbackText, ipcCalls: window.__poolImageCalls.length - calls, target };
          }, category, target);
          assert.equal(sample.value, target.pity);
          if (!baseline) assert.equal(sample.transition, '0.3s', '当前已垫恢复原宽度过渡');
          if (!baseline) assert.equal(await browser.execute(() => getComputedStyle(document.querySelector('.pull-card .progress > span')).transitionDuration), '0.3s', '其他进度条保留动画');
          assert.ok(Math.abs(sample.widthPercent - target.pity / target.max * 100) < .001);
          const settledPaintedPercent = await browser.execute(async () => {
            const progress = document.querySelector('.summary-card:last-child .progress');
            const span = progress.firstElementChild;
            await Promise.all(span.getAnimations().map(animation => animation.finished));
            return span.getBoundingClientRect().width / progress.getBoundingClientRect().width * 100;
          });
          assert.ok(Math.abs(settledPaintedPercent - target.pity / target.max * 100) < .5, '动画完成后准确停在目标抽数');
          if (!baseline) assert.equal(sample.fallbackText, false);
          if (round > 0 && !baseline) { assert.equal(sample.ipcCalls, 0); assert.equal(sample.imageCount, 50); assert.equal(sample.readyImages, 50); }
          await waitFor(() => browser.execute(baseline => {
            const images = [...document.querySelectorAll('.pull-card .avatar img')];
            return images.length === 50 && (baseline ? images.slice(0, 2) : images).every(image => image.complete && image.naturalWidth > 0);
          }, baseline), '缓存头像完成解码');
          samples.push({ game, category, round, ...sample, settledPaintedPercent });
        }
      }
      if (!baseline) assert.ok(samples.some(sample => sample.game === game && sample.widthAnimationActive), '切换分类实际触发宽度动画');
      const paging = await browser.$('[aria-label="五星分页"]');
      await paging.$('button:last-child').click();
      assert.match(await paging.getText(), /第 2/);
      await clickText('.banner-tabs button', game === 'genshin' ? '武器 UP' : '光锥 UP');
      assert.match(await browser.$('[aria-label="五星分页"]').getText(), /第 1/);
      // Exercise the full records table, its cached rank buckets and pagination.
      await clickText('.view-switch button', '全部记录');
      await waitFor(() => browser.execute(() => document.querySelectorAll('tbody tr').length === 50), '大量记录表格');
      await clickText('.pagination button', '下一页');
      assert.match(await browser.$('.pagination').getText(), /第 2/);
      await clickText('.view-switch button', '五星');
    }
    await visiblePageHealthy(); await takeScreenshot('pool-performance-warm-cache');
    await closeSession();
    for (const entry of cacheFiles) assert.equal((await stat(entry.file)).mtimeMs, entry.mtime);
    // A persisted custom avatar uses the same managed lifecycle with a Blob, never the network.
    state.settings.avatarOverrides['starrail:90000'] = custom;
    await writeFile(path.join(data, 'state.json'), JSON.stringify(state));
    await startSession(exe, data);
    await clickText('.game-nav', '崩坏：星穹铁道');
    await waitFor(() => ctx.browser().execute(baseline => {
      const images = [...document.querySelectorAll('.pull-card .avatar img')];
      return images.length === 50 && (baseline ? images.slice(0, 2) : images).every(image => image.complete && image.naturalWidth > 0 && image.src.startsWith('blob:'));
    }, baseline), '自定义头像');
    await closeSession();
    return { baseline, motion, records: state.accounts.map(a => ({ game: a.game, count: a.records.length })), samples, diskFilesUnchanged: true, customAvatar: true, measurement: 'click to two requestAnimationFrame callbacks; includes frame scheduling, not an isolated CPU timing' };
  });
}
