import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createAppUpdates, RELEASE_REPOSITORY, UPDATE_CACHE_KEY } from '../src/appUpdates';
import { downloadPercent, type UpdateProgress, type UpdateDownloadApi, type UpdateArtifact } from '../src/appUpdateDownload';
import { signAppUpdate, SIGNING_DOMAIN, publicKeyBytes, readReleaseTrust } from '../scripts/sign-app-update.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const release = { tag_name: 'v9.0.0', html_url: `${RELEASE_REPOSITORY}/releases/tag/v9.0.0`, published_at: '2026-10-24T00:00:00Z', draft: false, prerelease: false, body: '合成更新' };
async function fixture() {
  let progress!: (p: UpdateProgress) => void, resolve!: (artifact: UpdateArtifact) => void, reject!: (e: Error) => void, taskId = '';
  const calls: string[] = [];
  let failInstall = false, failCancel = false;
  const api: UpdateDownloadApi = {
    onProgress(callback) { progress = callback; return () => {}; },
    download(version, id) { taskId = id; calls.push(`download:${version}`); return new Promise((ok, bad) => { resolve = ok; reject = bad; }); },
    async cancel(id) { calls.push(`cancel:${id}`); if (failCancel) throw Error('模拟取消失败'); reject(Error('已取消')); },
    async install(version) { calls.push(`install:${version}`); if (failInstall) throw Error('助手尚未就绪'); },
  };
  const store = createAppUpdates({ currentVersion: '0.3.3', fetchRelease: async () => release, downloader: api });
  await store.check('manual');
  return { store, calls, done: () => resolve({ version: '9.0.0' }), fail: () => reject(Error('模拟网络失败')), setFailInstall: () => { failInstall = true; }, setFailCancel: () => { failCancel = true; }, progress: (received = 25, id = taskId) => progress({ taskId: id, phase: 'downloading', received, total: 100 }) };
}
test('前台完成验证后直接交给安装接口；下载中去重、进度按任务隔离', async () => {
  const f = await fixture(), p = f.store.startDownload();
  await f.store.startDownload(); f.progress(5, 'stale-task'); assert.equal(f.store.getSnapshot().download.received, 0);
  f.progress(); assert.equal(downloadPercent(f.store.getSnapshot().download), 25);
  await f.store.check('manual'); assert.equal(f.store.getSnapshot().download.version, '9.0.0');
  f.done(); await p; assert.deepEqual(f.calls, ['download:9.0.0', 'install:9.0.0']); assert.equal(f.store.getSnapshot().download.confirmInstall, false);
});
test('X/后台保留下载；完成后选择稍后会清理，再次更新重新下载', async () => {
  const f = await fixture(), p = f.store.startDownload(); f.setFailInstall();
  f.store.dismissDetails(); assert.equal(f.store.getSnapshot().download.background, true);
  f.store.showDetails('titlebar'); f.done(); await p;
  assert.equal(f.store.getSnapshot().download.confirmInstall, true); assert.deepEqual(f.calls, ['download:9.0.0']);
  await f.store.deferInstall(); assert.equal(f.store.getSnapshot().details, null);
  assert.equal(f.store.getSnapshot().download.phase, 'idle');
  assert.equal(f.calls.filter(s => s.startsWith('cancel:')).length, 1);
  f.store.showDetails('titlebar'); const retry = f.store.startDownload(); f.done(); await retry;
  assert.equal(f.store.getSnapshot().download.phase, 'error'); assert.match(f.store.getSnapshot().download.error, /助手/);
  assert.equal(f.calls.filter(s => s.startsWith('download:')).length, 2);
});
test('后台完成可以立即安装；安装失败必须重新下载', async () => {
  const f = await fixture(); f.setFailInstall(); const p = f.store.startDownload(); f.store.dismissDetails(); f.done(); await p;
  await f.store.install(); assert.equal(f.store.getSnapshot().download.confirmInstall, false); assert.equal(f.store.getSnapshot().download.phase, 'error');
});
test('下载错误、取消及取消失败均可恢复，不清除已发现的新版本', async () => {
  const f = await fixture(); let p = f.store.startDownload(); f.fail(); await p;
  assert.equal(f.store.getSnapshot().download.phase, 'error'); assert.ok(f.store.getSnapshot().update);
  p = f.store.startDownload(); await f.store.cancelDownload(); await p;
  assert.equal(f.store.getSnapshot().download.phase, 'idle'); assert.ok(f.store.getSnapshot().update);
  p = f.store.startDownload(); f.setFailCancel(); await f.store.cancelDownload();
  assert.equal(f.store.getSnapshot().download.cancelling, false); f.progress(55); assert.equal(f.store.getSnapshot().download.received, 55);
  f.store.dismissDetails(); f.done(); await p; assert.equal(f.store.getSnapshot().download.phase, 'ready');
});
test('取消后迟到的成功响应和进度不能触发安装；返回版本不匹配阻止安装', async () => {
  const f = await fixture(), p = f.store.startDownload();
  await f.store.cancelDownload(); f.progress(100); f.done(); await p; await tick();
  assert.equal(f.calls.some(c => c.startsWith('install:')), false);
  const store = createAppUpdates({ currentVersion: '0.3.3', fetchRelease: async () => release, downloader: { onProgress: () => () => {}, download: async () => ({ version: '8.0.0' }), cancel: async () => {}, install: async () => { throw Error('不应调用'); } } });
  await store.check('manual'); await store.startDownload(); assert.match(store.getSnapshot().download.error, /不匹配/);
});
test('未提供桌面更新能力时给出可恢复错误', async () => {
  const s = createAppUpdates({ currentVersion: '0.3.3', fetchRelease: async () => release });
  await s.check('manual'); await s.startDownload(); assert.match(s.getSnapshot().download.error, /GitHub/);
});
test('安装前校验失败与助手故障重试均重新下载', async () => {
  let downloads=0, installs=0;
  const store=createAppUpdates({currentVersion:'0.3.3',fetchRelease:async()=>release,downloader:{onProgress:()=>()=>{},cancel:async()=>{},download:async()=>{downloads++;return {version:'9.0.0'}},install:async()=>{installs++;if(installs===1) throw {kind:'verification',message:'缓存文件校验失败'};throw {kind:'helper',message:'助手未就绪'}}}});
  await store.check('manual'); await store.startDownload();
  assert.equal(store.getSnapshot().download.phase,'error');assert.match(store.getSnapshot().download.error,/校验失败/);
  await store.startDownload();assert.equal(downloads,2);assert.equal(store.getSnapshot().download.phase,'error');
  await store.startDownload();assert.equal(downloads,3);assert.equal(installs,3);
});
test('旧缓存检查尚未返回时等待结果，避免下载版本与详情发生竞争', async () => {
  let resolve!: (v: unknown) => void, downloads = 0;
  const store = createAppUpdates({ currentVersion: '0.3.3', storage: { getItem:key=>key===UPDATE_CACHE_KEY ? JSON.stringify({release}) : null,setItem:()=>{} }, fetchRelease: () => new Promise(ok=>{resolve=ok}), downloader: { onProgress:()=>()=>{},cancel:async()=>{},install:async()=>{},download:async()=>{downloads++;return {version:'9.0.0'}} } });
  const check=store.check('manual'); await tick(); const download=store.startDownload();
  assert.equal(downloads,0); resolve(null); await check; await download;
  assert.equal(downloads,0); assert.equal(store.getSnapshot().update,null);
});
test('签名工具绑定全部发行字段、原始字节及专用签名域', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const envelope = signAppUpdate(Buffer.from('synthetic exe'), '9.0.0', 'test-only', privateKey);
  const payload = Buffer.from(envelope.payload, 'base64'), signature = Buffer.from(envelope.signature, 'base64');
  assert.ok(verify(null, Buffer.concat([SIGNING_DOMAIN, payload]), publicKey, signature));
  assert.equal(verify(null, payload, publicKey, signature), false);
  assert.equal(verify(null, Buffer.concat([SIGNING_DOMAIN, payload, Buffer.from(' ')]), publicKey, signature), false);
  assert.equal(publicKeyBytes(privateKey).length, 32);
  const manifest = JSON.parse(payload.toString()); assert.equal(manifest.asset, 'CastoriceWish-Portable.exe'); assert.equal(manifest.target, 'windows-x86_64'); assert.equal(manifest.size, 13);
  assert.throws(() => signAppUpdate(Buffer.from('a'), '../v9', 'test-only', privateKey));
  const { trust: config } = await readReleaseTrust(fileURLToPath(new URL('..', import.meta.url)));
  assert.equal(config.keys.some((k: {id: string}) => k.id === 'test-only'), false, '合成密钥永不成为生产信任根');
});
