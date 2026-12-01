// Browser-level XLSX regression using the same Vite browser resolution and source
// as the production build. Uses synthetic data and a fresh headless Edge profile.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { build } from 'vite';
import { remote } from 'webdriverio';
import { parsePublicData } from '../src/core/bannerPublic.ts';

const root = process.cwd();
const run = await fs.mkdtemp(path.join(root, '.qa/browser-xlsx-'));
await build({ root, build: { outDir: path.join(run, 'dist'), lib: {
  entry: path.join(root, 'src/core/bannerSpreadsheet.ts'), formats: ['es'], fileName: () => 'spreadsheet.mjs',
} } });
const fixture = JSON.parse(await fs.readFile('tests/fixtures/banner-data-v1.json', 'utf8'));
const row = { ...parsePublicData(fixture, 'genshin', 1, 'https://example.com/public/v1/manifest.json')[0],
  source: 'manual', notes: '中文\n带逗号,与"引号"' };
const server = createServer(async (req, res) => {
  if (req.url === '/') { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>XLSX regression</title>'); return; }
  const filename = path.resolve(run, 'dist', '.' + decodeURIComponent(req.url));
  if (!filename.startsWith(path.join(run, 'dist') + path.sep)) { res.writeHead(403).end(); return; }
  try { res.setHeader('content-type', 'text/javascript'); res.end(await fs.readFile(filename)); }
  catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const driverPortServer = createServer();
await new Promise(resolve => driverPortServer.listen(0, '127.0.0.1', resolve));
const driverPort = driverPortServer.address().port;
await new Promise(resolve => driverPortServer.close(resolve));
const driverPath = process.env.CASTORICE_EDGE_DRIVER || path.join(root, '.tools/edge-driver/msedgedriver.exe');
const driver = spawn(driverPath, [`--port=${driverPort}`], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
let driverLog = '';
driver.stdout.on('data', bytes => { driverLog += bytes; });
driver.stderr.on('data', bytes => { driverLog += bytes; });
let driverError; driver.on('error', error => { driverError = error; });
let browser;
try {
  const deadline = Date.now() + 15000;
  while (true) {
    if (driverError) throw driverError;
    try { if ((await fetch(`http://127.0.0.1:${driverPort}/status`)).ok) break; } catch {}
    if (Date.now() > deadline) throw Error('EdgeDriver timeout: ' + driverLog);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  browser = await remote({ hostname: '127.0.0.1', port: driverPort, path: '/', logLevel: 'silent',
    capabilities: { browserName: 'MicrosoftEdge', 'wdio:enforceWebDriverClassic': true,
      'ms:edgeOptions': { args: ['--headless=new', `--user-data-dir=${path.join(run, 'edge')}`] } } });
  await browser.url(`http://127.0.0.1:${server.address().port}/`);
  const result = await browser.execute(async input => {
    try {
      const api = await import('/spreadsheet.mjs');
      const bytes = await api.exportBannerData([input], 'xlsx');
      const rows = await api.importBannerData(bytes.slice().buffer, '合成卡池.xlsx');
      const csv = await api.exportBannerData([input], 'csv');
      return { rows, csvRows: await api.importBannerData(csv.slice().buffer, '合成卡池.csv'),
        magic: [...bytes.slice(0, 4)], bytes: bytes.length };
    } catch (error) { return { error: String(error), stack: error.stack }; }
  }, row);
  assert.equal(result.error, undefined, result.stack);
  assert.deepEqual(result.magic, [80, 75, 3, 4]);
  assert.deepEqual(result.rows, [row]);
  assert.deepEqual(result.csvRows, [row]);
  await fs.writeFile(path.join(run, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log('Browser XLSX export/import and CSV round-trip passed:', path.relative(root, run));
} finally {
  if (browser) await browser.deleteSession();
  driver.kill();
  await fs.writeFile(path.join(run, 'driver.log'), driverLog);
  await new Promise(resolve => server.close(resolve));
}
