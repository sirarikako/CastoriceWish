import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';

export async function runStage27Acceptance(context) {
  const { check, project, runRoot, sourceExe, fixture, startSession, closeSession, waitFor, clickText, takeScreenshot, setViewportSize, visiblePageHealthy } = context;
  const browser = () => context.browser();
  const directory = path.join(runRoot, '阶段27 文案与导出');
  const data = path.join(directory, 'CastoriceWish_Data');
  const exe = path.join(directory, path.basename(sourceExe));
  await check('阶段27：卡池数据通用文案、管理入口关闭及五主题两尺寸布局', async () => {
    await mkdir(data, { recursive: true }); await copyFile(sourceExe, exe);
    await writeFile(path.join(data, 'state.json'), fixture);
    await startSession(exe, data);
    await browser().$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
    await waitFor(async () => await browser().$('button=立即检查更新').isEnabled(), '备用快照检查结束');
    const presets = JSON.parse(await readFile(path.join(project, 'appearance.presets.json'), 'utf8'));
    for (const preset of presets) {
      await setViewportSize(1180, 780);
      await browser().$('[aria-label="打开外观工作台"]').click();
      await clickText('.preset-option', preset.name);
      await browser().$('[aria-label="关闭外观工作台"]').click();
      for (const [width, height] of [[1180, 780], [900, 540]]) {
        await setViewportSize(width, height);
        const text = await browser().$('.settings-content').getText();
        assert.match(text, /使用卡池数据/);
        assert.match(text, /默认使用 PolyxiaBannerData/);
        assert.doesNotMatch(text, /待完善|卡池管理|管理历史卡池/);
        assert.doesNotMatch(await browser().$('.banner-source:not(.banner-token) [role="status"]').getText(), /PolyxiaBannerData/);
        assert.doesNotMatch(text, /迁入旧版档案|选择旧数据目录|联网数据|尚未联网更新/);
        await visiblePageHealthy();
        assert.equal(await browser().$('button=管理历史卡池').isExisting(), false);
        if (preset === presets[0] && width === 900) {
          await browser().$('.banner-overview').scrollIntoView({ block: 'center' });
          await takeScreenshot('stage27-banner-data-minimum');
        }
      }
    }
    await browser().$('button=更新五星记录 UP').scrollIntoView({ block: 'center' });
    await takeScreenshot('stage27-calibration-no-manager');
    await closeSession();
    return { themes: 5, sizes: [[1180, 780], [900, 540]], legacyOptionRemoved: true, genericDataMessages: true, managerEntryRemoved: true, pendingCountRemoved: true };
  });
}
