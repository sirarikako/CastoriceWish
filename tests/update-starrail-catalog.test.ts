import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

test('目录更新按实际核验时间记录来源和星铁快照日期，保留原神数据', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-catalog-'));
  t.after(async () => {
    assert.ok(root.startsWith(path.join(os.tmpdir(), 'cw-catalog-')));
    await fs.rm(root, { recursive: true, force: true });
  });
  for (const dir of ['scripts', 'src/core', 'public/avatars']) await fs.mkdir(path.join(root, dir), { recursive: true });
  await fs.copyFile(new URL('../scripts/update-starrail-catalog.mjs', import.meta.url), path.join(root, 'scripts/update-starrail-catalog.mjs'));
  const before = '/** Factual item metadata snapshots: Genshin 2026-10-12, Star Rail 2026-10-16. Sources and rights: docs/SOURCES.md. */\nexport const catalog = {\n  genshin: [["10000005", "合成原神条目"]],\n  starrail: [\n    ["old"]\n  ],\n};\n';
  await fs.writeFile(path.join(root, 'src/core/avatarCatalog.ts'), before);
  const upstream = {
    'avatars.json': { '1308': { AvatarName: { Hash: 'character' }, AvatarSideIconPath: '/ui/hsr/avatar.png', Rarity: 5 } },
    'weapons.json': { '23024': { EquipmentName: { Hash: 'cone' }, ImagePath: '/ui/hsr/SpriteOutput/LightConeMaxFigures/23024.png', Rarity: 5 } },
    'hsr.json': { 'zh-cn': { character: '合成角色', cone: '合成光锥' } },
  };
  const checkedAt = '2030-02-03T04:05:06.000Z', commit = 'a'.repeat(40);
  // Child-only transport/clock substitutions: the maintenance script runs unchanged.
  await fs.writeFile(path.join(root, 'preload.mjs'), `
    const upstream = ${JSON.stringify(upstream)};
    const prefix = 'https://raw.githubusercontent.com/EnkaNetwork/API-docs/${commit}/store/hsr/';
    globalThis.fetch = async url => {
      if (!url.startsWith(prefix) || !(url.slice(prefix.length) in upstream)) throw Error('Unexpected network request');
      return new Response(JSON.stringify(upstream[url.slice(prefix.length)]));
    };
    Date.prototype.toISOString = () => '${checkedAt}';
  `);
  await promisify(execFile)(process.execPath, ['--import', pathToFileURL(path.join(root, 'preload.mjs')).href, path.join(root, 'scripts/update-starrail-catalog.mjs'), commit], { cwd: root });
  const summary = JSON.parse(await fs.readFile(path.join(root, 'public/avatars/starrail-source.json'), 'utf8'));
  assert.equal(summary.checkedAt, checkedAt);
  assert.equal(summary.commit, commit);
  assert.equal(summary.characters, 1); assert.equal(summary.lightCones, 1);
  for (const file of summary.files) {
    assert.ok(file.url.includes('/' + commit + '/'));
    assert.equal(file.sha256, createHash('sha256').update(JSON.stringify(upstream[file.name as keyof typeof upstream])).digest('hex'));
  }
  const after = await fs.readFile(path.join(root, 'src/core/avatarCatalog.ts'), 'utf8');
  assert.ok(after.includes('Genshin 2026-10-12, Star Rail 2030-02-03.'));
  assert.ok(after.includes('genshin: [["10000005", "合成原神条目"]]'));
  assert.ok(after.includes('cw-item:starrail:character:1308'));
  assert.ok(after.includes('https://enka.network/ui/hsr/SpriteOutput/LightConeMaxFigures/23024.png'));
  assert.ok(!after.includes('["old"]'));
});
