#!/usr/bin/env node
// Build with the repository's normal Vite configuration and retain module-level
// evidence, including the upstream sourcemap inside ExcelJS's Browserify bundle.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export async function auditFrontend({ verifyExisting = false } = {}) {
  const evidence = path.join(root, '.qa', 'frontend-license-audit');
  await fs.mkdir(evidence, { recursive: true });
  const modules = new Set();
  const chunks = [];
  const existing = new Map();
  if (verifyExisting) {
    for (const file of await fs.readdir(path.join(root, 'dist/assets'))) {
      if (file.endsWith('.js')) existing.set('assets/' + file, hash(await fs.readFile(path.join(root, 'dist/assets', file))));
    }
  }
  await build({ root, plugins: [{
    name: 'record-shipped-license-inputs',
    generateBundle(_options, bundle) {
      for (const [filename, item] of Object.entries(bundle)) {
        if (item.type !== 'chunk') continue;
        const inputs = Object.keys(item.modules).map(id => id.replaceAll('\\', '/').replace(root.replaceAll('\\', '/') + '/', ''));
        inputs.forEach(id => modules.add(id));
        chunks.push({ filename, bytes: Buffer.byteLength(item.code), sha256: hash(item.code), modules: inputs });
      }
    },
  }] });
  // Vite's later hooks can still insert preload helpers. Hash the bytes actually
  // written to disk, while retaining Rollup's module list for those chunks.
  for (const chunk of chunks) {
    const bytes = await fs.readFile(path.join(root, 'dist', chunk.filename));
    chunk.bytes = bytes.length;
    chunk.sha256 = hash(bytes);
  }
  if (verifyExisting && (existing.size !== chunks.length || chunks.some(c => existing.get(c.filename) !== c.sha256))) {
    throw Error('Audited frontend differs from the frontend used by the native build');
  }
  const excelPath = 'node_modules/exceljs/dist/exceljs.min.js';
  if (![...modules].some(id => id.includes(excelPath))) throw Error('ExcelJS browser entry changed; review the new bundle');
  const excel = await fs.readFile(path.join(root, excelPath));
  const mapBytes = await fs.readFile(path.join(root, excelPath + '.map'));
  const map = JSON.parse(mapBytes);
  const reviewed = JSON.parse(await fs.readFile(path.join(root, 'licenses/inventory.json'), 'utf8'));
  const observedPackages = [...new Set([...modules].filter(id => id.includes('node_modules/')).map(id => {
    const tail = id.split('node_modules/').at(-1);
    return tail.startsWith('@') ? tail.split('/').slice(0, 2).join('/') : tail.split('/')[0];
  }))].sort();
  const expectedPackages = reviewed.frontendPackages.map(p => p.name).sort();
  if (JSON.stringify(observedPackages) !== JSON.stringify(expectedPackages) ||
      hash(excel) !== reviewed.exceljsSha256 || hash(mapBytes) !== reviewed.exceljsMapSha256) {
    throw Error('Frontend components differ from the reviewed license inventory');
  }
  const generatedValidator = (await fs.readFile(path.join(root, 'src/core/banner-v1-validators.mjs'), 'utf8')).replaceAll('\r\n', '\n');
  if (hash(generatedValidator) !== reviewed.generatedSchema.sha256) {
    throw Error('Generated schema runtime changed; review its embedded ajv/ajv-formats helpers');
  }
  const forbidden = /(?:^|\/)node_modules\/(?:buffers|binary|unzipper|chainsaw)\//;
  const unexpected = [...modules, ...map.sources].filter(id => forbidden.test(id));
  if (unexpected.length) throw Error('Unreviewed Node-only components in browser bundle: ' + unexpected.join(', '));
  // These distinctive strings are taken from the installed buffers@0.1.1
  // implementation; checking the graph and upstream map is the primary evidence.
  const buffersSource = await fs.readFile(path.join(root, 'node_modules/buffers/index.js'), 'utf8');
  const signatures = ['Tried to push a non-buffer', 'Tried to unshift a non-buffer'];
  if (!signatures.every(s => buffersSource.includes(s))) throw Error('buffers source changed; refresh the signature evidence');
  const emitted = await Promise.all(chunks.map(c => fs.readFile(path.join(root, 'dist', c.filename), 'utf8')));
  const signatureHits = signatures.filter(s => emitted.some(code => code.includes(s)));
  if (signatureHits.length) throw Error('buffers signature requires review: ' + signatureHits.join(', '));
  const report = { schemaVersion: 1, exceljsEntry: excelPath, exceljsSha256: hash(excel),
    exceljsMapSha256: hash(mapBytes), buffersSourceSha256: hash(buffersSource), signatures, upstreamSources: map.sources,
    observedPackages, generatedSchema: reviewed.generatedSchema, chunks, forbiddenModules: unexpected, signatureHits,
    conclusion: 'buffers@0.1.1 is installed for the Node entry but is absent from this browser build. buffer (singular) is a separate MIT component.' };
  await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log('Frontend license evidence:', path.relative(root, evidence));
  return report;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await auditFrontend();
