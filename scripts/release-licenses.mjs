import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export function npmLicenseFingerprint(lock) {
  return hash(JSON.stringify(Object.entries(lock.packages).filter(([p]) => p.startsWith('node_modules/'))));
}
export function cargoLicenseFingerprint(text) {
  // Local application versions change at packaging time; registry components do not.
  return hash(text.replaceAll('\r\n', '\n').split('[[package]]').slice(1)
    .filter(block => /^source = /m.test(block)).map(block => block.trim()).sort().join('\n\n'));
}
export async function createResourceLicenses(root, { readRustVersion = () =>
  execFileSync('rustc', ['--version'], { encoding: 'utf8', windowsHide: true }).trim() } = {}) {
  const read = file => fs.readFile(path.join(root, file), 'utf8');
  const inventory = JSON.parse(await read('licenses/inventory.json'));
  const archive = await read('licenses/THIRD-PARTY-NOTICES.txt');
  if (inventory.schemaVersion !== 1 || hash(archive) !== inventory.archiveSha256 || archive.startsWith('DRAFT')) {
    throw Error('第三方通知归档不完整或摘要不匹配，请重新审查。');
  }
  const lock = JSON.parse(await read('package-lock.json'));
  if (npmLicenseFingerprint(lock) !== inventory.npmFingerprint) throw Error('npm 依赖已变化，必须重新核对第三方通知。');
  for (const [file, expected] of Object.entries(inventory.cargoLockFingerprints)) {
    if (cargoLicenseFingerprint(await read(file)) !== expected) throw Error(file + ' 已变化，必须重新核对第三方通知。');
  }
  for (const [file, expected] of Object.entries(inventory.bundledInputHashes)) {
    if (hash(await fs.readFile(path.join(root, file))) !== expected) throw Error(file + ' 已变化，必须重新核对内嵌组件。');
  }
  const rustVersion = readRustVersion();
  if (rustVersion !== inventory.rustVersion) throw Error('Rust 标准库版本已变化，必须更新标准库第三方通知。');
  let text = 'CastoriceWish 自有源码与可再授权资源采用 MIT；第三方游戏素材、插画和服务不因此受 MIT 授权。\n\n';
  text += '===== 项目 MIT LICENSE =====\n' + await read('LICENSE') + '\n';
  text += '===== 项目 NOTICE =====\n' + await read('NOTICE.md') + '\n';
  for (const filename of (await fs.readdir(path.join(root, 'public/avatars'))).sort()) {
    if (filename.startsWith('LICENSE')) text += `\n===== ${filename} =====\n${await read('public/avatars/' + filename)}\n`;
  }
  return text + '\n===== 第三方软件完整通知 =====\n' + archive;
}
