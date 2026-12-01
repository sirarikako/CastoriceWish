import test from 'node:test';
import assert from 'node:assert/strict';
import { compareVersions, createAppUpdates, parseRelease, AUTO_CHECK_INTERVAL, UPDATE_CACHE_KEY, RELEASE_REPOSITORY } from '../src/appUpdates';
import { createDesktopApi } from '../src/desktop';

const release = (version = '0.3.1', patch = {}) => ({ tag_name: `v${version}`, html_url: `${RELEASE_REPOSITORY}/releases/tag/v${version}`, draft: false, prerelease: false, published_at: '2026-10-24T00:00:00Z', body: '改进体验\n修复问题', ...patch });
function memory() { const values = new Map<string, string>(); return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } }; }
const tick = () => new Promise(resolve => setImmediate(resolve));

test('数字版本比较覆盖新、相同、旧版本和不同位数，不接受预发布或非数字版本', () => {
  for (const [a, b, expected] of [['0.2.10', '0.2.9', 1], ['v0.3.0', '0.3.0', 0], ['0.2.49', '0.3.0', -1], ['1.0.0', '0.99.999', 1], ['0.10.0', '0.9.99', 1]] as const) assert.equal(compareVersions(a, b), expected);
  for (const value of ['0.3.0-beta', '0.3', 'latest', '0.03.0', '0.3.0+build', '../0.3.0']) assert.throws(() => compareVersions(value, '0.3.0'));
});
test('只接受正式 Release 和对应版本官方页面；更新说明按原文保留', () => {
  assert.equal(parseRelease(release())?.version, '0.3.1');
  assert.equal(parseRelease(release('0.3.1', { draft: true })), null);
  assert.equal(parseRelease(release('0.3.1', { prerelease: true })), null);
  assert.equal(parseRelease(null), null);
  assert.equal(parseRelease(release('0.3.1', { body: null }))?.notes, '此版本暂无更新说明。');
  for (const url of ['http://github.com/sirarikako/CastoriceWish/releases/tag/v0.3.1', `${RELEASE_REPOSITORY}.evil/releases/tag/v0.3.1`, 'https://github.com/other/repo/releases/tag/v0.3.1', 'https://github.com/sirarikako/CastoriceWish.Releases/releases/tag/v0.3.1', `${RELEASE_REPOSITORY}/releases/tag/v0.3.2`, `${RELEASE_REPOSITORY}/releases/tag/v0.3.1?x=1`, `${RELEASE_REPOSITORY}/releases/download/v0.3.1/a.exe`]) assert.throws(() => parseRelease(release('0.3.1', { html_url: url })));
  for (const value of [undefined, [], 'bad', {}, release('0.3.1', { draft: undefined }), release('0.3.1', { published_at: null }), release('0.3.1', { body: {} })]) assert.throws(() => parseRelease(value));
});
test('新版本打开设置详情，相同及旧版本显示最新；404 明确暂无发行', async () => {
  for (const [raw, status] of [[release(), 'available'], [release('0.3.0'), 'latest'], [release('0.2.49'), 'latest'], [null, 'unpublished'], [release('0.4.0', { draft: true }), 'unpublished'], [release('0.4.0', { prerelease: true }), 'unpublished']] as const) {
    const store = createAppUpdates({ currentVersion: '0.3.0', fetchRelease: async () => raw });
    await store.check('manual'); assert.equal(store.getSnapshot().status, status);
    assert.equal(store.getSnapshot().details, status === 'available' ? 'settings' : null);
  }
});

test('Pages 备用发行信息允许缺少日期和说明，校验官方链接且不跨重启缓存', async () => {
  const raw = release('0.3.9', { published_at: null, body: null, metadata_source: 'github-pages' });
  assert.equal(parseRelease(raw)?.publishedAt, null);
  assert.equal(parseRelease(raw)?.notes, '此版本暂无更新说明。');
  for (const patch of [{ metadata_source: 'other' }, { metadata_source: undefined }, { html_url: 'https://example.invalid/' }, { tag_name: 'v0.3.9-beta' }, { published_at: 'invalid' }]) {
    assert.throws(() => parseRelease({ ...raw, ...patch }));
  }
  const storage = memory();
  let failed = false;
  const options = { currentVersion: '0.3.8', storage, fetchRelease: async () => { if (failed) throw Error('所有版本检查来源均未成功'); return raw; } };
  const store = createAppUpdates(options);
  await store.check('manual');
  assert.equal(store.getSnapshot().status, 'available');
  assert.equal(store.getSnapshot().error, '');
  assert.equal(store.getSnapshot().details, 'settings');
  const restarted = createAppUpdates(options);
  assert.equal(restarted.getSnapshot().update, null);
  assert.equal(storage.getItem(UPDATE_CACHE_KEY), null);
  assert.equal(store.getSnapshot().update?.publishedAt, null);
  failed = true;
  await restarted.check('manual');
  assert.equal(restarted.getSnapshot().status, 'error');
  assert.equal(restarted.getSnapshot().update, null);
  assert.equal(createAppUpdates({ ...options, currentVersion: '0.3.9' }).getSnapshot().update, null);
  for (const currentVersion of ['0.3.9', '0.3.10']) {
    const current = createAppUpdates({ currentVersion, fetchRelease: async () => raw });
    await current.check('manual');
    assert.equal(current.getSnapshot().status, 'latest');
  }
});
test('自动检查在本次运行每天一次，重启重新检查且不落盘尝试时间', async () => {
  let count = 0, time = 100000;
  const storage = memory(), options = { storage, now: () => time, fetchRelease: async () => { count++; throw Error('模拟网络失败'); } };
  const first = createAppUpdates(options); await first.check('auto'); assert.equal(first.getSnapshot().status, 'idle');
  await first.check('auto'); const restarted = createAppUpdates(options); await restarted.check('auto'); assert.equal(count, 2);
  await restarted.check('manual'); assert.equal(count, 3); assert.equal(restarted.getSnapshot().status, 'error');
  time += AUTO_CHECK_INTERVAL - 1; await restarted.check('auto'); assert.equal(count, 3);
  time++; await restarted.check('auto'); assert.equal(count, 4);
  const upgraded = createAppUpdates({ ...options, currentVersion: '1.0.0' });
  await upgraded.check('auto'); assert.equal(count, 5, '每次启动独立检查');
  assert.equal(storage.getItem(UPDATE_CACHE_KEY), null);
});
test('暂不更新及网络失败保留本次运行提示，重启不恢复缓存', async () => {
  let raw: unknown = release(); const storage = memory();
  const options = { currentVersion: '0.3.0', storage, fetchRelease: async () => { if (raw instanceof Error) throw raw; return raw; } };
  const store = createAppUpdates(options); await store.check('manual');
  store.dismissDetails(); assert.equal(store.getSnapshot().details, null); assert.equal(store.getSnapshot().update?.version, '0.3.1');
  store.showDetails('titlebar'); assert.equal(store.getSnapshot().details, 'titlebar'); store.dismissDetails();
  raw = Error('模拟断网'); await store.check('manual'); assert.equal(store.getSnapshot().status, 'error'); assert.equal(store.getSnapshot().update?.version, '0.3.1');
  store.showDetails('titlebar'); assert.equal(store.getSnapshot().details, 'titlebar');
  const restored = createAppUpdates(options); assert.equal(restored.getSnapshot().update, null);
  const upgraded = createAppUpdates({ ...options, currentVersion: '0.3.1' }); assert.equal(upgraded.getSnapshot().update, null);
});
test('自动检查失败静默保留更新，异常响应和超时支持重试且不清除更新', async () => {
  let time = 1000, transport = async (): Promise<unknown> => release();
  const store = createAppUpdates({ currentVersion: '0.3.0', now: () => time, fetchRelease: () => transport(), timeoutMs: 8 });
  await store.check('auto'); assert.equal(store.getSnapshot().details, null);
  time += AUTO_CHECK_INTERVAL; transport = async () => { throw Error('模拟网络错误'); };
  await store.check('auto'); assert.equal(store.getSnapshot().status, 'available'); assert.equal(store.getSnapshot().error, '');
  transport = async () => ({}); await store.check('manual'); assert.equal(store.getSnapshot().status, 'error');
  transport = () => new Promise(() => {}); await store.check('manual'); assert.match(store.getSnapshot().error, /超时/); assert.ok(store.getSnapshot().update);
  transport = async () => release(); await store.check('manual'); assert.equal(store.getSnapshot().status, 'available');
});
test('并发请求合并且手动加入自动请求时得到明确结果，不阻塞调用线程', async () => {
  let resolve!: (value: unknown) => void, count = 0;
  const store = createAppUpdates({ currentVersion: '0.3.0', fetchRelease: () => { count++; return new Promise(ok => { resolve = ok; }); } });
  const auto = store.check('auto'); assert.equal(store.getSnapshot().status, 'checking');
  const manual = store.check('manual'); assert.equal(manual, auto); await tick(); assert.equal(count, 1);
  resolve(release()); await auto; assert.equal(store.getSnapshot().details, 'settings');
});
test('自动请求进行中手动加入，失败按手动检查报告且仍只发一个请求', async () => {
  let reject!: (reason: Error) => void;
  const store = createAppUpdates({ fetchRelease: () => new Promise((_, fail) => { reject = fail; }) });
  const automatic = store.check('auto'); await tick(); const manual = store.check('manual'); reject(Error('模拟断网')); await manual; await automatic;
  assert.equal(store.getSnapshot().status, 'error');
});
test('旧缓存被移除且不会读取或写入更新状态，禁止存储不阻止检查', async () => {
  for (const cached of ['bad', JSON.stringify({ currentVersion: '0.3.0', lastAttempt: 999999 })]) {
    const storage = memory(); storage.setItem(UPDATE_CACHE_KEY, cached); let count = 0;
    const store = createAppUpdates({ currentVersion: '0.3.0', storage, now: () => 100, fetchRelease: async () => { count++; return null; } });
    await store.check('auto'); assert.equal(count, 1); assert.equal(storage.getItem(UPDATE_CACHE_KEY), null);
  }
  const store = createAppUpdates({ currentVersion: '0.3.0', storage: { getItem() { assert.fail('不得读取缓存'); }, setItem() { assert.fail('不得写入缓存'); }, removeItem() { throw Error(); } }, fetchRelease: async () => release() });
  await store.check('manual'); assert.ok(store.getSnapshot().update);
});
test('桌面检查使用无参数专用命令，不携带 URL、Token 或档案', async () => {
  const calls: unknown[] = [];
  const desktop = await createDesktopApi({ invoke: async <T>(command: string, args?: Record<string, unknown>) => { calls.push([command, args]); return (command === 'frontend_session' ? 1 : null) as T; }, listen: async () => () => {} });
  assert.equal(await desktop.fetchAppRelease(), null);
  assert.deepEqual(calls, [['frontend_session', undefined], ['fetch_app_release', undefined]]);
});
