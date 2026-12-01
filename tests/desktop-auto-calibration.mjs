import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';

export async function runAutoCalibrationAcceptance(context) {
  const { check, project, runRoot, sourceExe, fixture, startSession, closeSession, waitFor, clickText, takeScreenshot, setViewportSize, visiblePageHealthy, chooseByKeyboard, Key } = context;
  const browser = () => context.browser();
  let server, mode = 'initial', state, data, exe, source, payloads;
  const archive = async () => JSON.parse(await readFile(path.join(data, 'state.json'), 'utf8'));
  const phase = (name, action) => check(`v1 自动校准专项：${name}`, action);
  try {
    await phase('启动保存完整 manifest，自动判断双游戏记录并显示校准用户名', async () => {
      const bannerData = JSON.parse(await readFile(path.join(project, 'tests/fixtures/banner-data-v1.json'), 'utf8'));
      payloads = () => Object.fromEntries(['genshin', 'starrail'].map(game => [game, JSON.stringify({ ...bannerData, game, generatedAt: '2099-10-16T18:00:00+08:00', banners: [{ ...bannerData.banners[0], ...(game === 'starrail' ? { id: 'hsr-000042', poolType: 'character_event', gachaTypes: { raw: ['11'], uigf: ['11'] }, gachaIds: ['2001'] } : {}), featured: { fiveStar: [{ itemId: mode === 'changed' ? '10000003' : '10000022', type: 'character', names: { 'zh-CN': '合成五星' } }], fourStar: [] } }] })]));
      server = createServer((request, response) => {
        if (mode === 'offline') { response.writeHead(503); response.end(); return; }
        const files = payloads();
        const games = Object.fromEntries(Object.entries(files).map(([game, raw]) => [game, { path: `${game}.json`, sha256: createHash('sha256').update(raw).digest('hex'), bannerCount: 1 }]));
        response.end(request.url.endsWith('manifest.json') ? JSON.stringify({ schemaVersion: 1, generatedAt: '2099-10-16T18:00:00+08:00', games }) : files[request.url.endsWith('starrail.json') ? 'starrail' : 'genshin']);
      });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      source = `http://127.0.0.1:${server.address().port}/public/v1/manifest.json`;
      const directory = path.join(runRoot, '自动校准 专项'); data = path.join(directory, 'CastoriceWish_Data'); exe = path.join(directory, path.basename(sourceExe));
      await mkdir(data, { recursive: true }); await copyFile(sourceExe, exe);
      state = JSON.parse(fixture); state.settings.background = ''; state.settings.bannerManifestUrl = source;
      state.settings.accountNames = { 'genshin:100000001': '合成原神用户名', 'starrail:100000001': '合成星铁用户名' };
      state.bannerLibrary = { network: [], manual: [], fetchedAt: {} }; delete state.calibrationBackup;
      state.accounts = ['genshin', 'starrail'].map(game => ({ game, uid: '100000001', lang: 'zh-cn', timezone: 8, records: [{ id: '1', game, uid: '100000001', rank: 5, itemId: '10000022', name: '合成五星', itemType: '角色', time: '2026-10-12 12:00:00', gachaType: game === 'genshin' ? '400' : '11', ...(game === 'starrail' ? { gachaId: '2001' } : {}) }] }));
      state.accounts[0].records.push({ ...state.accounts[0].records[0], id: '2', itemId: '10000003', name: '手动合成角色', isUp: true, time: '2026-10-13 12:00:00' });
      await writeFile(path.join(data, 'state.json'), JSON.stringify(state));
      if (browser()) await closeSession();
      await startSession(exe, data);
      await waitFor(async () => (await archive()).bannerLibrary.publicCache?.starrail?.manifest, '双游戏 manifest 保存');
      const saved = await archive();
      for (const game of ['genshin', 'starrail']) {
        assert.equal(saved.accounts.find(a => a.game === game).records[0].autoUp.status, 'up');
        assert.equal(saved.bannerLibrary.publicCache[game].manifest.generatedAt, '2099-10-16T18:00:00+08:00');
      }
      assert.equal(saved.accounts[0].records[1].isUp, true);
      assert.match(await browser().$('.pity-status').getText(), /小保底/);
      await browser().$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
      await clickText('.settings-panel button', '更新五星记录 UP');
      for (const [width, height] of [[1180, 780], [900, 540]]) {
        await setViewportSize(width, height);
        assert.match(await browser().$('[role="combobox"][aria-label="校准账号"]').getText(), /合成原神用户名/);
        await browser().$('[role="combobox"][aria-label="校准账号"]').click();
        const text = await browser().$('.select-menu:popover-open').getText();
        assert.match(text, /合成原神用户名/); assert.match(text, /合成星铁用户名/); assert.match(text, /全部账号/);
        await takeScreenshot(`auto-calibration-names-${width}`);
        // Keep the enclosing dialog open even if WebDriver moved keyboard focus.
        const accountSelect = await browser().$('[role="combobox"][aria-label="校准账号"]');
        if (await accountSelect.getAttribute('aria-expanded') === 'true') await accountSelect.click();
        await visiblePageHealthy();
      }
      await chooseByKeyboard('校准账号', [Key.Home, Key.Enter]);
      await clickText('dialog button', '扫描并预览');
      assert.match(await browser().$('dialog.banner-dialog').getText(), /扫描 3 条五星记录/);
      await browser().$('[aria-label="关闭卡池窗口"]').click();
      return { bothGames: true, fullManifestPersisted: true, manualMarkPreserved: true, namesAtBothSizes: true };
    });
    await phase('导入和同步后立即校准、保底联动，导入不能覆盖手动标记', async () => {
      await clickText('.game-nav', '原神');
      await browser().execute(() => {
        const list = [{ id: '2', gacha_type: '400', item_id: '10000003', name: '手动合成角色', item_type: '角色', rank_type: '5', time: '2026-10-13 12:00:00', is_up: false }, { id: '3', gacha_type: '400', item_id: '10000003', name: '合成歪角色', item_type: '角色', rank_type: '5', time: '2026-10-14 12:00:00' }];
        window.desktop.importFile = async () => ({ name: 'synthetic.json', text: JSON.stringify({ info: { version: 'v4.2' }, hk4e: [{ uid: '100000001', timezone: 8, lang: 'zh-cn', list }] }) });
      });
      await clickText('.header-actions button', '导入');
      await waitFor(async () => (await archive()).accounts[0].records.length === 3, '导入和校准原子保存');
      const imported = await archive();
      assert.equal(imported.accounts[0].records[1].isUp, true); assert.equal(imported.accounts[0].records[2].autoUp.status, 'lost');
      assert.equal(await browser().$('.pity-status').getText(), '大保底');
      await browser().execute(() => {
        window.desktop.syncGame = async game => ({ game, source: '合成同步', records: [{ id: '4', uid: '100000001', gacha_type: '400', item_id: '10000022', name: '合成五星', item_type: '角色', rank_type: '5', time: '2026-10-15 12:00:00', lang: 'zh-cn' }] });
        window.desktop.fetchAccountName = async () => '同步后合成用户名';
      });
      await waitFor(async () => !(await browser().$$('.toast').length), '导入提示结束');
      await browser().$('.header-actions .primary-button').click(); await browser().$('.sync-start').click();
      await waitFor(async () => (await archive()).settings.accountNames['genshin:100000001'] === '同步后合成用户名', '同步记录及名称保存');
      assert.equal((await archive()).accounts[0].records[3].autoUp.status, 'up');
      assert.equal(await browser().$('.pity-status').getText(), '小保底');
      await takeScreenshot('auto-calibration-sync');
      return { importedLost: true, syncedUp: true, manualProtected: true, guaranteeTransitions: ['large', 'small'] };
    });
    await phase('数据变化重新校准，联网失败保留较新的本地版本，重启不重复改写证据', async () => {
      mode = 'changed'; await browser().$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
      await clickText('.banner-source button', '立即检查更新');
      await waitFor(async () => (await archive()).accounts[0].records[0].autoUp.status === 'lost', '卡池变更重新校准');
      const changed = await archive();
      assert.equal(changed.accounts[0].records[1].isUp, true);
      mode = 'offline'; await clickText('.banner-source button', '立即检查更新');
      await waitFor(async () => /503/.test(await browser().$('.banner-source:not(.banner-token) [role="status"]').getText()), '离线状态提示');
      assert.deepEqual((await archive()).bannerLibrary, changed.bannerLibrary);
      await closeSession(); await startSession(exe, data);
      await browser().$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
      await waitFor(async () => await browser().$('button=立即检查更新').isEnabled(), '重启更新完成');
      const restarted = await archive();
      assert.deepEqual(restarted.accounts, changed.accounts); assert.deepEqual(restarted.calibrationBackup, changed.calibrationBackup);
      return { dataChanged: true, newerLocalPreserved: true, idempotentRestart: true };
    });
    await phase('离线较新内置释放、完整 manifest 重启恢复及 Polyxia 默认源迁移', async () => {
      await closeSession();
      const saved = await archive();
      for (const cache of Object.values(saved.bannerLibrary.publicCache)) cache.manifest.generatedAt = '2020-01-01T00:00:00+08:00';
      await writeFile(path.join(data, 'state.json'), JSON.stringify(saved));
      await startSession(exe, data);
      const builtin = JSON.parse(await readFile(path.join(project, 'src/core/builtin-v1.json'), 'utf8'));
      await waitFor(async () => (await archive()).bannerLibrary.publicCache.genshin.manifest.generatedAt === builtin.manifest.generatedAt, '较新内置数据释放');
      const offline = await archive();
      assert.deepEqual(offline.bannerLibrary.publicCache.genshin.manifest, builtin.manifest);
      assert.equal(offline.bannerLibrary.publicCache.genshin.sha256, builtin.manifest.games.genshin.sha256);
      assert.equal(offline.accounts[0].records[1].isUp, true);
      await takeScreenshot('auto-calibration-offline-builtin');
      await closeSession(); await startSession(exe, data); await browser().$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
      await waitFor(async () => await browser().$('button=立即检查更新').isEnabled(), '相同内置版本重启');
      assert.deepEqual((await archive()).bannerLibrary, offline.bannerLibrary);
      await closeSession();
      const live = await archive();
      live.settings.bannerManifestUrl = 'https://github.com/sirarikako/PolyciaBannerData/blob/main/public/v1/manifest.json';
      await writeFile(path.join(data, 'state.json'), JSON.stringify(live));
      await startSession(exe, data);
      await browser().$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
      await waitFor(async () => await browser().$('button=立即检查更新').isEnabled(), '新默认源联网更新', 45000);
      assert.match(await browser().$('.banner-source:not(.banner-token) [role="status"]').getText(), /已检查卡池数据/);
      assert.equal(await browser().$('[aria-label="卡池数据地址"]').getValue(), builtin.manifestUrl);
      assert.equal((await archive()).settings.bannerManifestUrl, builtin.manifestUrl);
      await takeScreenshot('auto-calibration-polyxia');
      await closeSession();
      return { offlineBuiltinReleased: true, equalVersionPreserved: true, fullManifestRestart: true, migratedSource: builtin.manifestUrl };
    });
  } finally { if (server) await new Promise(resolve => server.close(resolve)); }
}
