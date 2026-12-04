use crate::paths::AppPaths;
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use rand::rngs::OsRng;
use rand::RngCore;
use std::fs;

const CIPHER_PREFIX: &str = "v1:";

/// 本地 AES-256-GCM 加解密器（密钥存于 data/.master.key，不写入系统凭据管理器）
#[derive(Clone)]
pub struct LocalCrypto {
    key: [u8; 32],
}

impl LocalCrypto {
    pub fn load_or_create(paths: &AppPaths) -> Result<Self, String> {
        if paths.master_key_file.exists() {
            let encoded = fs::read_to_string(&paths.master_key_file)
                .map_err(|e| format!("读取本地密钥文件失败: {}", e))?;
            let decoded = B64
                .decode(encoded.trim())
                .map_err(|e| format!("解码本地密钥失败: {}", e))?;
            if decoded.len() != 32 {
                return Err("本地密钥长度无效（需 32 字节）".to_string());
            }
            let mut key = [0u8; 32];
            key.copy_from_slice(&decoded);
            return Ok(Self { key });
        }

        let mut key = [0u8; 32];
        OsRng.fill_bytes(&mut key);
        let encoded = B64.encode(key);
        fs::write(&paths.master_key_file, encoded)
            .map_err(|e| format!("生成本地密钥文件失败: {}", e))?;
        Ok(Self { key })
    }

    pub fn encrypt(&self, plaintext: &str) -> Result<String, String> {
        let cipher =
            Aes256Gcm::new_from_slice(&self.key).map_err(|e| format!("初始化加密器失败: {}", e))?;
        let mut nonce_bytes = [0u8; 12];
        OsRng.fill_bytes(&mut nonce_bytes);
        let nonce = Nonce::from_slice(&nonce_bytes);
        let ciphertext = cipher
            .encrypt(nonce, plaintext.as_bytes())
            .map_err(|e| format!("AES-GCM 加密失败: {}", e))?;

        Ok(format!(
            "{}{}:{}",
            CIPHER_PREFIX,
            B64.encode(nonce_bytes),
            B64.encode(ciphertext)
        ))
    }

    pub fn decrypt(&self, token: &str) -> Result<String, String> {
        let payload = token
            .strip_prefix(CIPHER_PREFIX)
            .ok_or_else(|| "密文格式不支持".to_string())?;
        let (nonce_b64, cipher_b64) = payload
            .split_once(':')
            .ok_or_else(|| "密文结构损坏".to_string())?;
        let nonce_bytes = B64
            .decode(nonce_b64)
            .map_err(|e| format!("Nonce 解码失败: {}", e))?;
        if nonce_bytes.len() != 12 {
            return Err("Nonce 长度无效".to_string());
        }
        let ciphertext = B64
            .decode(cipher_b64)
            .map_err(|e| format!("密文解码失败: {}", e))?;

        let cipher =
            Aes256Gcm::new_from_slice(&self.key).map_err(|e| format!("初始化解密器失败: {}", e))?;
        let plain_bytes = cipher
            .decrypt(Nonce::from_slice(&nonce_bytes), ciphertext.as_ref())
            .map_err(|_| "密码解密失败（本地密钥可能与配置文件不匹配）".to_string())?;
        String::from_utf8(plain_bytes).map_err(|e| format!("解密结果非有效 UTF-8: {}", e))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn test_aes_gcm_roundtrip_and_unique_nonce() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("cuesql_crypto_test_{}", nanos));
        let paths = AppPaths::build_from_root(root.clone(), "data").unwrap();
        paths.ensure_writable().unwrap();

        let crypto = LocalCrypto::load_or_create(&paths).unwrap();
        let secret = "P@ssw0rd_中文测试!";
        let c1 = crypto.encrypt(secret).unwrap();
        let c2 = crypto.encrypt(secret).unwrap();

        assert_ne!(c1, c2, "每次加密应使用不同随机 Nonce");
        assert_eq!(crypto.decrypt(&c1).unwrap(), secret);
        assert_eq!(crypto.decrypt(&c2).unwrap(), secret);
        assert_eq!(crypto.decrypt(&crypto.encrypt("").unwrap()).unwrap(), "");

        // 重载同一目录密钥仍可正常解密
        let crypto_reloaded = LocalCrypto::load_or_create(&paths).unwrap();
        assert_eq!(crypto_reloaded.decrypt(&c1).unwrap(), secret);

        // 篡改密文应拒绝解密
        assert!(crypto.decrypt("v1:AAAA:BBBB").is_err());

        let _ = fs::remove_dir_all(&root);
    }
}
