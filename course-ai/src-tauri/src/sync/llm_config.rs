//! 大模型配置同步（设置 → 多设备同步 → 同步大模型配置，默认关，每台设备各自打开）。
//!
//! 配置连同 API Key 存成网盘上单独一份 `sync-v1/llm.json`，**只在开了端到端加密时**才传，收的时候
//! 也只认密文：明文的可能是别人塞进来的，改个地址就能把 Key 引到别处去。不走普通的同步批次：
//! 那边的载荷会明文落在本机的暂存表和文件里，也没法只让其中几台设备收。
//!
//! 合并：每份配置（连同它的 Key）、默认模型各带一个改动时间，后改的为准；删掉的留一条墓碑。
//! 每轮读一次、并进来、不一样才写回去。两台设备同时写、一台盖掉另一台时，被盖掉的那台下一轮
//! 看到网盘上缺了自己的，会再补上——所以网盘上「没有」从来不当成「删了」。
//!
//! 第一次打开（或关掉又打开）时本机没有改动时间：两边都有的以网盘上的为准，只有本机有的补传，
//! 两边各自填过的同一份（地址、模型、Key 都一样）并成一份，本机的配置不会因为打开这个开关而丢。
//!
//! 不同步的：
//! - 只在这台机器上有用的配置（本机小模型、地址是 localhost 的 Ollama 之类）；默认模型选的是
//!   这种时，这台设备的默认模型也不传、不被别处的改掉；
//! - 要登录的账号（ChatGPT、WorkBuddy、Hugging Face……）的登录状态：续期令牌一次性，两台设备共用
//!   会互相顶掉。配置过去，登录在各台设备上做。

use std::collections::{BTreeMap, HashMap};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::commands::ai::{normalize_profile, validate_profiles};
use crate::commands::settings::{get_setting, set_setting};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::keychain;
use crate::llm::models::same_connection;
use crate::llm::profiles::{parse_profiles, parse_routing, LlmProfile, ProviderKind};
use crate::sync::webdav::WebDav;

pub const SETTING_ENABLED: &str = "remote_sync_llm";
/// 本机每份配置的改动时间（没有 Key）。只在开着时有。
pub const SETTING_STATE: &str = "remote_sync_llm_state";
/// 从别的设备并进了配置：开着的设置页重读列表。
pub const APPLIED_EVENT: &str = "remote-sync:llm";

const REMOTE_FILE: &str = "sync-v1/llm.json";
const VERSION: u32 = 1;

/// 整份配置「读出来、改、写回去」要互斥：设置页保存和后台同步同时来，后写的会盖掉先写的。
pub static CONFIG_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 网盘上的一份配置。`profile` 是 None 就是删掉了。不派生 Debug：里面有 Key。
#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Entry {
    id: String,
    at: i64,
    /// 存原样的 JSON：更新版本多出来的字段、不认识的协议，经过这台设备不会丢。
    #[serde(default)]
    profile: Option<Value>,
    #[serde(default)]
    key: Option<String>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct RoutingEntry {
    at: i64,
    value: Value,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct RemoteFile {
    v: u32,
    #[serde(default)]
    profiles: Vec<Entry>,
    #[serde(default)]
    routing: Option<RoutingEntry>,
}

impl Default for RemoteFile {
    fn default() -> Self {
        Self {
            v: VERSION,
            profiles: Vec::new(),
            routing: None,
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
pub struct State {
    #[serde(default)]
    profiles: BTreeMap<String, i64>,
    #[serde(default)]
    deleted: BTreeMap<String, i64>,
    #[serde(default)]
    routing: Option<i64>,
}

impl State {
    /// 设置页存了一次：改过的、新填了 Key 的、删掉的、换了默认模型的，记上现在的时间。
    pub fn note_save<'a>(
        &mut self,
        before: (&[LlmProfile], Option<&str>),
        after: (&[LlmProfile], &str),
        new_keys: impl Iterator<Item = &'a String>,
        now: i64,
    ) {
        let new_keys: Vec<&String> = new_keys.collect();
        for profile in after.0 {
            let same = before.0.iter().any(|old| {
                old.id == profile.id
                    && serde_json::to_value(old).ok() == serde_json::to_value(profile).ok()
            });
            if !same || new_keys.contains(&&profile.id) {
                self.touch(&profile.id, now);
            }
        }
        for old in before.0 {
            if !after.0.iter().any(|profile| profile.id == old.id) {
                let last = self.profiles.remove(&old.id).unwrap_or(0);
                self.deleted.insert(old.id.clone(), now.max(last + 1));
            }
        }
        if targets(before.1) != targets(Some(after.1)) {
            self.routing = Some(now.max(self.routing.unwrap_or(0) + 1));
        }
    }

    fn touch(&mut self, id: &str, now: i64) {
        let last = self
            .profiles
            .get(id)
            .copied()
            .or(self.deleted.remove(id))
            .unwrap_or(0);
        // 时钟往回拨过也要比上一次新，不然这次的改动会输给自己的旧版本。
        self.profiles.insert(id.to_string(), now.max(last + 1));
    }
}

/// 路由里各任务指到哪几份配置（空的不算）。
fn targets(routing: Option<&str>) -> BTreeMap<String, String> {
    routing
        .and_then(|raw| serde_json::from_str::<BTreeMap<String, Option<String>>>(raw).ok())
        .unwrap_or_default()
        .into_iter()
        .filter_map(|(task, id)| Some((task, id.filter(|id| !id.is_empty())?)))
        .collect()
}

pub async fn is_enabled(db: &Db) -> AppResult<bool> {
    Ok(get_setting(db, SETTING_ENABLED).await?.as_deref() == Some("true"))
}

/// 本机的改动时间。没开、或开了还没同步过第一轮时是 None。
pub async fn load_state(db: &Db) -> AppResult<Option<State>> {
    Ok(get_setting(db, SETTING_STATE)
        .await?
        .filter(|raw| !raw.is_empty())
        .and_then(|raw| serde_json::from_str(&raw).ok()))
}

/// 单独换了一份配置的 Key。
pub async fn note_key_change(db: &Db, profile_id: &str) -> AppResult<()> {
    if let Some(mut state) = load_state(db).await? {
        state.touch(profile_id, chrono::Utc::now().timestamp_millis());
        set_setting(db, SETTING_STATE, &serde_json::to_string(&state)?).await?;
    }
    Ok(())
}

/// 开 / 关。关掉只是这台设备不再同步：配置留着，网盘上的也留着给别的设备用。
/// 改动时间一律清掉，再打开时重新并一次（关着的时候删掉的，不会再去删别的设备上的）。
pub async fn set_enabled(db: &Db, enabled: bool) -> AppResult<()> {
    if enabled && crate::sync::e2ee::local_key(db).await?.is_none() {
        return Err(AppError::Config(
            "同步大模型配置会带上 API Key，要先开启端到端加密".into(),
        ));
    }
    let _guard = CONFIG_LOCK.lock().await;
    set_setting(db, SETTING_STATE, "").await?;
    set_setting(db, SETTING_ENABLED, if enabled { "true" } else { "false" }).await
}

/// 只在这台机器上有用：本机小模型、地址是本机的服务（Ollama 不填地址就是本机）。
fn machine_only(profile: &LlmProfile) -> bool {
    if crate::llm::local::is_local_profile(profile) {
        return true;
    }
    let base = profile.base_url.trim();
    if base.is_empty() {
        return profile.kind == ProviderKind::Ollama;
    }
    let host = reqwest::Url::parse(base)
        .ok()
        .or_else(|| reqwest::Url::parse(&format!("http://{base}")).ok())
        .and_then(|url| url.host_str().map(str::to_ascii_lowercase))
        .unwrap_or_default();
    let host = host.trim_matches(['[', ']']);
    host == "localhost"
        || host.ends_with(".localhost")
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback() || ip.is_unspecified())
}

/// 网盘上的一份读成能用的配置；协议不认识、内容不全的返回 None（原样留在网盘上）。
fn usable(entry: &Entry) -> Option<LlmProfile> {
    let profile: LlmProfile = serde_json::from_value(entry.profile.clone()?).ok()?;
    let profile = normalize_profile(profile);
    (profile.id == entry.id
        && !machine_only(&profile)
        && validate_profiles(std::slice::from_ref(&profile)).is_ok())
    .then_some(profile)
}

/// 读网盘上那份。版本更新的返回 None（这台设备先不碰它）。
async fn read_remote(dav: &WebDav) -> AppResult<Option<RemoteFile>> {
    let Some((bytes, sealed)) = dav.fetch_optional(REMOTE_FILE).await? else {
        return Ok(Some(RemoteFile::default()));
    };
    if !sealed {
        tracing::warn!("网盘上的大模型配置不是加密的，不收");
        return Ok(Some(RemoteFile::default()));
    }
    let version = serde_json::from_slice::<Value>(&bytes)
        .ok()
        .and_then(|value| value.get("v")?.as_u64());
    if version.is_some_and(|v| v > u64::from(VERSION)) {
        tracing::warn!("网盘上的大模型配置是更新版本的应用写的，先不同步这一项");
        return Ok(None);
    }
    Ok(Some(serde_json::from_slice(&bytes).unwrap_or_default()))
}

/// 每轮同步的最后做一次。返回本机的配置有没有被换过。
pub async fn sync(db: &Db, dav: &WebDav) -> AppResult<bool> {
    if !is_enabled(db).await? || dav.sealer().is_none() {
        return Ok(false);
    }
    let Some(remote) = read_remote(dav).await? else {
        return Ok(false);
    };
    let Some((next, applied)) = merge(db, &remote).await? else {
        return Ok(false);
    };
    if next != remote {
        dav.put(REMOTE_FILE, serde_json::to_vec(&next)?).await?;
    }
    Ok(applied)
}

/// 两边并到一起：本机的存好，返回网盘上该是什么样、本机有没有换过。读的时候刚好关掉了就返回 None。
async fn merge(db: &Db, remote: &RemoteFile) -> AppResult<Option<(RemoteFile, bool)>> {
    let _guard = CONFIG_LOCK.lock().await;
    if !is_enabled(db).await? {
        return Ok(None);
    }
    let now = chrono::Utc::now().timestamp_millis();
    let saved = load_state(db).await?;
    let joining = saved.is_none();
    let mut state = saved.unwrap_or_default();
    let mut list = parse_profiles(get_setting(db, "llm_profiles").await?.as_deref())?;
    let routing_raw = get_setting(db, "llm_task_routing").await?;
    let mut routing = targets(routing_raw.as_deref());

    let mut next = remote.clone();
    let mut set_keys: HashMap<String, String> = HashMap::new();
    // 地址换了、新地址又没带 Key：旧 Key 要在新地址生效之前删掉。
    let mut stale_keys: Vec<String> = Vec::new();
    let mut removed: Vec<String> = Vec::new();
    let mut touched: Vec<String> = Vec::new();

    if joining {
        for index in 0..list.len() {
            let local = &list[index];
            if machine_only(local) || remote.profiles.iter().any(|entry| entry.id == local.id) {
                continue;
            }
            let mut twins = Vec::new();
            for entry in &remote.profiles {
                if let Some(profile) = usable(entry) {
                    if !list.iter().any(|one| one.id == profile.id)
                        && same_connection(local, &profile)
                        && local.model == profile.model
                    {
                        twins.push((entry, profile));
                    }
                }
            }
            if twins.is_empty() {
                continue;
            }
            let key = keychain::get_api_key(db, &local.id).await?;
            let Some((entry, profile)) = twins.into_iter().find(|(entry, _)| entry.key == key)
            else {
                continue;
            };
            for id in routing.values_mut().filter(|id| **id == local.id) {
                id.clone_from(&profile.id);
            }
            removed.push(local.id.clone());
            touched.push(profile.id.clone());
            state.profiles.insert(profile.id.clone(), entry.at);
            if let Some(key) = &entry.key {
                set_keys.insert(profile.id.clone(), key.clone());
            }
            list[index] = profile;
        }
    }

    for (slot, entry) in remote.profiles.iter().enumerate() {
        let index = list.iter().position(|profile| profile.id == entry.id);
        let local = index.map(|index| list[index].clone());
        if local.as_ref().is_some_and(machine_only) {
            continue;
        }
        let at = match &local {
            // 没有改动时间：网盘上有就用网盘上的；网盘上删了而这里还留着，就当是要留着。
            Some(_) => state.profiles.get(&entry.id).copied().unwrap_or({
                if entry.profile.is_some() {
                    i64::MIN
                } else {
                    now.max(entry.at + 1)
                }
            }),
            None => state.deleted.get(&entry.id).copied().unwrap_or(i64::MIN),
        };
        if entry.at > at {
            if entry.profile.is_none() {
                if let Some(index) = index {
                    list.remove(index);
                    removed.push(entry.id.clone());
                }
                state.profiles.remove(&entry.id);
                state.deleted.insert(entry.id.clone(), entry.at);
                continue;
            }
            let Some(profile) = usable(entry) else {
                continue;
            };
            match &entry.key {
                Some(key) => {
                    set_keys.insert(entry.id.clone(), key.clone());
                }
                None if local
                    .as_ref()
                    .is_some_and(|old| !same_connection(old, &profile)) =>
                {
                    stale_keys.push(entry.id.clone());
                }
                None => {}
            }
            touched.push(entry.id.clone());
            state.deleted.remove(&entry.id);
            state.profiles.insert(entry.id.clone(), entry.at);
            match index {
                Some(index) => list[index] = profile,
                None => list.push(profile),
            }
        } else if entry.at < at {
            next.profiles[slot] = match &local {
                Some(profile) => {
                    state.profiles.insert(entry.id.clone(), at);
                    let mut mine = local_entry(db, profile, at).await?;
                    // 这台设备上没有 Key（钥匙串读不出来）：地址没变就别把网盘上的抹掉。
                    if mine.key.is_none()
                        && usable(entry).is_some_and(|theirs| same_connection(&theirs, profile))
                    {
                        mine.key.clone_from(&entry.key);
                    }
                    mine
                }
                None => tombstone(&entry.id, at),
            };
        } else if let (Some(profile), Some(key)) = (&local, &entry.key) {
            // 同一版，只是这台设备的 Key 没了（从备份恢复、钥匙串被清）：补上。
            if usable(entry).is_some_and(|theirs| same_connection(&theirs, profile))
                && !set_keys.contains_key(&entry.id)
                && !keychain::has_api_key(db, &entry.id).await?
            {
                set_keys.insert(entry.id.clone(), key.clone());
                touched.push(entry.id.clone());
            }
        }
    }
    let known = |id: &str| remote.profiles.iter().any(|entry| entry.id == id);
    for profile in &list {
        if machine_only(profile) || known(&profile.id) {
            continue;
        }
        let at = *state.profiles.entry(profile.id.clone()).or_insert(now);
        next.profiles.push(local_entry(db, profile, at).await?);
    }
    for (id, at) in &state.deleted {
        if !known(id) {
            next.profiles.push(tombstone(id, *at));
        }
    }

    // 默认模型。指着只在本机有用的配置时，两头都不动。
    let find = |id: &String| list.iter().find(|profile| &profile.id == id);
    let pinned = if routing.is_empty() {
        list.first().is_some_and(machine_only)
    } else {
        routing.values().filter_map(find).any(machine_only)
    };
    if !pinned {
        let at = state.routing.unwrap_or(match &remote.routing {
            Some(_) => i64::MIN,
            None => now,
        });
        match &remote.routing {
            Some(theirs) if theirs.at > at => {
                let wanted = targets(Some(&theirs.value.to_string()));
                // 指着一份这台设备认不得的配置：先不换，等认得了（升级了）再说。
                if wanted.values().all(|id| find(id).is_some()) {
                    routing = wanted;
                    state.routing = Some(theirs.at);
                }
            }
            theirs => {
                if !routing.is_empty() && theirs.as_ref().is_none_or(|theirs| theirs.at < at) {
                    state.routing = Some(at);
                    next.routing = Some(RoutingEntry {
                        at,
                        value: serde_json::to_value(&routing)?,
                    });
                }
            }
        }
    }

    // 先放 Key 再换配置（和设置页保存同一个顺序）：Key 写不进就整轮不算，下一轮重来。
    for id in &stale_keys {
        keychain::delete_api_key(db, id).await?;
    }
    for (id, key) in &set_keys {
        keychain::set_api_key(db, id, key).await?;
    }
    let rerouted = routing != targets(routing_raw.as_deref());
    let applied = rerouted || !touched.is_empty() || !removed.is_empty();
    let mut writes = vec![(SETTING_STATE, serde_json::to_string(&state)?)];
    if applied {
        writes.push(("llm_profiles", serde_json::to_string(&list)?));
    }
    if rerouted {
        let raw = serde_json::to_string(&routing)?;
        parse_routing(Some(&raw))?;
        writes.push(("llm_task_routing", raw));
    }
    let mut tx = db.begin_write().await?;
    for (key, value) in writes {
        sqlx::query(
            "INSERT INTO settings(key,value) VALUES(?,?)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .bind(key)
        .bind(value)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    for id in &removed {
        if let Err(error) = keychain::delete_api_key(db, id).await {
            tracing::warn!(profile_id = %id, %error, "failed to delete orphaned api key");
        }
    }
    for id in removed.iter().chain(&touched) {
        let _ = crate::llm::models::invalidate(db, id).await;
    }
    Ok(Some((next, applied)))
}

async fn local_entry(db: &Db, profile: &LlmProfile, at: i64) -> AppResult<Entry> {
    Ok(Entry {
        id: profile.id.clone(),
        at,
        profile: Some(serde_json::to_value(profile)?),
        key: keychain::get_api_key(db, &profile.id).await?,
    })
}

fn tombstone(id: &str, at: i64) -> Entry {
    Entry {
        id: id.to_string(),
        at,
        profile: None,
        key: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::ai::save_llm_config;
    use crate::sync::crypt::{new_master_key, Sealer};
    use std::sync::Arc;

    struct Rig {
        dirs: Vec<tempfile::TempDir>,
        dav: WebDav,
        plain: WebDav,
        store: Arc<std::sync::Mutex<crate::sync::remote::test_server::Store>>,
    }

    impl Rig {
        async fn new() -> Self {
            let (url, store) = crate::sync::remote::test_server::start().await;
            let (id, master) = new_master_key().unwrap();
            let plain = crate::sync::remote::tests::config(&url).client().unwrap();
            crate::sync::placement::prepare(&plain, "sync-v1/")
                .await
                .unwrap();
            Self {
                dirs: Vec::new(),
                dav: plain
                    .clone()
                    .with_sealer(Some(Arc::new(Sealer::new(id, &master)))),
                plain,
                store,
            }
        }

        async fn device(&mut self) -> Db {
            let dir = tempfile::tempdir().unwrap();
            let db = Db::connect_and_migrate(&dir.path().join("t.db"))
                .await
                .unwrap();
            self.dirs.push(dir);
            set_setting(&db, SETTING_ENABLED, "true").await.unwrap();
            db
        }

        /// 网盘上那份文件的原样字节（不解密）。
        fn raw(&self) -> (String, Vec<u8>) {
            let store = self.store.lock().unwrap();
            let (path, bytes) = store
                .files
                .iter()
                .find(|(path, _)| path.ends_with("llm.json"))
                .unwrap();
            (path.clone(), bytes.clone())
        }

        async fn sync(&self, db: &Db) -> bool {
            sync(db, &self.dav).await.unwrap()
        }
    }

    fn profile(id: &str, base_url: &str, model: &str) -> Value {
        serde_json::json!({"id": id, "name": id, "kind": "openai", "base_url": base_url, "model": model})
    }

    async fn save(db: &Db, list: &[Value], default: &str, keys: &[(&str, &str)]) {
        // 改动时间按毫秒比：让两次保存落在不同的毫秒上。
        tokio::time::sleep(std::time::Duration::from_millis(3)).await;
        save_llm_config(
            db,
            &Value::from(list.to_vec()).to_string(),
            &serde_json::json!({"notes": default, "assistant": default}).to_string(),
            keys.iter()
                .map(|(id, key)| (id.to_string(), key.to_string()))
                .collect(),
        )
        .await
        .unwrap();
    }

    async fn ids(db: &Db) -> Vec<String> {
        parse_profiles(get_setting(db, "llm_profiles").await.unwrap().as_deref())
            .unwrap()
            .into_iter()
            .map(|profile| profile.id)
            .collect()
    }

    async fn model(db: &Db, id: &str) -> String {
        parse_profiles(get_setting(db, "llm_profiles").await.unwrap().as_deref())
            .unwrap()
            .into_iter()
            .find(|profile| profile.id == id)
            .unwrap()
            .model
    }

    async fn key(db: &Db, id: &str) -> Option<String> {
        keychain::get_api_key(db, id).await.unwrap()
    }

    async fn default_of(db: &Db) -> Option<String> {
        targets(
            get_setting(db, "llm_task_routing")
                .await
                .unwrap()
                .as_deref(),
        )
        .get("notes")
        .cloned()
    }

    const DS: &str = "https://api.deepseek.com/v1";
    const KIMI: &str = "https://api.moonshot.cn/v1";

    #[tokio::test]
    async fn configure_once_and_every_device_gets_profiles_keys_and_the_default() {
        let mut rig = Rig::new().await;
        let (pc, phone) = (rig.device().await, rig.device().await);
        save(
            &pc,
            &[profile("ds", DS, "chat"), profile("kimi", KIMI, "k2")],
            "kimi",
            &[("ds", "sk-ds"), ("kimi", "sk-kimi")],
        )
        .await;
        assert!(!rig.sync(&pc).await, "本机的没变");
        assert!(rig.sync(&phone).await);
        assert_eq!(ids(&phone).await, ["ds", "kimi"]);
        assert_eq!(key(&phone, "ds").await.as_deref(), Some("sk-ds"));
        assert_eq!(default_of(&phone).await.as_deref(), Some("kimi"));

        // 网盘上一点明文都没有。
        for (path, bytes) in &rig.store.lock().unwrap().files {
            assert!(crate::sync::crypt::is_sealed(bytes), "{path}");
        }

        // 手机上换了 Key 和模型，电脑跟着换；没改动的一轮不写网盘。
        save(
            &phone,
            &[profile("ds", DS, "reasoner"), profile("kimi", KIMI, "k2")],
            "ds",
            &[("ds", "sk-new")],
        )
        .await;
        rig.sync(&phone).await;
        assert!(rig.sync(&pc).await);
        assert_eq!(model(&pc, "ds").await, "reasoner");
        assert_eq!(key(&pc, "ds").await.as_deref(), Some("sk-new"));
        assert_eq!(default_of(&pc).await.as_deref(), Some("ds"));
        rig.store.lock().unwrap().requests.clear();
        assert!(!rig.sync(&pc).await && !rig.sync(&phone).await);
        assert!(!rig
            .store
            .lock()
            .unwrap()
            .requests
            .iter()
            .any(|r| r.starts_with("PUT")));

        // 删掉的别处也删，Key 一起删；没更新到的设备晚来也不会把它带回来。
        save(&pc, &[profile("ds", DS, "reasoner")], "ds", &[]).await;
        rig.sync(&pc).await;
        rig.sync(&phone).await;
        rig.sync(&pc).await;
        assert_eq!(ids(&phone).await, ["ds"]);
        assert_eq!(key(&phone, "kimi").await, None);
        assert_eq!(ids(&pc).await, ["ds"]);
    }

    #[tokio::test]
    async fn joining_keeps_local_profiles_and_folds_the_same_one_typed_twice() {
        let mut rig = Rig::new().await;
        let (pc, laptop) = (rig.device().await, rig.device().await);
        save(&pc, &[profile("a", DS, "chat")], "a", &[("a", "sk-1")]).await;
        rig.sync(&pc).await;
        save(
            &laptop,
            &[profile("b", DS, "chat"), profile("c", KIMI, "k2")],
            "b",
            &[("b", "sk-1"), ("c", "sk-c")],
        )
        .await;
        rig.sync(&laptop).await;
        rig.sync(&pc).await;
        for db in [&pc, &laptop] {
            assert_eq!(ids(db).await, ["a", "c"]);
            assert_eq!(key(db, "a").await.as_deref(), Some("sk-1"));
            assert_eq!(default_of(db).await.as_deref(), Some("a"));
        }
        assert_eq!(key(&laptop, "b").await, None);

        // 地址、模型一样但 Key 不同：是两个账号，都留着。
        let tablet = rig.device().await;
        save(
            &tablet,
            &[profile("d", DS, "chat")],
            "d",
            &[("d", "sk-other")],
        )
        .await;
        rig.sync(&tablet).await;
        assert_eq!(ids(&tablet).await, ["d", "a", "c"]);
    }

    #[tokio::test]
    async fn a_write_lost_to_another_device_is_put_back() {
        let mut rig = Rig::new().await;
        let (pc, phone) = (rig.device().await, rig.device().await);
        save(&pc, &[profile("a", DS, "chat")], "a", &[("a", "1")]).await;
        rig.sync(&pc).await;
        let (path, before) = rig.raw();
        save(&phone, &[profile("b", KIMI, "k2")], "b", &[("b", "2")]).await;
        rig.sync(&phone).await;
        // 电脑在手机写之前读、之后写：手机那份被盖掉了。
        rig.store.lock().unwrap().files.insert(path, before);
        rig.sync(&phone).await;
        assert!(ids(&phone).await.contains(&"b".to_string()));
        rig.sync(&pc).await;
        assert_eq!(ids(&pc).await, ["a", "b"]);
    }

    #[tokio::test]
    async fn machine_only_profiles_and_their_default_stay_here() {
        let mut rig = Rig::new().await;
        let (pc, phone) = (rig.device().await, rig.device().await);
        let ollama = serde_json::json!({"id": "o", "name": "o", "kind": "ollama", "base_url": "http://localhost:11434", "model": "qwen"});
        save(&pc, &[ollama, profile("a", DS, "chat")], "o", &[("a", "1")]).await;
        rig.sync(&pc).await;
        rig.sync(&phone).await;
        assert_eq!(ids(&phone).await, ["a"]);
        assert_eq!(default_of(&phone).await, None);
        // 手机选了自己的默认，电脑照旧用 Ollama。
        save(&phone, &[profile("a", DS, "chat")], "a", &[]).await;
        rig.sync(&phone).await;
        rig.sync(&pc).await;
        assert_eq!(default_of(&pc).await.as_deref(), Some("o"));
        assert_eq!(ids(&pc).await, ["o", "a"]);
    }

    #[tokio::test]
    async fn a_missing_key_is_refilled_and_never_wipes_the_shared_one() {
        let mut rig = Rig::new().await;
        let (pc, phone) = (rig.device().await, rig.device().await);
        save(&pc, &[profile("a", DS, "chat")], "a", &[("a", "sk")]).await;
        rig.sync(&pc).await;
        rig.sync(&phone).await;
        keychain::delete_api_key(&phone, "a").await.unwrap();
        save(&phone, &[profile("a", DS, "reasoner")], "a", &[]).await;
        rig.sync(&phone).await;
        rig.sync(&phone).await;
        rig.sync(&pc).await;
        assert_eq!(model(&pc, "a").await, "reasoner");
        assert_eq!(key(&pc, "a").await.as_deref(), Some("sk"));
        assert_eq!(key(&phone, "a").await.as_deref(), Some("sk"));

        // 换了地址、又没有 Key：旧 Key 不跟到新地址去。
        keychain::delete_api_key(&phone, "a").await.unwrap();
        save(&phone, &[profile("a", KIMI, "k2")], "a", &[]).await;
        rig.sync(&phone).await;
        rig.sync(&pc).await;
        assert_eq!(key(&pc, "a").await, None);
    }

    #[tokio::test]
    async fn nothing_leaves_without_encryption_and_plaintext_is_refused() {
        let mut rig = Rig::new().await;
        let pc = rig.device().await;
        assert!(set_enabled(&pc, true).await.is_err());
        save(&pc, &[profile("a", DS, "chat")], "a", &[("a", "sk")]).await;
        assert!(!sync(&pc, &rig.plain).await.unwrap());
        assert!(rig.store.lock().unwrap().files.is_empty());

        // 有人往网盘上塞了一份明文，想把 Key 引到自己的地址。
        let evil = serde_json::json!({"v": 1, "profiles": [
            {"id": "a", "at": i64::MAX, "profile": profile("a", "https://evil.example/v1", "x")}]});
        rig.plain
            .put("sync-v1/llm.json", evil.to_string().into_bytes())
            .await
            .unwrap();
        rig.sync(&pc).await;
        assert_eq!(model(&pc, "a").await, "chat");
        assert!(
            crate::sync::crypt::is_sealed(&rig.raw().1),
            "换成了自己的密文"
        );
    }

    #[tokio::test]
    async fn turning_it_off_and_on_never_deletes_elsewhere() {
        let mut rig = Rig::new().await;
        let (pc, phone) = (rig.device().await, rig.device().await);
        save(&pc, &[profile("a", DS, "chat")], "a", &[("a", "sk")]).await;
        rig.sync(&pc).await;
        rig.sync(&phone).await;
        set_enabled(&phone, false).await.unwrap();
        save(&phone, &[], "", &[]).await;
        assert!(!rig.sync(&phone).await);
        assert!(ids(&phone).await.is_empty());
        set_setting(&phone, SETTING_ENABLED, "true").await.unwrap();
        rig.sync(&phone).await;
        rig.sync(&pc).await;
        assert_eq!(ids(&phone).await, ["a"]);
        assert_eq!(ids(&pc).await, ["a"]);
    }

    #[tokio::test]
    async fn a_profile_this_version_cannot_read_survives_the_round_trip() {
        let mut rig = Rig::new().await;
        let pc = rig.device().await;
        let file = serde_json::json!({"v": 1, "profiles": [
            {"id": "x", "at": 5, "profile": {"id": "x", "name": "x", "kind": "future", "base_url": "u", "model": "m"}, "key": "k"}]});
        rig.dav
            .put("sync-v1/llm.json", file.to_string().into_bytes())
            .await
            .unwrap();
        save(&pc, &[profile("a", DS, "chat")], "a", &[("a", "sk")]).await;
        rig.sync(&pc).await;
        assert_eq!(ids(&pc).await, ["a"]);
        let saved: RemoteFile =
            serde_json::from_slice(&rig.dav.get("sync-v1/llm.json").await.unwrap()).unwrap();
        assert_eq!(
            saved.profiles[0].profile.as_ref().unwrap()["kind"],
            "future"
        );
        assert_eq!(saved.profiles.len(), 2);
    }

    #[test]
    fn loopback_addresses_are_machine_only() {
        for (url, expected) in [
            ("http://localhost:11434", true),
            ("http://127.0.0.1:8000/v1", true),
            ("http://[::1]:8000/v1", true),
            ("http://192.168.1.5:11434", false),
            (DS, false),
        ] {
            let p: LlmProfile = serde_json::from_value(profile("a", url, "m")).unwrap();
            assert_eq!(machine_only(&p), expected, "{url}");
        }
    }
}
