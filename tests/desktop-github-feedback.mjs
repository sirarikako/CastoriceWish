import assert from 'node:assert/strict';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function runGithubFeedbackAcceptance(context) {
  const { check, runRoot, sourceExe, fixture, startSession, closeSession, waitFor, clickText, takeScreenshot, setViewportSize } = context;
  await check('GitHub 提示专项：处理中与成功失败原位替换，连续操作逐帧无双消息', async () => {
    const directory = path.join(runRoot, 'GitHub 提示合成档案');
    const data = path.join(directory, 'CastoriceWish_Data');
    const exe = path.join(directory, path.basename(sourceExe));
    await mkdir(data, { recursive: true });
    await copyFile(sourceExe, exe);
    await writeFile(path.join(data, 'state.json'), fixture);
    await startSession(exe, data);
    const browser = context.browser();
    await setViewportSize(1180, 780);
    await browser.execute(() => {
      // UI responses only: never contact GitHub or use a real repository/token.
      const desktop = window.desktop;
      const originals = Object.fromEntries(['githubSyncStatus', 'configureGithubSync', 'previewGithubSync', 'applyGithubSync', 'loadState'].map(key => [key, desktop[key]]));
      const test = window.__githubFeedbackTest = { originals, samples: [], frames: 0, active: true, fail: false, reloadDelay: false };
      let status = { target: { repository: 'synthetic-user/private-backup', branch: 'main', path: 'CastoriceWish/snapshot.json' }, tokenConfigured: true };
      const delay = () => new Promise(resolve => setTimeout(resolve, 180));
      desktop.githubSyncStatus = async () => status;
      desktop.configureGithubSync = async target => { await delay(); test.reloadDelay = true; if (test.fail) throw Error('模拟配置保存失败'); status = { ...status, target }; return status; };
      desktop.previewGithubSync = async direction => {
        await delay();
        test.reloadDelay = true;
        return { id: 'synthetic-feedback-preview', direction, target: status.target, local: { accounts: 1, records: 1, appName: '合成档案', updatedAt: null }, remote: null };
      };
      desktop.applyGithubSync = async () => { await delay(); test.reloadDelay = true; if (test.fail) throw Error('模拟 GitHub 同步失败'); return { message: '全部记录与设置已上传到 GitHub。' }; };
      desktop.loadState = async (...args) => { if (test.reloadDelay) { test.reloadDelay = false; await delay(); } return originals.loadState(...args); };
      const sample = source => {
        const rows = [...document.querySelectorAll('.github-sync-feedback')];
        const row = rows[0];
        const value = { source, count: rows.length, text: rows.map(node => node.textContent).join(' | '), role: row?.getAttribute('role'), error: row?.classList.contains('error'), spinner: !!row?.querySelector('.spin') };
        const previous = test.samples.at(-1);
        if (!previous || JSON.stringify({ ...previous, source }) !== JSON.stringify(value)) test.samples.push(value);
      };
      test.observer = new MutationObserver(() => sample('mutation'));
      test.observer.observe(document.getElementById('root'), { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'role'] });
      const frame = () => { if (!test.active) return; test.frames++; sample('frame'); requestAnimationFrame(frame); };
      requestAnimationFrame(frame);
    });
    try {
      await browser.$('.settings-nav:not(.tools-nav):not(.home-nav)').click();
      await browser.$('[aria-label="GitHub 同步分支"]').setValue('feedback-test');
      await clickText('.github-sync-panel button', '保存配置');
      await waitFor(async () => (await browser.$('.github-sync-feedback').getText()).includes('正在处理'), '配置处理中');
      await browser.execute(() => { window.__githubFeedbackTest.firstRow = document.querySelector('.github-sync-feedback'); });
      await waitFor(async () => (await browser.$('.github-sync-feedback').getText()) === 'GitHub 同步配置已保存。', '配置保存结果');
      const configured = await browser.execute(() => window.__githubFeedbackTest.samples);
      assert.ok(configured.every(sample => sample.count <= 1), `配置收尾出现双消息：${JSON.stringify(configured)}`);
      assert.equal(await browser.execute(() => window.__githubFeedbackTest.firstRow === document.querySelector('.github-sync-feedback')), true, '提示应在同一节点原位更新');
      for (const [width, height] of [[1180, 780], [900, 540]]) {
        await setViewportSize(width, height);
        for (const fail of [false, true, false]) {
          await browser.execute(value => { window.__githubFeedbackTest.fail = value; }, fail);
          await clickText('.github-sync-panel button', '上传到 GitHub');
          await browser.$('.github-sync-dialog').waitForDisplayed();
          await waitFor(async () => (await browser.$$('.github-sync-feedback')).length === 0, '预览收尾完成');
          await clickText('.github-sync-dialog button', '确认上传');
          await waitFor(async () => (await browser.$('.github-sync-feedback').getText()).includes('正在处理'), '上传处理中');
          const expected = fail ? '模拟 GitHub 同步失败' : '全部记录与设置已上传到 GitHub。';
          await waitFor(async () => (await browser.$('.github-sync-feedback').getText()) === expected, '上传结果');
          const feedback = await browser.execute(() => {
            const node = document.querySelector('.github-sync-feedback');
            const rect = node.getBoundingClientRect();
            return { role: node.getAttribute('role'), error: node.classList.contains('error'), spinner: !!node.querySelector('.spin'), width: rect.width, scrollWidth: node.scrollWidth };
          });
          assert.equal(feedback.role, fail ? 'alert' : 'status');
          assert.equal(feedback.error, fail);
          assert.equal(feedback.spinner, false);
          assert.ok(feedback.scrollWidth <= feedback.width + 1);
        }
        await browser.$('.github-sync-feedback').scrollIntoView({ block: 'center' });
        await takeScreenshot(`github-feedback-success-${width}`);
      }
      // A failed save must also replace progress and clear the previous success.
      await browser.execute(() => { window.__githubFeedbackTest.fail = true; });
      await browser.$('[aria-label="GitHub 同步分支"]').setValue('failed-save');
      await clickText('.github-sync-panel button', '保存配置');
      await waitFor(async () => (await browser.$('.github-sync-feedback').getText()) === '模拟配置保存失败', '配置失败结果');
      await takeScreenshot('github-feedback-error');
      const result = await browser.execute(() => {
        const test = window.__githubFeedbackTest;
        return { samples: test.samples, frames: test.frames };
      });
      assert.ok(result.frames > 0);
      assert.ok(result.samples.every(sample => sample.count <= 1), `发现双消息：${JSON.stringify(result.samples)}`);
      for (const sample of result.samples.filter(sample => sample.count)) {
        assert.ok(sample.text);
        assert.equal(sample.spinner, sample.text === '正在处理 GitHub 同步…');
        assert.equal(sample.error, sample.role === 'alert');
      }
      assert.ok(result.samples.some(sample => sample.text === '全部记录与设置已上传到 GitHub。'));
      assert.ok(result.samples.some(sample => sample.role === 'alert'));
      return { ...result, sizes: [[1180, 780], [900, 540]], liveGithubRequests: 0, syntheticOnly: true };
    } finally {
      await browser.execute(() => {
        const test = window.__githubFeedbackTest;
        test.active = false; test.observer.disconnect();
        Object.assign(window.desktop, test.originals);
        delete window.__githubFeedbackTest;
      });
      await closeSession();
    }
  });
}
