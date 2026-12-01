import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function runStage38Acceptance(ctx) {
  const { check, project, runRoot, sourceExe, fixture, startSession, closeSession, waitFor, clickText, takeScreenshot, setViewportSize } = ctx;
  const browser = () => ctx.browser();
  const phase = (name, action) => check(`阶段38：${name}`, action);
  let exe, data;
  const saved = async () => JSON.parse(await readFile(path.join(data, 'state.json'), 'utf8'));
  async function prepare(label, state) {
    const directory = path.join(runRoot, label);
    data = path.join(directory, 'CastoriceWish_Data'); exe = path.join(directory, path.basename(sourceExe));
    await mkdir(data, { recursive: true }); await copyFile(sourceExe, exe);
    if (state) await writeFile(path.join(data, 'state.json'), JSON.stringify(state));
  }
  await phase('新目录首次自动打开外观工作台，推荐入口及最小窗口可读，重启不重复', async () => {
    await prepare('首次外观 引导'); await startSession(exe, data);
    const uiVersion = await browser().$('.version span:last-child').getText();
    assert.equal(uiVersion, `v${ctx.expectedVersion}`);
    await browser().$('.appearance-panel').waitForDisplayed();
    assert.match(await browser().$('.appearance-recommendation').getText(), /推荐设置主题背景.*八城惺架.*マダム・キャストリス.*获取推荐图片.*暂时跳过/s);
    for (const [width, height] of [[1180, 780], [900, 540]]) {
      await setViewportSize(width, height);
      const layout = await browser().execute(() => {
        const panel = document.querySelector('.appearance-panel');
        const note = document.querySelector('.recommendation-heading').getBoundingClientRect();
        return { overflow: panel.scrollWidth > panel.clientWidth + 1, noteVisible: note.top >= 48 && note.left >= 0 && note.right <= innerWidth && note.bottom <= innerHeight };
      });
      assert.equal(layout.overflow, false); assert.equal(layout.noteVisible, true);
      await takeScreenshot(`38-first-appearance-${width}`);
    }
    await browser().execute(() => { window.desktop.openExternal = async url => { window.__recommendedUrl = url; }; });
    await clickText('.appearance-image button', '获取推荐主题图片');
    assert.equal(await browser().execute(() => window.__recommendedUrl), 'https://x.com/yashiro_seika/status/1974444435686748276/photo/1');
    await browser().$('[aria-label="关闭外观工作台"]').click();
    await waitFor(async () => (await saved()).settings.appearanceIntroSeen === true, '首次引导标记持久保存');
    await closeSession(); await startSession(exe, data);
    assert.equal(await browser().$('.appearance-panel').isExisting(), false);
    await browser().$('[aria-label="打开外观工作台"]').click();
    await browser().$('.appearance-panel').waitForDisplayed();
    assert.equal(await browser().$('.appearance-recommendation').isExisting(), false);
    await browser().keys('Escape'); await closeSession();
    return { uiVersion, firstLaunchAndRestartVerified: true };
  });
  await phase('旧档案不弹首次引导，多游戏多UID导入后查询昵称，失败空值保留并重启恢复', async () => {
    const state = JSON.parse(fixture); state.accounts = []; state.settings.background = ''; state.settings.avatarOverrides = {};
    delete state.settings.appearanceIntroSeen;
    state.settings.accountNames = { 'genshin:600000002': '原有旅行者', 'starrail:600000002': '原有开拓者' };
    await prepare('导入后昵称', state); await startSession(exe, data);
    assert.equal(await browser().$('.appearance-panel').isExisting(), false);
    const payload = { info: { version: 'v4.2' }, hk4e: [], hkrpg: [] };
    for (const game of ['genshin', 'starrail']) for (const uid of ['600000001', '600000002']) {
      payload[game === 'genshin' ? 'hk4e' : 'hkrpg'].push({ uid, lang: 'zh-cn', timezone: 8, list: [{
        id: uid, gacha_type: game === 'genshin' ? '301' : '11', item_id: game === 'genshin' ? '11301' : '20001',
        name: '合成三星物品', item_type: game === 'genshin' ? '武器' : '光锥', rank_type: '3', time: '2026-10-17 12:00:00', count: '1', ...(game === 'starrail' ? { gacha_id: '2001' } : {}),
      }] });
    }
    payload.hk4e.push(payload.hk4e[0]);
    await browser().execute(text => {
      window.__importNameCalls = [];
      window.desktop.importFile = async () => ({ name: '合成抽卡记录.json', text });
      window.desktop.fetchAccountName = async (game, uid) => {
        const state = await window.desktop.loadState();
        if (!state.accounts.some(account => account.game === game && account.uid === uid && account.records.some(record => record.id === uid))) throw Error('查询名称之前未保存记录');
        window.__importNameCalls.push(`${game}:${uid}`);
        if (uid.endsWith('2')) { if (game === 'genshin') throw Error('模拟Enka限流'); return '  '; }
        return game === 'genshin' ? ' 新旅行者 ' : '新开拓者';
      };
    }, JSON.stringify(payload));
    await clickText('.header-actions button', '导入');
    await waitFor(async () => (await browser().$('.toast').getText()).includes('用户名暂未更新'), '导入完成及失败提示');
    const result = await saved();
    assert.equal(result.accounts.length, 4); assert.equal(result.accounts.reduce((sum, a) => sum + a.records.length, 0), 4);
    assert.deepEqual(result.settings.accountNames, { 'genshin:600000001': '新旅行者', 'starrail:600000001': '新开拓者', 'genshin:600000002': '原有旅行者', 'starrail:600000002': '原有开拓者' });
    assert.equal((await browser().execute(() => window.__importNameCalls)).length, 4);
    assert.match(await browser().$('[role="combobox"][aria-label="选择账号"]').getText(), /新旅行者/);
    await takeScreenshot('38-import-account-name');
    await browser().execute(() => { window.desktop.importFile = async () => null; });
    await clickText('.header-actions button', '导入');
    assert.equal((await browser().execute(() => window.__importNameCalls)).length, 4);
    await browser().execute(() => { window.desktop.importFile = async () => ({ name: '损坏.json', text: '{bad' }); });
    await clickText('.header-actions button', '导入');
    await waitFor(async () => (await browser().$('.toast').getText()).includes('有效的 JSON'), '损坏导入被拒绝');
    assert.equal((await browser().execute(() => window.__importNameCalls)).length, 4);
    await closeSession(); await startSession(exe, data);
    assert.deepEqual((await saved()).settings.accountNames, result.settings.accountNames);
    assert.equal(await browser().$('.appearance-panel').isExisting(), false);
    // Hold a lookup across a real native close request. The final close gate
    // lets us inspect the atomic save before allowing the process to exit.
    await browser().execute(text => {
      window.desktop.importFile = async () => ({ name: '关闭等待.json', text });
      window.desktop.fetchAccountName = async () => new Promise(resolve => { window.__finishImportName = resolve; });
      window.desktop.onBeforeClose(() => new Promise(resolve => { window.__finishQaClose = resolve; }));
    }, JSON.stringify({ info: payload.info, hk4e: [payload.hk4e[0]] }));
    await clickText('.header-actions button', '导入');
    await waitFor(() => browser().execute(() => Boolean(window.__finishImportName)), '导入进入名称查询');
    await browser().execute(() => window.desktop.close());
    await browser().execute(() => new Promise(resolve => setTimeout(resolve, 300)));
    assert.equal(await browser().execute(() => Boolean(window.__finishQaClose)), false);
    await browser().execute(() => window.__finishImportName('关闭前更新的用户名'));
    await waitFor(() => browser().execute(() => Boolean(window.__finishQaClose)), '关闭等待名称与保存完成');
    assert.equal((await saved()).settings.accountNames['genshin:600000001'], '关闭前更新的用户名');
    await browser().execute(() => {
      const nativeClose = window.desktop.close;
      window.desktop.close = () => { window.__finishQaClose(); nativeClose(); };
    });
    await closeSession();
  });
  await phase('双游戏自动地址事件回填输入框，过期事件隔离，取消清空且地址不落盘', async () => {
    const state = JSON.parse(fixture); state.settings.background = ''; state.accounts = [];
    await prepare('查询地址 回填', state); await startSession(exe, data);
    await browser().execute(() => {
      // Tauri freezes invoke. Stub only its sync HTTP transport; events and all
      // archive operations still use the real native IPC boundary.
      const nativeFetch = window.fetch;
      const response = (value, success) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json', 'Tauri-Response': success ? 'ok' : 'error' } });
      window.__syncQa = {};
      window.fetch = (input, options) => {
        const url = String(input);
        if (url === 'http://ipc.localhost/sync_game') {
          const args = JSON.parse(options.body);
          return new Promise(resolve => { window.__syncQa = { taskId: args.taskId, cancel: () => resolve(response('同步已取消', false)), options: args.options }; });
        }
        if (url === 'http://ipc.localhost/cancel_sync') { window.__syncQa.cancel(); return Promise.resolve(response(null, true)); }
        return nativeFetch(input, options);
      };
    });
    for (const game of ['原神', '崩坏']) {
      await clickText('.game-nav', game); await browser().$('.header-actions .primary-button').click(); await browser().$('.sync-start').click();
      await waitFor(() => browser().execute(() => Boolean(window.__syncQa.taskId)), '读取任务创建');
      await browser().execute(async () => {
        await window.__TAURI_INTERNALS__.invoke('plugin:event|emit', { event: 'sync-address', payload: { taskId: 'old-task', url: 'https://example.com/old' } });
      });
      assert.equal(await browser().$('.url-label textarea').getValue(), '');
      await browser().execute(async () => {
        await window.__TAURI_INTERNALS__.invoke('plugin:event|emit', { event: 'sync-address', payload: { taskId: window.__syncQa.taskId, url: 'https://example.com/?authkey=synthetic-stage38' } });
      });
      await waitFor(async () => (await browser().$('.url-label textarea').getValue()).includes('synthetic-stage38'), '自动查询地址显示');
      assert.doesNotMatch(await browser().$('.sync-progress').getText(), /authkey/);
      await takeScreenshot(`38-query-address-${game}`);
      await browser().$('.sync-cancel').click();
      await waitFor(async () => await browser().$('.sync-start').isEnabled(), '取消后恢复');
      assert.equal(await browser().$('.url-label textarea').getValue(), '');
      await browser().execute(async () => {
        await window.__TAURI_INTERNALS__.invoke('plugin:event|emit', { event: 'sync-address', payload: { taskId: window.__syncQa.taskId, url: 'https://example.com/late' } });
      });
      assert.equal(await browser().$('.url-label textarea').getValue(), '');
      await browser().$('.url-label textarea').setValue('https://example.com/?authkey=synthetic-manual-stage38');
      await browser().execute(() => { delete window.__syncQa.taskId; });
      await browser().$('.sync-start').click();
      await waitFor(() => browser().execute(() => Boolean(window.__syncQa.taskId)), '手动地址可再次读取');
      assert.equal(await browser().execute(() => window.__syncQa.options.url), 'https://example.com/?authkey=synthetic-manual-stage38');
      await browser().$('.sync-cancel').click();
      await waitFor(async () => await browser().$('.sync-start').isEnabled(), '手动读取取消后恢复');
      assert.equal(await browser().$('.url-label textarea').getValue(), '');
      await browser().$('[aria-label="关闭读取窗口"]').click();
      await browser().execute(() => { delete window.__syncQa.taskId; });
    }
    await closeSession();
    for (const filename of (await readdir(data)).filter(name => /state.*\.json$/.test(name))) assert.doesNotMatch(await readFile(path.join(data, filename), 'utf8'), /synthetic-stage38|authkey/);
  });
  await phase('构建目录无38张物品图，离线缺图显示名称，缓存和自选图片可用', async () => {
    const provenance = JSON.parse(await readFile(path.join(project, 'public/avatars/provenance.json'), 'utf8'));
    const distribution = await readdir(path.join(project, 'dist/avatars'));
    for (const entry of provenance) assert.equal(distribution.includes(path.basename(entry.file)), false);
    const state = JSON.parse(fixture); state.settings.background = ''; state.settings.avatarOverrides = {};
    state.accounts = [state.accounts.find(account => account.game === 'genshin')];
    const record = state.accounts[0].records.find(record => record.rank === 5);
    state.accounts[0].records = [record];
    const source = 'https://example.invalid/stage38-avatar.png';
    state.settings.avatarOverrides[`${record.game}:${record.itemId}`] = source;
    await prepare('离线图片', state); await startSession(exe, data);
    await browser().execute(() => { window.desktop.cachedImage = async () => { throw Error('模拟断网'); }; });
    await waitFor(async () => await browser().$('.pull-card .avatar').getText() === record.name.slice(0, 1), '无缓存离线名称占位', 45000);
    assert.equal(await browser().$('.pull-card .avatar').getText(), record.name.slice(0, 1));
    await closeSession();
    const cache = path.join(data, 'image-cache'); await mkdir(cache, { recursive: true });
    const cachedBytes = await readFile(path.join(project, 'public/game-icons/genshin.png'));
    await writeFile(path.join(cache, `${createHash('sha256').update(source).digest('hex')}.image`), cachedBytes);
    await startSession(exe, data);
    await waitFor(() => browser().execute(() => [...document.querySelectorAll('.pull-card img')].some(image => image.complete && image.naturalWidth > 0 && image.src.startsWith('http://cw-image.localhost/'))), '已有磁盘缓存离线显示');
    await closeSession();
    state.settings.avatarOverrides[`${record.game}:${record.itemId}`] = `data:image/png;base64,${(await readFile(path.join(project, 'public/game-icons/genshin.png'))).toString('base64')}`;
    await writeFile(path.join(data, 'state.json'), JSON.stringify(state));
    await startSession(exe, data);
    await waitFor(() => browser().execute(() => [...document.querySelectorAll('.pull-card img')].some(image => image.complete && image.naturalWidth > 0 && image.src.startsWith('blob:'))), '自选图片显示');
    await closeSession();
  });
}
