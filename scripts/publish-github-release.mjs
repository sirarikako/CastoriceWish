import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import { verifySignedRelease, readReleaseTrust } from './sign-app-update.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = 'sirarikako/CastoriceWish';
const LEGACY_REPO = 'sirarikako/CastoriceWish.Releases';
const EXE = 'CastoriceWish-Portable.exe';
const ZIP = 'CastoriceWish-Portable.zip';
const HASHES = 'SHA256SUMS.txt';
const TEXTS = ['使用说明.txt', '资源许可.txt'];
const INPUTS = [EXE, ZIP, HASHES, 'release-manifest.json', ...TEXTS];
const ZIP_INPUTS = [EXE, HASHES, 'release-manifest.json', ...TEXTS];
const ASSETS = [EXE, ZIP, HASHES, 'update.json'];
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const json = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const assert = (ok, message) => { if (!ok) throw new Error(message); };
const shaOk = s => typeof s === 'string' && /^[a-f0-9]{64}$/i.test(s);

function readPeVersion(filename) {
  assert(process.platform === 'win32', '必须在 Windows 核对实际 PE 版本');
  return JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$v=(Get-Item -LiteralPath $env:CASTORICE_PUBLIC_EXE).VersionInfo; @{productVersion=$v.ProductVersion; fileVersion=$v.FileVersion; productName=$v.ProductName} | ConvertTo-Json -Compress'],
  { encoding: 'utf8', windowsHide: true, timeout: 15000, env: { ...process.env, CASTORICE_PUBLIC_EXE: filename } }));
}

function checkZipEntries(archive, expected) {
  const entries = Object.entries(archive.files);
  assert(entries.length === expected.length && entries.every(([name, entry]) =>
    expected.includes(name) && !entry.dir && (!entry.unsafeOriginalName || entry.unsafeOriginalName === name)
    && (!entry.unixPermissions || (entry.unixPermissions & 0o170000) !== 0o120000)),
  'ZIP 含非标准文件、目录或危险路径，禁止发布');
}

const NATIVE_STARTUP_CHECKS = [
  'final portable EXE starts and displays the synthetic title on the native window',
  'native start and frontend ready events report a successful startup',
  'native CloseMainWindow exits with code zero',
  'synthetic accounts and sentinel survive close and a natural relaunch'
];

async function checkAcceptance(projectRoot, m, acceptanceMode) {
  assert(['desktop', 'native-startup'].includes(acceptanceMode), '未知发行验收模式');
  const history = await json(path.join(projectRoot, 'docs/RELEASES.json'));
  const attempt = history.attempts?.findLast(item => item.version === m.version);
  assert(attempt?.status === '校验并发布完成' && attempt.outputDirectory === 'release'
    && attempt.executableSha256 === m.executable.sha256 && attempt.archiveSha256 === m.archive.sha256,
  '缺少对应正式包的发行登记，禁止使用诊断版或其他目录');
  const directory = path.join(projectRoot, '.qa/release-acceptance');
  const reports = await fs.readdir(directory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  let accepted = false;
  for (const name of reports) {
    if (!name.endsWith('.json')) continue;
    const report = await json(path.join(directory, name));
    if (report.version !== m.version) continue;
    if (report.executable?.sha256 !== m.executable.sha256 || report.archive?.sha256 !== m.archive.sha256) continue;
    if (acceptanceMode === 'desktop') {
      const desktop = report.validation?.desktop;
      if (desktop?.passed === true && desktop.exeSha256 === m.executable.sha256
        && desktop.uiVersion === 'v'+m.version && desktop.checks?.length > 0
        && desktop.checks.every(check => check.passed === true)) accepted = true;
    } else {
      const native = report.validation?.nativeStartup;
      if (native?.passed === true && native.exeSha256 === m.executable.sha256
        && native.peVersion === m.version && Array.isArray(native.nativeVersions)
        && native.nativeVersions.length === 2 && native.nativeVersions.every(version => version === m.version)
        && Array.isArray(native.checks) && native.checks.length === NATIVE_STARTUP_CHECKS.length
        && native.checks.every(check => check.passed === true)
        && NATIVE_STARTUP_CHECKS.every(name => native.checks.some(check => check.name === name))) accepted = true;
    }
  }
  assert(accepted, acceptanceMode === 'desktop' ? '缺少同版本、同哈希的最终 EXE 桌面验收记录' : '缺少同版本、同哈希的最终 EXE 原生启动验收记录');
}

export async function inspectRelease({ projectRoot = root, releaseDir = path.join(projectRoot, 'release'), inspectPe = readPeVersion, acceptanceMode = 'desktop' } = {}) {
  assert(path.resolve(releaseDir) === path.resolve(projectRoot, 'release'), '只允许项目标准 release 目录，禁止诊断目录');
  assert(!(await fs.lstat(releaseDir)).isSymbolicLink(), '发行目录不能为链接');
  for (const name of INPUTS) {
    const stat = await fs.lstat(path.join(releaseDir, name));
    assert(stat.isFile() && !stat.isSymbolicLink(), '发行输入必须为普通文件：'+name);
  }
  const originalHashes = Object.fromEntries(await Promise.all(INPUTS.map(async name => [name, hash(await fs.readFile(path.join(releaseDir, name)))])));
  const pkg = await json(path.join(projectRoot, 'package.json'));
  const m = await json(path.join(releaseDir, 'release-manifest.json'));
  assert(/^\d+\.\d+\.\d+$/.test(pkg.version), 'package.json 版本格式不正确');
  assert(m.version === pkg.version && m.productName === 'CastoriceWish', '发行版本或产品不一致');
  assert(m.architecture === 'x86_64-pc-windows-msvc', '发行架构不正确');
  assert(m.executable?.name === EXE && m.archive?.name === ZIP, '发行清单文件名不正确，禁止诊断版');
  assert(m.executable?.productVersion === pkg.version && [pkg.version, pkg.version+'.0'].includes(m.executable?.fileVersion), 'EXE 内部版本记录不一致');
  const lock = await json(path.join(projectRoot, 'package-lock.json'));
  const cargo = await fs.readFile(path.join(projectRoot, 'src-tauri/Cargo.toml'), 'utf8');
  assert(lock.version === pkg.version && lock.packages?.['']?.version === pkg.version
    && /^version = "([^"]+)"/m.exec(cargo)?.[1] === pkg.version
    && (await json(path.join(projectRoot, 'src-tauri/tauri.conf.json'))).version === '../package.json', '项目版本不一致');
  const pe = await inspectPe(path.join(releaseDir, EXE));
  assert(pe.productVersion === pkg.version && [pkg.version, pkg.version+'.0'].includes(pe.fileVersion)
    && pe.productName === 'CastoriceWish', '实际 PE 版本或产品不一致');
  assert(shaOk(m.executable?.sha256) && shaOk(m.archive?.sha256), '缺少合法 SHA-256');
  const [exe, zip, sumText] = await Promise.all([EXE, ZIP, HASHES].map(name => fs.readFile(path.join(releaseDir, name))));
  const exeHash = hash(exe), zipHash = hash(zip);
  assert(exeHash === m.executable.sha256 && exe.length === m.executable.bytes, 'EXE 哈希或大小不符');
  assert(zipHash === m.archive.sha256 && zip.length === m.archive.bytes, 'ZIP 哈希或大小不符');
  const sums = new Map();
  for (const line of sumText.toString('utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const item = /^([a-fA-F0-9]{64})\s+([^\\/]+)$/.exec(line.trim());
    assert(item && !sums.has(item[2]), 'SHA256SUMS.txt 内容异常');
    sums.set(item[2], item[1].toLowerCase());
  }
  assert(sums.size === 2 && sums.get(EXE) === exeHash && sums.get(ZIP) === zipHash, 'SHA256SUMS.txt 校验不通过');
  const archive = await JSZip.loadAsync(zip, { checkCRC32: true });
  checkZipEntries(archive, ZIP_INPUTS);
  const inner = archive.file(EXE);
  assert(inner && !inner.dir && hash(await inner.async('nodebuffer')) === exeHash, 'ZIP 内 EXE 不一致');
  const innerManifest = JSON.parse(await archive.file('release-manifest.json').async('string'));
  assert(innerManifest.version === m.version && JSON.stringify(innerManifest.executable) === JSON.stringify(m.executable), 'ZIP 内发行清单不一致');
  const innerSums = (await archive.file(HASHES).async('string')).trim();
  assert(innerSums === `${exeHash}  ${EXE}`, 'ZIP 内 EXE 校验文件不一致');
  for (const name of TEXTS) assert((await archive.file(name).async('nodebuffer')).equals(await fs.readFile(path.join(releaseDir, name))), 'ZIP 内说明或许可不一致');
  assert((await archive.file(TEXTS[0]).async('string')).includes('v'+pkg.version), '中文说明版本不一致');
  await checkAcceptance(projectRoot, m, acceptanceMode);
  let signed;
  const policy = await readReleaseTrust(projectRoot);
  if (policy.enabled) {
    signed = await json(path.join(releaseDir,'app-update.signed.json'));
    verifySignedRelease(signed,exe,pkg.version,policy.trust,policy.helperTrust);
    originalHashes['app-update.signed.json'] = hash(await fs.readFile(path.join(releaseDir,'app-update.signed.json')));
  }
  return { version: pkg.version, tag: 'v'+pkg.version, sourceDirectory: releaseDir, sourceCommit: m.sourceCommit, originalHashes, exe, archive, signed };
}

/** Repackage only the already-verified archive, removing the private source inventory.
 *  The original build output, README, and user data are left untouched.
 */
export async function makePublicAssets(meta, targetDirectory) {
  // Construct a fresh allowlisted ZIP so comments, hidden entries and metadata cannot leak.
  const archive = new JSZip();
  const options = { date: new Date('2000-01-01T00:00:00Z'), createFolders: false };
  archive.file(EXE, meta.exe, options);
  archive.file(HASHES, hash(meta.exe)+'  '+EXE+'\r\n', options);
  for (const name of TEXTS) {
    let content = await meta.archive.file(name).async('string');
    content = content.replace(/https:\/\/github\.com\/sirarikako\/CastoriceWish(?:_v2)?(?![\w.-])/g, 'https://github.com/'+REPO)
      .replace(/，版本与来源摘要见 release-manifest\.json。/g, '。')
      .replace(/真实账号读取与实际帧率请按仓库 docs\/(?:LIVE-VALIDATION|DEVELOPMENT)\.md 核验。/g, '真实账号读取与实际帧率需在本机核验。')
      .replace(/来源清单见仓库 docs\/SOURCES\.md 和 public 中的 provenance\.json。/g, '第三方许可原文如下。');
    assert(!/release-manifest\.json|sourceFiles|sourceTreeSha256|sourceCommit|\b[A-Z]:[\\/](?!\/)|(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{10,}|-----BEGIN .*PRIVATE KEY|authkey=|access_token=/i.test(content), '说明或许可含内部资料或敏感内容，停止发布');
    archive.file(name, content, options);
  }
  const publicZip = await archive.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  const publicArchive = await JSZip.loadAsync(publicZip, { checkCRC32: true });
  checkZipEntries(publicArchive, [EXE, HASHES, ...TEXTS]);
  assert(hash(await publicArchive.file(EXE).async('nodebuffer')) === hash(meta.exe), '公开 ZIP 中 EXE 校验失败');
  const exeHash = hash(meta.exe), zipHash = hash(publicZip);
  const update = {
    schemaVersion: 1, product: 'CastoriceWish', version: meta.version, tag: meta.tag,
    repository: REPO, platform: 'windows-x64-portable', signed: Boolean(meta.signed),
    assets: [{ name: EXE, size: meta.exe.length, sha256: exeHash }, { name: ZIP, size: publicZip.length, sha256: zipHash }]
  };
  await fs.mkdir(targetDirectory, { recursive: true });
  if (meta.signed) await fs.writeFile(path.join(targetDirectory,'app-update.signed.json'),JSON.stringify(meta.signed,null,2)+'\n',{flag:'wx'});
  await Promise.allSettled([
    fs.writeFile(path.join(targetDirectory, EXE), meta.exe, { flag: 'wx' }),
    fs.writeFile(path.join(targetDirectory, ZIP), publicZip, { flag: 'wx' }),
    fs.writeFile(path.join(targetDirectory, HASHES), exeHash+'  '+EXE+'\r\n'+zipHash+'  '+ZIP+'\r\n', { flag: 'wx' }),
    fs.writeFile(path.join(targetDirectory, 'update.json'), JSON.stringify(update, null, 2)+'\n', { flag: 'wx' })
  ]).then(results => { for (const result of results) if (result.status === 'rejected') throw result.reason; });
  return { tag: meta.tag, directory: targetDirectory, update, signed:meta.signed };
}

async function makeLegacyBridgeAssets(prepared, directory) {
  await fs.mkdir(directory);
  for (const name of [EXE, ZIP, HASHES]) {
    await fs.copyFile(path.join(prepared.directory, name), path.join(directory, name), constants.COPYFILE_EXCL);
  }
  const update = { ...prepared.update, repository: LEGACY_REPO };
  await fs.writeFile(path.join(directory, 'update.json'), JSON.stringify(update, null, 2)+'\n', { flag: 'wx' });
}

export function runGh(args, execute = execFileSync) {
  const env = { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' };
  delete env.GH_DEBUG;
  try { return execute('gh', args, { encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 16*1024*1024, env, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (cause) {
    const statusCode = /\(HTTP (\d{3})\)/.exec(String(cause.stderr))?.[1];
    const error = new Error(cause.code === 'ENOENT' ? '未找到 GitHub CLI，请安装 gh 并登录' :
      args[0] === 'auth' ? 'GitHub CLI 登录检查失败，请运行 gh auth login --hostname github.com' :
      `GitHub CLI 请求失败${statusCode ? '（HTTP '+statusCode+'）' : '，请检查网络、权限及 CLI 状态'}；未覆盖远端文件`);
    error.statusCode = Number(statusCode) || undefined;
    throw error;
  }
}
function missing(error) {
  return error.statusCode === 404;
}
export function preflightRemote(run, tag, sourceCommit) {
  assert(/^v\d+\.\d+\.\d+$/.test(tag), 'Tag 格式不正确');
  assert(typeof sourceCommit === 'string' && /^[a-f0-9]{40}$/.test(sourceCommit), '缺少正式包来源提交');
  run(['auth', 'status', '--active', '--hostname', 'github.com']);
  const repo = JSON.parse(run(['api', 'repos/'+REPO]));
  assert(repo.full_name === REPO && repo.private === false && repo.permissions?.push === true && !repo.archived, '目标仓库不是预期公开仓库，或没有 Release 写权限');
  try {
    run(['api', 'repos/'+REPO+'/git/ref/tags/'+tag]);
    throw new Error('已有同名 Tag，禁止覆盖：'+tag);
  } catch (error) { if (!missing(error)) throw error; }
  // The list includes unpublished drafts, even when no Git tag has been created.
  const pages = JSON.parse(run(['api', 'repos/'+REPO+'/releases?per_page=100', '--paginate', '--slurp']));
  assert(Array.isArray(pages) && pages.every(Array.isArray), '远端发行列表无效');
  assert(!pages.flat().some(release => release.tag_name === tag), '已有同名 Release，禁止覆盖：'+tag);
  const branch = encodeURIComponent(repo.default_branch);
  const mergeBase = run(['api', `repos/${REPO}/compare/${sourceCommit}...${branch}`, '--jq', '.merge_base_commit.sha']).trim();
  assert(mergeBase === sourceCommit, '正式包来源提交未合并到公开仓库的默认分支');
  const remotePackage = JSON.parse(run(['api', `repos/${REPO}/contents/package.json?ref=${sourceCommit}`]));
  assert(remotePackage.encoding === 'base64', '无法核对来源提交的项目版本');
  const sourcePackage = JSON.parse(Buffer.from(remotePackage.content, 'base64').toString('utf8'));
  assert(`v${sourcePackage.version}` === tag, '来源提交的项目版本与发行包不一致');
  return sourceCommit;
}
export function createDraft(run, meta) {
  const names = [EXE, ZIP, HASHES, 'update.json', ...(meta.signed ? ['app-update.signed.json'] : [])].map(name => path.join(meta.directory, name));
  return run(['release','create',meta.tag,...names,'--repo',REPO,'--title','CastoriceWish '+meta.tag,
    '--notes',`Windows x64 便携版。升级只替换 EXE，保留 CastoriceWish_Data。${meta.signed ? '提供 Ed25519 发行签名及绑定旧版的升级授权。' : '此版本尚未提供更新数字签名。'}`,
    '--target',meta.target,'--draft','--latest=false']);
}

export async function verifyDraft(run, meta) {
  const pages = JSON.parse(run(['api', 'repos/'+REPO+'/releases?per_page=100', '--paginate', '--slurp']));
  const releases = pages.flat().filter(release => release.tag_name === meta.tag);
  assert(releases.length === 1, '上传后同名 Draft 数量异常');
  const release = releases[0];
  const validate = item => assert(item.tag_name === meta.tag && item.name === 'CastoriceWish '+meta.tag
    && item.draft === true && item.prerelease === false && item.published_at === null
    && item.target_commitish === meta.target, '远端版本、目标或 Draft 状态不一致');
  validate(release);
  assert(Number.isSafeInteger(release.id) && release.id > 0, '远端 Release ID 无效');
  const assets = [...ASSETS, ...(meta.signed ? ['app-update.signed.json'] : [])];
  assert(release.assets?.length === assets.length && new Set(release.assets.map(a => a.name)).size === assets.length
    && release.assets.every(a => assets.includes(a.name) && a.state === 'uploaded'), '远端资产名称或状态不一致');
  const downloadDirectory = path.join(meta.directory, 'downloaded');
  await fs.mkdir(downloadDirectory);
  run(['release', 'download', meta.tag, '--repo', REPO, '--dir', downloadDirectory]);
  assert((await fs.readdir(downloadDirectory)).sort().join('|') === assets.sort().join('|'), '下载文件清单不一致');
  for (const asset of release.assets) {
    const actual = await fs.readFile(path.join(downloadDirectory, asset.name));
    assert(actual.length === asset.size && actual.equals(await fs.readFile(path.join(meta.directory, asset.name))), '下载资产哈希或大小不一致：'+asset.name);
    if (asset.digest) assert(asset.digest === 'sha256:'+hash(actual), 'GitHub 资产摘要不一致：'+asset.name);
  }
  const update = await json(path.join(downloadDirectory, 'update.json'));
  assert(JSON.stringify(update) === JSON.stringify(meta.update), '远端 update.json 不一致');
  for (const asset of update.assets) {
    const bytes = await fs.readFile(path.join(downloadDirectory, asset.name));
    assert(bytes.length === asset.size && hash(bytes) === asset.sha256, 'update.json 资源哈希不一致');
  }
  checkZipEntries(await JSZip.loadAsync(await fs.readFile(path.join(downloadDirectory, ZIP)), { checkCRC32: true }), [EXE, HASHES, ...TEXTS]);
  validate(JSON.parse(run(['api', 'repos/'+REPO+'/releases/'+release.id])));
  let latest;
  try { latest = JSON.parse(run(['api', 'repos/'+REPO+'/releases/latest'])); }
  catch (error) { if (!missing(error)) throw error; }
  assert(latest?.tag_name !== meta.tag, '不允许将本次 Draft 设为 Latest');
  assert(typeof release.html_url === 'string' && release.html_url.startsWith('https://github.com/'+REPO+'/releases/'), '远端 Release URL 无效');
  return { url: release.html_url, tag: meta.tag, draft: true, assets: meta.update.assets };
}

export async function runPublication({ args = process.argv.slice(2), run = runGh, projectRoot = root, inspectPe, tempRoot = os.tmpdir() } = {}) {
  assert(args.length <= 1 && (args.length === 0 || ['--check', '--publish', '--prepare-bridge'].includes(args[0])), '参数不正确');
  const bridge = args[0] === '--prepare-bridge';
  const meta = await inspectRelease({ projectRoot, inspectPe });
  console.log('本地发行文件预检通过：'+meta.tag+' → '+REPO);
  assert(!bridge || !meta.signed, '旧发行库过渡清单仅适用于当前未启用验签的发行包');
  const stagingRoot = bridge ? path.join(projectRoot, '.qa') : tempRoot;
  const stage = await fs.mkdtemp(path.join(stagingRoot, bridge ? 'release-bridge-' : 'castorice-public-release-'));
  let keep = false;
  try {
    const prepared = await makePublicAssets(meta, bridge ? path.join(stage, 'current') : stage);
    console.log('公开 ZIP 及 update.json 校验通过：'+JSON.stringify(prepared.update.assets));
    if (bridge) {
      const legacy = path.join(stage, 'legacy');
      await makeLegacyBridgeAssets(prepared, legacy);
      keep = true;
      console.log('过渡版附件已生成，未上传：'+stage);
      return { tag: meta.tag, current: prepared.directory, legacy };
    }
    if (!args.includes('--publish')) { console.log('仅验证，不上传。使用 npm run release:publish -- --publish 创建 Draft。'); return prepared.update; }
    prepared.target = preflightRemote(run, meta.tag, meta.sourceCommit);
    createDraft(run, prepared);
    const verified = await verifyDraft(run, prepared);
    console.log('Draft 已重新下载并核验：'+verified.url);
    return verified;
  } catch (error) {
    // Uploads are not atomic. Never delete or overwrite a possibly existing Draft.
    if (bridge) throw error;
    throw new Error(error.message+'；如已创建部分 Draft，请到目标仓库手工核对，脚本不会覆盖或自动删除。');
  } finally {
    if (!keep) await fs.rm(stage, { recursive: true, force: true });
    for (const [name, originalHash] of Object.entries(meta.originalHashes))
      assert(hash(await fs.readFile(path.join(meta.sourceDirectory, name))) === originalHash, '本地原始发行文件发生变化：'+name);
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runPublication().catch(e=>{console.error('发布中止：'+e.message);process.exitCode=1;});
}
