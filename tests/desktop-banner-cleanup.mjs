import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';

export async function runBannerCleanupAcceptance(context) {
  const { check, project, runRoot, sourceExe, expectedVersion, fixture, startSession, closeSession, waitFor, clickText, takeScreenshot } = context;
  await check('卡池清理专项：仅导入 v1 JSON，取消安全、多服修订与手动标记重启保留', async () => {
    const directory = path.join(runRoot, 'v1 卡池清理 专项');
    const data = path.join(directory, 'CastoriceWish_Data');
    const exe = path.join(directory, path.basename(sourceExe));
    await mkdir(data, { recursive: true }); await copyFile(sourceExe, exe);
    const state = JSON.parse(fixture);
    const network = JSON.parse(await readFile(path.join(project, 'tests/fixtures/public-banner-history.json'), 'utf8'));
    state.settings.background = '';
    state.accounts = ['genshin', 'starrail'].map(game => ({ game, uid: '100000001', lang: 'zh-cn', timezone: 8,
      records: network.filter(row => row.game === game && row.region === 'cn_official').map((row, index) => ({ game, uid: '100000001', id: `922337203685477580${index}`,
        gachaId: row.gachaId, gachaType: row.gachaType, itemId: row.up5[0].id, name: row.up5[0].name, itemType: '合成物品', rank: 5,
        time: '2026-10-12 12:00:00', ...(index === 0 ? { isUp: game === 'genshin' } : {}) })) }));
    const revisions = network.filter(row => row.game === 'genshin').map(row => ({ ...row, source: 'manual', revisionOf: `v1:${row.publicData.id}`, enabled: false, notes: '用户停用的 v1 本地修订' }));
    state.bannerLibrary = { network, manual: revisions, fetchedAt: {} };
    delete state.calibrationBackup;
    await writeFile(path.join(data, 'state.json'), JSON.stringify(state));
    if (context.browser()) await closeSession();
    await startSession(exe, data);
    const browser = () => context.browser();
    const archive = async () => JSON.parse(await readFile(path.join(data, 'state.json'), 'utf8'));
    await waitFor(async () => (await archive()).bannerLibrary.publicCache?.starrail?.manifest, '启动保存完整 v1 快照');
    assert.equal(await browser().$('.version span:last-child').getText(), `v${expectedVersion}`);
    const rawRecords = accounts => accounts.map(account => ({ ...account, records: account.records.map(({ autoUp, ...record }) => record) }));
    const loaded = await archive();
    assert.deepEqual(rawRecords(loaded.accounts), state.accounts);
    assert.deepEqual(loaded.bannerLibrary.manual, revisions);
    assert.ok(loaded.bannerLibrary.network.every(row => row.publicData && row.id.startsWith('v1:')));
    await browser().$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
    await clickText('.settings-panel button', '管理历史卡池');
    assert.doesNotMatch(await browser().$('dialog').getText(), /旧格式编辑|转为完整 Schema/);
    await browser().$('[aria-label="卡池导出格式"][role="combobox"]').click();
    assert.deepEqual(await browser().$$('.select-menu:popover-open [role="option"]').map(node => node.getText()), ['Excel（XLSX）', 'CSV']);
    await browser().keys('Escape');
    const nativeJsonError = await browser().execute(async () => {
      try { await window.desktop.exportBannerFile(new Uint8Array([123, 125]), 'json'); return ''; }
      catch (error) { return String(error); }
    });
    assert.match(nativeJsonError, /卡池导出格式或大小无效/);
    const selectFile = async (value, filename) => {
      await browser().execute((text, name) => {
        const transfer = new DataTransfer(); transfer.items.add(new File([text], name, { type: 'application/json' }));
        const input = document.querySelector('input[type="file"][accept*=".xlsx"]');
        input.files = transfer.files; input.dispatchEvent(new Event('change', { bubbles: true }));
      }, JSON.stringify(value), filename);
    };
    await selectFile({ format: 'CastoriceWish-Banners', version: 1, banners: revisions }, '废弃卡池备份.json');
    await waitFor(async () => /schema/i.test(await browser().$('dialog [role="alert"]').getText()), '废弃封装被 Schema 拒绝');
    assert.doesNotMatch(await browser().$('dialog').getText(), /预览卡池更新/);
    assert.deepEqual((await archive()).bannerLibrary, loaded.bannerLibrary);
    const dataset = JSON.parse(await readFile(path.join(project, 'tests/fixtures/banner-data-v1.json'), 'utf8'));
    dataset.banners[0].id = 'gi-999998';
    const importFile = async () => {
      await selectFile(dataset, 'genshin.json');
      await waitFor(async () => /预览卡池更新/.test(await browser().$('dialog').getText()), 'v1 文件导入预览');
    };
    await importFile();
    await clickText('dialog button', '取消');
    assert.deepEqual((await archive()).bannerLibrary, loaded.bannerLibrary);
    await importFile();
    await takeScreenshot('banner-cleanup-import-preview');
    await clickText('dialog button', '应用卡池更新');
    await waitFor(async () => (await archive()).bannerLibrary.manual.filter(row => row.publicData?.id === 'gi-999998').length === 2, 'v1 双服文件保存为本地修订');
    const saved = await archive();
    assert.deepEqual(saved.bannerLibrary.network, loaded.bannerLibrary.network);
    assert.deepEqual(saved.bannerLibrary.manual.filter(row => row.publicData.id !== 'gi-999998'), revisions);
    assert.deepEqual(rawRecords(saved.accounts), state.accounts);
    await closeSession(); await startSession(exe, data);
    await browser().$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
    await waitFor(async () => await browser().$('button=立即检查更新').isEnabled(), '重启卡池检查完成');
    const restarted = await archive();
    assert.deepEqual(restarted.bannerLibrary.manual, saved.bannerLibrary.manual);
    assert.deepEqual(rawRecords(restarted.accounts), state.accounts);
    await closeSession();
    return { uiVersion: expectedVersion, manualMarksPreserved: true, localRevisionsPreserved: true,
      onlyV1NetworkRows: true, importCancelSafe: true, retiredJsonRejected: true, spreadsheetExportOnly: true, publicJsonImport: true, importedServers: 2, restartVerified: true };
  });
}
