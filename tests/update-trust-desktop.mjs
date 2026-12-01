/** Run: node --import tsx tests/update-trust-desktop.mjs [development-exe]
 * Runs the real native IPC gate in an isolated EXE; no production private key. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { remote } from 'webdriverio';
import { emptyState } from '../src/core/index.ts';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const sourceExe = path.resolve(process.argv[2] || path.join(root, 'src-tauri/target/debug/CastoriceWish.exe'));
const runRoot = path.join(root, '.qa', `update-trust-${new Date().toISOString().replace(/[:.]/g, '-')}`);
const data = path.join(runRoot, 'CastoriceWish_Data'), application = path.join(runRoot, 'CastoriceWish.exe');
await mkdir(data, { recursive: true });
const bytes = await readFile(sourceExe), sha256 = value => createHash('sha256').update(value).digest('hex');
await copyFile(sourceExe, application);
const fixture = emptyState(); fixture.settings.appearanceIntroSeen = true;
fixture.settings.bannerManifestUrl = 'http://127.0.0.1:0/manifest.json';
await writeFile(path.join(data, 'state.json'), JSON.stringify(fixture));
const sentinel = Buffer.from('isolated data sentinel');
await writeFile(path.join(data, 'sentinel.bin'), sentinel);
const version = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).version;
const next = version.split('.').map(Number); next[2]++;
const payload = { product: 'CastoriceWish', platform: 'windows-x86_64', channel: 'production', currentVersion: version, targetVersion: next.join('.'), currentSha256: sha256(bytes), targetSha256: '1'.repeat(64), targetSize: 1024 };
const authorization = { payload };
async function freePort() { const s = createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const port = s.address().port; await new Promise(r => s.close(r)); return port; }
const port = await freePort(), exec = promisify(execFile);
const driver = spawn(path.join(root, '.tools/bin/tauri-driver.exe'), ['--port', String(port), '--native-port', String(await freePort()), '--native-driver', path.join(root, '.tools/edge-driver/msedgedriver.exe')], { windowsHide: true, stdio: 'ignore', env: { ...process.env, CASTORICE_QA_DATA: data } });
const result = { sourceExe, runRoot, version, executableSha256: sha256(bytes), checks: [], passed: false };
let browser;
try {
    for (let tries = 0; ; tries++) { try { if ((await fetch(`http://127.0.0.1:${port}/status`)).ok) break; } catch {} if (tries > 100) throw Error('WebDriver startup timeout'); await new Promise(r => setTimeout(r, 100)); }
    browser = await remote({ hostname: '127.0.0.1', port, path: '/', logLevel: 'silent', connectionRetryCount: 0, capabilities: { browserName: 'wry', 'tauri:options': { application } } });
    result.initialUrl = await browser.getUrl();
    // Record any driver initial-navigation issue rather than calling it a natural startup.
    if (result.initialUrl === 'about:blank') { result.navigationRecovery = true; await browser.url('http://tauri.localhost/'); }
    await browser.$('.app-shell').waitForExist({ timeout: 20000 });
    const cases = [
        ['omitted signature and Key ID accepted', authorization, null],
        ['unknown key and invalid signature ignored', { ...authorization, keyId: 'unknown', signature: 'invalid signature' }, null],
        ['empty signature fields accepted', { ...authorization, keyId: '', signature: '' }, null],
        ['isolated-test channel rejected', { ...authorization, payload: { ...payload, channel: 'isolated-test' } }, '测试通道'],
        ['other product rejected', { ...authorization, payload: { ...payload, product: 'Other' } }, '产品或平台'],
        ['running version mismatch rejected', { ...authorization, payload: { ...payload, currentVersion: '0.0.1' } }, '当前程序版本'],
        ['running EXE hash mismatch rejected', { ...authorization, payload: { ...payload, currentSha256: '0'.repeat(64) } }, '当前程序摘要'],
        ['non-increasing version rejected', { ...authorization, payload: { ...payload, targetVersion: version } }, '递增'],
        ['invalid target hash rejected', { ...authorization, payload: { ...payload, targetSha256: 'invalid' } }, 'SHA-256'],
        ['invalid target size rejected', { ...authorization, payload: { ...payload, targetSize: 0 } }, '大小'],
        ['IPC cannot supply trusted public key', { ...authorization, publicKey: 'untrusted' }, 'unknown field'],
    ];
    for (const [name, auth, errorText] of cases) {
        const response = await browser.execute(async auth => {
            try {
                const value = await window.__TAURI_INTERNALS__.invoke('verify_app_update_authorization', { authorization: auth });
                return { accepted: true, value };
            } catch (error) { return { accepted: false, error: String(error) }; }
        }, auth);
        assert.equal(response.accepted, errorText === null, name);
        if (errorText === null) {
            assert.equal(response.value.signatureVerified, false, name);
            assert.equal(response.value.targetVersion, payload.targetVersion);
            assert.equal(response.value.targetSha256, payload.targetSha256);
        } else assert.ok(response.error.includes(errorText), `${name}: ${response.error}`);
        result.checks.push({ name, ...response });
    }
    const pid = Number(await readFile(path.join(data, '.instance.pid'), 'utf8'));
    await browser.execute(() => { window.desktop.close(); });
    await exec('powershell.exe', ['-NoProfile', '-Command', `if (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { Wait-Process -Id ${pid} -Timeout 25 -ErrorAction Stop }`], { windowsHide: true });
    assert.deepEqual(await readFile(path.join(data, 'sentinel.bin')), sentinel);
    assert.equal(sha256(await readFile(application)), result.executableSha256);
    result.normalClose = true; result.passed = true;
} catch (error) { result.error = String(error.stack || error); process.exitCode = 1; }
finally {
    if (browser) await browser.deleteSession().catch(() => {});
    driver.kill();
    await writeFile(path.join(runRoot, 'result.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
}
