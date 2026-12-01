import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';

export async function runExportAcceptance(context) {
  const { check, runRoot, sourceExe, expectedVersion, fixture, startSession, closeSession, waitFor, clickText } = context;
  const browser = () => context.browser();
  const directory = path.join(runRoot, '阶段28 导出范围');
  const data = path.join(directory, 'CastoriceWish_Data');
  const exe = path.join(directory, path.basename(sourceExe));
  const names = { genshin: 'GenshinImpact', starrail: 'HonkaiStarRail' };
  const keys = { genshin: 'hk4e', starrail: 'hkrpg' };
  const original = JSON.parse(fixture);
  const accounts = original.accounts.flatMap(account => ['100000001', '600000001'].map(uid => ({
    ...account, uid, records: [
      ...account.records.map(record => ({ ...record, uid })),
      { ...account.records[0], uid, id: '1700000000000000098', gachaType: account.game === 'genshin' ? '200' : '1', rank: 4, itemId: account.game === 'genshin' ? '10000031' : '1001', name: '合成四星', isUp: false, autoUp: undefined },
      { ...account.records[0], uid, id: '1700000000000000099', gachaType: account.game === 'genshin' ? '302' : '12', rank: 3, itemId: account.game === 'genshin' ? '11301' : '20001', name: '合成三星', itemType: account.game === 'genshin' ? '武器' : '光锥', autoUp: undefined },
    ],
  })));
  accounts.push({ ...accounts.find(account => account.game === 'genshin'), uid: '100000002', records: [] });
  const sourceFields = record => [record.id, record.time, record.gachaType, record.itemId, record.rank];
  const sortedRecords = (records, includeMarks = false) => records.map(record => [...sourceFields(record), ...(includeMarks ? [record.isUp] : [])]).sort((a, b) => a[0].localeCompare(b[0]));
  async function chooseAccount(uid) {
    const trigger = await browser().$('[role="combobox"][aria-label="选择账号"]');
    await trigger.scrollIntoView();
    await browser().execute(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await trigger.click();
    const options = await browser().$$('[role="listbox"][aria-label="选择账号"] [role="option"]');
    for (const option of options) if ((await option.getText()).includes(`UID ${uid}`)) { await option.click(); return; }
    throw new Error(`未找到 UID ${uid} 的账号选项。`);
  }
  function verify(capture, expected, date, scope = 'current') {
    const content = JSON.parse(capture.text);
    const groups = ['genshin', 'starrail'].filter(game => expected.some(account => account.game === game));
    const labels = groups.map(game => `${names[game]}_${expected.filter(account => account.game === game).map(account => account.uid).sort().join('+')}`);
    assert.equal(capture.name, `UIGF_v4.2_${scope === 'all' ? 'ALL' : labels.join('+')}_${date}_CastoriceWish.json`);
    assert.equal(content.info.version, 'v4.2');
    assert.equal(content.info.export_app_version, expectedVersion);
    assert.equal((content.hk4e?.length || 0) + (content.hkrpg?.length || 0), expected.length);
    for (const account of expected) {
      const exported = content[keys[account.game]].find(row => row.uid === account.uid);
      assert.ok(exported, `${account.game}:${account.uid}`);
      const rows = exported.list.map(row => ({ id: row.id, time: row.time, gachaType: row.gacha_type, itemId: row.item_id, rank: Number(row.rank_type), isUp: row.is_up }));
      assert.deepEqual(sortedRecords(rows), sortedRecords(account.records));
    }
  }
  await check('导出专项：当前游戏 UID、全量设置、全卡池星级、取消与往返重启', async () => {
    await mkdir(data, { recursive: true }); await copyFile(sourceExe, exe);
    const details = [];
    for (const games of [['genshin', 'starrail'], ['genshin'], ['starrail']]) {
      const state = { ...original, accounts: accounts.filter(account => games.includes(account.game)) };
      await writeFile(path.join(data, 'state.json'), JSON.stringify(state));
      await startSession(exe, data);
      assert.equal(await browser().$('.version span:last-child').getText(), `v${expectedVersion}`);
      assert.equal((await browser().execute(() => window.desktop.loadState())).accounts.length, state.accounts.length);
      await browser().$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
      await waitFor(async () => browser().execute(() => [...document.querySelectorAll('.banner-source button')].some(button => button.textContent === '立即检查更新' && !button.disabled)), '启动更新结束');
      await (await browser().$$('.game-nav'))[0].click();
      await browser().execute(() => {
        window.__exportCaptures = [];
        window.desktop.exportFile = async (text, name) => { window.__exportCaptures.push({ text, name }); return false; };
      });
      const captures = async () => browser().execute(() => {
        const d = new Date();
        return { list: window.__exportCaptures, date: [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-') };
      });
      // With only Star Rail data the initial Genshin page has no account.
      if (!games.includes('genshin')) {
        await clickText('.header-actions button', '导出');
        await waitFor(async () => /当前游戏和 UID 还没有/.test(await browser().$('.toast').getText()), '无当前账号提示');
        assert.equal((await captures()).list.length, 0);
      }
      for (const account of state.accounts) {
        await (await browser().$$('.game-nav'))[account.game === 'genshin' ? 0 : 1].click();
        await chooseAccount(account.uid);
        if (account.records.length) {
          await clickText('.view-switch button', '全部记录');
          await browser().$('input[placeholder="搜索名称或日期"]').setValue('不会匹配的合成筛选');
          await clickText('.banner-tabs button', '常驻');
        }
        const before = (await captures()).list.length;
        await clickText('.header-actions button', '导出');
        if (!account.records.length) {
          await waitFor(async () => /当前游戏和 UID 还没有/.test(await browser().$('.toast').getText()), '空 UID 提示');
          assert.equal((await captures()).list.length, before);
          continue;
        }
        await waitFor(async () => (await captures()).list.length === before + 1, '当前账号导出');
        const captured = await captures();
        verify(captured.list.at(-1), [account], captured.date);
        assert.doesNotMatch(await browser().$('body').getText(), /已导出全部游戏、账号和星级|已导出.*全部卡池和星级记录/);
        details.push({ scope: 'current', game: account.game, uid: account.uid, filename: captured.list.at(-1).name, records: account.records.length });
      }
      // A successful save reports the selected account's scope.
      const current = state.accounts.find(account => account.records.length);
      await (await browser().$$('.game-nav'))[current.game === 'genshin' ? 0 : 1].click();
      await chooseAccount(current.uid);
      await browser().execute(() => { window.desktop.exportFile = async (text, name) => { window.__exportCaptures.push({ text, name }); return true; }; });
      await clickText('.header-actions button', '导出');
      await waitFor(async () => (await browser().$('.toast').getText()).includes(`UID ${current.uid} 的全部卡池和星级记录`), '当前账号保存成功提示');
      await browser().$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
      await clickText('.setting-actions button', '导出');
      await waitFor(async () => /已导出全部游戏、账号和星级/.test(await browser().$('.toast').getText()), '全量保存成功提示');
      const full = await captures();
      verify(full.list.at(-1), state.accounts, full.date, 'all');
      details.push({ scope: 'all', games, filename: full.list.at(-1).name, accounts: state.accounts.length });
      await (await browser().$$('.game-nav'))[current.game === 'genshin' ? 0 : 1].click();
      await chooseAccount(current.uid);
      await clickText('.header-actions button', '导出');
      const afterAll = await captures();
      verify(afterAll.list.at(-1), [current], afterAll.date);
      details.push({ scope: 'current-after-all', game: current.game, uid: current.uid, filename: afterAll.list.at(-1).name });
      await browser().$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
      const before = JSON.parse(await readFile(path.join(data, 'state.json'), 'utf8'));
      await browser().execute(capture => { window.desktop.importFile = async () => ({ name: capture.name, text: capture.text }); }, full.list.at(-1));
      await clickText('.setting-actions button', '导入');
      await waitFor(async () => /重复记录已合并/.test(await browser().$('.toast').getText()), '全量重新导入');
      await closeSession();
      const saved = JSON.parse(await readFile(path.join(data, 'state.json'), 'utf8'));
      assert.deepEqual(saved.accounts.map(account => [account.game, account.uid, sortedRecords(account.records, true)]), before.accounts.map(account => [account.game, account.uid, sortedRecords(account.records, true)]));
      await startSession(exe, data);
      const loaded = await browser().execute(() => window.desktop.loadState());
      assert.deepEqual(loaded.accounts.map(account => [account.game, account.uid, sortedRecords(account.records, true)]), saved.accounts.map(account => [account.game, account.uid, sortedRecords(account.records, true)]));
      await closeSession();
    }
    return { details, sameUidAcrossGames: true, filtersIgnored: true, cancelledExportPreserved: true, importRoundTrip: true, restart: true };
  });
}
