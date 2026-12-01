import assert from 'node:assert/strict';
import test from 'node:test';
import { ImageCache, type LoadedImage } from '../src/imageCache';
import { readFile } from 'node:fs/promises';

const turn = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
function resource(url: string, bytes = 4096) {
  let disposed = 0;
  return { url, bytes, dispose: () => { disposed++; }, get disposed() { return disposed; } };
}

test('first request is shared; ready pixels survive unmount, tab return and StrictMode resubscription', async () => {
  const request = deferred<LoadedImage>();
  const image = resource('blob:shared');
  let calls = 0, a = 0, b = 0;
  const cache = new ImageCache(async () => { calls++; return request.promise; });
  const releaseA = cache.subscribe('source', () => a++);
  const releaseB = cache.subscribe('source', () => b++);
  await turn();
  assert.equal(calls, 1);
  releaseA(); releaseA(); // cleanup is idempotent
  const releaseC = cache.subscribe('source', () => {});
  request.resolve(image); await turn();
  assert.equal(a, 0); assert.equal(b, 1);
  releaseB(); releaseC();
  assert.equal(image.disposed, 0);
  assert.equal(cache.snapshot('source').url, 'blob:shared'); // synchronous render hit
  const back = cache.subscribe('source', () => {}); await turn();
  assert.equal(calls, 1); assert.equal(cache.metrics.hits, 1); back();
});

test('byte LRU evicts least recently used idle pixels and pins every active user', async () => {
  const images = new Map(['a', 'b', 'c'].map(key => [key, resource(key, 4000)]));
  const cache = new ImageCache(async source => images.get(source)!, 11000);
  const a = cache.subscribe('a', () => {}); await turn(); a();
  const b = cache.subscribe('b', () => {}); await turn(); b();
  const aAgain = cache.subscribe('a', () => {}); aAgain(); // a becomes most recently used
  const c1 = cache.subscribe('c', () => {}), c2 = cache.subscribe('c', () => {}); await turn();
  assert.equal(images.get('b')!.disposed, 1);
  assert.equal(images.get('a')!.disposed, 0);
  c1(); assert.equal(images.get('c')!.disposed, 0); c2();
  assert.ok(cache.usage.bytes <= cache.budget);
});

test('oversized active image is never revoked; released images return usage to budget', async () => {
  const image = resource('large', 100000);
  const cache = new ImageCache(async () => image, 1024);
  const a = cache.subscribe('large', () => {}), b = cache.subscribe('large', () => {}); await turn();
  a(); assert.equal(image.disposed, 0); b();
  assert.equal(image.disposed, 1); assert.equal(cache.usage.bytes, 0);
});

test('failure displays error and retries on remount without keeping a rejected promise forever', async () => {
  let calls = 0;
  const cache = new ImageCache(async () => { if (++calls === 1) throw Error('offline'); return resource('recovered'); });
  const off = cache.subscribe('retry', () => {}); await turn();
  assert.equal(cache.snapshot('retry').status, 'error'); off();
  const back = cache.subscribe('retry', () => {}); await turn();
  assert.equal(cache.snapshot('retry').url, 'recovered'); assert.equal(calls, 2); back();
});

test('valid item IDs retry visible failed images after cooldown without leaving the page', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const attempts = new Map<string, number>();
  const sources = ['cw-item:genshin:character:10000136', 'cw-item:genshin:weapon:14525', 'cw-item:starrail:character:1308', 'https://enka.network/ui/hsr/SpriteOutput/LightConeMaxFigures/23024.png'];
  const cache = new ImageCache(async source => {
    const count = (attempts.get(source) ?? 0) + 1; attempts.set(source, count);
    if (count === 1) throw Error('temporary network failure');
    return resource(source);
  });
  const releases = sources.map(source => cache.subscribe(source, () => {}));
  await turn();
  assert.ok(sources.every(source => cache.snapshot(source).status === 'error'));
  t.mock.timers.tick(599999); await turn();
  assert.ok(sources.every(source => attempts.get(source) === 1));
  t.mock.timers.tick(1); await turn();
  assert.ok(sources.every(source => cache.snapshot(source).status === 'ready'));
  assert.ok(sources.every(source => attempts.get(source) === 2));
  releases.forEach(release => release());
});

test('retry releases damaged decoded pixels, remains throttled offline and stops after unmount', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  let calls = 0;
  const image = resource('damaged-pixels');
  const cache = new ImageCache(async () => { if (++calls === 1) return image; throw Error('offline'); });
  const off = cache.subscribe('source', () => {}); await turn();
  cache.fail('source', image.url);
  assert.equal(image.disposed, 0);
  t.mock.timers.tick(600000); await turn();
  assert.equal(calls, 2); assert.equal(image.disposed, 1);
  t.mock.timers.tick(599999); await turn(); assert.equal(calls, 2);
  off();
  t.mock.timers.tick(600001); await turn(); assert.equal(calls, 2);
});

test('simultaneous retries keep six slots and let queued failures recover after a slow request', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const attempts = new Map<string, number>(), pending = deferred<boolean>();
  let calls = 0;
  const cache = new ImageCache(async source => {
    calls++; const count = (attempts.get(source) ?? 0) + 1; attempts.set(source, count);
    if (count === 1) throw Error('offline');
    await pending.promise; return resource(source);
  });
  const sources = Array.from({ length: 12 }, (_, i) => `image-${i}`);
  const releases = sources.map(source => cache.subscribe(source, () => {}));
  await turn(); assert.equal(calls, 12);
  t.mock.timers.tick(600000); await turn();
  assert.equal(calls, 18); assert.equal(cache.usage.running, 6);
  t.mock.timers.tick(600000); await turn(); assert.equal(calls, 18);
  pending.resolve(true); await turn();
  assert.equal(calls, 24); assert.ok(sources.every(source => cache.snapshot(source).status === 'ready'));
  releases.forEach(release => release());
});

test('pending unmount has no stale callbacks and bounded completion; orphan failure is removed', async () => {
  for (const fail of [false, true]) {
    const request = deferred<LoadedImage>(); let callbacks = 0;
    const image = resource('orphan', 20000);
    const cache = new ImageCache(() => request.promise, 1024);
    const release = cache.subscribe('pending', () => callbacks++); await turn(); release();
    if (fail) request.reject(Error('offline')); else request.resolve(image);
    await turn(); assert.equal(callbacks, 0); assert.equal(cache.usage.entries, 0);
    assert.equal(image.disposed, fail ? 0 : 1);
  }
});

test('six processing slots, cancelled queued requests and metadata cap prevent unbounded idle growth', async () => {
  const request = deferred<LoadedImage>(); let calls = 0;
  const cache = new ImageCache(async source => { calls++; if (source.startsWith('pending')) return request.promise; return resource(source, 1); }, 1000000, 4);
  const releases = Array.from({ length: 20 }, (_, i) => cache.subscribe(`pending${i}`, () => {}));
  await turn(); assert.equal(calls, 6);
  releases.forEach(release => release());
  request.resolve(resource('completed')); await turn();
  assert.equal(calls, 6); assert.ok(cache.usage.entries <= 4);
  for (let i = 0; i < 30; i++) { const release = cache.subscribe(`small${i}`, () => {}); await turn(); release(); }
  assert.ok(cache.usage.entries <= 4);
});

test('display invalidation notifies all consumers, releases only after last detach and allows retry', async () => {
  const images: ReturnType<typeof resource>[] = [];
  const cache = new ImageCache(async () => { const image = resource('same-url'); images.push(image); return image; });
  let changes = 0;
  const a = cache.subscribe('source', () => changes++), b = cache.subscribe('source', () => changes++); await turn();
  cache.fail('source', 'stale-url'); assert.equal(cache.snapshot('source').status, 'ready');
  cache.fail('source', 'same-url'); assert.equal(cache.snapshot('source').status, 'error');
  assert.equal(changes, 4); assert.equal(images[0].disposed, 0);
  a(); assert.equal(images[0].disposed, 0); b(); assert.equal(images[0].disposed, 1);
  const again = cache.subscribe('source', () => {}); await turn();
  assert.equal(images.length, 2); assert.equal(cache.snapshot('source').status, 'ready'); again();
});

test('distinct real asset dimensions exercise the actual 64 MiB boundary before and after thumbnails', async () => {
  const provenance = JSON.parse(await readFile(new URL('../public/avatars/provenance.json', import.meta.url), 'utf8'));
  const items = provenance.map((item: { file: string; width: number; height: number; original?: { width: number; height: number } }) => ({
    source: item.file, before: (item.original?.width ?? item.width) * (item.original?.height ?? item.height) * 8, after: item.width * item.height * 8,
  }));
  assert.equal(new Set(items.map(x => x.source)).size, 38);
  for (const phase of ['before', 'after'] as const) {
    const cache = new ImageCache(async source => resource(source, items.find(x => x.source === source)![phase]));
    let highWater = 0;
    for (let round = 0; round < 3; round++) for (const item of items) {
      const release = cache.subscribe(item.source, () => {}); await turn(); release();
      highWater = Math.max(highWater, cache.usage.bytes);
      assert.ok(cache.usage.bytes <= 64 * 1024 * 1024);
    }
    if (phase === 'before') { assert.ok(highWater > 60 * 1024 * 1024); assert.ok(cache.metrics.evictions > 0); }
    else { assert.equal(cache.metrics.evictions, 0); assert.equal(cache.metrics.loads, items.length); assert.equal(cache.metrics.hits, items.length * 2); }
  }
});
