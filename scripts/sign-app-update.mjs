import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SIGNING_DOMAIN = Buffer.from('CastoriceWish app update v1\n');
// Read the sole policy and public-key table compiled into both executables.
export async function readReleaseTrust(root) {
  const source = await readFile(path.join(root, 'src-tauri/src/update_trust.rs'), 'utf8');
  const policy = /pub const RELEASE_SIGNATURE_VERIFICATION_ENABLED: bool = (true|false);/.exec(source);
  if (!policy) throw Error('无法读取编译时更新签名策略');
  const keys = [...source.matchAll(/TrustedReleaseKey\s*\{\s*key_id:\s*"([^"]+)",\s*public_key:\s*\[([^\]]+)\]/g)].map(([, id, bytes]) => {
    const parts = bytes.split(',').map(s => s.trim()).filter(Boolean);
    if (parts.length !== 32 || parts.some(s => !/^0x[0-9a-fA-F]{2}$/.test(s))) throw Error('内置公钥编码无效');
    return { id, public_key: Buffer.from(parts.map(s => Number(s))).toString('base64') };
  });
  if (!keys.length || new Set(keys.map(k => k.id)).size !== keys.length) throw Error('内置公钥缺失或编号重复');
  return { enabled: policy[1] === 'true', trust: { schema: 1, keys },
    helperTrust: { protocolVersion: 1, keys: keys.map(k => ({ keyId: k.id, publicKey: Buffer.from(k.public_key, 'base64').toString('hex') })) } };
}
export function publicKeyBytes(key) {
  const jwk = createPublicKey(key).export({ format: 'jwk' });
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519') throw Error('发行签名必须使用 Ed25519 密钥。');
  return Buffer.from(jwk.x, 'base64url');
}
export function signAppUpdate(binary, version, keyId, privateKey) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) || version.split('.').some(n => BigInt(n) > 18446744073709551615n)) throw Error('版本号无效。');
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(keyId)) throw Error('密钥编号无效。');
  if (!binary.length || binary.length > 512 * 1024 * 1024) throw Error('发行文件大小无效。');
  publicKeyBytes(privateKey);
  const payload = Buffer.from(JSON.stringify({ schema: 1, repository: 'sirarikako/CastoriceWish.Releases', version, tag: `v${version}`, target: 'windows-x86_64', asset: 'CastoriceWish-Portable.exe', size: binary.length, sha256: createHash('sha256').update(binary).digest('hex') }));
  const message = Buffer.concat([SIGNING_DOMAIN, payload]);
  const signature = sign(null, message, privateKey);
  if (!verify(null, message, createPublicKey(privateKey), signature)) throw Error('签名自检失败。');
  return { key_id: keyId, payload: payload.toString('base64'), signature: signature.toString('base64') };
}
export function signAuthorization(current, currentVersion, binary, targetVersion, keyId, key, channel = 'production') {
  const payload = { product:'CastoriceWish', platform:'windows-x86_64', channel, currentVersion, targetVersion,
    currentSha256:createHash('sha256').update(current).digest('hex'), targetSha256:createHash('sha256').update(binary).digest('hex'), targetSize:binary.length };
  if (!/^\d+\.\d+\.\d+$/.test(currentVersion) || !/^\d+\.\d+\.\d+$/.test(targetVersion)) throw Error('授权版本无效');
  const a = currentVersion.split('.').map(BigInt), b = targetVersion.split('.').map(BigInt);
  if (!(b[0] > a[0] || b[0] === a[0] && (b[1] > a[1] || b[1] === a[1] && b[2] > a[2]))) throw Error('授权目标必须递增');
  const message = Buffer.from('CastoriceWish.UpdateAuthorization.v1\n'+Object.values(payload).join('\n')+'\n');
  const signature = sign(null, message, key);
  if (!verify(null,message,createPublicKey(key),signature)) throw Error('授权签名自检失败');
  return { keyId, payload, signature:signature.toString('hex') };
}
export function verifySignedRelease(envelope, binary, version, trust, helperTrust) {
  const fail = () => { throw Error('发行签名、升级授权或生产信任校验失败'); };
  const known = id => {
    const k = trust.keys?.find(k => k.id === id);
    if (!k || /test/i.test(id)) return fail();
    const raw = Buffer.from(k.public_key,'base64');
    if (raw.length !== 32 || raw.toString('hex') === 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a'
      || !helperTrust.keys?.some(h => h.keyId === id && h.publicKey === raw.toString('hex'))) return fail();
    return createPublicKey({key:{kty:'OKP',crv:'Ed25519',x:raw.toString('base64url')},format:'jwk'});
  };
  if (trust.schema !== 1 || helperTrust.protocolVersion !== 1) return fail();
  const payloadBytes = Buffer.from(envelope.payload,'base64');
  if (!verify(null,Buffer.concat([SIGNING_DOMAIN,payloadBytes]),known(envelope.key_id),Buffer.from(envelope.signature,'base64'))) return fail();
  const expected = {schema:1,repository:'sirarikako/CastoriceWish.Releases',version,tag:`v${version}`,target:'windows-x86_64',asset:'CastoriceWish-Portable.exe',size:binary.length,sha256:createHash('sha256').update(binary).digest('hex')};
  const payload = JSON.parse(payloadBytes);
  if (Object.keys(payload).length !== Object.keys(expected).length || Object.entries(expected).some(([k,v]) => payload[k] !== v)) return fail();
  if (!Array.isArray(envelope.authorizations) || !envelope.authorizations.length || envelope.authorizations.length > 32) return fail();
  for (const auth of envelope.authorizations) {
    const p = auth.payload;
    if (p.product !== 'CastoriceWish' || p.platform !== 'windows-x86_64' || p.channel !== 'production' || p.targetVersion !== version || p.targetSha256 !== expected.sha256 || p.targetSize !== binary.length || !/^[a-f0-9]{64}$/.test(p.currentSha256)) return fail();
    const fields = ['product','platform','channel','currentVersion','targetVersion','currentSha256','targetSha256','targetSize'];
    if (Object.keys(p).length !== fields.length || fields.some(k => p[k] === undefined)) return fail();
    const msg = Buffer.from('CastoriceWish.UpdateAuthorization.v1\n'+fields.map(k=>p[k]).join('\n')+'\n');
    if (!verify(null,msg,known(auth.keyId),Buffer.from(auth.signature,'hex'))) return fail();
  }
  return true;
}
async function main() {
  const args = process.argv.slice(2);
  const arg = name => { const i = args.indexOf(name); if (i < 0 || !args[i + 1] || args[i + 1].startsWith('--')) throw Error(`缺少 ${name}`); return args[i + 1]; };
  const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
  const keyPath = arg('--key');
  if (!path.isAbsolute(keyPath)) throw Error('私钥必须使用源码目录之外的绝对路径。');
  const relative = path.relative(root, keyPath);
  if (!relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) throw Error('禁止从源码目录读取签名私钥。');
  const pem = await readFile(keyPath, 'utf8');
  if (!pem.startsWith('-----BEGIN ENCRYPTED PRIVATE KEY-----') || !process.env.CASTORICE_UPDATE_KEY_PASSPHRASE) throw Error('需要加密的 PKCS#8 私钥及 CASTORICE_UPDATE_KEY_PASSPHRASE 环境变量。');
  const key = createPrivateKey({ key: pem, passphrase: process.env.CASTORICE_UPDATE_KEY_PASSPHRASE });
  const id = arg('--key-id'), public_key = publicKeyBytes(key).toString('base64');
  if (args.includes('--print-public-key')) { console.log(JSON.stringify({ id, public_key })); return; }
  const {trust, helperTrust: helper} = await readReleaseTrust(root);
  if (trust.schema !== 1 || !trust.keys.some(k => k.id === id && k.public_key === public_key)) throw Error('签名公钥尚未登记到主程序可信公钥列表。');
  if (!helper.keys.some(k => k.keyId === id && k.publicKey === publicKeyBytes(key).toString('hex'))) throw Error('助手信任表未登记相同公钥');
  const exe = path.resolve(arg('--exe'));
  if (path.basename(exe) !== 'CastoriceWish-Portable.exe') throw Error('发行文件名必须是 CastoriceWish-Portable.exe。');
  const version = arg('--version');
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  if (version !== pkg.version) throw Error('签名版本必须与 package.json 一致。');
  const binary = await readFile(exe);
  const envelope = signAppUpdate(binary, version, id, key);
  const sources = JSON.parse(await readFile(path.resolve(arg('--sources')), 'utf8'));
  if (!Array.isArray(sources) || !sources.length || sources.length > 32) throw Error('需要 1 至 32 个维护者确认的旧版来源');
  envelope.authorizations = await Promise.all(sources.map(async source => {
    if (!path.isAbsolute(source.exe) || !/^[a-f0-9]{64}$/.test(source.sha256)) throw Error('旧版来源无效');
    const old = await readFile(source.exe);
    if (createHash('sha256').update(old).digest('hex') !== source.sha256) throw Error('旧版来源摘要不符');
    return signAuthorization(old,source.version,binary,version,id,key);
  }));
  await writeFile(path.join(path.dirname(exe), 'app-update.signed.json'), JSON.stringify(envelope, null, 2) + '\n', { flag: 'wx' });
  console.log('已生成并自检 app-update.signed.json。仅输出签名与公开元数据，未复制私钥。');
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => { console.error('签名未完成：请检查参数、加密私钥、口令、可信公钥登记及输出文件是否已存在。'); process.exitCode = 1; });
}
