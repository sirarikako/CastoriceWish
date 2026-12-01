import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
// @ts-ignore standalone Node packaging helper
import { publishRelease } from '../scripts/release-publish.mjs';

test('release publication rolls back all old files when final executable replacement fails', async t => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(),'castorice-release-'));
  t.after(()=>fs.rm(temporary,{recursive:true,force:true}));
  const stage=path.join(temporary,'stage'), release=path.join(temporary,'release');
  await fs.mkdir(stage); await fs.mkdir(release);
  const names=['app.exe','archive.zip','manifest.json'];
  for(const name of names) { await fs.writeFile(path.join(stage,name),'new-'+name); await fs.writeFile(path.join(release,name),'old-'+name); }
  let failed=false;
  const io={...fs,rename:async (from:string,to:string)=>{
    if(!failed && to.endsWith('app.exe')) { failed=true; throw new Error('模拟正在运行的 EXE 锁定'); }
    await fs.rename(from,to);
  }};
  await assert.rejects(publishRelease(stage,release,names,io),/原有文件已保留或恢复/);
  for(const name of names) assert.equal(await fs.readFile(path.join(release,name),'utf8'),'old-'+name);
  await publishRelease(stage,release,names);
  for(const name of names) assert.equal(await fs.readFile(path.join(release,name),'utf8'),'new-'+name);
});

test('failed initial publication removes only newly published files and rejects traversal names', async t => {
  const temporary=await fs.mkdtemp(path.join(os.tmpdir(),'castorice-release-empty-'));
  t.after(()=>fs.rm(temporary,{recursive:true,force:true}));
  const stage=path.join(temporary,'stage'),release=path.join(temporary,'release');
  await fs.mkdir(stage);
  for(const name of ['app.exe','archive.zip']) await fs.writeFile(path.join(stage,name),'new');
  const io={...fs,rename:async (from:string,to:string)=>{ if(to.endsWith('app.exe')) throw new Error('模拟失败'); await fs.rename(from,to); }};
  await assert.rejects(publishRelease(stage,release,['app.exe','archive.zip'],io));
  assert.deepEqual(await fs.readdir(release),[]);
  await assert.rejects(publishRelease(stage,release,['../outside']));
});
