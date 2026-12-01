import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore Node-only desktop harness, deliberately separate from product code
import { makePlan, classifyEvents, bounded, closeOverlap, originalRecords } from './desktop-regression-core.mjs';

test('桌面回归专项保留全部轻量动作，高风险各20次，混合顺序可重放', () => {
  const light = makePlan('light'), special = makePlan('special');
  assert.deepEqual(special.slice(0, light.length), light);
  for (const action of ['intro-skip', 'intro-cancel', 'intro-select', 'close-during-image', 'close-during-save']) assert.equal(special.filter((a: string) => a === action).length, 20);
  assert.equal(special.length, light.length + 19 * 11 + 100);
  assert.deepEqual(special, makePlan('special', 20, 100, 20261023));
  assert.notDeepEqual(special.slice(-100), makePlan('special', 20, 100, 42).slice(-100));
  assert.ok(new Set(special.slice(-100)).size > 4);
  assert.throws(() => makePlan('special', -1));
  assert.throws(() => makePlan('special', 20, Infinity));
});

const event = (name: string, second: number, metrics = {}) => ({ event: name, at: `2026-10-23T00:00:${String(second).padStart(2, '0')}Z`, metrics });
test('正常准备关闭后的 browser-exited 独立标记，不误报崩溃', () => {
  const rows = [event('close.request', 1), event('close.prepared', 2), event('webview.process_failed', 3, { category: 'browser-exited', kind: 0, exitCode: 0 })];
  const failures = classifyEvents(rows);
  assert.equal(failures.length, 1); assert.equal(failures[0].expectedShutdown, true);
  assert.equal(failures[0].details.reason, null);
});
test('仅发出关闭请求、关闭前退出及非browser故障均不能被关闭上下文掩盖', () => {
  for (const rows of [
    [event('close.request', 1), event('webview.process_failed', 2, { category: 'browser-exited' })],
    [event('webview.process_failed', 1, { category: 'browser-exited' }), event('close.prepared', 2)],
    [event('close.prepared', 1), event('webview.process_failed', 2, { category: 'renderer-exited' })],
  ]) assert.equal(classifyEvents(rows)[0].expectedShutdown, false);
});
test('自动恢复和有符号退出码仍保留异常，字段缺失写null', () => {
  const failures = classifyEvents([event('webview.process_failed', 1, { category: 'browser-exited', exitCode: -1073741819 }), event('frontend.recovered', 3)]);
  assert.equal(failures.length, 2); assert.ok(failures.every((r: {expectedShutdown: boolean}) => !r.expectedShutdown));
  assert.equal(failures[0].details.exitCode, -1073741819); assert.equal(failures[0].details.kind, null);
});
test('关闭与加载相邻但未命中在途窗口，不算并发关闭覆盖', () => {
  assert.equal(closeOverlap([event('dialog.selected', 1), event('image.read', 2), event('close.request', 3)], 'image').status, 'not-hit');
  assert.equal(closeOverlap([event('dialog.selected', 1), event('close.request', 2), event('image.read', 3)], 'image').status, 'hit');
  assert.equal(closeOverlap([event('image.decode.start', 1), event('close.request', 2), event('image.decode.done', 3)], 'image').status, 'hit');
  assert.equal(closeOverlap([event('save.ipc.start', 1), event('close.request', 2)], 'save').status, 'not-hit');
  assert.equal(closeOverlap([event('save.ipc.start', 1), event('close.request', 2), event('save.ipc.done', 3)], 'save').status, 'hit');
});
test('采集超时独立返回，不被永不返回的渲染调用阻塞', async () => {
  await assert.rejects(bounded(() => new Promise(() => {}), 20, '合成挂起'), /超时.*合成挂起/);
  assert.equal(await bounded(async () => '已保存', 100, '日志'), '已保存');
});
test('档案重排不误报丢失，字符串ID、手动标记及原始时间必须完全保留', () => {
  const a = { id: '9223372036854775807', time: '2025-04-09 12:00:00', isUp: false, autoUp: {status: 'pending'} };
  const b = { id: '9223372036854775806', time: '2025-04-09 12:00:01', isUp: true };
  const state = { accounts: [{game: 'starrail', uid: '100000001', records: [a,b]}] };
  const reordered = { accounts: [{game: 'starrail', uid: '100000001', records: [b,{...a,autoUp:{status:'up'}}]}] };
  assert.deepEqual(originalRecords(state), originalRecords(reordered));
  assert.notDeepEqual(originalRecords(state), originalRecords({accounts:[{...state.accounts[0],records:[{...a,isUp:true},b]}]}));
});
