import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore standalone Node release helper
import { selectReleaseVersion } from '../scripts/release-version.mjs';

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
