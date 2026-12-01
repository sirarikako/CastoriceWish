import test from 'node:test';
import assert from 'node:assert/strict';
import { createUpdateTestStore } from '../src/updateTest/runtime';
import { RELEASE_REPOSITORY } from '../src/appUpdates';

const tick = () => new Promise(resolve => setImmediate(resolve));
const realRelease = { tag_name: 'v0.3.2', html_url: `${RELEASE_REPOSITORY}/releases/tag/v0.3.2`, draft: false, prerelease: false, published_at: '2026-10-24T00:00:00Z', body: '真实传输测试响应' };
function fixture(fetchRelease: () => Promise<unknown> = async () => realRelease) {
  const disk = new Map<string, string>();
  let calls = 0, reads = 0, writes = 0;
  const options = { currentVersion: '0.3.1', fetchRelease: () => { calls++; return fetchRelease(); }, storage: {
    getItem: (key: string) => { reads++; return disk.get(key) ?? null; },
    setItem: (key: string, value: string) => { writes++; disk.set(key, value); },
  } };
  return { options, store: createUpdateTestStore(options), counts: () => ({ calls, reads, writes }), disk };
}

test('测试版默认离线模拟，所有模拟场景不调用真实传输或持久存储', async () => {
  const f = fixture();
  assert.equal(f.store.getScenario(), 'latest');
  await f.store.check('auto');
  assert.equal(f.store.getSnapshot().status, 'latest');
  for (const mode of ['available', 'network', '403', 'latest'] as const) await f.store.selectScenario(mode);
  assert.deepEqual(f.counts(), { calls: 0, reads: 0, writes: 0 });
});

test('模拟版本高于当前版本，并进入原有详情、关闭和反复打开流程', async () => {
  const { store } = fixture();
  await store.selectScenario('available');
  assert.equal(store.getSnapshot().status, 'available');
  assert.equal(store.getSnapshot().update?.version, '0.3.2');
  assert.equal(store.getSnapshot().details, 'settings');
  for (let i = 0; i < 3; i++) {
    store.dismissDetails();
    assert.equal(store.getSnapshot().details, null);
    assert.equal(store.getSnapshot().update?.version, '0.3.2');
    store.showDetails('titlebar');
    assert.equal(store.getSnapshot().details, 'titlebar');
  }
  store.dismissDetails();
  store.showDetails('settings');
  assert.equal(store.getSnapshot().details, 'settings');
});

test('新版本后的网络及 403 错误保留提示，已是最新清除提示', async () => {
  const { store } = fixture();
  await store.selectScenario('available');
  for (const mode of ['network', '403'] as const) {
    await store.selectScenario(mode);
    assert.equal(store.getSnapshot().status, 'error');
    assert.match(store.getSnapshot().error, mode === '403' ? /HTTP 403/ : /网络连接失败/);
    assert.equal(store.getSnapshot().update?.version, '0.3.2');
  }
  await store.selectScenario('latest');
  assert.equal(store.getSnapshot().status, 'latest');
  assert.equal(store.getSnapshot().update, null);
});

test('检查中可保持、合并重复检查并由其他场景解除，不留下旧状态覆盖', async () => {
  const { store } = fixture();
  const pending = store.selectScenario('checking');
  await tick();
  assert.equal(store.getSnapshot().status, 'checking');
  const joined = store.check('manual');
  assert.equal(joined, pending);
  await store.selectScenario('available');
  await pending;
  assert.equal(store.getSnapshot().status, 'available');
  // Also cover replacing a request before its transport microtask has started.
  const rapid = store.selectScenario('checking');
  await store.selectScenario('403');
  await rapid;
  assert.equal(store.getSnapshot().status, 'error');
  assert.match(store.getSnapshot().error, /403/);
});

test('恢复真实检查使用匿名传输但不落盘，模拟不会被慢真实结果覆盖', async () => {
  let resolve!: (value: unknown) => void;
  const f = fixture(() => new Promise(done => { resolve = done; }));
  const real = f.store.selectScenario('real');
  await tick();
  assert.equal(f.counts().calls, 1);
  assert.equal(f.store.getSnapshot().status, 'checking');
  await f.store.selectScenario('latest');
  resolve(realRelease);
  await real;
  assert.equal(f.store.getScenario(), 'latest');
  assert.equal(f.store.getSnapshot().status, 'latest');
  assert.equal(f.store.getSnapshot().update, null);
  const cached = [...f.disk.values()].join('');
  assert.equal(cached, '');
  assert.deepEqual(f.counts(), { calls: 1, reads: 0, writes: 0 });
  assert.doesNotMatch(cached, /离线模拟/);
});

test('恢复真实检查保留原错误处理，重启不恢复模拟选择或伪造缓存', async () => {
  const f = fixture(async () => { throw Error('真实 HTTP 403'); });
  await f.store.selectScenario('available');
  await f.store.selectScenario('real');
  assert.equal(f.store.getSnapshot().status, 'error');
  assert.match(f.store.getSnapshot().error, /真实 HTTP 403/);
  assert.equal(f.store.getSnapshot().update, null);
  const reads = f.counts().reads, writes = f.counts().writes;
  await f.store.selectScenario('available');
  const restarted = createUpdateTestStore(f.options);
  await restarted.check('auto');
  assert.equal(restarted.getScenario(), 'latest');
  assert.equal(restarted.getSnapshot().update, null);
  assert.equal(f.counts().reads, reads);
  assert.equal(f.counts().writes, writes);
});

test('共享订阅跨模拟与真实模式切换持续更新，解除订阅后不再通知', async () => {
  const { store } = fixture();
  let changes = 0;
  const unsubscribe = store.subscribe(() => changes++);
  await store.selectScenario('available');
  const before = changes;
  await store.selectScenario('real');
  assert.ok(changes > before);
  unsubscribe();
  const after = changes;
  await store.selectScenario('latest');
  assert.equal(changes, after);
});
