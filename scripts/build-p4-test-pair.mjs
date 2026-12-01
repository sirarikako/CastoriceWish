/** Ordinary debug builds only. Never calls packaging or publishes a release. */
import fs from 'node:fs/promises';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
const root=path.resolve(import.meta.dirname,'..');
const option = name => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined;
const out=path.resolve(root, option('--out') || '.qa/p4-binaries');
const versions=(option('--versions') || '0.3.3,0.3.4').split(',');
if (versions.length !== 2 || versions.some(v => !/^\d+\.\d+\.\d+$/.test(v))) throw Error('需要两个正式数字版本');
const pkg=JSON.parse(await fs.readFile(path.join(root,'package.json'),'utf8'));
const originals = await Promise.all(['package.json','package-lock.json','src-tauri/Cargo.toml','src-tauri/Cargo.lock','updater/Cargo.toml','updater/Cargo.lock'].map(async file => [file, await fs.readFile(path.join(root,file))]));
await fs.mkdir(out,{recursive:true});
async function version(v){
  for(const file of ['package.json','package-lock.json']){
    const p=JSON.parse(await fs.readFile(path.join(root,file),'utf8'));p.version=v;if(p.packages)p.packages[''].version=v;await fs.writeFile(path.join(root,file),JSON.stringify(p,null,2)+'\n');
  }
  for(const file of ['src-tauri/Cargo.toml','updater/Cargo.toml'])await fs.writeFile(path.join(root,file),(await fs.readFile(path.join(root,file),'utf8')).replace(/^version = "[^"]+"/m,`version = "${v}"`));
  for(const [file,name] of [['src-tauri/Cargo.lock','castoricewish'],['updater/Cargo.lock','castoricewish-updater']]){
    let text=await fs.readFile(path.join(root,file),'utf8');
    for(const n of [name,'castoricewish-updater'])text=text.replace(new RegExp('(name = "'+n+'"\\r?\\nversion = ")[^"]+"'),`$1${v}"`);
    await fs.writeFile(path.join(root,file),text);
  }
}
try{
  for(const [name,v] of [['old',versions[0]],['new',versions[1]]]){
    await version(v);console.log('构建隔离 Debug EXE '+v);
    execFileSync('cmd.exe',['/d','/s','/c','npm run build'],{cwd:root,stdio:'inherit',windowsHide:true});
    execFileSync('cargo',['build','--manifest-path','src-tauri/Cargo.toml','--features','integration-test,tauri/custom-protocol'],{cwd:root,stdio:'inherit',windowsHide:true});
    await fs.copyFile(path.join(root,'src-tauri/target/debug/CastoriceWish.exe'),path.join(out,`${name}-${v}.exe`));
  }
  await fs.writeFile(path.join(out,'pair.json'),JSON.stringify({oldVersion:versions[0],newVersion:versions[1],sourceVersion:pkg.version},null,2)+'\n');
}finally{
  for (const [file, bytes] of originals) await fs.writeFile(path.join(root,file),bytes);
  execFileSync('cmd.exe',['/d','/s','/c','npm run build'],{cwd:root,stdio:'inherit',windowsHide:true});
}
