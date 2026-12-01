import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { publishRelease } from './release-publish.mjs';
import { selectReleaseVersion } from './release-version.mjs';
import { bundleBannerData } from './bundle-banner-data.mjs';
import { createResourceLicenses } from './release-licenses.mjs';
import { auditFrontend } from './audit-frontend-licenses.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const updateTest = process.argv.includes('--update-test');
// Diagnostic packages can be published separately without replacing the stable EXE.
let release = path.resolve(root, updateTest ? 'release-update-test' : process.env.CASTORICE_RELEASE_DIR || 'release');
const qa = path.join(root, '.qa');
const executableName = updateTest ? 'CastoriceWish-UpdateTest.exe' : 'CastoriceWish-Portable.exe';
const archiveName = executableName.replace('.exe', '.zip');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const readJson = async filename => { try { return JSON.parse((await fs.readFile(filename,'utf8')).replace(/^\uFEFF/,'')); } catch (error) { if(error.code === 'ENOENT') return null; throw error; } };
const psLiteral = value => `'${value.replaceAll("'","''")}'`;
const powershell = command => execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],{cwd:root,windowsHide:true,encoding:'utf8'});

if (process.platform !== 'win32') throw new Error('便携 EXE 必须在 Windows x64 MSVC 环境构建。');
// Fail before changing the release version if the reviewed archive is stale.
const licenses = await createResourceLicenses(root);
const pkg = await readJson(path.join(root,'package.json'));
const last = await readJson(path.join(release,'release-manifest.json'));
const attempted = await readJson(path.join(qa,'last-package-attempt.json'));
const historyFile=path.join(root,'docs','RELEASES.json');
const history=await readJson(historyFile) || {latestVersion:null,attempts:[]};
const forcedIndex = process.argv.indexOf('--force-version');
const forcedVersion = forcedIndex < 0 ? undefined : process.argv[forcedIndex + 1];
if (forcedIndex >= 0 && !forcedVersion) throw new Error('--force-version 必须指定完整版本号。');
const version = selectReleaseVersion(pkg.version,[last?.version,attempted?.version,history.latestVersion],forcedVersion);
if (updateTest) release = path.join(release, version);
pkg.version=version;
await fs.writeFile(path.join(root,'package.json'),JSON.stringify(pkg,null,2)+'\n');
const lock = await readJson(path.join(root,'package-lock.json'));
lock.version=version; lock.packages[''].version=version;
await fs.writeFile(path.join(root,'package-lock.json'),JSON.stringify(lock,null,2)+'\n');
const cargoFile=path.join(root,'src-tauri','Cargo.toml');
await fs.writeFile(cargoFile,(await fs.readFile(cargoFile,'utf8')).replace(/^version = "[^"]+"/m,`version = "${version}"`));
const updaterCargo = path.join(root,'updater/Cargo.toml');
await fs.writeFile(updaterCargo,(await fs.readFile(updaterCargo,'utf8')).replace(/^version = "[^"]+"/m,`version = "${version}"`));
const updaterLock = path.join(root,'updater/Cargo.lock');
await fs.writeFile(updaterLock,(await fs.readFile(updaterLock,'utf8')).replace(/(name = "castoricewish-updater"\r?\nversion = ")[^"]+"/,`$1${version}"`));
await fs.mkdir(qa,{recursive:true});
await fs.writeFile(path.join(qa,'last-package-attempt.json'),JSON.stringify({version,startedAt:new Date().toISOString()},null,2));
const attempt={version,startedAt:new Date().toISOString(),status:'开始构建',outputDirectory:path.relative(root,release).replaceAll('\\','/'),...(updateTest ? {purpose:'P3 异机人工验收测试专用'} : {})};
if (forcedVersion) attempt.forcedVersion = true;
history.latestVersion=[history.latestVersion,version].filter(Boolean).sort((a,b)=>a.localeCompare(b,'en',{numeric:true})).at(-1);
history.attempts.push(attempt);
await fs.writeFile(historyFile,JSON.stringify(history,null,2)+'\n');
console.log(`正在构建 CastoriceWish v${version}，固定交付名 ${executableName}`);
const bannerSnapshot = await bundleBannerData();
const target = updateTest ? path.join(qa,'update-test','target') : path.join(root,'src-tauri','target');
const command = updateTest ? 'npx tauri build --no-bundle --config src-tauri/tauri.update-test.conf.json --features update-test' : 'npx tauri build --no-bundle';
execFileSync('cmd.exe',['/d','/s','/c',command],{cwd:root,stdio:'inherit',windowsHide:true,env: updateTest ? {...process.env,CARGO_TARGET_DIR:target} : process.env});
if (!updateTest) await auditFrontend({ verifyExisting: true });

const built=path.join(target,'release','CastoriceWish.exe');
const bytes=await fs.readFile(built);
const info=JSON.parse(powershell(`$v=(Get-Item -LiteralPath ${psLiteral(built)}).VersionInfo; @{productVersion=$v.ProductVersion; fileVersion=$v.FileVersion; productName=$v.ProductName} | ConvertTo-Json -Compress`));
if(info.productVersion!==version || ![version,version+'.0'].includes(info.fileVersion)) throw new Error('EXE 内部版本与项目版本不一致，停止交付。');
const stage=path.join(qa,'packaging',crypto.randomUUID());
await fs.mkdir(stage,{recursive:true});
await fs.writeFile(path.join(stage,executableName),bytes);
let commit;
try { commit=execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8',windowsHide:true}).trim(); } catch { commit=null; }
const sourceFiles=[];
async function inventory(relative) {
  const filename=path.join(root,relative);
  const stat=await fs.stat(filename);
  if(stat.isDirectory()) { for(const child of (await fs.readdir(filename)).sort()) if(!['target','gen'].includes(child)) await inventory(path.join(relative,child)); }
  else { const content=await fs.readFile(filename); sourceFiles.push({path:relative.replaceAll('\\','/'),sha256:hash(content)}); }
}
for(const source of ['src','public','scripts','src-tauri','updater','package.json','package-lock.json','appearance.defaults.json','appearance.presets.json','app.config.json','index.html','tsconfig.json','vite.config.ts']) await inventory(source);
const manifest={version,productName:'CastoriceWish',architecture:'x86_64-pc-windows-msvc',builtAt:new Date().toISOString(),sourceCommit:commit,sourceTreeSha256:hash(JSON.stringify(sourceFiles)),sourceFiles,bannerSnapshot,webView2:'使用系统 Evergreen Runtime，不计入应用体积',executable:{name:executableName,bytes:bytes.length,sha256:hash(bytes),...info}};
if (updateTest) Object.assign(manifest,{purpose:'P3 异机人工验收测试专用',buildMode:'update-test',cargoFeatures:['update-test'],dataDirectory:'CastoriceWish_UpdateTest_Data',downloadsDisabled:true});
const helperBytes=await fs.readFile(path.join(root,'.qa/embedded-updater-target/x86_64-pc-windows-msvc/release/CastoriceWish-Updater.exe'));
if (!bytes.includes(helperBytes)) throw new Error('主程序内嵌助手与正式助手产物不一致，停止打包。');
manifest.updater={embedded:true,bytes:helperBytes.length,sha256:hash(helperBytes),version};
await fs.writeFile(path.join(stage,'release-manifest.json'),JSON.stringify(manifest,null,2)+'\n');
const instructions = [
  `CastoriceWish v${version} · Windows x64 便携版`,
  `运行方式：解压后双击 ${executableName}；请放在有写入权限的目录。`,
  '环境要求：Windows 10/11 x64，需安装 Microsoft Edge WebView2 Runtime。',
  '用户数据：默认保存在程序同级的 CastoriceWish_Data 文件夹，升级或移动程序时请一并保留。',
  '主要功能：原神与崩坏：星穹铁道抽卡记录读取、UIGF 4.2 导入导出、多账号统计、保底与 UP 校准、卡池查询。',
  '其他功能：主题与 Pixiv 画廊、GitHub 私有备份、应用更新、星铁本地 120 FPS 配置。',
  '卡池数据：默认使用 PolyxiaBannerData 的公开 v1 数据；联网更新失败时使用有效的本地或内置备用数据。',
  '图片：角色、武器和光锥图片主要按需从官方目录与 Enka 获取并缓存；画廊作品版权属于原作者。',
  '升级提示：不要同时运行新旧版本，也不要删除 CastoriceWish_Data；重要档案建议提前导出备份。',
  '安全提示：请勿分享抽卡查询授权链接、GitHub Token 或包含私人档案的文件。',
  '本软件为非官方玩家工具，与米哈游／HoYoverse 无关联。',
  '下载与版本信息：https://github.com/sirarikako/CastoriceWish.Releases',
  '许可信息：参见随包 资源许可.txt；发行文件校验值见 SHA256SUMS.txt。'
].join('\r\n')+'\r\n';
const testInstructions = [
  `CastoriceWish v${version} · 更新流程隔离测试版`,
  `测试方法：将 ${executableName} 放在单独的可写目录运行，不要覆盖正式版。`,
  '系统要求：Windows 11 x64 与 WebView2 Runtime。',
  '测试版使用独立的 CastoriceWish_UpdateTest_Data，不读取正式 CastoriceWish_Data；请勿复制真实档案。',
  '设置页的更新测试入口可以模拟发现新版本、检查中、取消、暂不更新和网络失败等状态。',
  '模拟检查、下载与失败场景不代表真实发行版本；测试模式禁用正式下载和安装替换。',
  '如需核对真实版本信息，可使用“恢复真实检查”；这不会解除测试包的安装限制。',
  '本版本仅用于开发验收，不能作为正式发行版分发。',
  '软件与第三方素材版权见随包的 资源许可.txt。'
].join('\r\n')+'\r\n';
const updateInstructions='\r\n程序安装更新不保留缓存：每次重新下载更新包，版本检查结果只在本次运行中使用。下载包、助手和替换事务集中在一次性工作目录；成功、取消、选择稍后、下载或保存失败及回滚完成后，删除助手、旧程序备份、任务记录、锁和空目录，保留 CastoriceWish_Data。再次更新需要重新联网下载；异常断电或持续占用时先完成恢复再清理。\r\n';
const galleryInstructions='\r\n画廊大图：点击画作打开预览，放大后按住图片即可拖动查看超出窗口的部分；松开停止拖动，点击“适应窗口”恢复完整显示。也可继续使用滚动条、滚轮和 Ctrl+滚轮缩放，按 Esc 关闭。\r\n';
await fs.writeFile(path.join(stage,'使用说明.txt'),updateTest ? testInstructions : instructions+galleryInstructions+updateInstructions+'\r\n诊断日志：数据目录中的 diagnostic.jsonl 记录脱敏的故障阶段与耗时。反馈问题时请先检查并移除任何个人信息；异常关闭可能丢失最近未保存的修改。\r\n','utf8');
await fs.writeFile(path.join(stage,'资源许可.txt'),licenses,'utf8');
await fs.writeFile(path.join(stage,'SHA256SUMS.txt'),`${hash(bytes)}  ${executableName}\r\n`);
const archive=path.join(stage,archiveName);
const archiveInputs=[executableName,'使用说明.txt','资源许可.txt','release-manifest.json','SHA256SUMS.txt'].map(name=>psLiteral(path.join(stage,name))).join(',');
powershell(`Compress-Archive -LiteralPath ${archiveInputs} -DestinationPath ${psLiteral(archive)} -CompressionLevel Optimal`);
const zipBytes=await fs.readFile(archive);
manifest.archive={name:archiveName,bytes:zipBytes.length,sha256:hash(zipBytes)};
await fs.writeFile(path.join(stage,'release-manifest.json'),JSON.stringify(manifest,null,2)+'\n');
await fs.appendFile(path.join(stage,'SHA256SUMS.txt'),`${hash(zipBytes)}  ${archiveName}\r\n`);
await publishRelease(stage,release,[executableName,archiveName,'使用说明.txt','资源许可.txt','release-manifest.json','SHA256SUMS.txt']);
Object.assign(attempt,{status:'校验并发布完成',finishedAt:new Date().toISOString(),executableSha256:hash(bytes),archiveSha256:hash(zipBytes),executableBytes:bytes.length,archiveBytes:zipBytes.length});
await fs.writeFile(historyFile,JSON.stringify(history,null,2)+'\n');
console.log(`交付完成：${path.join(release,executableName)} (${(bytes.length/1024/1024).toFixed(2)} MiB)`);
console.log(`ZIP ${(zipBytes.length/1024/1024).toFixed(2)} MiB，内部版本 ${version}，SHA-256 ${hash(bytes)}`);
