import assert from 'node:assert/strict';
import test from 'node:test';
import { createDesktopApi, type DesktopTransport } from '../src/desktop';
import { emptyState } from '../src/core';
import { mockConvertFileSrc, clearMocks } from '@tauri-apps/api/mocks';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
function harness(handler: (command: string, args?: Record<string, unknown>) => Promise<unknown> = async () => undefined) {
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  const listeners = new Map<string, (event: { payload: unknown }) => void>();
  const transport: DesktopTransport = {
    async invoke<T>(command: string, args?: Record<string, unknown>) {
      if (command === 'frontend_session') return 1 as T;
      calls.push({ command, args });
      return await handler(command, args) as T;
    },
    async listen<T>(event: string, callback: (event: { payload: T }) => void) {
      listeners.set(event, callback as (event: { payload: unknown }) => void);
      return () => { listeners.delete(event); };
    },
  };
  return { calls, transport, emit: (event: string, payload: unknown = event === 'before-close' ? { generation: 1 } : null) => listeners.get(event)?.({ payload }) };
}
const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));
const options = { gamePath: '', logPath: '' };
const result = { game: 'genshin' as const, records: [], source: 'synthetic' };

test('Enka names use the native boundary with only game and UID, and propagate lookup failures', async () => {
  const mock = harness(async (_, args) => {
    if (args?.game === 'genshin') return '旅行者';
    throw new Error('Enka 查询频率受限');
  });
  const api = await createDesktopApi(mock.transport);
  assert.equal(await api.fetchAccountName('genshin', '600000001'), '旅行者');
  await assert.rejects(api.fetchAccountName('starrail', '600000001'), /频率受限/);
  assert.deepEqual(mock.calls, [
    { command: 'fetch_account_name', args: { game: 'genshin', uid: '600000001' } },
    { command: 'fetch_account_name', args: { game: 'starrail', uid: '600000001' } },
  ]);
});

test('GitHub restore waits for saves and requires reload even if its IPC response fails', async () => {
  const save = deferred<void>();
  const apply = deferred<never>();
  const mock = harness(async command => {
    if (command === 'save_state') await save.promise;
    if (command === 'apply_github_sync') return apply.promise;
    if (command === 'load_state') return emptyState();
  });
  const api = await createDesktopApi(mock.transport);
  const saving = api.saveState(emptyState());
  const restore = api.applyGithubSync('synthetic-plan');
  const rejected = assert.rejects(restore, /synthetic transport interruption/);
  await nextTurn();
  assert.equal(mock.calls.some(c => c.command === 'apply_github_sync'), false);
  await assert.rejects(api.saveState(emptyState()), /暂停保存/);
  await assert.rejects(api.syncGame('genshin', options), /重新读取/);
  save.resolve(); await saving; await nextTurn();
  apply.reject(new Error('synthetic transport interruption'));
  await rejected;
  await assert.rejects(api.saveState(emptyState()), /暂停保存/);
  await api.loadState(); await api.saveState(emptyState());
});

test('GitHub configuration never includes unchanged credentials and passes explicit removal', async () => {
  const mock = harness(); const api = await createDesktopApi(mock.transport);
  const target = { repository: 'tester/private', branch: 'main', path: 'backup.json' };
  await api.githubSyncStatus();
  await api.configureGithubSync(target);
  await api.configureGithubSync(target, 'synthetic-token');
  await api.configureGithubSync(target, null);
  await api.previewGithubSync('download');
  assert.deepEqual(mock.calls, [
    { command: 'github_sync_status', args: undefined },
    { command: 'configure_github_sync', args: { target, removeToken: false } },
    { command: 'configure_github_sync', args: { target, token: 'synthetic-token', removeToken: false } },
    { command: 'configure_github_sync', args: { target, token: null, removeToken: true } },
    { command: 'preview_github_sync', args: { direction: 'download' } },
  ]);
});

test('automatic GitHub upload waits for local saving and never marks the archive for reload', async () => {
  const save = deferred<void>();
  const upload = deferred<{ uploaded: boolean; path: string }>();
  const mock = harness(async command => {
    if (command === 'save_state') return save.promise;
    if (command === 'auto_upload_github_sync') return upload.promise;
    if (command === 'sync_game') return result;
  });
  const api = await createDesktopApi(mock.transport);
  const saving = api.saveState(emptyState());
  const automatic = api.autoUploadGithubSync();
  await nextTurn();
  assert.equal(mock.calls.some(call => call.command === 'auto_upload_github_sync'), false);
  await assert.rejects(api.applyGithubSync('manual-preview'), /当前档案操作/);
  save.resolve(); await saving; await nextTurn();
  const call = mock.calls.find(call => call.command === 'auto_upload_github_sync');
  assert.equal(call?.args?.pageGeneration, 1);
  assert.equal(typeof call?.args?.session, 'string');
  await api.saveState(emptyState());
  await api.loadState();
  assert.deepEqual(await api.syncGame('genshin', options), result);
  upload.resolve({ uploaded: true, path: 'snapshot.auto.json' });
  assert.equal((await automatic).uploaded, true);
  await api.saveState(emptyState());
});

test('并发自动备份复用正在进行的上传，结束后可再次备份', async () => {
  const upload = deferred<{ uploaded: boolean }>();
  const mock = harness(async command => command === 'auto_upload_github_sync' ? upload.promise : undefined);
  const api = await createDesktopApi(mock.transport);
  const first = api.autoUploadGithubSync();
  const second = api.autoUploadGithubSync();
  await nextTurn();
  assert.equal(mock.calls.filter(call => call.command === 'auto_upload_github_sync').length, 1);
  upload.resolve({ uploaded: true });
  await Promise.all([first, second]);
  await api.autoUploadGithubSync();
  assert.equal(mock.calls.filter(call => call.command === 'auto_upload_github_sync').length, 2);
});

test('后台自动上传悬挂时，关闭先保存并放行；失败后仍可本地保存', async () => {
  const upload = deferred<never>();
  const mock = harness(async command => command === 'auto_upload_github_sync' ? upload.promise : undefined);
  const api = await createDesktopApi(mock.transport);
  const automatic = api.autoUploadGithubSync();
  const rejected = assert.rejects(automatic, /合成网络失败/);
  await nextTurn();
  api.onBeforeClose(async () => { await api.saveState(emptyState()); });
  mock.emit('before-close');
  await nextTurn();
  assert.equal(mock.calls.find(call => call.command === 'close_ready')?.args?.success, true);
  assert.equal(mock.calls.some(call => call.command === 'save_state'), true);
  upload.reject(new Error('合成网络失败'));
  await rejected; await nextTurn();
  assert.equal(mock.calls.find(call => call.command === 'close_ready')?.args?.success, true);
  await api.saveState(emptyState());
});

test('adapter preserves explicit command names, camel-case arguments and byte contents', async t => {
  const original = globalThis.window;
  Object.assign(globalThis, { window: {} });
  mockConvertFileSrc('windows');
  t.after(() => { clearMocks(); Object.assign(globalThis, { window: original }); });
  const mock = harness(async command => command === 'cached_image' ? 'a'.repeat(64) : undefined);
  const api = await createDesktopApi(mock.transport);
  await api.ready();
  await api.setTitle('我的中文档案');
  await api.fetchBannerUpdates('https://example.com/public/v1/manifest.json', { genshin: 'a'.repeat(64) });
  await api.githubTokenStatus();
  await api.setGithubToken('synthetic-test-token');
  await api.exportFile('内容', 'UIGF.json');
  await api.exportBannerFile(new Uint8Array([0, 127, 255]), 'xlsx');
  await api.choosePath('log', 'starrail');
  assert.equal(await api.cachedImage('https://enka.network/ui/test.png'), `http://cw-image.localhost/${'a'.repeat(64)}`);
  await api.cachedImage('https://enka.network/ui/test.png', true);
  await api.setFps120(false);
  await api.importLegacyData();
  assert.deepEqual(mock.calls, [
    { command: 'frontend_ready', args: { session: mock.calls[0].args?.session, pageGeneration: 1 } },
    { command: 'window_set_title', args: { title: '我的中文档案' } },
    { command: 'fetch_banner_updates', args: { manifestUrl: 'https://example.com/public/v1/manifest.json', cachedHashes: { genshin: 'a'.repeat(64) } } },
    { command: 'github_token_status', args: undefined },
    { command: 'set_github_token', args: { token: 'synthetic-test-token' } },
    { command: 'export_file', args: { text: '内容', suggestedName: 'UIGF.json' } },
    { command: 'export_banner_file', args: { bytes: [0, 127, 255], format: 'xlsx' } },
    { command: 'choose_path', args: { kind: 'log', game: 'starrail' } },
    { command: 'cached_image', args: { source: 'https://enka.network/ui/test.png', repair: false } },
    { command: 'cached_image', args: { source: 'https://enka.network/ui/test.png', repair: true } },
    { command: 'set_fps_120', args: { enabled: false } },
    { command: 'import_legacy_data', args: { session: mock.calls[0].args?.session, pageGeneration: 1 } },
  ]);
});

test('query addresses only reach the active sync and never progress or persistence commands', async () => {
  const pending = deferred<typeof result>();
  const mock = harness(async command => command === 'sync_game' ? pending.promise : undefined);
  const api = await createDesktopApi(mock.transport);
  const urls: string[] = [], messages: string[] = [];
  const unsubscribe = api.onSyncAddress(url => urls.push(url));
  api.onSyncProgress(message => messages.push(message));
  const sync = api.syncGame('genshin', options);
  const taskId = mock.calls[0].args?.taskId;
  const url = 'https://example.com/?authkey=synthetic-secret';
  mock.emit('sync-address', { taskId: 'old', url });
  mock.emit('sync-address', { taskId, url });
  unsubscribe();
  mock.emit('sync-address', { taskId, url });
  pending.resolve(result); await sync;
  api.onSyncAddress(value => urls.push(value));
  mock.emit('sync-address', { taskId, url });
  assert.deepEqual(urls, [url]);
  assert.deepEqual(messages, []);
  assert.equal(JSON.stringify(mock.calls).includes('synthetic-secret'), false);
});

test('progress only reaches current task subscribers and unsubscribe is synchronous', async () => {
  const pending = deferred<typeof result>();
  const mock = harness(async command => command === 'sync_game' ? pending.promise : undefined);
  const api = await createDesktopApi(mock.transport);
  const messages: string[] = [];
  const unsubscribe = api.onSyncProgress(message => messages.push(message));
  const sync = api.syncGame('genshin', options);
  const taskId = mock.calls[0].args?.taskId;
  mock.emit('sync-progress', { taskId: 'older-task', message: '旧任务' });
  mock.emit('sync-progress', { taskId, message: '正在同步' });
  unsubscribe();
  mock.emit('sync-progress', { taskId, message: '取消订阅后' });
  pending.resolve(result);
  assert.deepEqual(await sync, result);
  mock.emit('sync-progress', { taskId, message: '任务结束后' });
  assert.deepEqual(messages, ['正在同步']);
});

test('cancel waits for pending task, rejects late results and keeps task lock until settlement', async () => {
  const pending = deferred<typeof result>();
  const mock = harness(async command => command === 'sync_game' ? pending.promise : undefined);
  const api = await createDesktopApi(mock.transport);
  const messages: string[] = [];
  api.onSyncProgress(message => messages.push(message));
  const sync = api.syncGame('genshin', options);
  const rejected = assert.rejects(sync, /同步已取消，原有记录已保留/);
  const taskId = mock.calls[0].args?.taskId;
  let cancelled = false;
  const cancellation = api.cancelSync().then(() => { cancelled = true; });
  await nextTurn();
  assert.equal(cancelled, false);
  await assert.rejects(api.syncGame('genshin', options), /已有同步任务/);
  mock.emit('sync-progress', { taskId, message: '迟到进度' });
  pending.resolve(result);
  await rejected;
  await cancellation;
  assert.equal(cancelled, true);
  assert.deepEqual(messages, []);
  assert.deepEqual(mock.calls[1], { command: 'cancel_sync', args: { taskId } });
  await api.cancelSync();
  assert.equal(mock.calls.filter(call => call.command === 'cancel_sync').length, 1);
  assert.deepEqual(await api.syncGame('genshin', options), result);
});

test('close cancels and waits for sync, then waits for all registered saves before allowing close', async () => {
  const pending = deferred<typeof result>();
  const save = deferred<void>();
  const mock = harness(async command => command === 'sync_game' ? pending.promise : undefined);
  const api = await createDesktopApi(mock.transport);
  let saved = false;
  api.onBeforeClose(async () => { await save.promise; saved = true; });
  const sync = api.syncGame('genshin', options);
  const rejected = assert.rejects(sync, /同步已取消/);
  mock.emit('before-close');
  mock.emit('before-close');
  await nextTurn();
  assert.equal(mock.calls.filter(call => call.command === 'cancel_sync').length, 1);
  assert.equal(mock.calls.some(call => call.command === 'close_ready'), false);
  pending.resolve(result);
  await rejected;
  await nextTurn();
  assert.equal(saved, false);
  assert.equal(mock.calls.some(call => call.command === 'close_ready'), false);
  save.resolve();
  await nextTurn();
  assert.equal(saved, true);
  assert.deepEqual(mock.calls.at(-1), { command: 'close_ready', args: { generation: 1, success: true, pageGeneration: 1 } });
});

test('failed close save refuses closing; removed subscribers are never called', async () => {
  const mock = harness();
  const api = await createDesktopApi(mock.transport);
  const remove = api.onBeforeClose(async () => { throw new Error('不应调用'); });
  remove();
  api.onBeforeClose(async () => { throw new Error('磁盘写入失败'); });
  mock.emit('before-close');
  await nextTurn();
  assert.deepEqual(mock.calls, [{ command: 'close_ready', args: { generation: 1, success: false, pageGeneration: 1 } }]);
});

test('migration flushes accepted saves and blocks stale saves/sync until imported state reloads', async () => {
  const saved = deferred<void>();
  const migrated = deferred<boolean>();
  const reloaded = deferred<ReturnType<typeof emptyState>>();
  const mock = harness(async command => {
    if (command === 'save_state') return saved.promise;
    if (command === 'import_legacy_data') return migrated.promise;
    if (command === 'load_state') return reloaded.promise;
  });
  const api = await createDesktopApi(mock.transport);
  const oldState = emptyState();
  const newState = { ...emptyState(), updatedAt: '2026-10-13T00:00:00Z' };
  const save = api.saveState(oldState);
  const migration = api.importLegacyData();
  await nextTurn();
  assert.deepEqual(mock.calls.map(call => call.command), ['save_state']);
  await assert.rejects(api.saveState(oldState), /迁入与重新读取期间暂停保存/);
  await assert.rejects(api.syncGame('genshin', options), /旧档案正在迁入/);
  await assert.rejects(api.importLegacyData(), /正在迁入或等待重新读取/);
  saved.resolve();
  await save;
  await nextTurn();
  assert.deepEqual(mock.calls.map(call => call.command), ['save_state', 'import_legacy_data']);
  migrated.resolve(true);
  assert.equal(await migration, true);
  await assert.rejects(api.saveState(oldState), /迁入与重新读取期间暂停保存/);
  const reload = api.loadState();
  await assert.rejects(api.saveState(oldState), /迁入与重新读取期间暂停保存/);
  reloaded.resolve(newState);
  assert.deepEqual(await reload, newState);
  await api.saveState(newState);
  assert.deepEqual(mock.calls.filter(call => call.command === 'save_state').map(call => call.args?.state), [oldState, newState]);
});

test('cancelled and failed migrations release the lock and keep saving possible', async () => {
  for (const failure of [false, true]) {
    const migrated = deferred<boolean>();
    const mock = harness(async command => command === 'import_legacy_data' ? migrated.promise : undefined);
    const api = await createDesktopApi(mock.transport);
    const migration = api.importLegacyData();
    const outcome = failure ? assert.rejects(migration, /合成导入失败/) : migration;
    await nextTurn();
    if (failure) migrated.reject(new Error('合成导入失败'));
    else migrated.resolve(false);
    await outcome;
    await api.saveState(emptyState());
    assert.equal(mock.calls.filter(call => call.command === 'save_state').length, 1);
  }
});

test('migration cannot overlap sync and close waits for migration plus frontend reload', async () => {
  const syncResult = deferred<typeof result>();
  const migrated = deferred<boolean>();
  const uiReady = deferred<void>();
  const mock = harness(async command => {
    if (command === 'sync_game') return syncResult.promise;
    if (command === 'import_legacy_data') return migrated.promise;
    if (command === 'load_state') return emptyState();
  });
  const api = await createDesktopApi(mock.transport);
  const sync = api.syncGame('genshin', options);
  await assert.rejects(api.importLegacyData(), /同步任务尚未结束/);
  syncResult.resolve(result);
  await sync;
  const migration = api.importLegacyData();
  api.onBeforeClose(async () => { await uiReady.promise; await api.saveState(emptyState()); });
  await nextTurn();
  mock.emit('before-close');
  await nextTurn();
  assert.equal(mock.calls.some(call => call.command === 'close_ready'), false);
  await assert.rejects(api.importLegacyData(), /正在关闭程序/);
  migrated.resolve(true);
  await migration;
  await api.loadState();
  await nextTurn();
  assert.equal(mock.calls.some(call => call.command === 'close_ready'), false);
  uiReady.resolve();
  await nextTurn();
  assert.deepEqual(mock.calls.at(-1), { command: 'close_ready', args: { generation: 1, success: true, pageGeneration: 1 } });
});

test('failed post-migration reload continues refusing saves to protect the imported archive', async () => {
  const mock = harness(async command => {
    if (command === 'import_legacy_data') return true;
    if (command === 'load_state') throw new Error('合成读取失败');
  });
  const api = await createDesktopApi(mock.transport);
  assert.equal(await api.importLegacyData(), true);
  await assert.rejects(api.loadState(), /合成读取失败/);
  await assert.rejects(api.saveState(emptyState()), /迁入与重新读取期间暂停保存/);
  assert.equal(mock.calls.some(call => call.command === 'save_state'), false);
});

test('infinite frontend wait times out, a new generation can close, and late continuation cannot ACK', async () => {
  const stuck = deferred<void>();
  const mock = harness();
  const api = await createDesktopApi(mock.transport, 20);
  let count = 0;
  api.onBeforeClose(async signal => {
    if (++count === 1) { await stuck.promise; signal.throwIfAborted(); }
    await api.saveState(emptyState());
  });
  mock.emit('before-close', { generation: 1 });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.deepEqual(mock.calls.at(-1), { command: 'close_ready', args: { generation: 1, success: false, pageGeneration: 1 } });
  mock.emit('before-close', { generation: 2 }); await nextTurn();
  assert.deepEqual(mock.calls.at(-1), { command: 'close_ready', args: { generation: 2, success: true, pageGeneration: 1 } });
  stuck.resolve(); await nextTurn();
  assert.equal(mock.calls.filter(c => c.command === 'save_state').length, 1);
  assert.equal(mock.calls.filter(c => c.command === 'close_ready').length, 2);
});

test('close timeout retains the real save queue; retry waits for the accepted write', async () => {
  const saved = deferred<void>();
  const mock = harness(async command => command === 'save_state' ? saved.promise : undefined);
  const api = await createDesktopApi(mock.transport, 25);
  const saving = api.saveState(emptyState());
  mock.emit('before-close', { generation: 1 });
  await new Promise(resolve => setTimeout(resolve, 40));
  mock.emit('before-close', { generation: 2 }); await nextTurn();
  assert.equal(mock.calls.filter(c => c.command === 'close_ready' && c.args?.success).length, 0);
  saved.resolve(); await saving; await nextTurn();
  assert.deepEqual(mock.calls.at(-1), { command: 'close_ready', args: { generation: 2, success: true, pageGeneration: 1 } });
});

test('native recovery seals new and queued saves, drains the active save, and suppresses old ACK', async () => {
  const saved = deferred<void>();
  const mock = harness(async command => command === 'save_state' ? saved.promise : undefined);
  const api = await createDesktopApi(mock.transport);
  const first = api.saveState(emptyState()); await nextTurn();
  const queued = assert.rejects(api.saveState(emptyState()), /尚未开始的保存/);
  mock.emit('before-close', { generation: 1 });
  mock.emit('close-abort', { generation: 1 });
  await assert.rejects(api.saveState(emptyState()), /恢复关闭/);
  saved.resolve(); await first; await queued; await nextTurn();
  assert.equal(mock.calls.filter(c => c.command === 'save_state').length, 1);
  assert.equal(mock.calls.filter(c => c.command === 'close_ready').length, 0);
});

test('pending image dialog and banner fetch never block close, and late results are rejected', async () => {
  const selected = deferred<string | null>(), fetched = deferred<unknown>();
  const mock = harness(async command => command === 'choose_image' ? selected.promise : command === 'fetch_banner_updates' ? fetched.promise : undefined);
  const api = await createDesktopApi(mock.transport);
  const image = api.chooseImage();
  const banners = assert.rejects(api.fetchBannerUpdates('https://example.com/v1/manifest.json', {}), /关闭时已取消/);
  mock.emit('before-close'); await nextTurn();
  assert.deepEqual(mock.calls.at(-1), { command: 'close_ready', args: { generation: 1, success: true, pageGeneration: 1 } });
  selected.resolve('data:image/png;base64,b2xk'); fetched.resolve({});
  assert.equal(await image, null); await banners;
});

test('duplicate and stale generations cannot restart close callbacks or emit ACKs', async () => {
  const mock = harness(); const api = await createDesktopApi(mock.transport);
  let count = 0; api.onBeforeClose(async () => { count++; });
  mock.emit('before-close', { generation: 2 }); await nextTurn();
  mock.emit('before-close', { generation: 2 }); mock.emit('before-close', { generation: 1 }); await nextTurn();
  assert.equal(count, 1);
  assert.deepEqual(mock.calls, [{ command: 'close_ready', args: { generation: 2, success: true, pageGeneration: 1 } }]);
});

test('pending native ACK response is bounded and cannot hold the frontend closing flag forever', async () => {
  const response = deferred<void>();
  const mock = harness(async (command, args) => command === 'close_ready' && args?.generation === 1 ? response.promise : undefined);
  const api = await createDesktopApi(mock.transport, 20);
  let count = 0; api.onBeforeClose(async () => { count++; });
  mock.emit('before-close'); await new Promise(resolve => setTimeout(resolve, 35));
  mock.emit('before-close', { generation: 2 }); await nextTurn();
  response.resolve(); await nextTurn();
  assert.equal(count, 2);
  assert.equal(mock.calls.filter(c => c.command === 'close_ready' && c.args?.generation === 2 && c.args.success).length, 1);
});

test('fresh probes reply only after readiness and fatal pages stop answering until a healthy page is ready', async () => {
  const previous = globalThis.window;
  Object.assign(globalThis, { window: new EventTarget() });
  try {
    const mock = harness(); const api = await createDesktopApi(mock.transport);
    mock.emit('frontend-probe', { nonce: 1 }); await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(mock.calls.length, 0);
    await api.ready(); mock.emit('frontend-probe', { nonce: 2 }); await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(mock.calls.at(-1)?.command, 'frontend_heartbeat');
    window.dispatchEvent(new Event('frontend-fatal'));
    const length = mock.calls.length;
    mock.emit('frontend-probe', { nonce: 3 }); await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(mock.calls.length, length);
    await api.ready(); mock.emit('frontend-probe', { nonce: 4 }); await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(mock.calls.at(-1)?.args?.nonce, 4);
    api.onBeforeClose(async () => { await api.saveState(emptyState()); });
    mock.emit('before-close'); await nextTurn();
    assert.equal(mock.calls.some(c => c.command === 'save_state'), true);
  } finally { Object.assign(globalThis, { window: previous }); }
});

test('a ready response in flight at fatal failure cannot reenable heartbeats or bypass the recovery close entry', async () => {
  const previous = globalThis.window; Object.assign(globalThis, { window: new EventTarget() });
  try {
    const response = deferred<void>();
    const mock = harness(async command => command === 'frontend_ready' ? response.promise : undefined);
    const api = await createDesktopApi(mock.transport);
    const ready = api.ready(); window.dispatchEvent(new Event('frontend-fatal'));
    response.resolve(); await ready;
    mock.emit('frontend-probe', { nonce: 1 }); await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(mock.calls.some(c => c.command === 'frontend_heartbeat'), false);
    api.close(); await nextTurn();
    assert.deepEqual(mock.calls.at(-1), { command: 'window_close', args: { pageGeneration: 1, recovery: true } });
  } finally { Object.assign(globalThis, { window: previous }); }
});
