function parts(version) {
  if(!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`不支持的发行版本：${version}`);
  const result=version.split('.').map(Number);
  if(!result.every(Number.isSafeInteger)) throw new Error('发行版本超出安全整数范围。');
  return result;
}
function compare(a,b) { const left=parts(a),right=parts(b); for(let i=0;i<3;i++) if(left[i]!==right[i]) return left[i]-right[i]; return 0; }

export function selectReleaseVersion(current,previousVersions,forcedVersion) {
  // Explicit operator override; ordinary packaging still increases monotonically.
  if(forcedVersion !== undefined) { parts(forcedVersion); return forcedVersion; }
  parts(current);
  let version=current;
  for(const previous of previousVersions.filter(Boolean)) {
    if(compare(version,previous)<=0) { const next=parts(previous); next[2]++; version=next.join('.'); }
  }
  return version;
}
