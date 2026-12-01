import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

/** Prepare every file before changing a release; restore it if publication fails. */
export async function publishRelease(stage, destination, filenames, io = fs) {
  stage = path.resolve(stage);
  destination = path.resolve(destination);
  const backup = path.join(stage, 'previous-release');
  await io.mkdir(destination, { recursive: true });
  await io.mkdir(backup, { recursive: true });
  const previous = new Set(), temporary = new Map(), published = [];
  const target = name => {
    if (path.basename(name) !== name || name === '.' || name === '..') throw new Error('发行文件名必须是普通文件名。');
    return path.join(destination,name);
  };
  try {
    // A locked old file fails here, while the existing release is still intact.
    for (const name of filenames) {
      const filename = target(name);
      try { await io.copyFile(filename,path.join(backup,name)); previous.add(name); }
      catch(error) { if(error.code !== 'ENOENT') throw error; }
    }
    for (const name of filenames) {
      const filename = path.join(destination,`.publish-${randomUUID()}`);
      await io.copyFile(path.join(stage,name),filename);
      temporary.set(name,filename);
    }
    // Update the runnable program last; rollback covers every published file.
    const ordered = [...filenames.filter(name=>!name.endsWith('.exe')), ...filenames.filter(name=>name.endsWith('.exe'))];
    for (const name of ordered) {
      await io.rename(temporary.get(name),target(name));
      temporary.delete(name);
      published.push(name);
    }
  } catch(error) {
    const failures = [];
    for(const name of published.reverse()) {
      try {
        if(previous.has(name)) {
          const restore = path.join(destination,`.rollback-${randomUUID()}`);
          await io.copyFile(path.join(backup,name),restore);
          await io.rename(restore,target(name));
        } else { await io.unlink(target(name)); }
      } catch(restoreError) { failures.push(`${name}: ${restoreError.message}`); }
    }
    if(failures.length) throw new Error(`发行失败，部分文件恢复失败；旧文件保存在 ${backup}。${failures.join('；')}`,{cause:error});
    throw new Error(`发行失败，原有文件已保留或恢复。暂存和备份位于 ${stage}。`,{cause:error});
  } finally {
    for(const filename of temporary.values()) await io.unlink(filename).catch(()=>{});
  }
}
