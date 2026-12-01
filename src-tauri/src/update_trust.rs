//! Shared by the main EXE and the standalone updater. Trust comes only from this source.
use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};

// Temporarily disabled at the release owner's request. Re-enable here and rebuild both EXEs.
// This is a source policy, never a runtime setting supplied by a job or WebView.
pub const RELEASE_SIGNATURE_VERIFICATION_ENABLED: bool = false;

pub struct TrustedReleaseKey {
    pub key_id: &'static str,
    pub public_key: [u8; 32],
}

// Public keys only. Add a new entry before switching signing keys; IDs are case-sensitive.
// Ed25519 SubjectPublicKeyInfo supplied by the release owner (RFC 8410):
// -----BEGIN PUBLIC KEY-----
// MCowBQYDK2VwAyEAv8FfBgyFS692ddMJdjs/zf5X6/EvapOW1lm+OwgUd2o=
// -----END PUBLIC KEY-----
pub const TRUSTED_RELEASE_KEYS: &[TrustedReleaseKey] = &[TrustedReleaseKey {
    key_id: "castoricewish-release-2026-01",
    public_key: [
        0xbf, 0xc1, 0x5f, 0x06, 0x0c, 0x85, 0x4b, 0xaf, 0x76, 0x75, 0xd3, 0x09, 0x76, 0x3b, 0x3f,
        0xcd, 0xfe, 0x57, 0xeb, 0xf1, 0x2f, 0x6a, 0x93, 0x96, 0xd6, 0x59, 0xbe, 0x3b, 0x08, 0x14,
        0x77, 0x6a,
    ],
}];

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Authorization {
    #[serde(default)]
    pub key_id: String,
    pub payload: Payload,
    #[serde(default)]
    pub signature: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Payload {
    pub product: String,
    pub platform: String,
    pub channel: String,
    pub current_version: String,
    pub target_version: String,
    pub current_sha256: String,
    pub target_sha256: String,
    pub target_size: u64,
}

impl Payload {
    pub fn signing_bytes(&self) -> Vec<u8> {
        format!(
            "CastoriceWish.UpdateAuthorization.v1\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n",
            self.product,
            self.platform,
            self.channel,
            self.current_version,
            self.target_version,
            self.current_sha256,
            self.target_sha256,
            self.target_size
        )
        .into_bytes()
    }
}

impl Authorization {
    pub fn validate_payload(&self) -> Result<(), String> {
        let p = &self.payload;
        if p.product != "CastoriceWish" || p.platform != "windows-x86_64" {
            return Err("更新产品或平台不匹配".into());
        }
        let current = semver::Version::parse(&p.current_version).map_err(|_| "当前版本无效")?;
        let target = semver::Version::parse(&p.target_version).map_err(|_| "目标版本无效")?;
        if target <= current
            || !current.pre.is_empty()
            || !target.pre.is_empty()
            || !current.build.is_empty()
            || !target.build.is_empty()
        {
            return Err("仅接受递增的正式版本".into());
        }
        for hash in [&p.current_sha256, &p.target_sha256] {
            if hash.len() != 64
                || !hash
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            {
                return Err("SHA-256 必须为 64 位小写十六进制".into());
            }
        }
        if p.target_size < 1024 || p.target_size > 512 * 1024 * 1024 {
            return Err("安装文件大小超出限制".into());
        }
        Ok(())
    }

    pub fn verify_production(&self) -> Result<(), String> {
        // Retain the public identity in both EXEs while signature verification is paused.
        std::hint::black_box(TRUSTED_RELEASE_KEYS);
        self.validate_payload()?;
        if self.payload.channel != "production" {
            return Err("正式更新拒绝测试通道".into());
        }
        if RELEASE_SIGNATURE_VERIFICATION_ENABLED {
            // No file, network response, environment variable or WebView can add trusted keys.
            verify_with_keys(self, TRUSTED_RELEASE_KEYS)?;
        }
        Ok(())
    }
}

fn verify_with_keys(auth: &Authorization, keys: &[TrustedReleaseKey]) -> Result<(), String> {
    let trusted = keys
        .iter()
        .find(|key| key.key_id == auth.key_id)
        .ok_or("签名密钥不受信任")?;
    let key = VerifyingKey::from_bytes(&trusted.public_key).map_err(|_| "信任公钥无效")?;
    if auth.signature.len() != 128 {
        return Err("数字签名长度无效".into());
    }
    let sig = Signature::from_slice(&hex::decode(&auth.signature).map_err(|_| "数字签名编码无效")?)
        .map_err(|_| "数字签名长度无效")?;
    key.verify_strict(&auth.payload.signing_bytes(), &sig)
        .map_err(|_| "数字签名验证失败".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use sha2::{Digest, Sha256};

    fn fixture() -> (Authorization, SigningKey) {
        // Ephemeral test key; no production signing key or persistent private fixture.
        let seed = Sha256::digest(uuid::Uuid::new_v4().as_bytes()).into();
        let signing = SigningKey::from_bytes(&seed);
        let mut auth = Authorization {
            key_id: "ephemeral-test".into(),
            payload: Payload {
                product: "CastoriceWish".into(),
                platform: "windows-x86_64".into(),
                channel: "production".into(),
                current_version: "0.3.3".into(),
                target_version: "0.3.4".into(),
                current_sha256: "0".repeat(64),
                target_sha256: "1".repeat(64),
                target_size: 1024,
            },
            signature: String::new(),
        };
        auth.signature = hex::encode(signing.sign(&auth.payload.signing_bytes()).to_bytes());
        (auth, signing)
    }

    #[test]
    fn production_key_matches_supplied_spki_and_ids_are_unique() {
        let key = &TRUSTED_RELEASE_KEYS[0];
        assert_eq!(key.key_id, "castoricewish-release-2026-01");
        assert_eq!(
            hex::encode(key.public_key),
            "bfc15f060c854baf7675d309763b3fcdfe57ebf12f6a9396d659be3b0814776a"
        );
        let mut ids = std::collections::HashSet::new();
        for key in TRUSTED_RELEASE_KEYS {
            assert!(ids.insert(key.key_id));
            assert!(!key.key_id.to_ascii_lowercase().contains("test"));
            let public = VerifyingKey::from_bytes(&key.public_key).unwrap();
            assert!(!public.is_weak());
            assert_ne!(
                hex::encode(key.public_key),
                "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"
            );
        }
    }

    #[test]
    fn rotation_selects_exact_id_and_signatures_bind_every_payload_field() {
        let (auth, signing) = fixture();
        let other = SigningKey::from_bytes(&Sha256::digest(uuid::Uuid::new_v4().as_bytes()).into());
        let keys = [
            TrustedReleaseKey {
                key_id: "old-key",
                public_key: other.verifying_key().to_bytes(),
            },
            TrustedReleaseKey {
                key_id: "ephemeral-test",
                public_key: signing.verifying_key().to_bytes(),
            },
        ];
        auth.validate_payload().unwrap();
        verify_with_keys(&auth, &keys).unwrap();
        for change in 0..13 {
            let mut altered = auth.clone();
            match change {
                0 => altered.key_id = "old-key".into(),
                1 => altered.key_id = "EPHEMERAL-TEST".into(),
                2 => altered.payload.product.push('x'),
                3 => altered.payload.platform.push('x'),
                4 => altered.payload.channel.push('x'),
                5 => altered.payload.current_version = "0.3.2".into(),
                6 => altered.payload.target_version = "0.3.5".into(),
                7 => altered.payload.current_sha256 = "2".repeat(64),
                8 => altered.payload.target_sha256 = "2".repeat(64),
                9 => altered.payload.target_size += 1,
                10 => altered.signature = "0".repeat(128),
                11 => altered.signature = "g".repeat(128),
                _ => altered.signature.pop().map(|_| ()).unwrap(),
            }
            assert!(
                verify_with_keys(&altered, &keys).is_err(),
                "change={change}"
            );
        }
        assert!(verify_with_keys(&auth, TRUSTED_RELEASE_KEYS)
            .unwrap_err()
            .contains("不受信任"));
    }

    #[test]
    fn production_retains_channel_and_payload_checks_while_signatures_are_disabled() {
        let (mut auth, _) = fixture();
        auth.key_id = TRUSTED_RELEASE_KEYS[0].key_id.into();
        auth.verify_production().unwrap();
        assert!(verify_with_keys(&auth, TRUSTED_RELEASE_KEYS)
            .unwrap_err()
            .contains("验证失败"));
        for change in 0..10 {
            let mut altered = auth.clone();
            match change {
                0 => altered.payload.product = "Other".into(),
                1 => altered.payload.platform = "linux-x86_64".into(),
                2 => altered.payload.channel = "isolated-test".into(),
                3 => altered.payload.target_version = "0.3.3".into(),
                4 => altered.payload.target_version = "0.3.2".into(),
                5 => altered.payload.target_version = "0.3.4-beta.1".into(),
                6 => altered.payload.current_version = "0.3.3+other".into(),
                7 => altered.payload.current_sha256 = "A".repeat(64),
                8 => altered.payload.target_size = 1023,
                _ => altered.payload.target_size = 512 * 1024 * 1024 + 1,
            }
            let error = altered.verify_production().unwrap_err();
            assert!(!error.contains("验证失败"), "change={change}: {error}");
        }
        let mut json = serde_json::to_value(auth).unwrap();
        json["publicKey"] = "untrusted input".into();
        assert!(serde_json::from_value::<Authorization>(json).is_err());
    }

    #[test]
    fn disabled_signature_policy_accepts_omitted_or_invalid_signature_fields() {
        let (auth, _) = fixture();
        let mut json = serde_json::to_value(&auth).unwrap();
        json.as_object_mut().unwrap().remove("keyId");
        json.as_object_mut().unwrap().remove("signature");
        let mut unsigned: Authorization = serde_json::from_value(json).unwrap();
        assert!(unsigned.key_id.is_empty() && unsigned.signature.is_empty());
        unsigned.verify_production().unwrap();
        for id in ["unknown", "CASTORICEWISH-RELEASE-2026-01", ""] {
            unsigned.key_id = id.into();
            unsigned.signature = "invalid signature".into();
            unsigned.verify_production().unwrap();
        }
    }
}
