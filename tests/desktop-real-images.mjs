import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, writeFile, stat, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

/** Real distinct pixels with synthetic records; no real account or game configuration. */
export async function runRealImageAcceptance(ctx) {
  if (!process.argv.some(arg => arg === '--image-performance-only' || arg === '--image-performance-baseline')) return;
  const baseline = process.argv.includes('--image-performance-baseline');
  const { check, project, runRoot, sourceExe, fixture, startSession, closeSession, clickText, takeScreenshot, waitFor } = ctx;
  await check('真实图片专项：六类卡池、不同角色光锥、磁盘冷解码与内存复用、重启和损坏恢复', async () => {
    const corpus = JSON.parse(await readFile(path.join(project, '.qa/image-study/perf-corpus.json'), 'utf8'));
    const directory = path.join(runRoot, '真实混合图片');
    const data = path.join(directory, 'CastoriceWish_Data');
    const cache = path.join(data, 'image-cache');
    const exe = path.join(directory, path.basename(sourceExe));
    await mkdir(cache, { recursive: true }); await copyFile(sourceExe, exe);
    const state = JSON.parse(fixture);
    state.accounts = []; state.settings.background = ''; state.settings.avatarOverrides = {};
    const originals = [];
    for (const item of corpus) {
      const asset = baseline ? item.before : item.after;
      const file = path.join(cache, `${createHash('sha256').update(asset.source).digest('hex')}.image`);
      await copyFile(path.join(project, asset.file), file);
      originals.push({ file, mtime: (await stat(file)).mtimeMs });
      if (baseline) state.settings.avatarOverrides[`${item.game}:${item.id}`] = asset.source;
    }
    for (const game of ['genshin', 'starrail']) {
      const types = game === 'genshin' ? ['301', '302', '200'] : ['11', '12', '1'];
      const account = { game, uid: '100000001', timezone: 8, lang: 'zh-cn', records: [] };
      for (let category = 0; category < 3; category++) {
        const items = corpus.filter(x => x.game === game && (category === 2 || x.category === category));
        for (let i = 0; i < 12000 + category; i++) {
          const item = items[Math.floor(i / 29) % items.length];
          account.records.push({ game, uid: account.uid, id: String(9000000000000000000n + BigInt(category * 20000 + i)), gachaType: types[category], itemId: item.id, name: item.name, itemType: item.itemType, rank: i % 29 === 0 ? 5 : i % 10 === 0 ? 4 : 3, time: '2026-10-01 12:00:00', ...(i % 29 === 0 ? { isUp: i % 2 === 0 } : {}) });
        }
      }
      state.accounts.push(account);
    }
    await writeFile(path.join(data, 'state.json'), JSON.stringify(state));
    const samples = [];
    async function instrument() {
      await ctx.browser().execute(() => {
        window.__imageStudy = { calls: [], decodes: [], longTasks: [] };
        const native = window.desktop.cachedImage;
        window.desktop.cachedImage = async (...args) => {
          const start = performance.now();
          const result = await native(...args);
          window.__imageStudy.calls.push({ source: args[0], ms: performance.now() - start });
          return result;
        };
        const decode = HTMLImageElement.prototype.decode;
        HTMLImageElement.prototype.decode = async function () {
          const start = performance.now();
          try { return await decode.call(this); }
          finally { window.__imageStudy.decodes.push({ ms: performance.now() - start, width: this.naturalWidth, height: this.naturalHeight }); }
        };
        try { new PerformanceObserver(list => window.__imageStudy.longTasks.push(...list.getEntries().map(e => ({ start: e.startTime, ms: e.duration })))).observe({ type: 'longtask', buffered: false }); } catch {}
      });
    }
    await startSession(exe, data); await instrument();
    for (const game of ['genshin', 'starrail']) {
      await clickText('.game-nav', game === 'genshin' ? '原神' : '崩坏：星穹铁道');
      await waitFor(() => ctx.browser().execute(() => {
        const images = [...document.querySelectorAll('.pull-card img')];
        return images.length === 50 && images.every(i => i.complete && i.naturalWidth > 0);
      }), '当前游戏初始图片稳定，避免前一页在途请求计入下一页');
      // Includes pinned >64 MiB pages before optimization and repeated re-entry to the LRU.
      for (let round = 0; round < 4; round++) for (const category of [1, 2, 0]) {
        const sample = await ctx.browser().execute(async category => {
          const study = window.__imageStudy;
          const calls = study.calls.length, decodes = study.decodes.length;
          const before = window.__castoricePerformance?.snapshot();
          const start = performance.now();
          document.querySelectorAll('.banner-tabs button')[category].click();
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const switchedMs = performance.now() - start;
          const progress = document.querySelector('.summary-card:last-child .progress > span');
          const transition = getComputedStyle(progress).transitionDuration;
          const images = () => [...document.querySelectorAll('.pull-card .avatar img')];
          const ready = () => images().filter(i => i.complete && i.naturalWidth > 0);
          const immediateReady = ready().length;
          let firstImageMs;
          while (performance.now() - start < 60000) {
            const count = ready().length;
            if (count && firstImageMs === undefined) firstImageMs = performance.now() - start;
            if (count === 50) break;
            await new Promise(requestAnimationFrame);
          }
          const stableImagesMs = performance.now() - start;
          const unique = [...new Map(images().map(i => [i.src, i])).values()];
          return { switchedMs, firstImageMs, stableImagesMs, immediateReady, ready: ready().length, uniqueImages: unique.length, currentPagePixelBytes: unique.reduce((n, i) => n + i.naturalWidth * i.naturalHeight * 8, 0), dimensions: unique.map(i => [i.naturalWidth, i.naturalHeight]), ipcCalls: study.calls.length - calls, ipc: study.calls.slice(calls), decodes: study.decodes.slice(decodes), before, after: window.__castoricePerformance?.snapshot(), longTasks: study.longTasks.filter(e => e.start >= start), transition };
        }, category);
        assert.equal(sample.ready, 50);
        assert.ok(sample.uniqueImages >= 16, '至少16张不同图片，常驻32张混合角色/装备');
        if (!baseline && round > 0) {
          assert.equal(sample.ipcCalls, 0, '热缓存切换不重复 IPC/解码');
          assert.equal(sample.immediateReady, 50);
          assert.equal(sample.before.statistics.calculations, sample.after.statistics.calculations);
          assert.ok(sample.after.imageUsage.bytes <= 64 * 1024 * 1024);
        }
        samples.push({ game, category, round, ...sample });
      }
      if (!baseline && game === 'starrail') {
        await clickText('.banner-tabs button', '角色 UP');
        const portraits = await ctx.browser().execute(() => [...document.querySelectorAll('.pull-card .official-portrait img')].map(image => ({ width: image.naturalWidth, height: image.naturalHeight, fit: getComputedStyle(image).objectFit, position: getComputedStyle(image).objectPosition, radius: getComputedStyle(image).borderRadius })));
        assert.equal(portraits.length, 50);
        assert.ok(portraits.every(image => image.width === 160 && image.height === 188 && image.fit === 'contain' && image.radius !== '50%'));
        assert.ok(portraits.every(image => image.position === '50% 100%'));
        await takeScreenshot('official-starrail-portraits');
        await clickText('.banner-tabs button', '光锥 UP');
        assert.equal(await ctx.browser().execute(() => getComputedStyle(document.querySelector('.pull-card .light-cone img')).objectFit), 'contain');
      }
      await takeScreenshot(`real-images-${game}`);
    }
    await closeSession();
    for (const entry of originals) assert.equal((await stat(entry.file)).mtimeMs, entry.mtime, '旧原图没有改写');
    let derivatives = [];
    let restartSample;
    if (!baseline) {
      const folder = path.join(cache, 'thumbnails-v1');
      derivatives = await readdir(folder);
      assert.equal(derivatives.length, 16, '每个不同光锥只生成一份缩略图');
      // Restart must read derivative directly, even when the original is no longer usable.
      const cone = corpus.find(x => x.game === 'starrail' && x.category === 1);
      const raw = path.join(cache, `${createHash('sha256').update(cone.after.source).digest('hex')}.image`);
      const valid = await readFile(raw); await writeFile(raw, 'damaged original');
      await startSession(exe, data); await instrument();
      await clickText('.game-nav', '崩坏：星穹铁道');
      restartSample = await ctx.browser().execute(async () => {
        const start = performance.now();
        const before = window.__castoricePerformance.snapshot();
        const callStart = window.__imageStudy.calls.length, decodeStart = window.__imageStudy.decodes.length;
        document.querySelectorAll('.banner-tabs button')[1].click();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const switchedMs = performance.now() - start;
        let firstImageMs;
        while (performance.now() - start < 15000) {
          const ready = [...document.querySelectorAll('.pull-card img')].filter(i => i.complete && i.naturalWidth === 184 && i.naturalHeight === 256).length;
          if (ready && firstImageMs === undefined) firstImageMs = performance.now() - start;
          if (ready === 50) break;
          await new Promise(requestAnimationFrame);
        }
        return { switchedMs, firstImageMs, stableImagesMs: performance.now() - start, before, after: window.__castoricePerformance.snapshot(), ipc: window.__imageStudy.calls.slice(callStart), decodes: window.__imageStudy.decodes.slice(decodeStart) };
      });
      await waitFor(() => ctx.browser().execute(() => [...document.querySelectorAll('.pull-card img')].length === 50 && [...document.querySelectorAll('.pull-card img')].every(i => i.complete && i.naturalWidth <= 256)), '重启直接复用缩略图');
      await writeFile(path.join(runRoot, 'image-samples.json'), JSON.stringify({ samples, restartSample }, null, 2));
      await closeSession(); await writeFile(raw, valid);
      const key = createHash('sha256').update(`cw-thumb:png:fit:256:lanczos3:v1\n${cone.after.source}`).digest('hex');
      await writeFile(path.join(folder, `${key}.image`), 'broken thumbnail');
      await startSession(exe, data); await instrument();
      await clickText('.game-nav', '崩坏：星穹铁道'); await clickText('.banner-tabs button', '光锥 UP');
      await waitFor(() => ctx.browser().execute(() => [...document.querySelectorAll('.pull-card img')].length === 50 && [...document.querySelectorAll('.pull-card img')].every(i => i.complete && i.naturalWidth > 0 && i.naturalWidth <= 256)), '原图重建损坏缩略图');
      assert.notEqual((await readFile(path.join(folder, `${key}.image`))).toString(), 'broken thumbnail');
      await closeSession();
      state.settings.avatarOverrides[`starrail:${cone.id}`] = `data:image/png;base64,${(await readFile(path.join(project, 'public/game-icons/starrail.png'))).toString('base64')}`;
      await writeFile(path.join(data, 'state.json'), JSON.stringify(state));
      await startSession(exe, data); await clickText('.game-nav', '崩坏：星穹铁道'); await clickText('.banner-tabs button', '光锥 UP');
      await waitFor(() => ctx.browser().execute(() => [...document.querySelectorAll('.pull-card img')].some(i => i.src.startsWith('blob:') && i.complete && i.naturalWidth > 0)), '自定义头像');
      await closeSession();
    }
    // Separate true first acquisition: distinct characters + light cones, empty disk cache.
    // Network timing is reported separately and is never used for improvement percentages.
    const freshDirectory = path.join(runRoot, '首次联网图片');
    const freshData = path.join(freshDirectory, 'CastoriceWish_Data');
    const freshExe = path.join(freshDirectory, path.basename(sourceExe));
    await mkdir(freshData, { recursive: true }); await copyFile(sourceExe, freshExe);
    const freshState = JSON.parse(fixture);
    freshState.settings.background = ''; freshState.settings.avatarOverrides = {}; freshState.accounts = [];
    await writeFile(path.join(freshData, 'state.json'), JSON.stringify(freshState));
    await startSession(freshExe, freshData); await instrument();
    const firstAcquisition = await ctx.browser().execute(async sources => {
      const start = performance.now();
      const result = await Promise.all(sources.map(async source => {
        const requested = performance.now();
        const url = await window.desktop.cachedImage(source);
        const resolved = performance.now();
        const image = new Image(); image.src = url; await image.decode();
        return { source, acquiredMs: resolved - requested, decodeMs: performance.now() - resolved, displayMs: performance.now() - start, width: image.naturalWidth, height: image.naturalHeight };
      }));
      return { totalMs: performance.now() - start, images: result };
    }, corpus.filter(x => x.game === 'starrail').filter((x, i, all) => all.filter(y => y.category === x.category).indexOf(x) < 4).map(x => (baseline ? x.before : x.after).source));
    assert.equal(firstAcquisition.images.length, 8);
    if (!baseline) assert.ok(firstAcquisition.images.every(i => i.width <= 256 && i.height <= 256));
    await closeSession();
    return { baseline, recordsPerGame: 36003, distinctAssets: 64, samples, firstAcquisition, restartSample, derivatives: derivatives.length, originalCachePreserved: true, restartAndRecovery: !baseline, customAvatar: !baseline, caveat: '真实桌面主程序（具体构建见 sourceExe）；切换冷场景为磁盘已有图片、前端未缓存。firstImage从双RAF后开始观察；decode包括资源读取等待；switch含帧调度。首次联网另测8张图片，无HTTP下载速度百分比。' };
  });
}
