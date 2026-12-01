import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function runAutoGithubAcceptance(context) {
  const { check, runRoot, sourceExe, fixture, startSession, closeSession, waitFor, clickText, takeScreenshot, setViewportSize } = context;
  await check('GitHub 自动备份专项：设置精简、双游戏读取和导入、失败保留及独立文件', async () => {
    const directory = path.join(runRoot, '自动备份合成档案');
    const data = path.join(directory, 'CastoriceWish_Data');
    const exe = path.join(directory, path.basename(sourceExe));
    await mkdir(data, { recursive: true }); await copyFile(sourceExe, exe);
    await writeFile(path.join(data, 'state.json'), fixture);
    await startSession(exe, data);
    const browser = context.browser();
    await browser.execute(() => {
      const desktop = window.desktop;
      const originals = Object.fromEntries(['githubSyncStatus', 'autoUploadGithubSync', 'importFile', 'syncGame', 'fetchAccountName', 'saveState', 'exportFile'].map(key => [key, desktop[key]]));
      const test = window.__autoGithubTest = { originals, configured: true, fail: false, imports: 0, uploads: [], invalid: false, cancel: false, syncFailure: false, hold: false, releases: [], generation: 0, exports: [] };
      const row = game => ({ uid: '100000009', id: String(BigInt(game === 'genshin' ? '1700000000000000998' : '1700000000000000999') + BigInt(test.generation * 10)), gacha_type: game === 'genshin' ? '301' : '11', gacha_id: '100001', item_id: game === 'genshin' ? '10000016' : '1102', name: game === 'genshin' ? '迪卢克' : '希儿', item_type: '角色', rank_type: '5', time: '2026-10-25 12:34:56', count: '1', lang: 'zh-cn' });
      desktop.githubSyncStatus = async () => ({ target: { repository: 'synthetic/private', branch: 'main', path: 'CastoriceWish/snapshot.json' }, autoPath: 'CastoriceWish/snapshot.auto.json', tokenConfigured: test.configured });
      desktop.fetchAccountName = async game => `合成${game}名称`;
      desktop.importFile = async () => {
        test.imports++;
        if (test.cancel) return null;
        return { name: '合成导入.json', text: test.invalid ? 'invalid json' : JSON.stringify({ info: { version: 'v4.2' }, hk4e: [{ uid: '100000009', timezone: 8, lang: 'zh-cn', list: [row('genshin')] }], hkrpg: [{ uid: '100000009', timezone: 8, lang: 'zh-cn', list: [row('starrail')] }] }) };
      };
      desktop.syncGame = async game => {
        if (test.syncFailure) throw Error('合成读取失败');
        return { game, source: 'synthetic', records: [row(game)] };
      };
      desktop.autoUploadGithubSync = async () => {
        // Capture the native saved archive at the exact point upload is invoked.
        test.uploads.push(await desktop.loadState());
        if (test.hold) await new Promise(resolve => test.releases.push(resolve));
        else await new Promise(resolve => setTimeout(resolve, 150));
        if (test.fail) throw Error('合成上传失败');
        return { uploaded: true, path: 'CastoriceWish/snapshot.auto.json' };
      };
      desktop.exportFile = async (text, name) => { test.exports.push({ text, name }); return true; };
    });
    const captures = () => browser.execute(() => window.__autoGithubTest.uploads);
    const dismissToast = async () => { if (await browser.$('[aria-label="关闭提示"]').isExisting()) await browser.$('[aria-label="关闭提示"]').click(); };
    const importOnce = async expected => {
      await dismissToast();
      await browser.$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
      await clickText('.setting-actions button', '导入');
      await waitFor(async () => (await browser.$('.toast').getText()).includes(expected), expected);
    };
    let closed = false;
    try {
      await browser.$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
      await waitFor(async () => await browser.$('button=立即检查更新').isEnabled(), '启动卡池检查结束');
      for (const [width, height] of [[1180, 780], [900, 540]]) {
        await setViewportSize(width, height);
        assert.equal(await browser.$('[aria-label="程序名称"]').isExisting(), false);
        assert.equal(await browser.$('#app-update-heading + p').isExisting(), false);
        assert.equal(await browser.$('#app-update-heading').getText(), '版本更新');
        assert.match(await browser.$('.github-sync-panel').getText(), /snapshot.auto.json/);
        await browser.$('#app-update-heading').scrollIntoView({ block: 'center' });
        await takeScreenshot(`settings-no-name-no-heading-version-${width}`);
      }
      await importOnce('已自动备份到 GitHub');
      let uploads = await captures();
      assert.equal(uploads.length, 1);
      for (const game of ['genshin', 'starrail']) {
        assert.equal(uploads[0].accounts.find(account => account.game === game && account.uid === '100000009').records.length, 1);
        assert.equal(uploads[0].settings.accountNames[`${game}:100000009`], `合成${game}名称`);
      }
      await importOnce('已自动备份到 GitHub');
      assert.equal((await captures()).length, 2, '重复记录导入成功仍应备份');
      await browser.execute(() => { window.__autoGithubTest.fail = true; });
      await importOnce('GitHub 自动备份失败');
      assert.match(await browser.$('.toast').getText(), /本地抽卡记录已保留/);
      const saved = JSON.parse(await readFile(path.join(data, 'state.json'), 'utf8'));
      assert.ok(saved.accounts.some(account => account.uid === '100000009'));
      await browser.execute(() => { window.__autoGithubTest.fail = false; window.__autoGithubTest.configured = false; });
      await importOnce('重复记录已合并');
      assert.equal((await captures()).length, 3, '没有同步 Token 时跳过');
      await browser.execute(() => { window.__autoGithubTest.configured = true; window.__autoGithubTest.invalid = true; });
      await importOnce('JSON');
      assert.equal((await captures()).length, 3, '无效文件不触发');
      await dismissToast();
      const importsBeforeCancel = await browser.execute(() => window.__autoGithubTest.imports);
      await browser.execute(() => { window.__autoGithubTest.invalid = false; window.__autoGithubTest.cancel = true; });
      await clickText('.setting-actions button', '导入');
      await waitFor(async () => await browser.execute(count => window.__autoGithubTest.imports === count + 1, importsBeforeCancel), '取消文件选择');
      assert.equal((await captures()).length, 3, '取消文件选择不触发');
      await browser.execute(() => { window.__autoGithubTest.cancel = false; window.desktop.saveState = async () => { throw Error('合成保存失败'); }; });
      await importOnce('合成保存失败');
      assert.equal((await captures()).length, 3, '本地保存失败不触发');
      await browser.execute(() => { window.desktop.saveState = window.__autoGithubTest.originals.saveState; });
      for (const index of [0, 1]) {
        await dismissToast();
        await (await browser.$$('.game-nav'))[index].click();
        await browser.$('.header-actions .primary-button').click();
        await browser.$('.sync-start').click();
        await waitFor(async () => (await browser.$('.toast').getText()).includes('已自动备份到 GitHub'), '读取记录后自动备份');
        assert.equal((await captures()).length, index + 4);
      }
      await browser.execute(() => { window.__autoGithubTest.syncFailure = true; });
      await dismissToast();
      await browser.$('.header-actions .primary-button').click(); await browser.$('.sync-start').click();
      await waitFor(async () => (await browser.$('.toast').getText()).includes('合成读取失败'), '读取失败');
      assert.equal((await captures()).length, 5);
      await browser.$('[aria-label="关闭读取窗口"]').click();
      await browser.$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
      await browser.$('[aria-label="GitHub 同步分支"]').setValue('unsaved-change');
      assert.equal((await captures()).length, 5, '仅编辑设置不触发');
      await browser.execute(() => { window.__autoGithubTest.hold = true; window.__autoGithubTest.generation = 1; window.__autoGithubTest.syncFailure = false; });
      await importOnce('重复记录已合并');
      await waitFor(async () => (await captures()).length === 6, '延迟上传已开始');
      assert.equal(await browser.$('.app-shell').getAttribute('inert'), null, '自动上传不能锁住整个界面');
      assert.equal(await browser.$('button=导入').isEnabled(), true, '导入完成不等待网络');
      await browser.$('[aria-label="原神游戏目录"]').setValue('D:\\Synthetic\\Genshin');
      await waitFor(async () => JSON.parse(await readFile(path.join(data, 'state.json'), 'utf8')).settings.gamePaths.genshin === 'D:\\Synthetic\\Genshin', '后台上传期间设置仍会自动保存');
      await (await browser.$$('.game-nav'))[0].click();
      await clickText('.view-switch button', '全部记录');
      await browser.$('input[placeholder="搜索名称或日期"]').setValue('迪卢克');
      await clickText('.header-actions button', '导出');
      const exported = await browser.execute(() => window.__autoGithubTest.exports.at(-1));
      assert.match(exported.name, /_CastoriceWish\.json$/);
      assert.equal(JSON.parse(exported.text).hk4e[0].list.length, 2);
      await browser.execute(() => { window.__autoGithubTest.generation = 2; });
      await importOnce('重复记录已合并');
      await browser.execute(() => { window.__autoGithubTest.generation = 3; });
      await (await browser.$$('.game-nav'))[1].click();
      await browser.$('.header-actions .primary-button').click();
      await browser.$('.sync-start').click();
      await waitFor(async () => (await browser.$('.toast').getText()).includes('同步完成'), '后台上传期间仍可读取游戏记录');
      assert.equal((await captures()).length, 6, '网络上传串行执行');
      const duringUpload = JSON.parse(await readFile(path.join(data, 'state.json'), 'utf8'));
      assert.equal(duringUpload.accounts.find(a => a.game === 'genshin' && a.uid === '100000009').records.length, 3);
      assert.equal(duringUpload.accounts.find(a => a.game === 'starrail' && a.uid === '100000009').records.length, 4);
      await takeScreenshot('background-github-records-still-interactive');
      await browser.execute(() => { window.__autoGithubTest.hold = false; window.__autoGithubTest.releases.splice(0).forEach(resolve => resolve()); });
      await waitFor(async () => (await captures()).length === 7 && (await browser.$('.toast').getText()).includes('已自动备份到 GitHub'), '连续更新合并为一次最新补传');
      uploads = await captures();
      assert.equal(uploads[6].accounts.find(a => a.game === 'genshin' && a.uid === '100000009').records.length, 3);
      assert.equal(uploads[6].accounts.find(a => a.game === 'starrail' && a.uid === '100000009').records.length, 4);
      await browser.execute(() => { window.__autoGithubTest.hold = true; window.__autoGithubTest.generation = 4; });
      await importOnce('重复记录已合并');
      await waitFor(async () => (await captures()).length === 8, '关闭前上传保持悬挂');
      await closeSession();
      closed = true;
      const afterClose = JSON.parse(await readFile(path.join(data, 'state.json'), 'utf8'));
      assert.equal(afterClose.accounts.find(a => a.game === 'genshin' && a.uid === '100000009').records.length, 4);
      assert.equal(afterClose.accounts.find(a => a.game === 'starrail' && a.uid === '100000009').records.length, 5);
      assert.equal(afterClose.settings.gamePaths.genshin, 'D:\\Synthetic\\Genshin');
      return { uploads: 8, successful: 6, simulatedFailure: 1, interruptedByClose: 1, closeWithoutWaitingForNetwork: true, backgroundImportReadExportSave: true, coalescedLatestSnapshot: true, importAndBothGames: true, savedNamesIncluded: true, noLiveGithubRequests: true, sizes: [[1180, 780], [900, 540]] };
    } finally {
      if (!closed) {
        await browser.execute(() => { window.__autoGithubTest.hold = false; window.__autoGithubTest.releases.splice(0).forEach(resolve => resolve()); Object.assign(window.desktop, window.__autoGithubTest.originals); });
        await closeSession();
      }
    }
  });
}
