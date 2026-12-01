import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createResourceLicenses, npmLicenseFingerprint, cargoLicenseFingerprint } from '../scripts/release-licenses.mjs';

test('release license assembly retains reviewed texts and fails closed on stale evidence', async t => {
  const root = process.cwd();
  await fs.mkdir(path.join(root, '.qa'), { recursive: true });
  const isolated = await fs.mkdtemp(path.join(root, '.qa/license-tests-'));
  const inventory = JSON.parse(await fs.readFile('licenses/inventory.json', 'utf8'));
  // npm's portable unit suite does not depend on the CI host's Rust toolchain.
  // package.mjs uses the default reader and verifies the real compiler version.
  const assemble = () => createResourceLicenses(isolated, { readRustVersion: () => inventory.rustVersion });
  const files = ['LICENSE', 'NOTICE.md', 'package-lock.json', 'licenses/inventory.json',
    'licenses/THIRD-PARTY-NOTICES.txt', ...Object.keys(inventory.cargoLockFingerprints),
    ...Object.keys(inventory.bundledInputHashes),
    ...(await fs.readdir('public/avatars')).filter(f => f.startsWith('LICENSE')).map(f => 'public/avatars/' + f)];
  for (const file of files) {
    await fs.mkdir(path.dirname(path.join(isolated, file)), { recursive: true });
    await fs.copyFile(path.join(root, file), path.join(isolated, file));
  }
  await t.test('the same assembly used by package.mjs includes complete archive and original resources', async () => {
    const output = await assemble();
    const archive = await fs.readFile('licenses/THIRD-PARTY-NOTICES.txt', 'utf8');
    assert.ok(output.endsWith(archive));
    for (const file of files.filter(f => f.startsWith('public/avatars/'))) assert.ok(output.includes(await fs.readFile(file, 'utf8')));
    for (const marker of ['cargo:option-ext@0.2.0', 'cargo:selectors@0.38.0', 'npm:jszip@3.10.2', 'exceljs-vendor:jszip@3.10.1', 'Source archive SHA-256:', 'Microsoft-WebView2-loader@1.0.3800.47']) assert.ok(output.includes(marker), marker);
    assert.ok(!archive.includes('GPL version 3\n============='), 'JSZip selects MIT, without imposing the unselected GPL branch');
    assert.ok(!inventory.entries.some(e => e.name === 'buffers'));
    await fs.writeFile(path.join(isolated, '资源许可.txt'), output);
  });
  await t.test('archive corruption or a DRAFT cannot silently ship', async () => {
    const file = path.join(isolated, 'licenses/THIRD-PARTY-NOTICES.txt');
    const original = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, 'DRAFT\n' + original);
    await assert.rejects(assemble(), /归档不完整/);
    await fs.writeFile(file, original);
  });
  await t.test('dependency changes require a new review, release version changes do not', async () => {
    const file = path.join(isolated, 'package-lock.json');
    const original = await fs.readFile(file, 'utf8');
    const lock = JSON.parse(original);
    const before = npmLicenseFingerprint(lock);
    lock.version = '99.0.0'; lock.packages[''].version = '99.0.0';
    assert.equal(npmLicenseFingerprint(lock), before);
    lock.packages['node_modules/jszip'].version = '99.0.0';
    await fs.writeFile(file, JSON.stringify(lock));
    await assert.rejects(assemble(), /npm 依赖已变化/);
    await fs.writeFile(file, original);
    const cargo = await fs.readFile('src-tauri/Cargo.lock', 'utf8');
    assert.equal(cargoLicenseFingerprint(cargo), cargoLicenseFingerprint(cargo.replace(/(name = "castoricewish"\r?\nversion = ")[^"]+/, '$199.0.0')));
    const cargoFile = path.join(isolated, 'src-tauri/Cargo.lock');
    await fs.writeFile(cargoFile, cargo.replace('name = "adler2"', 'name = "changed-component"'));
    await assert.rejects(assemble(), /Cargo.lock 已变化/);
    await fs.writeFile(cargoFile, cargo);
  });
  await t.test('a different Rust standard library requires review', async () => {
    await assert.rejects(createResourceLicenses(isolated, { readRustVersion: () => 'rustc 99.0.0' }), /Rust 标准库版本已变化/);
  });
  await t.test('prebundled source changes require a new review', async () => {
    const file = path.join(isolated, 'node_modules/exceljs/dist/exceljs.min.js');
    await fs.appendFile(file, '\n/* changed */');
    await assert.rejects(assemble(), /内嵌组件/);
  });
});
