import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
// @ts-ignore standalone signing/release helper
import { signAppUpdate, signAuthorization, verifySignedRelease, publicKeyBytes } from '../scripts/sign-app-update.mjs';

test('发行签名及助手授权使用相同生产信任根，绑定两版摘要并拒绝测试密钥', () => {
  const {privateKey} = generateKeyPairSync('ed25519');
  const current = Buffer.alloc(2048, 1), next = Buffer.alloc(2048, 2), id = 'production-2026-01';
  const raw = publicKeyBytes(privateKey);
  const trust = {schema:1, keys:[{id,public_key:raw.toString('base64')}]};
  const helper = {protocolVersion:1, keys:[{keyId:id,publicKey:raw.toString('hex')}]};
  const envelope = {...signAppUpdate(next,'0.3.4',id,privateKey),authorizations:[signAuthorization(current,'0.3.3',next,'0.3.4',id,privateKey)]};
  assert.equal(verifySignedRelease(envelope,next,'0.3.4',trust,helper),true);
  assert.throws(()=>verifySignedRelease(envelope,Buffer.alloc(2048,3),'0.3.4',trust,helper));
  assert.throws(()=>verifySignedRelease(envelope,next,'0.3.4',trust,{protocolVersion:1,keys:[]}));
  for (const mutate of [
    (e:any)=>e.authorizations[0].payload.currentSha256='0'.repeat(64),
    (e:any)=>e.authorizations[0].payload.channel='isolated-test',
    (e:any)=>e.authorizations=[],
    (e:any)=>e.signature=Buffer.alloc(64).toString('base64'),
  ]) { const changed=structuredClone(envelope); mutate(changed); assert.throws(()=>verifySignedRelease(changed,next,'0.3.4',trust,helper)); }
  assert.throws(()=>signAuthorization(current,'0.3.4',next,'0.3.4',id,privateKey));
  assert.equal(createPublicKey(privateKey).asymmetricKeyType,'ed25519');
});
