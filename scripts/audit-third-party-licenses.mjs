#!/usr/bin/env node
/**
 * Produce a reviewable dependency-license inventory without adding a package.
 * Reads npm's lockfile license metadata and Cargo's exact resolved metadata.
 * This script reports license expressions; it does not prove license compliance.
 * Usage: node scripts/audit-third-party-licenses.mjs
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, '.qa', 'third-party-license-audit.json');
const lock = JSON.parse(await fs.readFile(path.join(root, 'package-lock.json'), 'utf8'));
const npm = Object.entries(lock.packages || {})
  .filter(([name]) => name.startsWith('node_modules/'))
  .map(([name, value]) => ({
    name: name.replace(/^node_modules\//, ''),
    version: value.version || null,
    license: value.license || null,
    dev: Boolean(value.dev),
    optional: Boolean(value.optional),
  }));
const cargo = [];
for (const project of ['src-tauri', 'updater']) {
  const manifest = path.join(root, project, 'Cargo.toml');
  const result = execFileSync('cargo', [
    'metadata', '--locked', '--format-version', '1',
    '--manifest-path', manifest,
  ], { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  const meta = JSON.parse(result);
  const reachable = new Set();
  const nodes = new Map(meta.resolve.nodes.map(n => [n.id, n]));
  const roots = meta.workspace_members;
  const visit = id => {
    if (reachable.has(id)) return;
    reachable.add(id);
    for (const dep of nodes.get(id)?.deps || []) visit(dep.pkg);
  };
  for (const id of roots) visit(id);
  for (const pkg of meta.packages) {
    if (!reachable.has(pkg.id)) continue;
    cargo.push({
      project, name: pkg.name, version: pkg.version,
      license: pkg.license || null,
      licenseFile: pkg.license_file || null,
      source: pkg.source || 'local',
      repository: pkg.repository || null,
    });
  }
}
const flagged = [];
for (const pkg of npm) {
  if (!pkg.license || /(?:^|[^A-Z])(?:A?GPL|CC-BY|CC0|BlueOak|Unlicense)(?:[^A-Z]|$)/i.test(pkg.license)) {
    flagged.push({ ecosystem: 'npm', ...pkg });
  }
}
for (const pkg of cargo) {
  if (!pkg.license || /(?:^|[^A-Z])(?:A?GPL|LGPL|MPL|CC-BY)(?:[^A-Z]|$)/i.test(pkg.license)) {
    flagged.push({ ecosystem: 'cargo', ...pkg });
  }
}
const report = {
  generatedAt: new Date().toISOString(),
  npm: { packages: npm.length, entries: npm },
  cargo: { packages: cargo.length, entries: cargo },
  manuallyReview: flagged,
  note: 'License metadata is not the license text. For publication and distribution, verify the terms, copyright notices, selected OR-license branches, vendored resources, and shipped components.',
};
await fs.mkdir(path.dirname(output), { recursive: true });
await fs.writeFile(output, JSON.stringify(report, null, 2) + '\n');
console.log('许可证审查报告已生成：' + output);
console.log('npm=' + npm.length + ' Cargo=' + cargo.length + ' 需人工复核=' + flagged.length);
if (flagged.length) console.log('请查看 manuallyReview；报告仅保存在 .qa，不会自动发布。');
