//! 网盘同步的端到端加密（借 Joplin 的做法）：
//!
//! - 一把随机的 256 位**主密钥**加密网盘上的所有同步文件；
//! - 主密钥用**同步密码**（PBKDF2-HMAC-SHA256 派生）包起来，放在网盘上的 `sync-v1/e2ee.json`；
//! - 每台设备输一次同步密码，解出主密钥存进本机钥匙串，之后不用再输；
//! - 改同步密码只重新包一次主密钥，网盘上的数据不用重写。
//!
//! 加密文件的格式（ChaCha20-Poly1305，随机 96 位 nonce）：
//!
//! ```text
//! "CPSE" | 版本 1 | 密钥 id（8 字节） | nonce（12 字节） | 密文 + 16 字节标签
//! ```
//!
//! 头部（前 13 字节）当附加数据参与认证：改了密钥 id 或版本都解不开。没有这个头的文件是
//! 开启加密之前写的明文，照旧能读（各台设备开启后会把自己文件夹里的旧明文重写成密文）。

use base64::Engine;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, CHACHA20_POLY1305};
use ring::rand::{SecureRandom, SystemRandom};
use ring::{hmac, pbkdf2};
use serde::{Deserialize, Serialize};
use std::num::NonZeroU32;

use crate::error::{AppError, AppResult};

const MAGIC: &[u8; 4] = b"CPSE";
const VERSION: u8 = 1;
const KEY_ID_LEN: usize = 8;
const HEADER_LEN: usize = MAGIC.len() + 1 + KEY_ID_LEN;
const NONCE_LEN: usize = 12;
const TAG_LEN: usize = 16;
/// 加密后比明文多出来的字节数。
pub const OVERHEAD: usize = HEADER_LEN + NONCE_LEN + TAG_LEN;

/// 密钥文件里 PBKDF2 的迭代次数（OWASP 2023 对 PBKDF2-HMAC-SHA256 的建议值）。测试里用小的。
pub const DEFAULT_ITERATIONS: u32 = if cfg!(test) { 1_000 } else { 600_000 };
/// 迭代次数的下限：网盘上的密钥文件被人改小了也不认。
const MIN_ITERATIONS: u32 = if cfg!(test) { 1_000 } else { 100_000 };
pub const MIN_PASSPHRASE_CHARS: usize = 8;
const KEY_FILE_FORMAT: &str = "coursepilot-sync-key";
const KDF_NAME: &str = "pbkdf2-sha256";

/// 网盘上放密钥文件的位置。它本身不加密（要先读它才拿得到密钥）。
pub const KEY_FILE: &str = "sync-v1/e2ee.json";

pub type MasterKey = [u8; 32];
pub type KeyId = [u8; KEY_ID_LEN];

fn random<const N: usize>() -> AppResult<[u8; N]> {
    let mut out = [0u8; N];
    SystemRandom::new()
        .fill(&mut out)
        .map_err(|_| AppError::Other("系统随机数不可用".into()))?;
    Ok(out)
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub fn unhex<const N: usize>(text: &str) -> Option<[u8; N]> {
    if text.len() != N * 2 {
        return None;
    }
    let mut out = [0u8; N];
    for (i, slot) in out.iter_mut().enumerate() {
        *slot = u8::from_str_radix(text.get(i * 2..i * 2 + 2)?, 16).ok()?;
    }
    Some(out)
}

/// 新的主密钥和它的 id。
pub fn new_master_key() -> AppResult<(KeyId, MasterKey)> {
    Ok((random()?, random()?))
}

/// 这个文件是不是加密过的（看头部）。
pub fn is_sealed(bytes: &[u8]) -> bool {
    bytes.len() >= OVERHEAD && bytes.starts_with(MAGIC) && bytes[MAGIC.len()] == VERSION
}

/// 加密文件头里的密钥 id。
pub fn key_id_of(bytes: &[u8]) -> Option<KeyId> {
    is_sealed(bytes).then(|| {
        bytes[MAGIC.len() + 1..HEADER_LEN]
            .try_into()
            .expect("header length")
    })
}

fn locked_error() -> AppError {
    AppError::Config(
        "网盘上的同步数据加了密，这台设备还没输同步密码：到设置 → 多设备同步里输入".into(),
    )
}

/// 用主密钥加密 / 解密同步文件。
pub struct Sealer {
    key_id: KeyId,
    key: LessSafeKey,
    names: hmac::Key,
}

impl std::fmt::Debug for Sealer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Sealer({})", hex(&self.key_id))
    }
}

impl Sealer {
    pub fn new(key_id: KeyId, master: &MasterKey) -> Self {
        // 文件名用的密钥和加密用的分开（从主密钥派生），免得一把钥匙两种用法。
        let names = hmac::sign(
            &hmac::Key::new(hmac::HMAC_SHA256, master),
            b"coursepilot sync v1 part names",
        );
        Self {
            key_id,
            key: LessSafeKey::new(
                UnboundKey::new(&CHACHA20_POLY1305, master).expect("32-byte key"),
            ),
            names: hmac::Key::new(hmac::HMAC_SHA256, names.as_ref()),
        }
    }

    pub fn key_id(&self) -> KeyId {
        self.key_id
    }

    pub fn seal(&self, plain: &[u8]) -> AppResult<Vec<u8>> {
        let nonce: [u8; NONCE_LEN] = random()?;
        let mut out = Vec::with_capacity(plain.len() + OVERHEAD);
        out.extend_from_slice(MAGIC);
        out.push(VERSION);
        out.extend_from_slice(&self.key_id);
        out.extend_from_slice(&nonce);
        let mut body = plain.to_vec();
        self.key
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(&out[..HEADER_LEN]),
                &mut body,
            )
            .map_err(|_| AppError::Other("加密失败".into()))?;
        out.extend_from_slice(&body);
        Ok(out)
    }

    pub fn open(&self, sealed: &[u8]) -> AppResult<Vec<u8>> {
        let Some(key_id) = key_id_of(sealed) else {
            return Err(AppError::Other("不是加密的同步文件".into()));
        };
        if key_id != self.key_id {
            return Err(AppError::Config(
                "网盘上的同步数据是用另一把密钥加密的（同步密码在别的设备上重新设置过）：\
                 到设置 → 多设备同步里重新输入同步密码"
                    .into(),
            ));
        }
        let nonce: [u8; NONCE_LEN] = sealed[HEADER_LEN..HEADER_LEN + NONCE_LEN]
            .try_into()
            .expect("nonce length");
        let mut body = sealed[HEADER_LEN + NONCE_LEN..].to_vec();
        let plain = self
            .key
            .open_in_place(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(&sealed[..HEADER_LEN]),
                &mut body,
            )
            .map_err(|_| AppError::Other("同步文件解不开：内容被改过或已损坏".into()))?;
        Ok(plain.to_vec())
    }

    /// 底稿文件的名字：带密钥的哈希，网盘上看不出两份文件内容是否相同、是否等于某段已知内容。
    pub fn part_name(&self, bytes: &[u8]) -> String {
        hex(&hmac::sign(&self.names, bytes).as_ref()[..12])
    }
}

/// 读到的文件：加了密就用 `sealer` 解开（没有密钥就报「还没输同步密码」），明文原样返回。
pub fn open_any(sealer: Option<&Sealer>, bytes: Vec<u8>) -> AppResult<Vec<u8>> {
    if !is_sealed(&bytes) {
        return Ok(bytes);
    }
    match sealer {
        Some(sealer) => sealer.open(&bytes),
        None => Err(locked_error()),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Kdf {
    pub name: String,
    pub iterations: u32,
    /// base64
    pub salt: String,
}

/// 网盘上的 `sync-v1/e2ee.json`：同步密码包起来的主密钥。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KeyFile {
    pub format: String,
    pub version: u32,
    /// 主密钥的 id（十六进制）。
    pub key_id: String,
    pub kdf: Kdf,
    /// base64(nonce | 密文 + 标签)
    pub wrapped_key: String,
    pub created_at: i64,
    pub updated_at: i64,
}

fn b64() -> base64::engine::GeneralPurpose {
    base64::engine::general_purpose::STANDARD
}

impl KeyFile {
    /// 参与认证的字段：改了迭代次数、盐、密钥 id 都解不开（防止有人把迭代次数改小）。
    fn aad(&self) -> Vec<u8> {
        format!(
            "{}|{}|{}|{}|{}|{}",
            self.format,
            self.version,
            self.key_id,
            self.kdf.name,
            self.kdf.iterations,
            self.kdf.salt
        )
        .into_bytes()
    }

    pub fn key_id(&self) -> Option<KeyId> {
        unhex(&self.key_id)
    }
}

fn check_passphrase(passphrase: &str) -> AppResult<()> {
    if passphrase.chars().count() < MIN_PASSPHRASE_CHARS {
        return Err(AppError::Config(format!(
            "同步密码至少 {MIN_PASSPHRASE_CHARS} 个字"
        )));
    }
    Ok(())
}

fn derive(passphrase: &str, salt: &[u8], iterations: u32) -> AppResult<LessSafeKey> {
    let iterations =
        NonZeroU32::new(iterations).ok_or_else(|| AppError::Other("迭代次数不对".into()))?;
    let mut key = [0u8; 32];
    pbkdf2::derive(
        pbkdf2::PBKDF2_HMAC_SHA256,
        iterations,
        salt,
        passphrase.as_bytes(),
        &mut key,
    );
    Ok(LessSafeKey::new(
        UnboundKey::new(&CHACHA20_POLY1305, &key).expect("32-byte key"),
    ))
}

/// 用同步密码把主密钥包成密钥文件。`created_at` 沿用旧文件的（改密码时）。
pub fn wrap(
    key_id: KeyId,
    master: &MasterKey,
    passphrase: &str,
    iterations: u32,
    created_at: i64,
    now: i64,
) -> AppResult<KeyFile> {
    check_passphrase(passphrase)?;
    let salt: [u8; 16] = random()?;
    let mut file = KeyFile {
        format: KEY_FILE_FORMAT.into(),
        version: 1,
        key_id: hex(&key_id),
        kdf: Kdf {
            name: KDF_NAME.into(),
            iterations,
            salt: b64().encode(salt),
        },
        wrapped_key: String::new(),
        created_at,
        updated_at: now,
    };
    let key = derive(passphrase, &salt, iterations)?;
    let nonce: [u8; NONCE_LEN] = random()?;
    let mut body = master.to_vec();
    key.seal_in_place_append_tag(
        Nonce::assume_unique_for_key(nonce),
        Aad::from(file.aad()),
        &mut body,
    )
    .map_err(|_| AppError::Other("加密失败".into()))?;
    let mut wrapped = nonce.to_vec();
    wrapped.extend_from_slice(&body);
    file.wrapped_key = b64().encode(wrapped);
    Ok(file)
}

/// 用同步密码解出主密钥。密码不对返回「同步密码不对」。
pub fn unwrap(file: &KeyFile, passphrase: &str) -> AppResult<(KeyId, MasterKey)> {
    let unsupported =
        || AppError::Config("网盘上的加密设置是更新版本的应用写的：先把这台设备升到最新版".into());
    if file.format != KEY_FILE_FORMAT || file.version != 1 || file.kdf.name != KDF_NAME {
        return Err(unsupported());
    }
    if file.kdf.iterations < MIN_ITERATIONS {
        return Err(AppError::Config(
            "网盘上的加密设置不对（迭代次数被改小了）".into(),
        ));
    }
    let key_id = file.key_id().ok_or_else(unsupported)?;
    let salt = b64().decode(&file.kdf.salt).map_err(|_| unsupported())?;
    let wrapped = b64().decode(&file.wrapped_key).map_err(|_| unsupported())?;
    if wrapped.len() != NONCE_LEN + 32 + TAG_LEN {
        return Err(unsupported());
    }
    let key = derive(passphrase, &salt, file.kdf.iterations)?;
    let nonce: [u8; NONCE_LEN] = wrapped[..NONCE_LEN].try_into().expect("nonce length");
    let mut body = wrapped[NONCE_LEN..].to_vec();
    let master = key
        .open_in_place(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(file.aad()),
            &mut body,
        )
        .map_err(|_| AppError::Config("同步密码不对".into()))?;
    let master: MasterKey = master.try_into().map_err(|_| unsupported())?;
    Ok((key_id, master))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sealer() -> Sealer {
        let (id, key) = new_master_key().unwrap();
        Sealer::new(id, &key)
    }

    #[test]
    fn sealed_files_round_trip_and_reject_tampering() {
        let sealer = sealer();
        let plain = b"[{\"recordType\":\"Note\"}]";
        let sealed = sealer.seal(plain).unwrap();
        assert!(is_sealed(&sealed));
        assert_eq!(sealed.len(), plain.len() + OVERHEAD);
        assert_eq!(key_id_of(&sealed), Some(sealer.key_id()));
        assert_eq!(
            sealer.open(&sealed).unwrap(),
            b"[{\"recordType\":\"Note\"}]"
        );
        // 同样的内容每次加密结果都不一样（随机 nonce）。
        assert_ne!(sealer.seal(b"x").unwrap(), sealer.seal(b"x").unwrap());

        let mut flipped = sealed.clone();
        *flipped.last_mut().unwrap() ^= 1;
        assert!(sealer.open(&flipped).is_err());
        let mut header = sealed.clone();
        header[HEADER_LEN] ^= 1;
        assert!(sealer.open(&header).is_err());
        // 另一把密钥：说清楚是密钥换过了。
        let other = self::sealer();
        let error = other.open(&sealed).unwrap_err().to_string();
        assert!(error.contains("另一把密钥"), "{error}");
    }

    #[test]
    fn plaintext_passes_through_and_sealed_needs_a_key() {
        assert_eq!(open_any(None, b"{\"a\":1}".to_vec()).unwrap(), b"{\"a\":1}");
        let sealer = sealer();
        let sealed = sealer.seal(b"secret").unwrap();
        assert!(open_any(None, sealed.clone())
            .unwrap_err()
            .to_string()
            .contains("同步密码"));
        assert_eq!(open_any(Some(&sealer), sealed).unwrap(), b"secret");
        assert!(!is_sealed(b"[]"));
    }

    #[test]
    fn key_file_unwraps_only_with_the_right_passphrase() {
        let (id, master) = new_master_key().unwrap();
        let file = wrap(id, &master, "correct horse", DEFAULT_ITERATIONS, 5, 5).unwrap();
        assert_eq!(file.key_id, hex(&id));
        assert_eq!(unwrap(&file, "correct horse").unwrap(), (id, master));
        assert_eq!(
            unwrap(&file, "wrong horse!").unwrap_err().to_string(),
            "config error: 同步密码不对"
        );
        // 有人把迭代次数改了：认证失败（或低于下限直接拒绝）。
        let mut weakened = file.clone();
        weakened.kdf.iterations += 1;
        assert!(unwrap(&weakened, "correct horse").is_err());
        // 改密码：同一把主密钥换一层包装。
        let rewrapped = wrap(
            id,
            &master,
            "battery staple",
            DEFAULT_ITERATIONS,
            file.created_at,
            9,
        )
        .unwrap();
        assert_eq!(unwrap(&rewrapped, "battery staple").unwrap(), (id, master));
        assert!(unwrap(&rewrapped, "correct horse").is_err());
        assert!(wrap(id, &master, "short", DEFAULT_ITERATIONS, 0, 0).is_err());
        // 序列化往返。
        let json = serde_json::to_string(&file).unwrap();
        assert!(json.contains("\"keyId\""));
        assert_eq!(serde_json::from_str::<KeyFile>(&json).unwrap(), file);
    }

    #[test]
    fn part_names_depend_on_the_key() {
        let a = sealer();
        let b = sealer();
        assert_eq!(a.part_name(b"x"), a.part_name(b"x"));
        assert_ne!(a.part_name(b"x"), b.part_name(b"x"));
        assert_eq!(a.part_name(b"x").len(), 24);
        assert_eq!(unhex::<2>("0aff"), Some([10, 255]));
        assert_eq!(unhex::<2>("0af"), None);
    }
}
