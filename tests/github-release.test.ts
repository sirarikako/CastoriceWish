import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import JSZip from 'jszip';
// @ts-ignore standalone Node release helper
import { preflightRemote, createDraft, inspectRelease, makePublicAssets, runPublication, runGh } from '../scripts/publish-github-release.mjs';
// @ts-ignore standalone signing helper
import { signAppUpdate, signAuthorization, publicKeyBytes } from '../scripts/sign-app-update.mjs';

const REPO = 'sirarikako/CastoriceWish';
const sourceCommit = 'a'.repeat(40);
const EXE = 'CastoriceWish-Portable.exe', ZIP = 'CastoriceWish-Portable.zip';
const hash = (bytes: Buffer | string) => crypto.createHash('sha256').update(bytes).digest('hex');
const pe = () => ({ productVersion: '0.2.49', fileVersion: '0.2.49', productName: 'CastoriceWish' });
const missing = () => { throw Object.assign(new Error('Not Found'), { statusCode: 404 }); };
const trustSource = (key: Buffer, id = 'castoricewish-release-2026-01', enabled = false) =>
  `pub const RELEASE_SIGNATURE_VERIFICATION_ENABLED: bool = ${enabled};\npub const TRUSTED_RELEASE_KEYS: &[TrustedReleaseKey] = &[TrustedReleaseKey { key_id: "${id}", public_key: [${[...key].map(n => '0x'+n.toString(16).padStart(2,'0')).join(',')}] }];\n`;

async function fixture(t: any, binary = Buffer.from('synthetic portable executable')) {
  t.mock.method(console, 'log', () => {});
  const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-github-release-'));
  t.after(() => fs.rm(projectRoot, { recursive: true, force: true }));
  const release = path.join(projectRoot, 'release'), temporary = path.join(projectRoot, 'temp');
  await fs.mkdir(release); await fs.mkdir(temporary);
  await fs.mkdir(path.join(projectRoot, 'src-tauri'));
  await fs.mkdir(path.join(projectRoot, 'src-tauri/src'));
  await fs.writeFile(path.join(projectRoot,'src-tauri/src/update_trust.rs'),trustSource(Buffer.from('bfc15f060c854baf7675d309763b3fcdfe57ebf12f6a9396d659be3b0814776a','hex')));
  await fs.mkdir(path.join(projectRoot, '.qa/release-acceptance'), { recursive: true });
  await fs.mkdir(path.join(projectRoot, 'docs'));
  const save = async (name: string, value: any) => fs.writeFile(path.join(projectRoot, name), JSON.stringify(value));
  await save('package.json', { version: '0.2.49' });
  await save('package-lock.json', { version: '0.2.49', packages: { '': { version: '0.2.49' } } });
  await save('src-tauri/tauri.conf.json', { version: '../package.json' });
  await fs.writeFile(path.join(projectRoot, 'src-tauri/Cargo.toml'), '[package]\nversion = "0.2.49"\n');
  const exe = binary;
  const m: any = {
    version: '0.2.49', productName: 'CastoriceWish', architecture: 'x86_64-pc-windows-msvc',
    sourceCommit,
    sourceFiles: [{ path: 'private/src/secret.rs', sha256: 'private' }],
    executable: { name: EXE, ...pe(), bytes: exe.length, sha256: hash(exe) }
  };
  const archive = new JSZip();
  archive.comment = 'private source commit and local builder path';
  archive.file(EXE, exe);
  archive.file('release-manifest.json', JSON.stringify(m));
  archive.file('使用说明.txt', 'CastoriceWish v0.2.49\r\n仓库与设计资料：https://github.com/sirarikako/CastoriceWish_v2\r\n发行文件校验见 SHA256SUMS.txt，版本与来源摘要见 release-manifest.json。');
  archive.file('资源许可.txt', '图片来源清单见仓库 docs/SOURCES.md 和 public 中的 provenance.json。\nMIT License\nCopyright (c) sample');
  archive.file('SHA256SUMS.txt', hash(exe)+'  '+EXE+'\r\n');
  const refresh = async () => {
    const zip = await archive.generateAsync({ type: 'nodebuffer' });
    m.archive = { name: ZIP, bytes: zip.length, sha256: hash(zip) };
    await fs.writeFile(path.join(release, EXE), exe);
    await fs.writeFile(path.join(release, ZIP), zip);
    for (const name of ['使用说明.txt', '资源许可.txt']) await fs.writeFile(path.join(release, name), await archive.file(name)!.async('nodebuffer'));
    await fs.writeFile(path.join(release, 'SHA256SUMS.txt'), hash(exe)+'  '+EXE+'\r\n'+hash(zip)+'  '+ZIP+'\r\n');
    await save('release/release-manifest.json', m);
    await save('docs/RELEASES.json', { attempts: [{ version: m.version, status: '校验并发布完成', outputDirectory: 'release', executableSha256: hash(exe), archiveSha256: hash(zip) }] });
    await save('.qa/release-acceptance/accepted.json', {
      version: m.version, executable: m.executable, archive: m.archive,
      validation: { desktop: { passed: true, exeSha256: hash(exe), uiVersion: 'v'+m.version, checks: [{ passed: true }] } }
    });
  };
  await refresh();
  const fingerprint = async () => Promise.all((await fs.readdir(release)).sort().map(async name => [name, hash(await fs.readFile(path.join(release, name)))]));
  return { projectRoot, release, temporary, exe, m, archive, refresh, save, fingerprint, inspectPe: pe };
}

function remote(overrides: Record<string, any> = {}) {
  const calls: string[][] = [];
  const state: any = { release: null, directory: '', ...overrides };
  const target = sourceCommit;
  const run = (args: string[]) => {
    calls.push(args);
    if (state.fail?.(args)) throw new Error('模拟网络失败');
    if (args[0] === 'auth') { if (state.noAuth) throw new Error('模拟未登录'); return ''; }
    if (args[0] === 'api') {
      const endpoint = args[1];
      if (endpoint === 'repos/'+REPO) return JSON.stringify({ full_name: REPO, private: false, permissions: { push: !state.noWrite }, default_branch: 'main', ...state.repo });
      if (endpoint.includes('/git/ref/')) { if (state.tag) return '{}'; return missing(); }
      if (endpoint.includes('/releases?')) return JSON.stringify(state.existing ? [[], [{ tag_name: 'v0.2.49', draft: true }]] : [state.release ? [state.release] : []]);
      if (endpoint === `repos/${REPO}/compare/${target}...main`) return state.unmerged ? 'b'.repeat(40) : target;
      if (endpoint === `repos/${REPO}/contents/package.json?ref=${target}`) {
        const version = state.sourceVersion ?? '0.2.49';
        return JSON.stringify({ encoding: 'base64', content: Buffer.from(JSON.stringify({ version })).toString('base64') });
      }
      if (endpoint.endsWith('/releases/latest')) return missing();
      if (endpoint.endsWith('/releases/123')) return JSON.stringify(state.changedDraft ? { ...state.release, draft: false } : state.release);
    }
    if (args[0] === 'release' && args[1] === 'create') {
      state.directory = path.dirname(args[3]);
      state.release = {
        id: 123, tag_name: args[2], name: 'CastoriceWish '+args[2], draft: true, prerelease: false,
        published_at: null, target_commitish: target, html_url: 'https://github.com/'+REPO+'/releases/tag/'+args[2],
        assets: args.slice(3, args.indexOf('--repo')).map(filename => {
          const bytes = syncFs.readFileSync(filename);
          return { name: path.basename(filename), size: bytes.length, state: 'uploaded', digest: 'sha256:'+hash(bytes) };
        })
      };
      return state.release.html_url;
    }
    if (args[0] === 'release' && args[1] === 'download') {
      const directory = args[args.indexOf('--dir')+1];
      for (const asset of state.release.assets) syncFs.copyFileSync(path.join(state.directory, asset.name), path.join(directory, asset.name));
      if (state.corruptDownload) syncFs.appendFileSync(path.join(directory, ZIP), 'corrupt');
      return '';
    }
    throw new Error('测试遇到非预期 GitHub 调用：'+args.join(' '));
  };
  return { run, state, calls, target };
}

test('正常正式包预检、公开 ZIP 清理及四项资产校验通过，原始发行文件不变', async t => {
  const f = await fixture(t), before = await f.fingerprint();
  const inspected = await inspectRelease(f);
  const prepared = await makePublicAssets(inspected, path.join(f.temporary, 'public'));
  const publicZip = await fs.readFile(path.join(prepared.directory, ZIP));
  const z = await JSZip.loadAsync(publicZip, { checkCRC32: true });
  assert.deepEqual(Object.keys(z.files).sort(), [EXE, 'SHA256SUMS.txt', '使用说明.txt', '资源许可.txt'].sort());
  assert.equal(z.comment, null);
  assert.equal(z.file('release-manifest.json'), null);
  assert.deepEqual(await z.file(EXE)!.async('nodebuffer'), f.exe);
  const text = await z.file('使用说明.txt')!.async('string');
  assert.ok(text.includes(REPO));
  assert.ok(!/release-manifest|CastoriceWish_v2|private\/src/.test(text));
  assert.ok((await z.file('资源许可.txt')!.async('string')).includes('Copyright (c) sample'));
  assert.equal(prepared.update.assets[1].sha256, hash(publicZip));
  assert.equal(prepared.update.assets[1].size, publicZip.length);
  assert.equal(prepared.update.signed, false);
  assert.ok((await fs.readFile(path.join(prepared.directory, 'SHA256SUMS.txt'), 'utf8')).includes(hash(publicZip)+'  '+ZIP));
  assert.equal((await z.file('SHA256SUMS.txt')!.async('string')).trim(), hash(f.exe)+'  '+EXE);
  const again = await makePublicAssets(inspected, path.join(f.temporary, 'again'));
  assert.deepEqual(await fs.readFile(path.join(again.directory, ZIP)), publicZip);
  assert.deepEqual(await f.fingerprint(), before);
});

test('过渡版为新旧发行库导出相同的便携包和各自的更新清单', async t => {
  const f = await fixture(t), before = await f.fingerprint();
  const r = remote();
  const result = await runPublication({ ...f, args: ['--prepare-bridge'], run: r.run });
  assert.equal(result.tag, 'v0.2.49');
  assert.deepEqual(r.calls, []);
  for (const name of [EXE, ZIP, 'SHA256SUMS.txt']) {
    assert.deepEqual(await fs.readFile(path.join(result.current, name)), await fs.readFile(path.join(result.legacy, name)));
  }
  const current = JSON.parse(await fs.readFile(path.join(result.current, 'update.json'), 'utf8'));
  const legacy = JSON.parse(await fs.readFile(path.join(result.legacy, 'update.json'), 'utf8'));
  assert.equal(current.repository, REPO);
  assert.deepEqual(legacy, { ...current, repository: 'sirarikako/CastoriceWish.Releases' });
  for (const asset of current.assets) {
    const bytes = await fs.readFile(path.join(result.current, asset.name));
    assert.equal(bytes.length, asset.size);
    assert.equal(hash(bytes), asset.sha256);
  }
  assert.deepEqual(await f.fingerprint(), before);
});

test('P4 双层签名的五资产发布流程完整回读核验，私钥仅在测试内存中', async t => {
  const f=await fixture(t,Buffer.alloc(2048,2));
  const {privateKey}=crypto.generateKeyPairSync('ed25519'),id='production-2026-01',raw=publicKeyBytes(privateKey);
  await fs.writeFile(path.join(f.projectRoot,'src-tauri/src/update_trust.rs'),trustSource(raw,id,true));
  const envelope={...signAppUpdate(f.exe,'0.2.49',id,privateKey),authorizations:[signAuthorization(Buffer.alloc(2048,1),'0.2.48',f.exe,'0.2.49',id,privateKey)]};
  await f.save('release/app-update.signed.json',envelope);
  await assert.rejects(runPublication({ ...f, args: ['--prepare-bridge'] }), /仅适用于当前未启用验签/);
  const before=await f.fingerprint(),r=remote();
  const result=await runPublication({...f,args:['--publish'],run:r.run,tempRoot:f.temporary});
  assert.equal(result.draft,true);assert.equal(r.state.release.assets.length,5);
  assert.ok(r.state.release.assets.some((a:any)=>a.name==='app-update.signed.json'));
  assert.deepEqual(await f.fingerprint(),before);
});

test('关闭验签时无签名与无效签名均不阻断四资产发布，重新启用后拒绝', async t => {
  const f=await fixture(t,Buffer.alloc(2048,2));
  const publicKey=Buffer.from('bfc15f060c854baf7675d309763b3fcdfe57ebf12f6a9396d659be3b0814776a','hex');
  assert.equal((await inspectRelease(f)).signed,undefined);
  await fs.writeFile(path.join(f.release,'app-update.signed.json'),'invalid signature file deliberately ignored');
  const r=remote();
  await runPublication({...f,args:['--publish'],run:r.run,tempRoot:f.temporary});
  assert.equal(r.state.release.assets.length,4);
  await fs.writeFile(path.join(f.projectRoot,'src-tauri/src/update_trust.rs'),trustSource(publicKey,undefined,true));
  await assert.rejects(inspectRelease(f));
  await fs.unlink(path.join(f.release,'app-update.signed.json'));
  await assert.rejects(inspectRelease(f),/ENOENT/);
});

for (const name of [EXE, ZIP]) test(name+' 哈希错误时拒绝发布', async t => {
  const f = await fixture(t);
  const bytes = await fs.readFile(path.join(f.release, name));
  bytes[0] ^= 1; // Preserve length so the hash check itself must reject the file.
  await fs.writeFile(path.join(f.release, name), bytes);
  await assert.rejects(inspectRelease(f), /哈希或大小不符/);
});

for (const kind of ['package', 'lock', 'manifest', 'pe', 'inner', 'checksum', 'acceptance', 'diagnostic']) test(kind+' 不一致时拒绝发布', async t => {
  const f = await fixture(t);
  if (kind === 'package') await f.save('package.json', { version: '0.2.50' });
  if (kind === 'lock') await f.save('package-lock.json', { version: '0.2.48' });
  if (kind === 'manifest') { f.m.version = '0.2.48'; await f.save('release/release-manifest.json', f.m); }
  if (kind === 'pe') f.inspectPe = () => ({ ...pe(), fileVersion: '0.2.48' });
  if (kind === 'inner') { f.archive.file('release-manifest.json', JSON.stringify({ ...f.m, version: '0.2.48' })); await f.refresh(); }
  if (kind === 'checksum') await fs.writeFile(path.join(f.release, 'SHA256SUMS.txt'), '0'.repeat(64)+'  '+EXE);
  if (kind === 'acceptance') await f.save('.qa/release-acceptance/accepted.json', { version: '0.2.49' });
  if (kind === 'diagnostic') await f.save('docs/RELEASES.json', { attempts: [{ version: '0.2.49', status: '校验并发布完成', outputDirectory: 'release/diagnostic-0.2.49' }] });
  await assert.rejects(inspectRelease(f), /不一致|校验不通过|验收记录|正式包/);
});

for (const state of ['missing', 'empty', 'legacy']) test('本地验收目录 '+state+' 时拒绝发布，不复用旧文档记录', async t => {
  const f = await fixture(t);
  const accepted = path.join(f.projectRoot, '.qa/release-acceptance/accepted.json');
  const bytes = await fs.readFile(accepted);
  await fs.unlink(accepted);
  if (state === 'missing') await fs.rmdir(path.dirname(accepted));
  if (state === 'legacy') {
    await fs.mkdir(path.join(f.projectRoot, 'docs/builds'));
    await fs.writeFile(path.join(f.projectRoot, 'docs/builds/accepted.json'), bytes);
  }
  await assert.rejects(inspectRelease(f), /缺少同版本、同哈希的最终 EXE 桌面验收记录/);
});

for (const name of ['.env', 'CastoriceWish_Data/state.json', 'diagnostic.jsonl', 'nested/release-manifest.json', '../secret.txt']) test('公开 ZIP 拒绝额外或危险输入：'+name, async t => {
  const f = await fixture(t);
  f.archive.file(name, 'synthetic secret'); await f.refresh();
  await assert.rejects(inspectRelease(f), /非标准文件/);
});

test('缺包与自定义诊断目录直接停止；说明中敏感内容直接拒绝', async t => {
  const f = await fixture(t);
  await assert.rejects(inspectRelease({ ...f, releaseDir: path.join(f.projectRoot, 'diagnostic') }), /只允许/);
  await assert.rejects(inspectRelease({ ...f, projectRoot: f.temporary }), /ENOENT/);
  f.archive.file('使用说明.txt', 'v0.2.49 github_pat_syntheticSecret0123456789'); await f.refresh();
  const inspected = await inspectRelease(f);
  await assert.rejects(makePublicAssets(inspected, path.join(f.temporary, 'secret')), /敏感内容/);
});

for (const scenario of ['tag', 'existing', 'noWrite', 'noAuth', 'network']) test('远端 '+scenario+' 时中止且不创建 Release', () => {
  const r = remote({ [scenario]: true, ...(scenario === 'network' ? { fail: (args: string[]) => args[0] === 'api' } : {}) });
  assert.throws(() => preflightRemote(r.run, 'v0.2.49', sourceCommit), /同名|权限|未登录|网络/);
  assert.equal(r.calls.some(c => c[0] === 'release'), false);
});

test('只将明确 HTTP 404 当作缺失，403 或带 404 文本的网络错误均停止', () => {
  for (const error of [Object.assign(new Error('forbidden'), { statusCode: 403 }), new Error('network failed HTTP 404')]) {
    const r = remote();
    assert.throws(() => preflightRemote((args: string[]) => { if (args[1]?.includes('/git/ref/')) throw error; return r.run(args); }, 'v0.2.49', sourceCommit), error);
  }
});

test('发布拒绝未合入默认分支的构建提交和源代码版本不一致的包', () => {
  const unmerged = remote({ unmerged: true });
  assert.throws(() => preflightRemote(unmerged.run, 'v0.2.49', sourceCommit), /未合并/);
  const mismatch = remote({ sourceVersion: '0.2.48' });
  assert.throws(() => preflightRemote(mismatch.run, 'v0.2.49', sourceCommit), /项目版本与发行包不一致/);
});

test('仅创建固定仓库 Draft，显式禁止 Latest，目标为公开仓库提交', () => {
  const r = remote();
  const target = preflightRemote(r.run, 'v0.2.49', sourceCommit);
  const args = createDraft((args: string[]) => args, { tag: 'v0.2.49', directory: '/synthetic', target });
  assert.equal(args[args.indexOf('--repo')+1], REPO);
  assert.equal(args[args.indexOf('--target')+1], r.target);
  assert.ok(args.includes('--draft') && args.includes('--latest=false'));
  assert.ok(!args.includes('--clobber') && !args.includes('--generate-notes'));
});

for (const scenario of ['check', 'success', 'noAuth', 'uploadFailure', 'corruptDownload', 'changedDraft']) test('完整发布流程 '+scenario+'：复核结果并清理临时文件，保留原始包', async t => {
  const f = await fixture(t), before = await f.fingerprint();
  const r = remote({ [scenario]: true, ...(scenario === 'uploadFailure' ? { fail: (args: string[]) => args[0] === 'release' && args[1] === 'create' } : {}) });
  const action = () => runPublication({ ...f, args: scenario === 'check' ? [] : ['--publish'], run: r.run, tempRoot: f.temporary });
  if (['check', 'success'].includes(scenario)) {
    const result = await action();
    if (scenario === 'success') { assert.equal(result.draft, true); assert.equal(result.url, r.state.release.html_url); }
    else assert.equal(r.calls.length, 0);
  } else await assert.rejects(action(), /未登录|网络|下载资产|Draft 状态/);
  assert.deepEqual(await fs.readdir(f.temporary), []);
  assert.deepEqual(await f.fingerprint(), before);
});

test('公开资产写入失败不覆盖已有文件，全部写任务结束后可清理目录', async t => {
  const f = await fixture(t), before = await f.fingerprint();
  const meta = await inspectRelease(f);
  const directory = path.join(f.temporary, 'occupied'); await fs.mkdir(directory);
  await fs.writeFile(path.join(directory, ZIP), 'occupied');
  await assert.rejects(makePublicAssets(meta, directory), /EEXIST/);
  assert.equal(await fs.readFile(path.join(directory, ZIP), 'utf8'), 'occupied');
  await fs.rm(directory, { recursive: true });
  assert.deepEqual(await f.fingerprint(), before);
});

test('CLI 错误隐藏 stderr 中的凭据，并将 host 固定到 github.com', () => {
  for (const status of [401, 403, 404]) {
    assert.throws(() => runGh(['api', 'repos/'+REPO], (_command: string, _args: string[], options: any) => {
      assert.equal(options.env.GH_HOST, 'github.com');
      assert.equal(options.env.GH_PROMPT_DISABLED, '1');
      assert.equal(options.env.GH_DEBUG, undefined);
      throw { stderr: 'gh: failure (HTTP '+status+') Authorization: Bearer SYNTHETIC_SECRET' };
    }), (error: any) => error.statusCode === status && !error.message.includes('SYNTHETIC_SECRET'));
  }
  assert.throws(() => runGh(['auth', 'status'], () => { throw { code: 'ENOENT' }; }), /未找到 GitHub CLI/);
  assert.throws(() => runGh(['api', 'repos/'+REPO], () => { throw { code: 'ETIMEDOUT', stderr: 'SYNTHETIC_SECRET' }; }), /检查网络/);
});

test('CI 原生启动验收仅接受实际 PE/两次启动版本及完整检查，不冒充 UI 验收', async t => {
  const f = await fixture(t);
  const name = '.qa/release-acceptance/accepted.json';
  const version = f.m.version;
  const checks = [
    'final portable EXE starts and displays the synthetic title on the native window',
    'native start and frontend ready events report a successful startup',
    'native CloseMainWindow exits with code zero',
    'synthetic accounts and sentinel survive close and a natural relaunch'
  ].map(name => ({ name, passed: true }));
  const nativeStartup = { passed: true, exeSha256: f.m.executable.sha256, peVersion: version, nativeVersions: [version,version], checks };
  const save = async (validation: any) => f.save(name, { version, executable: f.m.executable, archive: f.m.archive, validation });
  const nativeInspect = () => inspectRelease({ ...f, acceptanceMode: 'native-startup' });
  // A legacy UI report cannot satisfy the native probe contract.
  await assert.rejects(nativeInspect(), /原生启动验收记录/);
  await save({ nativeStartup });
  await nativeInspect();
  // A native startup report cannot satisfy the existing local desktop/UI contract.
  await assert.rejects(inspectRelease(f), /桌面验收记录/);
  for (const override of [
    { peVersion: '0.2.48' }, { nativeVersions: [version,'0.2.48'] }, { nativeVersions: [version] },
    { checks: checks.slice(1) }, { checks: checks.map((c,i) => i === 0 ? {...c,passed:false} : c) },
    { exeSha256: '0'.repeat(64) }
  ]) {
    await save({ nativeStartup: { ...nativeStartup, ...override } });
    await assert.rejects(nativeInspect(), /原生启动验收记录/);
  }
});
