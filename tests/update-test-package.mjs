/** Verify the actual isolated package, production exclusion and freshly embedded data. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const json = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const pkg = await json(path.join(root, 'package.json'));
const output = path.join(root, 'release-update-test', pkg.version);
const manifest = await json(path.join(output, 'release-manifest.json'));
const report = { version: pkg.version, output, checkedAt: new Date().toISOString() };
assert.equal(manifest.version, pkg.version);
assert.equal(manifest.buildMode, 'update-test');
assert.equal(manifest.downloadsDisabled, true);
assert.deepEqual(manifest.cargoFeatures, ['update-test']);
const lock = await json(path.join(root, 'package-lock.json'));
assert.equal(lock.version, pkg.version); assert.equal(lock.packages[''].version, pkg.version);
assert.match(await fs.readFile(path.join(root, 'src-tauri/Cargo.toml'), 'utf8'), new RegExp(`version = "${pkg.version.replaceAll('.', '\\.')}"`));
assert.match(await fs.readFile(path.join(root, 'src-tauri/Cargo.lock'), 'utf8'), new RegExp(`name = "castoricewish"\\r?\\nversion = "${pkg.version.replaceAll('.', '\\.')}"`));
assert.equal((await json(path.join(root, 'src-tauri/tauri.conf.json'))).version, '../package.json');
const executable = path.join(output, 'CastoriceWish-UpdateTest.exe'), bytes = await fs.readFile(executable);
assert.equal(bytes.readUInt16LE(bytes.readUInt32LE(0x3c) + 4), 0x8664);
assert.equal(hash(bytes), manifest.executable.sha256);
assert.equal(hash(await fs.readFile(path.join(root, '.qa/update-test/target/release/CastoriceWish.exe'))), hash(bytes));
const literal = executable.replaceAll("'", "''");
const pe = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$v=(Get-Item -LiteralPath '${literal}').VersionInfo; @{productVersion=$v.ProductVersion;fileVersion=$v.FileVersion} | ConvertTo-Json -Compress`], { encoding: 'utf8', windowsHide: true }));
assert.equal(pe.productVersion, pkg.version); assert.ok([pkg.version, `${pkg.version}.0`].includes(pe.fileVersion));
const zipBytes = await fs.readFile(path.join(output, 'CastoriceWish-UpdateTest.zip'));
assert.equal(hash(zipBytes), manifest.archive.sha256);
const zip = await JSZip.loadAsync(zipBytes);
assert.equal(hash(await zip.file('CastoriceWish-UpdateTest.exe').async('nodebuffer')), hash(bytes));
const instructions = await zip.file('使用说明.txt').async('string');
assert.ok(instructions.includes(`v${pkg.version}`)); assert.match(instructions, /CastoriceWish_UpdateTest_Data/);
const checksums = await fs.readFile(path.join(output, 'SHA256SUMS.txt'), 'utf8');
for (const asset of [manifest.executable, manifest.archive]) assert.ok(checksums.includes(`${asset.sha256}  ${asset.name}`));
for (const source of manifest.sourceFiles) assert.equal(hash(await fs.readFile(path.join(root, source.path))), source.sha256, source.path);
const signatures = ['P3 异机人工验收', '模拟发现新版本', '模拟 HTTP 403', 'data-update-scenario', 'update-test-controls', 'selectScenario', '测试版禁用下载'];
async function assets(directory) { let content = ''; for (const entry of await fs.readdir(directory, { withFileTypes: true })) { const file = path.join(directory, entry.name); if (entry.isDirectory()) content += await assets(file); else if (/\.(?:js|css|html)$/.test(file)) content += await fs.readFile(file, 'utf8'); } return content; }
const production = await assets(path.join(root, 'dist')), test = await assets(path.join(root, '.qa/update-test/frontend'));
for (const signature of signatures) { assert.ok(!production.includes(signature), `正式构建不应包含 ${signature}`); assert.ok(test.includes(signature), `测试构建缺少 ${signature}`); }
const baseline = path.join(root, '.qa/update-test-baseline/stable-hashes.json');
for (const file of await json(baseline)) assert.equal(hash(await fs.readFile(file.Path)).toUpperCase(), file.Hash);
// Re-read the source after packaging; equality proves the downloaded snapshot was
// current at verification, and records the SHA-256 of the original manifest bytes.
const snapshot = await json(path.join(root, 'src/core/builtin-v1.json'));
const response = await fetch(snapshot.manifestUrl, { headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(30000) });
assert.equal(response.status, 200);
const raw = Buffer.from(await response.arrayBuffer());
assert.deepEqual(JSON.parse(raw), snapshot.manifest);
assert.deepEqual(manifest.bannerSnapshot.manifest, snapshot.manifest);
for (const game of ['genshin', 'starrail']) assert.equal(hash(snapshot.files[game]), snapshot.manifest.games[game].sha256);
Object.assign(report, { passed: true, pe, executable: manifest.executable, archive: manifest.archive, sourceFilesVerified: manifest.sourceFiles.length, productionExcludesTestCode: true, stableReleaseUnchanged: true, bannerSnapshot: { ...manifest.bannerSnapshot, manifestSha256: hash(raw) } });
await fs.writeFile(path.join(root, '.qa/update-test-baseline/package-verification.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
