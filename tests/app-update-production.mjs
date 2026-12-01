/** Final packaged production EXE: native gates, embedded provenance, real page and clean close. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawn,execFileSync} from 'node:child_process';
import {createServer} from 'node:http';
import JSZip from 'jszip';
import {emptyState} from '../src/core/index.ts';
import {readReleaseTrust} from '../scripts/sign-app-update.mjs';
const root=path.resolve(import.meta.dirname,'..'),release=path.resolve(process.argv[2]||path.join(root,'release')),dir=path.join(root,'.qa','p4-production-'+Date.now());
const data=path.join(dir,'CastoriceWish_Data'),exe=path.join(dir,'CastoriceWish-Portable.exe'),other=path.join(dir,'ignored-qa-data');
await fs.mkdir(data,{recursive:true});await fs.mkdir(other);
const manifest=JSON.parse(await fs.readFile(path.join(release,'release-manifest.json'),'utf8'));
const binary=await fs.readFile(path.join(release,manifest.executable.name)),hash=b=>createHash('sha256').update(b).digest('hex');
assert.equal(hash(binary),manifest.executable.sha256);assert.equal(binary.length,manifest.executable.bytes);
const helper=await fs.readFile(path.join(root,'.qa/embedded-updater-target/x86_64-pc-windows-msvc/release/CastoriceWish-Updater.exe'));
assert.equal(hash(helper),manifest.updater.sha256);assert.ok(binary.indexOf(helper)>=0,'exact trusted helper bytes embedded');
const policy=await readReleaseTrust(root);assert.equal(policy.enabled,false);
for(const key of policy.trust.keys)for(const bytes of [binary,helper]){
  assert.ok(bytes.includes(Buffer.from(key.public_key,'base64')),'compiled public key');
  assert.ok(bytes.includes(Buffer.from(key.id)),'compiled Key ID');
}
for(const forbidden of ['CW_P4_TEST_SERVER','CW_UPDATER_TEST_TRACE','p4-isolated-test-v1','9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60','d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a'])assert.equal(binary.includes(Buffer.from(forbidden)),false,forbidden);
assert.equal(binary.includes(Buffer.from('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a','hex')),false);
const zipBytes=await fs.readFile(path.join(release,manifest.archive.name));assert.equal(hash(zipBytes),manifest.archive.sha256);
const zip=await JSZip.loadAsync(zipBytes,{checkCRC32:true});assert.deepEqual(Object.keys(zip.files).filter(n=>n.endsWith('.exe')),[manifest.executable.name]);assert.equal(hash(await zip.file(manifest.executable.name).async('nodebuffer')),hash(binary));
const sums=await fs.readFile(path.join(release,'SHA256SUMS.txt'),'utf8');assert.ok(sums.includes(hash(binary)+'  '+manifest.executable.name));assert.ok(sums.includes(hash(zipBytes)+'  '+manifest.archive.name));
const pe=JSON.parse(execFileSync('powershell.exe',['-NoProfile','-Command',`$v=(Get-Item -LiteralPath '${path.join(release,manifest.executable.name).replaceAll("'","''")}').VersionInfo;@{file=$v.FileVersion;product=$v.ProductVersion;name=$v.ProductName}|ConvertTo-Json -Compress`],{windowsHide:true,encoding:'utf8'}));assert.equal(pe.file,manifest.version);assert.equal(pe.product,manifest.version);assert.equal(pe.name,'CastoriceWish');
const state=emptyState();state.settings.appName='P4 正式构建验收';state.settings.appearanceIntroSeen=true;state.settings.bannerManifestUrl='http://127.0.0.1:1/manifest.json';
await fs.writeFile(exe,binary);await fs.writeFile(path.join(data,'state.json'),JSON.stringify(state));await fs.writeFile(path.join(data,'sentinel.bin'),'production synthetic sentinel\0');await fs.writeFile(path.join(other,'sentinel.bin'),'must remain unused');
let requests=0;const server=createServer((req,res)=>{requests++;res.end('{}');});await new Promise(r=>server.listen(0,'127.0.0.1',r));const endpoint='http://127.0.0.1:'+server.address().port;
const ports=createServer();await new Promise(r=>ports.listen(0,'127.0.0.1',r));const port=ports.address().port;await new Promise(r=>ports.close(r));
const child=spawn(exe,[],{cwd:dir,stdio:'ignore',windowsHide:true,env:{...process.env,CASTORICE_QA_DATA:other,CW_P4_TEST_SERVER:endpoint,WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port}`}});
const pause=ms=>new Promise(r=>setTimeout(r,ms));async function wait(fn,label,ms=30000){const end=Date.now()+ms;let error;do{try{const value=await fn();if(value)return value;}catch(e){error=e;}await pause(100);}while(Date.now()<end);throw Error(label+': '+(error||'timeout'));}
let socket,id=0,pending=new Map();
function cdp(method,params={}){return new Promise((resolve,reject)=>{const n=++id,t=setTimeout(()=>reject(Error(method+' timeout')),10000);pending.set(n,{resolve,reject,t});socket.send(JSON.stringify({id:n,method,params}));});}
async function evaluate(expression){const r=await cdp('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result.value;}
const result={version:manifest.version,exeSha256:hash(binary),dir,pe,checks:[],passed:false};
try{
  const page=await wait(async()=>{const pages=await fetch(`http://127.0.0.1:${port}/json/list`).then(r=>r.json());return pages.find(p=>p.type==='page'&&p.url.includes('tauri.localhost'));},'natural production page');
  socket=new WebSocket(page.webSocketDebuggerUrl);await new Promise((r,j)=>{socket.addEventListener('open',r,{once:true});socket.addEventListener('error',j,{once:true});});socket.addEventListener('message',e=>{const m=JSON.parse(e.data),p=pending.get(m.id);if(p){clearTimeout(p.t);pending.delete(m.id);m.error?p.reject(Error(JSON.stringify(m.error))):p.resolve(m.result);}});
  await wait(()=>evaluate('Boolean(window.desktop&&document.querySelector(".home-content"))'),'home');assert.match(await evaluate('document.querySelector(".sidebar-bottom .version").textContent'),new RegExp('v'+manifest.version.replaceAll('.','\\.')));
  result.checks.push({name:'final EXE natural startup and UI version',passed:true});
  result.gates=await evaluate('(async()=>{const errors=[];for(const action of [()=>window.desktop.downloadAppUpdate("99.0.0",crypto.randomUUID()),()=>window.desktop.installAppUpdate("99.0.0")]){try{await action();errors.push("UNEXPECTED_SUCCESS")}catch(e){errors.push(e?.message||String(e))}}return errors})()');assert.ok(result.gates.every(e=>e!=='UNEXPECTED_SUCCESS'&&!e.includes('可信发行签名公钥')));assert.equal(requests,0);assert.deepEqual(await fs.readdir(other),['sentinel.bin']);
  result.authorization=await evaluate(`window.__TAURI_INTERNALS__.invoke('verify_app_update_authorization',{authorization:{payload:{product:'CastoriceWish',platform:'windows-x86_64',channel:'production',currentVersion:${JSON.stringify(manifest.version)},targetVersion:'99.0.0',currentSha256:${JSON.stringify(hash(binary))},targetSha256:'1'.repeat(64),targetSize:1024},keyId:'unknown',signature:'invalid'}})`);
  assert.equal(result.authorization.signatureVerified,false);
  result.checks.push({name:'compiled public key, disabled signature policy, production ignores test settings and rejects unavailable update',passed:true});
  await evaluate('document.querySelector(".settings-nav:last-of-type").click()');await wait(()=>evaluate('Boolean(document.querySelector(".app-update-settings"))'),'settings');await evaluate('document.querySelector(".app-update-settings").scrollIntoView()');
  result.settings=await evaluate('document.querySelector(".app-update-settings").innerText');assert.ok(!result.settings.includes('模拟发现'));assert.equal(await evaluate('Boolean(document.querySelector(".app-update-settings .app-update-github"))'),true);
  const screenshot=await cdp('Page.captureScreenshot',{format:'png'});await fs.writeFile(path.join(dir,'production-settings.png'),Buffer.from(screenshot.data,'base64'));
  result.checks.push({name:'manual GitHub entry and no P3 mock controls',passed:true});result.passed=true;await fs.writeFile(path.join(dir,'result.json'),JSON.stringify(result,null,2));console.log(JSON.stringify({dir,pid:child.pid,port,passed:true},null,2));
  if(!process.argv.includes('--keep-open')){await evaluate('window.desktop.close()');}
  await new Promise(resolve=>child.once('exit',code=>{result.exitCode=code;resolve();}));
  assert.equal(result.exitCode,0);assert.equal(await fs.readFile(path.join(data,'sentinel.bin'),'utf8'),'production synthetic sentinel\0');
  result.checks.push({name:'normal close and unchanged synthetic sentinel',passed:true});
}catch(e){result.passed=false;result.error=String(e.stack||e);console.error(e);process.exitCode=1;}finally{await fs.writeFile(path.join(dir,'result.json'),JSON.stringify(result,null,2));socket?.close();server.closeAllConnections();server.close();console.log(path.join(dir,'result.json'));setTimeout(()=>process.exit(process.exitCode||0),500);}
