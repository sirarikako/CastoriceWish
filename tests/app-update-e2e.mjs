/** Real Debug Windows applications, loopback signed release service, no mocked IPC/installer. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createServer} from 'node:http';
import {createServer as netServer} from 'node:net';
import {spawn} from 'node:child_process';
import {createPrivateKey,createHash} from 'node:crypto';
import {signAppUpdate,signAuthorization,readReleaseTrust} from '../scripts/sign-app-update.mjs';
import {emptyState} from '../src/core/index.ts';
import {applyPublicUpdate} from '../src/core/bannerPublic.ts';
import {EMPTY_LIBRARY} from '../src/core/bannerLibrary.ts';
const root=path.resolve(import.meta.dirname,'..'), base=path.join(root,'.qa','p4-e2e-'+Date.now());
const signatureEnabled=(await readReleaseTrust(root)).enabled;
const only=process.argv.includes('--only')?new Set(process.argv[process.argv.indexOf('--only')+1].split(',')):null;
const enabled=name=>!only||only.has(name);
await fs.mkdir(base,{recursive:true});
const old=await fs.readFile(path.join(root,'.qa/p4-binaries/old-0.3.3.exe')), next=await fs.readFile(path.join(root,'.qa/p4-binaries/new-0.3.4.exe'));
// RFC8032 public fixture seed, used only by debug-only integration-test builds.
const key=createPrivateKey({key:Buffer.from('302e020100300506032b6570042204209d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60','hex'),format:'der',type:'pkcs8'});
const envelope={...signAppUpdate(next,'0.3.4','p4-isolated-test-v1',key),authorizations:[signAuthorization(old,'0.3.3',next,'0.3.4','p4-isolated-test-v1',key,'isolated-test')]};
const sha=b=>createHash('sha256').update(b).digest('hex');
const unsigned={schemaVersion:1,product:'CastoriceWish',version:'0.3.4',tag:'v0.3.4',repository:'sirarikako/CastoriceWish.Releases',platform:'windows-x64-portable',signed:false,
  assets:[{name:'CastoriceWish-Portable.exe',size:next.length,sha256:sha(next)},{name:'CastoriceWish-Portable.zip',size:1024,sha256:'1'.repeat(64)}]};
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function wait(fn,label,ms=30000){const end=Date.now()+ms;let error;do{try{const v=await fn();if(v)return v;}catch(e){error=e;}await delay(100);}while(Date.now()<end);throw Error(label+': '+(error||'timeout'));}
async function port(){const s=netServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p;}
let mode='normal',requests=[],current,cdpPort;
const server=createServer(async(req,res)=>{
  requests.push(req.url);
  if(mode==='offline'){req.socket.destroy();return;}
  if(req.url==='/latest'){
    if(mode==='403'||mode==='404'){res.writeHead(Number(mode));res.end('{}');return;}
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify({tag_name:'v0.3.4',html_url:'https://github.com/sirarikako/CastoriceWish.Releases/releases/tag/v0.3.4',draft:false,prerelease:false,body:'P4-3 隔离签名联调',published_at:'2026-10-24T00:00:00Z'}));return;
  }
  if(req.url.endsWith('app-update.signed.json')){
    const e=structuredClone(envelope);if(mode==='signature')e.signature=Buffer.alloc(64).toString('base64');
    res.end(JSON.stringify(e));return;
  }
  if(req.url.endsWith('update.json')){
    const m=structuredClone(unsigned);if(mode==='manifest')m.repository='evil/repo';
    res.end(JSON.stringify(m));return;
  }
  if(req.url.endsWith('.exe')){
    res.setHeader('Content-Length',next.length);
    for(let i=0;i<next.length&&!res.destroyed;i+=256*1024){
      const chunk=Buffer.from(next.subarray(i,i+256*1024));if(mode==='hash'&&i===0)chunk[3]^=1;
      res.write(chunk);if(mode==='interrupt'&&i>1024*1024){res.destroy();return;}await delay(25);
    }res.end();return;
  }
  res.writeHead(404);res.end();
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const endpoint='http://127.0.0.1:'+server.address().port;
let socket,sequence=0,callbacks=new Map();
async function attach(){
  const pages=await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then(r=>r.json());
  const page=pages.find(p=>p.type==='page'&&p.url.includes('tauri.localhost'));if(!page)return false;
  socket=new WebSocket(page.webSocketDebuggerUrl);await new Promise((r,j)=>{socket.addEventListener('open',r,{once:true});socket.addEventListener('error',j,{once:true});});
  socket.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id&&callbacks.has(m.id)){const {resolve,reject,t}=callbacks.get(m.id);clearTimeout(t);callbacks.delete(m.id);m.error?reject(Error(JSON.stringify(m.error))):resolve(m.result);}});
  await cdp('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
  return true;
}
function cdp(method,params={}){return new Promise((resolve,reject)=>{const id=++sequence;const t=setTimeout(()=>{callbacks.delete(id);reject(Error('CDP timeout '+method));},10000);callbacks.set(id,{resolve,reject,t});socket.send(JSON.stringify({id,method,params}));});}
async function evaluate(expression){const r=await cdp('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result?.value;}
const click=selector=>evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
const exists=selector=>evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
async function screenshot(name){const r=await cdp('Page.captureScreenshot',{format:'png'});await fs.writeFile(path.join(current.dir,name+'.png'),Buffer.from(r.data,'base64'));}
const snapshot=JSON.parse(await fs.readFile(path.join(root,'src/core/builtin-v1.json'),'utf8'));
const state=emptyState();state.settings.appearanceIntroSeen=true;state.settings.appName='P4-3 合成档案';state.settings.bannerManifestUrl='http://127.0.0.1:1/manifest.json';
const legacy=JSON.parse(await fs.readFile(path.join(root,'tests/fixtures/storage-v1.json'),'utf8'));
state.accounts=legacy.accounts.map(a=>({...a,records:a.records.map(r=>{const {autoUp,...record}=r;return {...record,...(r.rank===5?{isUp:r.game==='starrail'}:{})};})}));
state.bannerLibrary={...EMPTY_LIBRARY,manual:legacy.bannerLibrary.manual};state.calibrationBackup=legacy.calibrationBackup;
for(const game of ['genshin','starrail'])state.bannerLibrary=applyPublicUpdate(state.bannerLibrary??EMPTY_LIBRARY,{game,sha256:snapshot.manifest.games[game].sha256,data:JSON.parse(snapshot.files[game])},snapshot.manifest,snapshot.manifestUrl,snapshot.fetchedAt);
const result={startedAt:new Date().toISOString(),base,signatureVerificationEnabled:signatureEnabled,oldSha256:sha(old),newSha256:sha(next),checks:[],passed:false};
async function launch(name){
  const dir=path.join(base,name),data=path.join(dir,'CastoriceWish_Data'),exe=path.join(dir,'CastoriceWish-Portable.exe');await fs.mkdir(data,{recursive:true});await fs.writeFile(exe,old);await fs.writeFile(path.join(data,'state.json'),JSON.stringify(state));await fs.writeFile(path.join(data,'sentinel.bin'),'P4 synthetic sentinel\0');
  cdpPort=await port();current={dir,data,exe,trace:path.join(dir,'helper-trace.json')};
  spawn(exe,[],{cwd:dir,stdio:'ignore',windowsHide:true,env:{...process.env,CASTORICE_QA_DATA:data,CW_P4_TEST_SERVER:endpoint,CW_UPDATER_TEST_TRACE:current.trace,WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${cdpPort}`}});
  await wait(attach,'natural WebView page');await wait(()=>exists('.home-content'),'home');
  current.pid=Number(await fs.readFile(path.join(data,'.instance.pid'),'utf8'));return current;
}
async function close(){try{await evaluate('window.desktop.close()');}catch{}socket?.close();await wait(async()=>{try{process.kill(current.pid,0);return false;}catch{return true;}},'normal close');}
async function openDownload(){await wait(()=>exists('.app-update-hint'),'update hint');await click('.app-update-hint');await wait(()=>exists('.app-update-dialog[open]'),'dialog');await click('.app-update-dialog .primary-button');await wait(()=>exists('.app-update-progress'),'native download');}
async function verifyInstalled(){
  socket?.close();await wait(async()=>sha(await fs.readFile(current.exe))===sha(next),'EXE replacement',60000);
  const journal=path.join(current.dir,'.CastoriceWish-Portable.exe.update','journal.json');
  await wait(async()=>JSON.parse(await fs.readFile(journal,'utf8')).phase==='complete','complete journal',60000);
  await wait(attach,'new natural WebView');await wait(()=>exists('.home-content'),'new UI');
  assert.match(await evaluate('document.querySelector(".sidebar-bottom .version").textContent'),/v0\.3\.4/);
  const pid=Number(await fs.readFile(path.join(current.data,'.instance.pid'),'utf8'));assert.notEqual(pid,current.pid);current.pid=pid;
  assert.equal(await fs.readFile(path.join(current.data,'sentinel.bin'),'utf8'),'P4 synthetic sentinel\0');
  const saved=JSON.parse(await fs.readFile(path.join(current.data,'state.json'),'utf8'));assert.equal(saved.settings.appName,state.settings.appName);assert.deepEqual(saved.accounts,state.accounts);
  assert.equal(sha(await fs.readFile(path.join(current.dir,'.CastoriceWish-Portable.exe.update/old.exe'))),sha(old));
  const trace=JSON.parse(await fs.readFile(current.trace,'utf8'));assert.ok(trace.shownSeconds>=3);assert.ok(trace.frames.some(f=>f[1]<-5)&&trace.frames.some(f=>f[1]>5));
  await screenshot('new-version');return {pid,shownSeconds:trace.shownSeconds,frames:trace.frames.length,sentinelUnchanged:true};
}
async function check(name,fn){console.log(name);const before=requests.length;const detail=await fn();result.checks.push({name,passed:true,requests:requests.slice(before),detail});await fs.writeFile(path.join(base,'result.json'),JSON.stringify(result,null,2));}
try{
  for(const flow of ['foreground','background','defer'].filter(enabled))await check(flow,async()=>{
    mode='normal';await launch(flow);await openDownload();
    if(flow!=='foreground'){
      await click(flow==='background'?'.app-update-dialog .modal-close':'.app-update-dialog .primary-button');
      await wait(()=>evaluate('getComputedStyle(document.querySelector(".app-update-hint svg")).animationName!=="none"'),'spinning hint');
      await wait(()=>exists('.app-update-dialog[open] .app-update-install-question'),'background ready',60000);
      if(flow==='defer'){
        await click('.app-update-dialog .secondary-button');assert.equal(await exists('.app-update-dialog[open]'),false);await screenshot('deferred');
        await close();mode='offline';
        // Restart the same old application with its verified persistent cache.
        spawn(current.exe,[],{cwd:current.dir,stdio:'ignore',windowsHide:true,env:{...process.env,CASTORICE_QA_DATA:current.data,CW_P4_TEST_SERVER:endpoint,CW_UPDATER_TEST_TRACE:current.trace,WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${cdpPort}`}});
        await wait(attach,'deferred restart');await wait(()=>exists('.home-content'),'deferred home');current.pid=Number(await fs.readFile(path.join(current.data,'.instance.pid'),'utf8'));
        await wait(()=>exists('.app-update-hint'),'cached hint');await click('.app-update-hint');
      }
      await click('.app-update-dialog .primary-button');
    }
    const detail=await verifyInstalled();await close();return detail;
  });
  for(const failure of ['cancel','interrupt','hash',signatureEnabled?'signature':'manifest'].filter(enabled))await check(failure,async()=>{
    mode=failure==='cancel'?'normal':failure;await launch(failure);await wait(()=>exists('.app-update-hint'),'hint');await click('.app-update-hint');await click('.app-update-dialog .primary-button');
    if(failure==='cancel'){await wait(()=>evaluate('document.querySelector(".app-update-progress progress")?.value>0'),'received download bytes');await click('.app-update-dialog .secondary-button');await wait(()=>evaluate('!document.querySelector(".app-update-progress")'),'cancelled');}
    else await wait(()=>exists('.app-update-error'),'error',60000);
    await screenshot('failure');assert.equal(sha(await fs.readFile(current.exe)),sha(old));assert.equal(await fs.readFile(path.join(current.data,'sentinel.bin'),'utf8'),'P4 synthetic sentinel\0');
    const text=await evaluate('document.body.innerText');await close();return {text,oldPreserved:true};
  });
  if(enabled('save-failure'))await check('save-failure',async()=>{
    mode='normal';await launch('save-failure');await openDownload();await click('.app-update-dialog .modal-close');
    await wait(()=>exists('.app-update-install-question'),'ready before save failure',60000);
    await evaluate('window.__removeFailure=window.desktop.onBeforeClose(async()=>{throw Error("P4 synthetic save failure")})');
    await click('.app-update-dialog .primary-button');await wait(()=>exists('.app-update-error'),'save rejected');
    assert.equal(sha(await fs.readFile(current.exe)),sha(old));
    assert.equal(await fs.access(path.join(current.dir,'.CastoriceWish-Portable.exe.update')).then(()=>true,()=>false),false);
    await screenshot('save-failure');await evaluate('window.__removeFailure()');await close();return {oldRunning:true,noHelperTransaction:true};
  });
  for(const failure of ['403','404','offline'].filter(f=>enabled('api-'+f)))await check('api-'+failure,async()=>{
    mode=failure;await launch('api-'+failure);await click('.settings-nav:last-of-type');await wait(()=>exists('.app-update-settings'),'settings');await delay(1500);await click('.app-update-settings .setting-row button');await delay(1500);
    assert.equal(await exists('.app-update-settings .app-update-github'),true);await screenshot('api');const text=await evaluate('document.querySelector(".app-update-settings").innerText');await close();return {text,oldUsable:true,manualEntry:true};
  });
  result.passed=true;
}catch(e){result.error=String(e.stack||e);console.error(e);process.exitCode=1;}finally{server.closeAllConnections();server.close();result.finishedAt=new Date().toISOString();await fs.writeFile(path.join(base,'result.json'),JSON.stringify(result,null,2));console.log(path.join(base,'result.json'));socket?.close();setTimeout(()=>process.exit(process.exitCode||0),500);}
