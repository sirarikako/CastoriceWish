import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function runFirstLaunchAcceptance(ctx) {
  const { check, project, runRoot, sourceExe, fixture, startSession, closeSession, waitFor, clickText, takeScreenshot, setViewportSize } = ctx;
  const browser = () => ctx.browser();
  const phase = (label, action) => check(`首次引导专项：${label}`, action);
  const readState = data => readFile(path.join(data, 'state.json'), 'utf8').then(JSON.parse);
  async function prepare(label, state) {
    const directory = path.join(runRoot, label), data = path.join(directory, 'CastoriceWish_Data'), exe = path.join(directory, path.basename(sourceExe));
    await mkdir(data, { recursive: true }); await copyFile(sourceExe, exe);
    if (state) await writeFile(path.join(data, 'state.json'), JSON.stringify(state));
    return { data, exe };
  }
  const noCard = async () => {
    assert.equal(await browser().$('.appearance-recommendation').isExisting(), false);
    assert.equal(await browser().$('.appearance-background-note').isExisting(), false);
    assert.equal(await browser().$('button=获取推荐主题图片').isExisting(), true);
    assert.equal(await browser().$('button=更换图片').isExisting(), true);
  };
  await phase('全新目录默认放大并显示会话专属卡片，跳过仅隐藏卡片，选图及重启正常', async () => {
    const { data, exe } = await prepare('首次推荐 新目录'); await startSession(exe, data);
    const initial = await browser().execute(() => ({ width: innerWidth, height: innerHeight, availableWidth: screen.availWidth, availableHeight: screen.availHeight, dpi: devicePixelRatio }));
    assert.ok(Math.abs(initial.width - Math.min(1640, initial.availableWidth)) <= 2, JSON.stringify(initial));
    assert.ok(Math.abs(initial.height - Math.min(1100, initial.availableHeight)) <= 2, JSON.stringify(initial));
    const uiVersion = await browser().$('.version span:last-child').getText();
    assert.equal(uiVersion, `v${ctx.expectedVersion}`);
    await browser().$('.appearance-recommendation').waitForDisplayed();
    assert.equal(await browser().$$('.appearance-recommendation').length, 1);
    await waitFor(async () => (await readState(data)).settings.appearanceIntroSeen === true, '标记保存后本次卡片继续显示');
    assert.match(await browser().$('.appearance-recommendation').getText(), /推荐设置主题背景.*八城惺架.*マダム・キャストリス.*获取推荐图片.*暂时跳过/s);
    await takeScreenshot('40-first-recommendation-default');
    await browser().execute(() => { window.desktop.openExternal = async url => { window.__recommendationUrl = url; }; });
    await browser().$('.recommendation-actions .primary-button').click();
    assert.equal(await browser().execute(() => window.__recommendationUrl), 'https://x.com/yashiro_seika/status/1974444435686748276/photo/1');
    assert.equal(await browser().$('.appearance-recommendation').isExisting(), true);
    await browser().$('button=暂时跳过').click();
    await noCard(); assert.equal(await browser().$('.appearance-panel').isExisting(), true);
    const background = `data:image/png;base64,${(await readFile(path.join(project, 'public/game-icons/genshin.png'))).toString('base64')}`;
    await browser().execute(image => { window.desktop.chooseImage = async () => image; }, background);
    await clickText('.appearance-image button', '更换图片');
    await waitFor(async () => (await readState(data)).settings.background === background, '现有背景选择原子保存');
    await waitFor(() => browser().execute(() => { const image = document.querySelector('.appearance-image img'); return image?.complete && image.naturalWidth > 0; }), '背景预览显示');
    await setViewportSize(1180, 780);
    await browser().$('[aria-label="关闭外观工作台"]').click();
    await browser().$('[aria-label="打开外观工作台"]').click(); await noCard();
    await closeSession(); await startSession(exe, data);
    assert.equal(await browser().$('.appearance-panel').isExisting(), false);
    const restored = await browser().execute(() => ({ width: innerWidth, height: innerHeight }));
    assert.ok(Math.abs(restored.width - 1180) <= 2 && Math.abs(restored.height - 780) <= 2, JSON.stringify(restored));
    await browser().$('[aria-label="打开外观工作台"]').click(); await noCard();
    assert.equal((await readState(data)).settings.background, background);
    await closeSession();
    return { initial, restored, uiVersion, skipKeepsPanel: true, backgroundSaved: true };
  });
  await phase('首次卡片通过关闭按钮、外观开关及Escape完成，手动重开不重复', async () => {
    for (const close of ['关闭外观工作台', '打开外观工作台', 'Escape']) {
      const state = JSON.parse(fixture); state.settings.appearanceIntroSeen = false;
      const { data, exe } = await prepare(`首次关闭 ${close}`, state); await startSession(exe, data);
      await browser().$('.appearance-recommendation').waitForDisplayed();
      if (close === 'Escape') await browser().keys('Escape'); else await browser().$(`[aria-label="${close}"]`).click();
      assert.equal(await browser().$('.appearance-panel').isExisting(), false);
      await browser().$('[aria-label="打开外观工作台"]').click(); await noCard();
      await closeSession();
      assert.equal((await readState(data)).settings.appearanceIntroSeen, true);
    }
  });
  await phase('true及缺字段的旧v1档案不触发，既有窗口与主题设置保留', async () => {
    for (const seen of [true, undefined]) {
      const state = JSON.parse(fixture); state.settings.appearanceIntroSeen = seen;
      state.settings.appearance = { scope: 'header', palette: 'rose', panelOpacity: 82, cardOpacity: 76, blur: 3, positionX: 61, positionY: 38 };
      const { data, exe } = await prepare(`旧档案 ${seen}`, state);
      await writeFile(path.join(data, 'window-state.json'), JSON.stringify({ width: 1100, height: 700, maximized: false }));
      await startSession(exe, data);
      assert.equal(await browser().$('.appearance-panel').isExisting(), false);
      assert.ok(await browser().execute(() => Math.abs(innerWidth - 1100) <= 2 && Math.abs(innerHeight - 700) <= 2));
      await browser().$('[aria-label="打开外观工作台"]').click(); await noCard();
      await browser().execute(() => { window.desktop.openExternal = async url => { window.__normalUrl = url; }; });
      await clickText('.appearance-image button', '获取推荐主题图片');
      assert.equal(await browser().execute(() => window.__normalUrl), 'https://x.com/yashiro_seika/status/1974444435686748276/photo/1');
      await closeSession();
      const saved = await readState(data);
      assert.equal(saved.settings.background, state.settings.background);
      assert.deepEqual(saved.settings.appearance, state.settings.appearance);
      assert.equal(saved.settings.appearanceIntroSeen, seen);
    }
  });
  await phase('档案及备份加载失败时无首次引导，原始字节保留且不写入完成标记', async () => {
    const { data, exe } = await prepare('首次引导 损坏档案');
    const main = '合成损坏档案 {invalid', backup = '合成损坏备份 {invalid';
    await writeFile(path.join(data, 'state.json'), main); await writeFile(path.join(data, 'state.backup.json'), backup);
    await startSession(exe, data, true);
    assert.equal(await browser().$('.appearance-panel').isExisting(), false);
    assert.equal(await browser().$('.appearance-recommendation').isExisting(), false);
    assert.equal(await browser().$('[aria-label="打开外观工作台"]').isEnabled(), false);
    await closeSession();
    assert.equal(await readFile(path.join(data, 'state.json'), 'utf8'), main);
    assert.equal(await readFile(path.join(data, 'state.backup.json'), 'utf8'), backup);
  });
}
