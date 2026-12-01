import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

/** Final production EXE, real anonymous official images, isolated synthetic account. */
export async function runOfficialRefreshAcceptance(ctx) {
  if (!process.argv.includes('--official-refresh-only')) return;
  const { check, runRoot, sourceExe, fixture, startSession, closeSession, clickText, takeScreenshot, waitFor } = ctx;
  const directory = path.join(runRoot, '缺图提前刷新');
  const data = path.join(directory, 'CastoriceWish_Data');
  const cache = path.join(data, 'image-cache');
  const exe = path.join(directory, path.basename(sourceExe));
  const source = id => `cw-item:genshin:${id === '14525' ? 'weapon' : 'character'}:${id}`;
  const file = id => path.join(cache, createHash('sha256').update(source(id)).digest('hex') + '.image');
  const snapshotFile = path.join(cache, 'official-genshin-0.json');
  let saved;
  let imageTimes;
  await check('官方图片缺项：一小时前目录提前刷新，真实新角色和武器下载及渲染', async () => {
    await mkdir(cache, { recursive: true }); await copyFile(sourceExe, exe);
    const state = JSON.parse(fixture);
    Object.assign(state.settings, { appearanceIntroSeen: true, background: '', appName: '官方图片缺项隔离验收' });
    state.accounts = [{ game: 'genshin', uid: '100000001', timezone: 8, lang: 'zh-cn', records: [
      { game: 'genshin', uid: '100000001', id: '9000000000000000001', gachaType: '301', itemId: '10000136', name: '米提亚', itemType: '角色', rank: 5, time: '2026-11-04 08:00:00', isUp: true },
      { game: 'genshin', uid: '100000001', id: '9000000000000000002', gachaType: '302', itemId: '14525', name: '秘星典谕', itemType: '武器', rank: 5, time: '2026-11-04 08:01:00', isUp: true },
    ] }];
    await writeFile(path.join(data, 'state.json'), JSON.stringify(state));
    await writeFile(path.join(data, 'sentinel.txt'), '隔离合成资料，保留此文件');
    const fetchedAt = Math.floor(Date.now() / 1000) - 3600;
    const seed = JSON.stringify({ fetched_at: fetchedAt, items: { 'character:1': ['https://example.com/old.png'] } });
    await writeFile(snapshotFile, seed);
    await writeFile(path.join(cache, 'official-genshin-1.json'), seed);
    await startSession(exe, data);
    await waitFor(() => ctx.browser().execute(() => [...document.querySelectorAll('.pull-card img')].some(image => image.complete && image.naturalWidth > 0)), '米提亚实际图片', 60000);
    saved = JSON.parse(await readFile(snapshotFile, 'utf8'));
    assert.ok(saved.fetched_at > fetchedAt && saved.fetched_at - fetchedAt < 86400);
    assert.ok(saved.items['character:10000136']?.length);
    assert.ok(saved.items['weapon:14525']?.length);
    await takeScreenshot('official-refresh-new-character');
    await clickText('.banner-tabs button', '武器 UP');
    await waitFor(() => ctx.browser().execute(() => document.querySelector('.pull-card')?.textContent.includes('秘星典谕') && [...document.querySelectorAll('.pull-card img')].some(image => image.complete && image.naturalWidth > 0)), '秘星典谕实际图片', 60000);
    await takeScreenshot('official-refresh-new-weapon');
    const assets = [];
    for (const id of ['10000136', '14525']) {
      const bytes = await readFile(file(id));
      assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      assets.push({ id, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    }
    assert.equal(await readFile(path.join(cache, 'official-genshin-1.json'), 'utf8'), seed, '国服成功时不刷新国际服目录');
    await closeSession();
    imageTimes = await Promise.all(['10000136', '14525'].map(async id => (await stat(file(id))).mtimeMs));
    return { oldDirectoryAgeSeconds: 3600, fetchedAt: saved.fetched_at, assets, globalUntouched: true };
  });
  await check('官方图片缺项：重启复用有效目录和图片，短冷却拒绝不同未知物品反复刷新', async () => {
    const globalFile = path.join(cache, 'official-genshin-1.json');
    await writeFile(globalFile, JSON.stringify({ ...saved, items: { 'character:1': ['https://example.com/old.png'] } }));
    const before = await Promise.all([snapshotFile, globalFile].map(filename => readFile(filename, 'utf8')));
    await startSession(exe, data);
    const outcomes = await ctx.browser().execute(async () => Promise.all(['99999991', '99999992', '99999993'].map(async id => {
      try { await window.desktop.cachedImage(`cw-item:genshin:character:${id}`); return false; } catch { return true; }
    })));
    assert.deepEqual(outcomes, [true, true, true]);
    assert.deepEqual(await Promise.all([snapshotFile, globalFile].map(filename => readFile(filename, 'utf8'))), before);
    await clickText('.banner-tabs button', '武器 UP');
    await waitFor(() => ctx.browser().execute(() => [...document.querySelectorAll('.pull-card img')].some(image => image.complete && image.naturalWidth > 0)), '重启后已缓存武器显示');
    assert.deepEqual(await Promise.all(['10000136', '14525'].map(async id => (await stat(file(id))).mtimeMs)), imageTimes);
    await closeSession();
    assert.equal(await readFile(path.join(data, 'sentinel.txt'), 'utf8'), '隔离合成资料，保留此文件');
    const state = JSON.parse(await readFile(path.join(data, 'state.json'), 'utf8'));
    assert.equal(state.accounts[0].records.length, 2);
    assert.ok(state.accounts[0].records.every(record => record.isUp === true));
    return { restartReusedImages: true, snapshotsUnchangedDuringCooldown: true, unknownItems: outcomes.length, manualMarksAndSentinelPreserved: true };
  });
}
