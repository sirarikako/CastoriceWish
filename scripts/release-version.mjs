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

/** Only a dispatch that actually entered the Windows packaging stage consumes a version. */
export function collectAllocatedReleaseVersions(runs, currentRunId, targetVersion, readJobs) {
  if (!Array.isArray(runs) || !Number.isSafeInteger(currentRunId)) throw new Error('发行运行历史无效');
  parts(targetVersion);
  const versions = [];
  for (const run of runs) {
    if (run.event !== 'workflow_dispatch' || run.head_branch !== 'main') continue;
    if (!Number.isSafeInteger(run.id)) throw new Error('发行运行身份无效');
    if (run.id === currentRunId) continue;
    const match = /^Release v((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))$/.exec(run.display_title);
    // Historical titles are untrusted dispatch inputs; ignore unsupported versions.
    if (!match || !match[1].split('.').map(Number).every(Number.isSafeInteger)) continue;
    if (compare(match[1], targetVersion) < 0) continue;
    const jobs = readJobs(run.id);
    if (!Array.isArray(jobs)) throw new Error('发行作业历史无效');
    if (jobs.some(job => job.name === 'package' && job.steps?.some(step =>
      step.name === 'Allocate version for packaging' && step.started_at && step.conclusion !== 'skipped'))) {
      parts(match[1]);
      versions.push(match[1]);
    }
  }
  return versions;
}
