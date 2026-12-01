import assert from 'node:assert/strict';
import test from 'node:test';
import { loadImage } from '../src/images';
import { readFile } from 'node:fs/promises';

test('HTML and both native CSPs allow only the dedicated image protocol and IPC transport', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const config = JSON.parse(await readFile(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
  const policies = [html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)![1], config.app.security.csp, config.app.security.devCsp];
  for (const policy of policies) {
    assert.match(policy.match(/img-src [^;]+/)![0], /cw-image: http:\/\/cw-image\.localhost/);
    assert.match(policy.match(/connect-src [^;]+/)![0], /ipc: http:\/\/ipc\.localhost/);
    assert.doesNotMatch(policy, /file:|connect-src[^;]+https?:;/);
  }
  assert.equal(config.app.security.assetProtocol, undefined, 'general filesystem protocol remains disabled');
});

test('native cache URLs decode directly, custom avatars create one Blob, and pixel damage requests one repair', async t => {
  const original = { window: globalThis.window, Image: globalThis.Image, create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  const decoded: string[] = [], revoked: string[] = [], calls: unknown[] = [];
  let blobs = 0;
  class MockImage {
    src = ''; naturalWidth = 128; naturalHeight = 256;
    async decode() { decoded.push(this.src); if (this.src.endsWith('/broken')) throw Error('damaged pixels'); }
  }
  Object.assign(globalThis, { Image: MockImage, window: { desktop: { cachedImage: async (source: string, repair = false) => { calls.push([source, repair]); return repair ? 'http://cw-image.localhost/fixed' : source.includes('broken') ? 'http://cw-image.localhost/broken' : 'http://cw-image.localhost/disk'; } } } });
  URL.createObjectURL = () => { blobs++; return 'blob:avatar'; };
  URL.revokeObjectURL = url => { revoked.push(url); };
  t.after(() => { Object.assign(globalThis, { window: original.window, Image: original.Image }); URL.createObjectURL = original.create; URL.revokeObjectURL = original.revoke; });
  const local = await loadImage('https://offline.invalid/image.png');
  assert.equal(local.url, 'http://cw-image.localhost/disk'); assert.equal(blobs, 0); local.dispose();
  const avatar = await loadImage('data:image/png;base64,aGVsbG8=');
  assert.equal(avatar.url, 'blob:avatar'); assert.equal(blobs, 1);
  assert.equal(avatar.bytes, 5 + 128 * 256 * 8); avatar.dispose();
  assert.deepEqual(revoked, ['blob:avatar']);
  const repaired = await loadImage('https://offline.invalid/broken');
  assert.match(repaired.url, /fixed\?retry=\d+$/); repaired.dispose();
  assert.deepEqual(calls.slice(-2), [['https://offline.invalid/broken', false], ['https://offline.invalid/broken', true]]);
  assert.equal(decoded.length, 4);
  const official = await loadImage('cw-item:starrail:character:1310');
  assert.equal(official.url, 'http://cw-image.localhost/disk');
  assert.deepEqual(calls.at(-1), ['cw-item:starrail:character:1310', false]); official.dispose();
});
