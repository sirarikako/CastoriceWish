/** Manual-window acceptance fixture: real application EXEs; no release or real user data. */
import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn,execFileSync} from 'node:child_process';
import {createPrivateKey,createHash} from 'node:crypto';
import {signAuthorization} from '../scripts/sign-app-update.mjs';
import {emptyState} from '../src/core/index.ts';
const root=path.resolve(import.meta.dirname,'..'), locked=process.argv.includes('--locked');
const dir=path.join(root,'.qa','p4-real-'+(locked?'locked-':'waiting-')+Date.now());
const data=path.join(dir,'CastoriceWish_Data'),exe=path.join(dir,'CastoriceWish-Portable.exe'),staged=path.join(dir,'download.exe');
await fs.mkdir(data,{recursive:true});
const state=emptyState();state.settings.appName='P4 '+(locked?'替换失败':'退出等待')+' 合成档案';state.settings.appearanceIntroSeen=true;state.settings.bannerManifestUrl='http://127.0.0.1:1/manifest.json';
await fs.writeFile(path.join(data,'state.json'),JSON.stringify(state));await fs.writeFile(path.join(data,'sentinel.bin'),'P4 real helper sentinel\0');
const old=await fs.readFile(path.join(root,'.qa/p4-binaries/old-0.3.3.exe')),next=await fs.readFile(path.join(root,'.qa/p4-binaries/new-0.3.4.exe'));
await fs.writeFile(exe,old);await fs.writeFile(staged,next);
let pid=4294967294,creationTime='1',lockPid;
if(locked){
  const lockExe=path.join(root,'.qa/p4-file-lock.exe');
  execFileSync('rustc',[path.join(root,'tests/fixtures/p4-file-lock.rs'),'-o',lockExe],{windowsHide:true});
  const child=spawn(lockExe,[exe],{stdio:['ignore','pipe','ignore'],windowsHide:true});lockPid=child.pid;
  await new Promise(r=>child.stdout.once('data',r));child.stdout.destroy();child.unref();
}else{
  const child=spawn(exe,[],{cwd:dir,stdio:'ignore',windowsHide:true,env:{...process.env,CASTORICE_QA_DATA:data,CW_P4_TEST_SERVER:'http://127.0.0.1:1'}});pid=child.pid;child.unref();
  creationTime=execFileSync('powershell.exe',['-NoProfile','-Command',`(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc().ToString()`],{encoding:'utf8',windowsHide:true}).trim();
}
const key=createPrivateKey({key:Buffer.from('302e020100300506032b6570042204209d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60','hex'),format:'der',type:'pkcs8'});
const authorization=signAuthorization(old,'0.3.3',next,'0.3.4','p4-isolated-test-v1',key,'isolated-test');
const job={protocolVersion:1,currentVersion:'0.3.3',targetVersion:'0.3.4',originalExe:exe,stagedExe:staged,sha256:authorization.payload.targetSha256,process:{pid,creationTime},restart:false,authorization};
const jobPath=path.join(dir,'job.json');await fs.writeFile(jobPath,JSON.stringify(job));
const helper=spawn(path.join(root,'updater/target/debug/CastoriceWish-Updater.exe'),['--job',jobPath],{stdio:'ignore',windowsHide:true,env:{...process.env,CW_UPDATER_TEST_TRACE:path.join(dir,'helper-trace.json')}});helper.unref();
const summary={dir,mode:locked?'locked':'waiting',oldSha256:createHash('sha256').update(old).digest('hex'),newSha256:createHash('sha256').update(next).digest('hex'),pid,lockPid,helperPid:helper.pid};
await fs.writeFile(path.join(dir,'case.json'),JSON.stringify(summary,null,2));console.log(JSON.stringify(summary,null,2));
// Keep the acceptance runner alive so the executor job does not tear down its GUI children.
const keepAlive=setInterval(()=>{},1000);
await new Promise(resolve=>helper.once('exit',resolve));
clearInterval(keepAlive);
