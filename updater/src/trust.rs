use crate::{job::Authorization, Result};

pub fn verify(auth: &Authorization) -> Result<()> {
    #[cfg(not(feature = "test-trust"))]
    {
        auth.verify_production()
    }
    #[cfg(feature = "test-trust")]
    {
        use ed25519_dalek::{Signature, VerifyingKey};
        // Exercise the real production policy in loopback Debug end-to-end tests too.
        if cfg!(feature = "test-unsigned")
            && auth.payload.channel == "production"
            && !crate::update_trust::RELEASE_SIGNATURE_VERIFICATION_ENABLED
        {
            return auth.verify_production();
        }
        auth.validate_payload()?;
        if auth.payload.channel != "isolated-test" || auth.key_id != "p4-isolated-test-v1" {
            return Err("测试助手仅接受隔离测试签名".into());
        }
        // RFC 8032 test vector PUBLIC key only. Never accepted by the main application.
        let bytes = hex::decode("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
            .unwrap()
            .try_into()
            .unwrap();
        let key = VerifyingKey::from_bytes(&bytes).map_err(|_| "信任公钥无效")?;
        if auth.signature.len() != 128 {
            return Err("数字签名长度无效".into());
        }
        let sig =
            Signature::from_slice(&hex::decode(&auth.signature).map_err(|_| "数字签名编码无效")?)
                .map_err(|_| "数字签名长度无效")?;
        key.verify_strict(&auth.payload.signing_bytes(), &sig)
            .map_err(|_| "数字签名验证失败".into())
    }
}
