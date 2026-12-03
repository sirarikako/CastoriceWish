import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore standalone Node release helper
import { selectReleaseVersion, collectAllocatedReleaseVersions } from '../scripts/release-version.mjs';

test('release versions increase across retries, missing local outputs and a fresh checkout',()=>{
  assert.equal(selectReleaseVersion('0.2.0',[]),'0.2.0');
  assert.equal(selectReleaseVersion('0.2.0',['0.2.0']),'0.2.1');
  assert.equal(selectReleaseVersion('0.2.0',['0.2.0','0.2.1','0.2.0']),'0.2.2');
  assert.equal(selectReleaseVersion('0.2.0',[undefined,undefined,'0.2.7']),'0.2.8');
  assert.equal(selectReleaseVersion('0.3.0',['0.2.7']),'0.3.0');
  assert.throws(()=>selectReleaseVersion('0.2',[]));
});

test('explicit packaging version override preserves the requested version and validates input',()=>{
  assert.equal(selectReleaseVersion('0.3.13',['0.3.13'],'0.3.12'),'0.3.12');
  assert.equal(selectReleaseVersion('0.3.12',['0.3.13']),'0.3.14');
  for(const version of ['0.3','--update-test','invalid']) assert.throws(()=>selectReleaseVersion('0.3.13',[],version));
});

test('invalid dispatch inputs do not consume a release version; started packaging does', () => {
  const run = (id: number, version: string, extras = {}) => ({
    id, run_number: id, display_title: 'Release v'+version, event: 'workflow_dispatch', head_branch: 'main', ...extras
  });
  const step = (conclusion: string, started_at: string | null) => ({ name: 'Allocate version for packaging', conclusion, started_at });
  const jobs: Record<number, any[]> = {
    1: [{ name: 'preflight', conclusion: 'failure' }, { name: 'package', conclusion: 'skipped', steps: [] }],
    2: [{ name: 'package', conclusion: 'failure', steps: [step('success', '2026-12-03T00:00:00Z')] }],
    3: [{ name: 'package', conclusion: 'cancelled', steps: [step('skipped', '2026-12-03T00:00:00Z')] }],
    4: [{ name: 'package', conclusion: 'success', steps: [step('success', '2026-12-03T00:00:00Z')] }]
  };
  const runs = [run(1,'0.40.1'),run(2,'0.4.1'),run(3,'0.99.0'),run(4,'0.4.2'),
    run(5,'0.100.0',{event:'pull_request'}),run(6,'0.101.0',{head_branch:'other'}),run(7,'0.102.0')];
  assert.deepEqual(collectAllocatedReleaseVersions([runs[0], runs[1]], 2, '0.4.1', id => jobs[id]), []);
  assert.deepEqual(collectAllocatedReleaseVersions(runs, 7, '0.4.1', id => jobs[id]), ['0.4.1','0.4.2']);
  // Dispatch ordering is not guaranteed: a higher run ID may already have packaged.
  assert.deepEqual(collectAllocatedReleaseVersions([runs[1], runs[3]], 2, '0.4.1', id => jobs[id]), ['0.4.2']);
  assert.throws(() => collectAllocatedReleaseVersions(runs, 7, '0.4.1', () => { throw new Error('API unavailable'); }), /API unavailable/);
});

test('version preflight queries only equal or greater versions, using numeric patch ordering', () => {
  const runs = ['0.3.99','0.4.2','0.4.9','0.4.10','0.4.11','0.5.0'].map((version,i) => ({
    id: i+1, display_title: 'Release v'+version, event: 'workflow_dispatch', head_branch: 'main'
  }));
  const queried: number[] = [];
  const allocated = collectAllocatedReleaseVersions(runs, 99, '0.4.10', (id: number) => {
    queried.push(id);
    return [{ name: 'package', steps: [{ name: 'Allocate version for packaging', started_at: '2026-12-03T00:00:00Z', conclusion: 'success' }] }];
  });
  assert.deepEqual(queried, [4,5,6]);
  assert.deepEqual(allocated, ['0.4.10','0.4.11','0.5.0']);
});

test('unsupported historical versions do not block a valid release or trigger jobs queries', () => {
  const runs = [
    '0.4.9007199254740992', '0.9007199254740992.1', '9007199254740992.4.1',
    '0.4.'+'9'.repeat(400), '0.4.0', '0.4.1', '0.4.9007199254740991'
  ].map((version, i) => ({
    id: i+1, display_title: 'Release v'+version, event: 'workflow_dispatch', head_branch: 'main'
  }));
  const queried: number[] = [];
  const readJobs = (id: number) => {
    queried.push(id);
    return [{ name: 'package', steps: [{ name: 'Allocate version for packaging', started_at: '2026-12-03T00:00:00Z', conclusion: 'success' }] }];
  };
  assert.deepEqual(collectAllocatedReleaseVersions(runs.slice(0,4), 99, '0.4.1', readJobs), []);
  assert.deepEqual(queried, []);
  assert.deepEqual(collectAllocatedReleaseVersions(runs, 99, '0.4.1', readJobs), ['0.4.1','0.4.9007199254740991']);
  assert.deepEqual(queried, [6,7]);
  queried.length = 0;
  for (const target of ['0.4.9007199254740992','0.9007199254740992.1','9007199254740992.4.1']) {
    assert.throws(() => collectAllocatedReleaseVersions(runs, 99, target, readJobs), /发行版本超出安全整数范围/);
  }
  assert.deepEqual(queried, []);
});
