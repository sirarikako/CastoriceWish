#!/usr/bin/env node
/**
 * Stage 3: assemble reviewable third-party notices from installed dependency
 * metadata and actual license files. This is NOT a legal compliance decision.
 *
 * Run after `npm ci` and Cargo dependency resolution:
 *   node scripts/prepare-third-party-notices.mjs
 *
 * Output is deliberately private and ignored:
 *   .qa/third-party-notices/DRAFT-THIRD-PARTY-NOTICES.txt
 *   .qa/third-party-notices/review.json
 *
 * This tool NEVER alters dependency manifests, official release files or Git.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, '.qa', 'third-party-notices');
const lock = JSON.parse(await fs.readFile(path.join(root, 'package-lock.json'), 'utf8'));
const notices = [
  'DRAFT THIRD-PARTY NOTICES — NOT CLEARED FOR PUBLIC DISTRIBUTION',
  'Third-party licenses are independent from the CastoriceWish MIT License.',
  'This draft intentionally includes all resolved Cargo dependencies and npm packages',
  'not marked dev. A release audit must determine which components ship.',
  '',
];
const review = [];
const seen = new Set();
const licenseFile = /^(?:LICENSE|LICENCE|COPYING|NOTICE|COPYRIGHT)(?:[._-].*)?$/i;
async function listLicenses(directory) {
  try {
    const names = (await fs.readdir(directory)).filter(name => licenseFile.test(name));
    const result = [];
    for (const name of names.sort()) {
      const f = path.join(directory, name);
      const stat = await fs.stat(f);
      if (!stat.isFile() || stat.size > 500000) continue;
      const body = await fs.readFile(f, 'utf8');
      if (body.includes('\0')) continue;
      result.push({ file: name, body });
    }
    return result;
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}
function add(name, version, expression, source, texts, ecosystem) {
  const id = ecosystem + ':' + name + '@' + version;
  if (seen.has(id)) return;
  seen.add(id);
  review.push({
    ecosystem, name, version, licenseExpression: expression ?? null,
    source, files: texts.map(x => x.file),
    status: expression && texts.length ? 'text-present-review-required' : 'missing-license-evidence',
  });
  notices.push('===== ' + id + ' =====');
  notices.push('License expression: ' + (expression || 'UNKNOWN'));
  notices.push('Source: ' + source);
  if (!texts.length) notices.push('MISSING LICENSE TEXT — REVIEW REQUIRED');
  for (const {file, body} of texts) {
    notices.push('--- ' + file + ' ---');
    notices.push(body.trim());
  }
  notices.push('');
}
const packages = Object.entries(lock.packages || {})
  .filter(([p, info]) => p.startsWith('node_modules/') && !info.dev);
for (const [packagePath, info] of packages) {
  const name = packagePath.slice('node_modules/'.length);
  const directory = path.join(root, packagePath);
  const texts = await listLicenses(directory);
  add(name, info.version || '?', info.license, info.resolved || packagePath, texts, 'npm');
}
for (const project of ['src-tauri', 'updater']) {
  const manifest = path.join(root, project, 'Cargo.toml');
  const raw = execFileSync('cargo', ['metadata', '--locked', '--format-version', '1',
    '--manifest-path', manifest], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const metadata = JSON.parse(raw);
  const nodes = new Map(metadata.resolve.nodes.map(n => [n.id, n]));
  const reachable = new Set();
  const visit = id => {
    if (reachable.has(id)) return;
    reachable.add(id);
    for (const dep of nodes.get(id)?.deps || []) visit(dep.pkg);
  };
  for (const id of metadata.workspace_members) visit(id);
  for (const pkg of metadata.packages) {
    if (!reachable.has(pkg.id) || !pkg.source) continue; // no self-owned local crate
    const directory = path.dirname(pkg.manifest_path);
    const texts = await listLicenses(directory);
    if (pkg.license_file) {
      const full = path.isAbsolute(pkg.license_file) ? pkg.license_file : path.join(directory, pkg.license_file);
      try {
        const content = await fs.readFile(full, 'utf8');
        if (!texts.some(x => x.body === content)) texts.push({file: path.basename(full), body: content});
      } catch { /* report missing license evidence below */ }
    }
    add(pkg.name, pkg.version, pkg.license, pkg.source, texts, 'cargo');
  }
}
await fs.mkdir(output, { recursive: true });
const textFile = path.join(output, 'DRAFT-THIRD-PARTY-NOTICES.txt');
const reportFile = path.join(output, 'review.json');
await fs.writeFile(textFile, notices.join('\n') + '\n');
await fs.writeFile(reportFile, JSON.stringify({
  generatedAt: new Date().toISOString(), entries: review,
  unresolved: review.filter(x => x.status === 'missing-license-evidence'),
  warning: 'Draft only. License expressions and source files must be reviewed; COPYING and NOTICE may contain additional requirements. Do not distribute as an approved license file.',
}, null, 2) + '\n');
const unresolved = review.filter(x => x.status === 'missing-license-evidence');
console.log('Draft notice:', textFile);
console.log('Report:', reportFile);
console.log('Total packages:', review.length, 'missing evidence:', unresolved.length);
if (unresolved.length) process.exitCode = 2;
