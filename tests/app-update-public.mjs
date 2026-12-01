/** Unmodified production EXEs, anonymous real GitHub Latest/assets, isolated synthetic archive. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {createHash} from 'node:crypto';
import {emptyState} from '../src/core/index.ts';
import {parseRelease, RELEASE_REPOSITORY} from '../src/appUpdates.ts';
const root=path.resolve(import.meta.dirname,'..'),args=process.argv.slice(2);
const arg=n=>{const i=args.indexOf(n);if(i<0||!args[i+1])throw Error('missing '+n);return path.resolve(args[i+1]);};
const oldDir=arg('--old'),newDir=arg('--new');
const bridge=args.includes('--bridge');
const repository=bridge?'sirarikako/CastoriceWish.Releases':'sirarikako/CastoriceWish';
const releaseUrl=tag=>'https://github.com/'+repository+'/releases/tag/'+tag;
const nameIndex=args.indexOf('--name'),exeName=nameIndex<0?'CastoriceWish-Portable.exe':args[nameIndex+1];
assert.ok(exeName&&path.basename(exeName)===exeName&&exeName.toLowerCase().endsWith('.exe'),'invalid executable name');
const oldManifest=JSON.parse(await fs.readFile(path.join(oldDir,'release-manifest.json'),'utf8'));
const newManifest=JSON.parse(await fs.readFile(path.join(newDir,'release-manifest.json'),'utf8'));
const old=await fs.readFile(path.join(oldDir,'CastoriceWish-Portable.exe')),next=await fs.readFile(path.join(newDir,'CastoriceWish-Portable.exe'));
const sha=b=>createHash('sha256').update(b).digest('hex');
assert.equal(sha(old),oldManifest.executable.sha256);assert.equal(sha(next),newManifest.executable.sha256);
const dir=path.join(root,'.qa','public-update-'+Date.now()),portable=path.join(dir,'portable'),temp=path.join(dir,'temp'),data=path.join(portable,'CastoriceWish_Data'),exe=path.join(portable,exeName);
await fs.mkdir(data,{recursive:true});
await fs.mkdir(temp);
const state=emptyState(),legacy=JSON.parse(await fs.readFile(path.join(root,'tests/fixtures/storage-v1.json'),'utf8'));
state.settings.appName='正式公开升级验收';state.settings.appearanceIntroSeen=true;state.settings.bannerManifestUrl='http://127.0.0.1:1/manifest.json';
state.accounts=legacy.accounts.map(a=>({...a,records:a.records.map(r=>{const {autoUp,...row}=r;return {...row,...(r.rank===5?{isUp:r.game==='starrail'}:{})};})}));
state.bannerLibrary=legacy.bannerLibrary;state.calibrationBackup=legacy.calibrationBackup;
await fs.writeFile(exe,old);await fs.writeFile(path.join(data,'state.json'),JSON.stringify(state));
await fs.writeFile(path.join(data,'sentinel.bin'),'real GitHub update synthetic sentinel\0');
const server=createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;await new Promise(r=>server.close(r));
const result={dir,port,exeName,beforeFiles:(await fs.readdir(portable)).sort(),oldVersion:oldManifest.version,newVersion:newManifest.version,oldSha256:sha(old),newSha256:sha(next),checks:[],passed:false};
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function wait(fn,label,ms=60000){const end=Date.now()+ms;let error;do{try{const value=await fn();if(value)return value;}catch(e){error=e;}await delay(150);}while(Date.now()<end);throw Error(label+': '+(error||'timeout'));}
let socket,sequence=0,pid,child;const callbacks=new Map();
async function attach(){const pages=await fetch(`http://127.0.0.1:${port}/json/list`).then(r=>r.json());const page=pages.find(p=>p.type==='page'&&p.url.includes('tauri.localhost'));if(!page)return false;
 socket=new WebSocket(page.webSocketDebuggerUrl);await new Promise((r,j)=>{socket.addEventListener('open',r,{once:true});socket.addEventListener('error',j,{once:true});});
 socket.addEventListener('message',e=>{const m=JSON.parse(e.data),c=callbacks.get(m.id);if(c){clearTimeout(c.timer);callbacks.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result);}});return true;}
function cdp(method,params={}){return new Promise((resolve,reject)=>{const id=++sequence,timer=setTimeout(()=>reject(Error(method+' timeout')),15000);callbacks.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method,params}));});}
async function evaluate(expression){const r=await cdp('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result.value;}
async function shot(name){const r=await cdp('Page.captureScreenshot',{format:'png'});await fs.writeFile(path.join(dir,name+'.png'),Buffer.from(r.data,'base64'));}
async function latestRelease(){
 const sources=[['api',`https://api.github.com/repos/${repository}/releases/latest`],['pages',`https://sirarikako.github.io/${repository.split('/')[1]}/update.json`]];
 const attempts=[];
 for(const [source,url] of sources){try{
  const response=await fetch(url,{headers:{'User-Agent':'CastoriceWish-public-acceptance'},signal:AbortSignal.timeout(20000)});
  attempts.push({source,status:response.status});assert.equal(response.status,200);
  const raw=await response.json();
  if(source==='api'){
   assert.equal(raw.html_url,releaseUrl(raw.tag_name));
   const release=parseRelease({...raw,html_url:RELEASE_REPOSITORY+'/releases/tag/'+raw.tag_name});
   assert.ok(release);assert.equal(release.version,newManifest.version);
   return {source,url:raw.html_url,tag:release.tag,publishedAt:release.publishedAt,attempts};
  }
  assert.equal(raw.schemaVersion,1);assert.equal(raw.product,'CastoriceWish');assert.equal(raw.repository,repository);assert.equal(raw.platform,'windows-x64-portable');
  assert.equal(raw.version,newManifest.version);assert.equal(raw.tag,'v'+newManifest.version);
  return {source,url:releaseUrl(raw.tag),tag:raw.tag,publishedAt:null,attempts};
 }catch(error){const attempt=attempts.at(-1);if(attempt?.source===source)attempt.error=String(error.message);else attempts.push({source,error:String(error.message)});}}
 throw Error('all public release sources failed: '+JSON.stringify(attempts));
}
try{
 result.release=await latestRelease();
 child=spawn(exe,[],{cwd:portable,stdio:'ignore',windowsHide:true,env:{...process.env,TEMP:temp,TMP:temp,WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port}`}});
 await wait(attach,'natural old WebView');await wait(()=>evaluate('Boolean(window.desktop&&document.querySelector(".home-content"))'),'old home');
 pid=Number(await fs.readFile(path.join(data,'.instance.pid'),'utf8'));result.oldPid=pid;
 assert.ok((await evaluate('document.querySelector(".sidebar-bottom .version").textContent')).endsWith('v'+oldManifest.version));
 await wait(()=>evaluate('Boolean(document.querySelector(".app-update-hint"))'),'actual automatic Latest check');
 result.persistentUpdateMetadata=await evaluate('localStorage.getItem("castoricewish-app-update-v1")');
 assert.equal(result.persistentUpdateMetadata,null);
 result.checks.push({name:'unmodified old EXE automatically detects actual public Latest',passed:true});
 await evaluate('document.querySelector(".app-update-hint").click()');await shot('before-update');
 assert.ok((await evaluate('document.querySelector(".app-update-dialog").innerText')).includes('v'+newManifest.version));
 const before=JSON.parse(await fs.readFile(path.join(data,'state.json'),'utf8'));result.dataBefore={accounts:before.accounts,manual:before.bannerLibrary?.manual,calibrationBackup:before.calibrationBackup};
 await evaluate('document.querySelector(".app-update-dialog .primary-button").click()');
 await wait(async()=>sha(await fs.readFile(exe))===sha(next),'official downloaded EXE replacement',180000);
 socket?.close();
 await wait(async()=>{try{process.kill(pid,0);return false;}catch{return true;}},'old process exited');
 await wait(attach,'natural new WebView');await wait(()=>evaluate('Boolean(document.querySelector(".home-content"))'),'new home');
 assert.ok((await evaluate('document.querySelector(".sidebar-bottom .version").textContent')).endsWith('v'+newManifest.version));
 result.newPid=Number(await fs.readFile(path.join(data,'.instance.pid'),'utf8'));assert.notEqual(result.newPid,pid);pid=result.newPid;
 const after=JSON.parse(await fs.readFile(path.join(data,'state.json'),'utf8'));
 assert.deepEqual(after.accounts,before.accounts);assert.deepEqual(after.bannerLibrary?.manual,before.bannerLibrary?.manual);assert.deepEqual(after.calibrationBackup,before.calibrationBackup);
 assert.equal(await fs.readFile(path.join(data,'sentinel.bin'),'utf8'),'real GitHub update synthetic sentinel\0');
 result.checks.push({name:'real public metadata and EXE downloaded, helper replaced old EXE and restarted target version',passed:true});
 result.checks.push({name:'string IDs, manual UP/revisions, undo snapshot and sentinel preserved',passed:true});
 if(bridge){
  const release=parseRelease(await evaluate('window.desktop.fetchAppRelease()'));
  assert.equal(release?.version,newManifest.version);
  result.checks.push({name:'transition EXE checks update metadata in the source repository',passed:true});
 }
 await shot('after-update');
 const exists=file=>fs.access(file).then(()=>true,()=>false);
 await wait(async()=>JSON.stringify((await fs.readdir(portable)).sort())===JSON.stringify(result.beforeFiles),'all one-shot update files and directories removed');
 assert.equal(await exists(path.join(portable,'.update-cache')),false);
 assert.equal(sha(await fs.readFile(exe)),sha(next));
 result.cleanup={transactionRemoved:true,downloadedExeRemoved:true,helperRemoved:true,emptyDirectoriesRemoved:true,remainingFiles:await fs.readdir(portable)};
 result.checks.push({name:'download, helper, journal, backups, lock and session directory all removed',passed:true});
 await evaluate('window.desktop.close()');socket?.close();await wait(async()=>{try{process.kill(pid,0);return false;}catch{return true;}},'normal new close');
 await wait(async()=>(await fs.readdir(temp)).length===0,'TEMP empty after normal close');
 result.checks.push({name:'updated production EXE closes normally and TEMP is empty',passed:true});result.passed=true;
}catch(error){result.error=String(error.stack||error);process.exitCode=1;console.error(result.error);try{await evaluate('window.desktop.close()');}catch{}}
finally{socket?.close();await fs.writeFile(path.join(dir,'result.json'),JSON.stringify(result,null,2)+'\n');console.log(path.join(dir,'result.json'));}
