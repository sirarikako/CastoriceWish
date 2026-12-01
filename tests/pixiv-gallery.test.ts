import assert from 'node:assert/strict';
import test from 'node:test';
import { GalleryController, PreviewRequest, ShuffleBag, type GalleryBackend, type GalleryImage } from '../src/core/pixivGallery';

const turn = () => new Promise<void>(resolve => setImmediate(resolve));
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function deferred<T>() { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; }); return { promise, resolve, reject }; }
function image(id: string, lease = crypto.randomUUID()): GalleryImage { return { id, title: `作品 ${id}`, artist: '合成画师', key: id, lease, url: `local:${id}`, width: 32, height: 24 }; }
function display(gallery: GalleryController) { gallery.snapshot().items.forEach(slot => { if (slot.image) gallery.displayed(slot.image); }); }
function backend(ids = ['1', '2', '3', '4', '5']) {
  const calls: { id: string; regular: boolean; task: string; cachedOnly: boolean; result: ReturnType<typeof deferred<GalleryImage>> }[] = [];
  const cancelled: string[] = [], released: GalleryImage[] = [];
  const api: GalleryBackend = {
    list: async () => ({ ids, source: 'local' }),
    image: (id, regular, task, cachedOnly = false) => { const result = deferred<GalleryImage>(); calls.push({ id, regular, task, cachedOnly, result }); return result.promise; },
    cancel: task => { cancelled.push(task); }, release: value => { released.push(value); },
  };
  return { api, calls, cancelled, released, complete: () => calls.forEach(call => call.result.resolve(image(call.id))) };
}

test('随机批次在一轮内不重复，尾批不跨轮补齐，下一轮优先避开上一批', () => {
  const bag = new ShuffleBag(() => .31); bag.initialize(['1', '2', '2', '3', '4', '5']);
  const first = bag.next(3), tail = bag.next(3), next = bag.next(3);
  assert.equal(first.length, 3); assert.equal(tail.length, 2);
  assert.equal(new Set([...first, ...tail]).size, 5);
  assert.equal(new Set([...tail, ...next]).size, 5);
  bag.update(['3', '4', '6']);
  assert.ok(bag.next(3).every(id => ['3', '4', '6'].includes(id)));
  const empty = new ShuffleBag(); assert.deepEqual(empty.next(3), []);
});

test('渲染订阅与 StrictMode 重挂不重新随机，首页不预取 regular', async () => {
  const fake = backend(); let randoms = 0;
  const gallery = new GalleryController(fake.api, () => { randoms++; return .4; });
  await gallery.start(); await turn(); fake.complete(); await turn();
  const initial = gallery.snapshot(), count = randoms;
  for (let i = 0; i < 30; i++) { gallery.subscribe(() => {})(); await gallery.start(); assert.equal(gallery.snapshot(), initial); }
  assert.equal(randoms, count); assert.equal(fake.calls.length, 3); assert.ok(fake.calls.every(call => !call.regular)); gallery.stop();
});

test('快速连续换批合并为一次，旧响应晚到不会覆盖新批且释放租约', async () => {
  const fake = backend(); const gallery = new GalleryController(fake.api, () => .4);
  await gallery.start(); await turn();
  const old = fake.calls.slice();
  for (let i = 0; i < 25; i++) gallery.next();
  await pause(210); assert.equal(fake.calls.length, 5);
  const current = fake.calls.slice(3); current.forEach(call => call.result.resolve(image(call.id))); await turn();
  const snapshot = gallery.snapshot(); assert.deepEqual(snapshot.items.map(item => item.id), current.map(call => call.id));
  old.forEach(call => call.result.resolve(image(call.id))); await turn();
  assert.equal(gallery.snapshot(), snapshot); assert.equal(fake.released.length, 3);
  assert.ok(old.every(call => fake.cancelled.includes(call.task))); gallery.stop();
  assert.equal(new Set(fake.released.map(image => image.lease)).size, fake.released.length);
});

test('已显示批次保留到新批次就绪，DOM 提交后释放旧图；失败保留当前图片', async () => {
  const fake = backend(); const gallery = new GalleryController(fake.api);
  await gallery.start(); await turn(); fake.complete(); await turn(); const first = gallery.snapshot();
  gallery.next(); await pause(210); assert.equal(gallery.snapshot().items, first.items); assert.equal(fake.released.length, 0);
  fake.calls.slice(3).forEach(call => call.result.resolve(image(call.id))); await turn();
  assert.equal(fake.released.length, 0); gallery.commit(first.items); assert.equal(fake.released.length, 0);
  gallery.commit(gallery.snapshot().items); assert.equal(fake.released.length, 3);
  const current = gallery.snapshot(); gallery.next(); await pause(210);
  fake.calls.slice(5).forEach(call => call.result.reject(Error('403'))); await turn();
  assert.equal(gallery.snapshot().items, current.items); assert.match(gallery.snapshot().message, /已保留/); gallery.stop();
});

test('部分失败显示占位，列表失败独立收敛，不产生未处理拒绝', async () => {
  const fake = backend(); const gallery = new GalleryController(fake.api);
  await gallery.start(); await turn(); fake.calls[0].result.reject(Error('404')); fake.calls.slice(1).forEach(call => call.result.resolve(image(call.id))); await turn();
  assert.equal(gallery.snapshot().items.filter(item => item.failed).length, 1); assert.equal(gallery.snapshot().loading, false); gallery.stop();
  const failed = new GalleryController({ ...fake.api, list: async () => { throw Error('offline'); } });
  await failed.start(); assert.equal(failed.snapshot().loading, false); assert.match(failed.snapshot().message, /暂不可用/); failed.stop();
});

test('大图加载期间关闭，取消请求且晚到图片立即释放，不调用旧 UI', async () => {
  const fake = backend(); const request = new PreviewRequest(fake.api); let updates = 0;
  const loaded = request.load('1', () => updates++); const call = fake.calls[0]; request.close();
  call.result.resolve(image('1')); await loaded;
  assert.equal(updates, 0); assert.ok(fake.cancelled.includes(call.task)); assert.equal(fake.released.length, 1);
  const again = request.load('2', () => updates++); fake.calls[1].result.resolve(image('2')); await again;
  assert.equal(updates, 1); request.close(); request.close(); assert.equal(fake.released.length, 2);
});

test('停止画廊时取消在途请求，晚到结果不再更新首页', async () => {
  const fake = backend(); const gallery = new GalleryController(fake.api);
  await gallery.start(); await turn(); gallery.stop(); const snapshot = gallery.snapshot(); fake.complete(); await turn();
  assert.equal(gallery.snapshot(), snapshot); assert.equal(fake.released.length, 3);
});

test('列表首次读取失败后，换一批可以重新初始化并恢复', async () => {
  const fake = backend(); let lists = 0;
  const gallery = new GalleryController({ ...fake.api, list: async () => { if (++lists === 1) throw Error('temporary IPC failure'); return { ids: ['1', '2', '3'], source: 'local' }; } });
  await gallery.start(); assert.equal(gallery.snapshot().loading, false);
  gallery.next(); await turn(); fake.complete(); await turn();
  assert.equal(gallery.snapshot().items.length, 3); assert.ok(gallery.snapshot().items.every(item => item.image)); gallery.stop();
});

test('启动读取本地候选与跨重启历史，优先未展示；onLoad 才记录图片', async () => {
  const fake = backend(); const saved: string[][] = [];
  const api: GalleryBackend = { ...fake.api,
    list: async () => ({ ids: ['1', '2', '3'], source: 'local', candidates: [{ id: '4' }, { id: '5' }, { id: '6' }, { id: '7', unavailable: true }], recent: ['1', '2', '3'] }),
    recordShown: async ids => { saved.push(ids); },
  };
  const gallery = new GalleryController(api, () => .4); await gallery.start(); await turn();
  assert.deepEqual(new Set(fake.calls.map(c => c.id)), new Set(['4', '5', '6']));
  fake.calls[0].result.reject(Error('404')); fake.calls.slice(1).forEach(c => c.result.resolve(image(c.id))); await turn();
  assert.deepEqual(saved, []); display(gallery); await turn();
  const shown = saved.flat();
  assert.deepEqual(shown, fake.calls.slice(1).map(c => c.id)); await gallery.stop();
  const restarted = backend();
  const again = new GalleryController({ ...restarted.api, list: async () => ({ ids: ['1', '2', '3', '4', '5', '6'], source: 'local', recent: [...shown, '1', '2', '3'] }) }, () => .4);
  await again.start(); await turn();
  assert.equal(restarted.calls[0].id, fake.calls[0].id); again.stop();
});

test('作者元数据用于同批多样性，随机结果不依赖文件顺序，候选少时有界重复', () => {
  const bag = new ShuffleBag(() => .99); bag.initialize(['1', '2', '3', '4', '5']);
  bag.metadata([{ id: '1', author: 'a' }, { id: '2', author: 'a' }, { id: '3', author: 'b' }, { id: '4', author: 'c' }]);
  assert.deepEqual(bag.next(3), ['1', '3', '4']);
  const first = new ShuffleBag(() => .1), second = new ShuffleBag(() => .8);
  first.initialize(['1', '2', '3', '4', '5']); second.initialize(['1', '2', '3', '4', '5']);
  assert.notDeepEqual(first.next(3), second.next(3));
  const small = new ShuffleBag(); small.initialize(['1']); small.history(['1']);
  for (let i = 0; i < 50; i++) assert.deepEqual(small.next(3), ['1']);
});

test('连续换批不取消后台发现或精选刷新，不重复搜索，停止时才统一取消', async () => {
  const fake = backend(['1', '2', '3', '4', '5', '6']);
  const discovery = deferred<{ ids: string[]; source: string }>(), remote = deferred<{ ids: string[]; source: string }>();
  let discoveryTask = '', remoteTask = '', searches = 0;
  const gallery = new GalleryController({ ...fake.api,
    list: async (task, refresh) => { if (refresh) { remoteTask = task; return remote.promise; } return { ids: ['1', '2', '3', '4', '5', '6'], source: 'local' }; },
    discover: task => { searches++; discoveryTask = task; return discovery.promise; },
  });
  await gallery.start(); await turn(); fake.complete(); await turn();
  for (let i = 0; i < 25; i++) gallery.next(); await pause(210); fake.complete(); await turn();
  assert.equal(searches, 1); assert.ok(!fake.cancelled.includes(discoveryTask)); assert.ok(!fake.cancelled.includes(remoteTask));
  discovery.resolve({ ids: ['7', '8', '9'], source: 'discovery' }); await turn();
  gallery.next(); await pause(210);
  assert.deepEqual(new Set(fake.calls.slice(-3).map(c => c.id)), new Set(['7', '8', '9']));
  gallery.stop(); assert.ok(fake.cancelled.includes(remoteTask)); remote.resolve({ ids: [], source: 'local' });
});

test('空池与全部图片失效均结束加载，历史保存失败不阻塞展示', async () => {
  const empty = new GalleryController(backend([]).api); await empty.start(); await turn();
  assert.equal(empty.snapshot().loading, false); assert.equal(empty.snapshot().items.length, 0); empty.stop();
  const fake = backend(); const allFailed = new GalleryController(fake.api); await allFailed.start(); await turn();
  fake.calls.forEach(c => c.result.reject(Error('offline'))); await turn();
  assert.equal(allFailed.snapshot().loading, false); assert.ok(allFailed.snapshot().items.every(i => i.failed)); allFailed.stop();
  const saved = backend(); const gallery = new GalleryController({ ...saved.api, recordShown: async () => { throw Error('disk full'); } });
  await gallery.start(); await turn(); saved.complete(); await turn(); assert.ok(gallery.snapshot().items.every(i => i.image)); await gallery.stop();
});

test('离线启动优先三个有效缓存，在缓存内部避让历史，远程更新不阻塞', async () => {
  const fake = backend(), remote = deferred<never>(), discovery = deferred<never>();
  const saved: string[][] = [];
  const gallery = new GalleryController({ ...fake.api,
    list: async (_, refresh) => refresh ? remote.promise : { ids: ['1', '2', '3', '4', '5', '6', '7'], source: 'local', cached: ['1', '2', '3', '4'], recent: ['1', '2', '3', '4'] },
    discover: () => discovery.promise,
    recordShown: async ids => { saved.push(ids); },
  }, () => .4);
  await gallery.start(); await turn();
  assert.deepEqual(new Set(fake.calls.map(c => c.id)), new Set(['2', '3', '4']));
  assert.ok(fake.calls.every(c => c.cachedOnly && !c.regular));
  fake.complete(); await turn();
  assert.equal(gallery.snapshot().loading, false);
  display(gallery); await turn();
  assert.equal(saved.flat().length, 3);
  await gallery.stop(); remote.reject(Error('offline')); discovery.reject(Error('offline')); await turn();
});

test('部分缓存先显示；两个慢速下载和最先失败的图片均不阻塞其他槽位', async () => {
  const fake = backend(), saved: string[][] = [];
  const gallery = new GalleryController({ ...fake.api,
    list: async () => ({ ids: ['1', '2', '3', '4', '5'], source: 'local', cached: ['1'], recent: ['1'] }),
    recordShown: async ids => { saved.push(ids); },
  });
  await gallery.start(); await turn();
  const cached = fake.calls.find(c => c.cachedOnly)!, slow = fake.calls.filter(c => !c.cachedOnly);
  assert.equal(cached.id, '1'); assert.equal(slow.length, 2);
  slow[1].result.reject(Error('weak network')); await turn();
  cached.result.resolve(image(cached.id)); await turn();
  display(gallery); await turn();
  assert.equal(gallery.snapshot().items.filter(i => i.image).length, 1);
  assert.equal(gallery.snapshot().items.filter(i => i.failed).length, 1);
  assert.equal(gallery.snapshot().loading, true); assert.deepEqual(saved.flat(), ['1']);
  slow[0].result.resolve(image(slow[0].id)); await turn();
  assert.equal(gallery.snapshot().loading, false); assert.equal(gallery.snapshot().items.filter(i => i.image).length, 2);
  await gallery.stop();
});

test('缓存提示校验失败先用其他缓存补位，取消后不补位或发起网络', async () => {
  const fake = backend(['1', '2', '3', '4', '5']);
  const gallery = new GalleryController({ ...fake.api, list: async () => ({ ids: ['1', '2', '3', '4', '5'], source: 'local', cached: ['1', '2', '3', '4'] }) });
  await gallery.start(); await turn(); fake.calls[0].result.reject(Error('SHA mismatch')); await turn();
  assert.equal(fake.calls.length, 4); assert.ok(fake.calls.every(c => c.cachedOnly));
  fake.calls.slice(1).forEach(c => c.result.resolve(image(c.id))); await turn();
  assert.equal(gallery.snapshot().items.filter(i => i.image).length, 3);
  assert.equal(new Set(gallery.snapshot().items.map(i => i.id)).size, 3); await gallery.stop();

  const cancelled = backend();
  const stopped = new GalleryController({ ...cancelled.api, list: async () => ({ ids: ['1', '2', '3', '4', '5'], source: 'local', cached: ['1', '2', '3', '4', '5'] }) });
  await stopped.start(); await turn(); await stopped.stop();
  cancelled.calls.forEach(c => c.result.reject(Error('cancelled'))); await turn();
  assert.equal(cancelled.calls.length, 3);
});

test('缓存确实不足才下载补位，同批不重复；显式换批仍可探索未缓存候选', async () => {
  const fake = backend();
  const gallery = new GalleryController({ ...fake.api, list: async () => ({ ids: ['1', '2', '3', '4', '5'], source: 'local', cached: ['1', '2', '3'] }) });
  await gallery.start(); await turn(); assert.ok(fake.calls.every(c => c.cachedOnly));
  fake.calls[0].result.reject(Error('corrupt')); await turn();
  assert.equal(fake.calls.length, 4); assert.equal(fake.calls[3].cachedOnly, false);
  fake.calls.slice(1).forEach(c => c.result.resolve(image(c.id))); await turn();
  assert.equal(new Set(gallery.snapshot().items.map(i => i.id)).size, 3);
  gallery.next(); await pause(210);
  assert.deepEqual(new Set(fake.calls.slice(4).map(c => c.id)), new Set(['4', '5']));
  assert.ok(fake.calls.slice(4).every(c => !c.cachedOnly));
  await gallery.stop(); fake.complete(); await turn();
});

test('首张成功即替换旧批，提交才释放；部分完成后快速换批不会发布迟到图片或历史', async () => {
  const fake = backend(['1', '2', '3', '4', '5', '6', '7', '8', '9']), saved: string[][] = [];
  const gallery = new GalleryController({ ...fake.api, recordShown: async ids => { saved.push(ids); } });
  await gallery.start(); await turn(); fake.complete(); await turn(); const first = gallery.snapshot();
  gallery.next(); await pause(210); const middle = fake.calls.slice(3);
  middle[1].result.resolve(image(middle[1].id)); await turn();
  assert.equal(gallery.snapshot().items.filter(i => i.image).length, 1);
  assert.equal(gallery.snapshot().loading, true); assert.equal(fake.released.length, 0);
  gallery.commit(first.items); assert.equal(fake.released.length, 0);
  gallery.commit(gallery.snapshot().items); assert.equal(fake.released.length, 3);
  gallery.next(); await pause(210); fake.calls.slice(6).forEach(c => c.result.resolve(image(c.id))); await turn();
  const current = gallery.snapshot(); middle.forEach(c => c.result.resolve(image(c.id))); await turn();
  assert.equal(gallery.snapshot(), current);
  assert.ok(!saved.flat().includes(middle[0].id) && !saved.flat().includes(middle[2].id));
  gallery.commit(current.items); await gallery.stop(); await gallery.stop();
  assert.equal(fake.released.length, 9);
  assert.equal(new Set(fake.released.map(i => i.lease)).size, 9);
});

test('正常关闭等待已展示历史，释放部分完成的图片，晚到结果只回收一次', async () => {
  const fake = backend(), writing = deferred<void>();
  const gallery = new GalleryController({ ...fake.api, recordShown: () => writing.promise });
  await gallery.start(); await turn(); fake.calls[0].result.resolve(image(fake.calls[0].id)); await turn();
  display(gallery); await turn();
  let closed = false; const closing = gallery.stop().then(() => { closed = true; });
  await turn(); assert.equal(closed, false); assert.equal(fake.released.length, 1);
  fake.calls.slice(1).forEach(c => c.result.resolve(image(c.id))); await turn();
  assert.equal(fake.released.length, 3); writing.resolve(); await closing; assert.equal(closed, true);
  await gallery.stop(); assert.equal(fake.released.length, 3);
});

test('缓存优先仍随机洗牌，缓存内历史与作者避让保留，不改变后续整池轮换', () => {
  const picks = new Set<string>();
  for (const random of [.01, .2, .4, .6, .8, .99]) {
    const bag = new ShuffleBag(() => random); bag.initialize(['1', '2', '3', '4', '5', '6', '7']);
    bag.history(['1']); bag.metadata([{ id: '2', author: 'a' }, { id: '3', author: 'a' }, { id: '4', author: 'b' }]);
    const first = bag.next(3, new Set(['1', '2', '3', '4', '5']));
    assert.ok(first.every(id => ['2', '3', '4', '5'].includes(id))); picks.add(first.join(','));
    const rest = [...bag.next(3), ...bag.next(3)]; assert.equal(new Set([...first, ...rest]).size, 7);
  }
  assert.ok(picks.size > 1);
});

test('待展示缓存优先于全部缓存与近期历史，不足三张由其他缓存补位，手动仍用整池', async () => {
  const fake = backend();
  const gallery = new GalleryController({ ...fake.api,
    list: async () => ({ ids: ['1', '2', '3', '4', '5', '6'], source: 'local', cached: ['1', '2', '3', '4'], pending: ['4'], recent: ['4'] }),
  }, () => .4);
  await gallery.start(); await turn();
  assert.equal(fake.calls[0].id, '4'); assert.ok(fake.calls.every(c => c.cachedOnly));
  fake.complete(); await turn(); gallery.next(); await pause(210);
  assert.ok(fake.calls.slice(3).some(c => ['5', '6'].includes(c.id)));
  assert.ok(fake.calls.slice(3).every(c => !c.cachedOnly)); await gallery.stop(); fake.complete(); await turn();
});

test('启动可展示已退出发现池的有效缓存，手动换批仍使用当前精选和发现完整候选池', async () => {
  const fake = backend();
  const gallery = new GalleryController({ ...fake.api,
    list: async () => ({ ids: ['1', '2', '3'], source: 'local', candidates: [{ id: '4' }], cached: ['7', '8', '9'], pending: ['7', '8', '9'] }),
  });
  await gallery.start(); await turn(); assert.deepEqual(new Set(fake.calls.map(c => c.id)), new Set(['7', '8', '9']));
  fake.complete(); await turn(); gallery.next(); await pause(210);
  assert.ok(fake.calls.slice(3).every(c => ['1', '2', '3', '4'].includes(c.id) && !c.cachedOnly));
  await gallery.stop(); fake.complete(); await turn();
});

test('跨重启仅消费实际 onLoad 的待展示图片，全部消费后回到缓存随机与近期避让', async () => {
  const pending = new Set(['4', '5', '6']), saved: string[] = [];
  const create = () => {
    const fake = backend();
    const gallery = new GalleryController({ ...fake.api,
      list: async () => ({ ids: ['1', '2', '3', '4', '5', '6'], source: 'local', cached: ['1', '2', '3', '4', '5', '6'], pending: [...pending], recent: saved }),
      recordShown: async ids => { ids.forEach(id => pending.delete(id)); saved.unshift(...ids); },
    }, () => .4);
    return { fake, gallery };
  };
  const first = create(); await first.gallery.start(); await turn(); first.fake.complete(); await turn();
  assert.deepEqual(new Set(first.fake.calls.map(c => c.id)), pending);
  assert.equal(pending.size, 3); // IPC success alone is insufficient.
  first.gallery.displayed(first.gallery.snapshot().items[0].image!); await turn();
  assert.equal(pending.size, 2); await first.gallery.stop();
  const remaining = new Set(pending), again = create(); await again.gallery.start(); await turn();
  assert.ok(again.fake.calls.slice(0, 2).every(c => remaining.has(c.id)));
  again.fake.complete(); await turn(); display(again.gallery); await again.gallery.stop();
  assert.equal(pending.size, 0);
  const normal = create(); await normal.gallery.start(); await turn();
  assert.ok(normal.fake.calls.every(c => c.cachedOnly));
  assert.ok(normal.fake.calls.some(c => !['4', '5', '6'].includes(c.id)));
  await normal.gallery.stop(); normal.fake.complete(); await turn();
});

test('预下载等待真实首图、首批完成与原有发现，不增加搜索；一次启动只触发一次', async () => {
  const fake = backend(), discovered = deferred<{ ids: string[]; source: string }>(), refill = deferred<void>();
  let discoveryCalls = 0, task = '';
  const saved: string[] = [];
  const gallery = new GalleryController({ ...fake.api,
    discover: () => { discoveryCalls++; return discovered.promise; },
    replenish: id => { task = id; return refill.promise; },
    recordShown: async ids => { saved.push(...ids); },
  });
  await gallery.start(); await turn();
  fake.calls[0].result.resolve(image(fake.calls[0].id)); await turn();
  assert.equal(task, ''); assert.deepEqual(saved, []);
  const first = gallery.snapshot().items.find(i => i.image)!.image!;
  gallery.displayed(first); gallery.displayed(first); await turn();
  assert.equal(saved.length, 1); assert.equal(task, '');
  fake.complete(); await turn(); assert.equal(task, '');
  discovered.resolve({ ids: [], source: 'local' }); await turn();
  assert.ok(task); assert.equal(discoveryCalls, 1); assert.equal(fake.calls.length, 3);
  display(gallery); await gallery.start(); await turn(); assert.equal(discoveryCalls, 1);
  gallery.next(); assert.ok(fake.cancelled.includes(task));
  refill.resolve(); await gallery.stop();
});

test('失败、提前关闭和旧批迟到 onLoad 不消费待展示图片，也不启动预下载', async () => {
  const fake = backend(['1', '2', '3', '4', '5', '6']); let refills = 0;
  const saved: string[] = [];
  const gallery = new GalleryController({ ...fake.api,
    recordShown: async ids => { saved.push(...ids); }, replenish: async () => { refills++; },
  });
  await gallery.start(); await turn(); fake.complete(); await turn();
  const old = gallery.snapshot().items.map(i => i.image!);
  gallery.next(); await pause(210); fake.complete(); await turn();
  old.forEach(i => gallery.displayed(i)); await turn(); assert.deepEqual(saved, []);
  const current = gallery.snapshot().items.map(i => i.image!); await gallery.stop();
  current.forEach(i => gallery.displayed(i)); await turn(); assert.deepEqual(saved, []); assert.equal(refills, 0);
});

test('待展示图片校验失败先回退其他缓存；替补成功也要等待 onLoad', async () => {
  const fake = backend(), saved: string[] = [];
  const gallery = new GalleryController({ ...fake.api,
    list: async () => ({ ids: ['1', '2', '3', '4', '5'], source: 'local', pending: ['1'], cached: ['1', '2', '3', '4'] }),
    recordShown: async ids => { saved.push(...ids); },
  });
  await gallery.start(); await turn(); assert.equal(fake.calls[0].id, '1');
  fake.calls[0].result.reject(Error('SHA mismatch')); await turn();
  assert.equal(fake.calls.length, 4); assert.ok(fake.calls.every(c => c.cachedOnly));
  fake.calls.slice(1).forEach(c => c.result.resolve(image(c.id))); await turn();
  assert.deepEqual(saved, []); display(gallery); await gallery.stop();
  assert.equal(saved.length, 3); assert.ok(!saved.includes('1'));
});

test('待展示池仍随机抽样最多三张并避让同作者，所有缓存均可进入启动池', async () => {
  const picks = new Set<string>();
  for (const random of [.01, .3, .6, .9]) {
    const fake = backend();
    const gallery = new GalleryController({ ...fake.api,
      list: async () => ({ ids: [], source: 'local', cached: ['1', '2', '3', '4', '5', '6'], pending: ['1', '2', '3', '4', '5', '6'], candidates: [{ id: '1', author: 'a' }, { id: '2', author: 'a' }, { id: '3', author: 'b' }, { id: '4', author: 'c' }, { id: '5', author: 'd' }, { id: '6', author: 'e' }] }),
    }, () => random);
    await gallery.start(); await turn();
    const ids = fake.calls.map(c => c.id); assert.equal(ids.length, 3);
    assert.ok(!(ids.includes('1') && ids.includes('2'))); picks.add(ids.join(','));
    await gallery.stop(); fake.complete(); await turn();
  }
  assert.ok(picks.size > 1);
});
