//! B 站网页扫码登录：生成二维码 → 轮询扫码状态 → 拿到登录 Cookie。
//!
//! 流程照 B 站网页端（bilibili-API-collect「二维码登录」一节）：
//! - `GET passport.bilibili.com/x/passport-login/web/qrcode/generate` 拿到二维码内容
//!   `data.url` 和这一次的 `data.qrcode_key`；
//! - `GET .../qrcode/poll?qrcode_key=` 轮询：86101 没扫、86090 扫了没确认、
//!   86038 失效、0 成功。成功的那次响应用 `Set-Cookie` 下发 `SESSDATA`、`bili_jct`、
//!   `DedeUserID` 等；`data.url` 的查询串里也有一份，作兜底。
//!
//! 拿到的 Cookie 只在后端落盘成 cookies.txt（见 `commands::bilibili_login`），
//! 不经 IPC 回到前端。

pub mod session;

use crate::error::{AppError, AppResult};
use serde::Deserialize;
use session::{Cookie, PollState};

const GENERATE_URL: &str = "https://passport.bilibili.com/x/passport-login/web/qrcode/generate";
const POLL_URL: &str = "https://passport.bilibili.com/x/passport-login/web/qrcode/poll";
/// 设备指纹 Cookie（buvid3 / buvid4）。网页端首次访问就会种下，没有它评论等接口
/// 容易被风控；拿不到不影响登录本身。
const SPI_URL: &str = "https://api.bilibili.com/x/frontend/finger/spi";
const REFERER: &str = "https://www.bilibili.com/";
const BROWSER_USER_AGENT: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 \
     (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";
/// 网页端二维码 180 秒后失效（轮询会回 86038）；前端按这个时长给倒计时。
pub const QR_LIFETIME_SECS: u64 = 180;
/// 设备指纹 Cookie 的寿命：和网页端一样按一年算。
const DEVICE_COOKIE_LIFETIME_SECS: i64 = 365 * 24 * 3600;

#[derive(Deserialize)]
struct Envelope<T> {
    code: i64,
    #[serde(default)]
    message: String,
    data: Option<T>,
}

#[derive(Deserialize)]
struct GenerateData {
    url: String,
    qrcode_key: String,
}

#[derive(Deserialize)]
struct PollData {
    #[serde(default)]
    url: String,
    code: i64,
    #[serde(default)]
    message: String,
}

#[derive(Deserialize)]
struct SpiData {
    #[serde(default)]
    b_3: Option<String>,
    #[serde(default)]
    b_4: Option<String>,
}

/// 一次扫码登录：`login_url` 是二维码里编码的内容，`qrcode_key` 用来轮询。
#[derive(Debug, Clone)]
pub struct QrTicket {
    pub login_url: String,
    pub qrcode_key: String,
}

#[derive(Debug)]
pub enum PollOutcome {
    Waiting,
    Scanned,
    Expired,
    /// 登录成功；Cookie 已经补全了必需的三条。
    LoggedIn(Vec<Cookie>),
}

fn now_unix() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or(0)
}

async fn get(url: &str) -> reqwest::RequestBuilder {
    crate::pipeline::request_pacing::pace_url(url).await;
    crate::net_proxy::client()
        .get(url)
        .header("User-Agent", BROWSER_USER_AGENT)
        .header("Referer", REFERER)
        .timeout(std::time::Duration::from_secs(15))
}

fn request_error(error: reqwest::Error) -> AppError {
    AppError::Pipeline(format!("连不上 B 站登录服务：{error}"))
}

/// 二维码轮询用的 key 只会是字母数字；别的内容不往请求里拼。
pub fn is_valid_qrcode_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= 64 && key.chars().all(|c| c.is_ascii_alphanumeric())
}

/// 申请一个新的登录二维码。
pub async fn generate() -> AppResult<QrTicket> {
    let resp = get(GENERATE_URL)
        .await
        .send()
        .await
        .map_err(request_error)?;
    if !resp.status().is_success() {
        return Err(AppError::Pipeline(format!(
            "B 站登录服务返回 HTTP {}",
            resp.status().as_u16()
        )));
    }
    let body: Envelope<GenerateData> = resp.json().await.map_err(request_error)?;
    let data = match (body.code, body.data) {
        (0, Some(data)) => data,
        (code, _) => {
            return Err(AppError::Pipeline(format!(
                "B 站没给出登录二维码（{code}）：{}",
                body.message
            )))
        }
    };
    if !is_valid_qrcode_key(&data.qrcode_key) || !data.url.starts_with("https://") {
        return Err(AppError::Pipeline("B 站返回的登录二维码格式不对".into()));
    }
    Ok(QrTicket {
        login_url: data.url,
        qrcode_key: data.qrcode_key,
    })
}

/// 查一次扫码状态。成功时把登录 Cookie 收齐（再尽力补上设备指纹 Cookie）。
pub async fn poll(qrcode_key: &str) -> AppResult<PollOutcome> {
    if !is_valid_qrcode_key(qrcode_key) {
        return Err(AppError::Config("二维码标识不对，请刷新二维码".into()));
    }
    let resp = get(POLL_URL)
        .await
        .query(&[("qrcode_key", qrcode_key)])
        .send()
        .await
        .map_err(request_error)?;
    if !resp.status().is_success() {
        return Err(AppError::Pipeline(format!(
            "B 站登录服务返回 HTTP {}",
            resp.status().as_u16()
        )));
    }
    let now = now_unix();
    let set_cookies: Vec<String> = resp
        .headers()
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok().map(str::to_owned))
        .collect();
    let body: Envelope<PollData> = resp.json().await.map_err(request_error)?;
    let data = match (body.code, body.data) {
        (0, Some(data)) => data,
        (code, _) => {
            return Err(AppError::Pipeline(format!(
                "查扫码状态失败（{code}）：{}",
                body.message
            )))
        }
    };
    match session::poll_state(data.code) {
        PollState::Waiting => Ok(PollOutcome::Waiting),
        PollState::Scanned => Ok(PollOutcome::Scanned),
        PollState::Expired => Ok(PollOutcome::Expired),
        PollState::Other(code) => Err(AppError::Pipeline(format!(
            "扫码登录出错（{code}）：{}",
            data.message
        ))),
        PollState::Confirmed => {
            let mut cookies =
                session::collect_set_cookies(set_cookies.iter().map(String::as_str), now);
            session::fill_missing(
                &mut cookies,
                session::cookies_from_cross_domain_url(&data.url, now),
            );
            if !session::missing_required(&cookies).is_empty() {
                return Err(AppError::Pipeline(
                    "手机上确认了，但 B 站没返回完整的登录凭证。请刷新二维码再扫一次，或改用导入 cookies.txt"
                        .into(),
                ));
            }
            session::fill_missing(&mut cookies, device_cookies(now).await);
            Ok(PollOutcome::LoggedIn(cookies))
        }
    }
}

/// 尽力拿 buvid3 / buvid4；失败返回空，不影响登录。
async fn device_cookies(now: i64) -> Vec<Cookie> {
    let fetched = async {
        let resp = get(SPI_URL).await.send().await.ok()?;
        let body: Envelope<SpiData> = resp.json().await.ok()?;
        (body.code == 0).then_some(body.data).flatten()
    }
    .await;
    let Some(data) = fetched else {
        return Vec::new();
    };
    [("buvid3", data.b_3), ("buvid4", data.b_4)]
        .into_iter()
        .filter_map(|(name, value)| {
            let value = value?;
            let header = format!("{name}={value}; Domain=bilibili.com; Path=/");
            let mut cookie = session::parse_set_cookie(&header, now)?;
            cookie.expires = now + DEVICE_COOKIE_LIFETIME_SECS;
            Some(cookie)
        })
        .collect()
}

/// 把二维码内容画成 SVG（黑白、带留白），前端直接当图片显示。
pub fn qr_svg(content: &str) -> AppResult<String> {
    use qrcode::render::svg;
    let code = qrcode::QrCode::new(content.as_bytes())
        .map_err(|error| AppError::Pipeline(format!("生成二维码失败：{error}")))?;
    Ok(code
        .render()
        .min_dimensions(240, 240)
        .quiet_zone(true)
        .dark_color(svg::Color("#000000"))
        .light_color(svg::Color("#ffffff"))
        .build())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_alphanumeric_qrcode_keys_are_polled() {
        assert!(is_valid_qrcode_key("0d315a66df5041bc7de214ae03eaf5ab"));
        assert!(!is_valid_qrcode_key(""));
        assert!(!is_valid_qrcode_key("abc&evil=1"));
        assert!(!is_valid_qrcode_key(&"a".repeat(65)));
    }

    #[test]
    fn renders_the_login_url_as_svg() {
        let svg = qr_svg(
            "https://account.bilibili.com/h5/account-h5/auth/scan-web?navhide=1&callback=close&qrcode_key=0d315a66df5041bc7de214ae03eaf5ab&from=",
        )
        .unwrap();
        assert!(svg.contains("<svg"));
        assert!(svg.contains("#000000"));
    }

    #[test]
    fn parses_generate_and_poll_bodies() {
        let generate: Envelope<GenerateData> = serde_json::from_str(
            r#"{"code":0,"message":"0","ttl":1,"data":{"url":"https://account.bilibili.com/h5/account-h5/auth/scan-web?qrcode_key=abc","qrcode_key":"abc"}}"#,
        )
        .unwrap();
        assert_eq!(generate.data.unwrap().qrcode_key, "abc");
        let poll: Envelope<PollData> = serde_json::from_str(
            r#"{"code":0,"message":"0","ttl":1,"data":{"url":"","refresh_token":"","timestamp":0,"code":86101,"message":"未扫码"}}"#,
        )
        .unwrap();
        let data = poll.data.unwrap();
        assert_eq!(session::poll_state(data.code), PollState::Waiting);
        assert_eq!(data.message, "未扫码");
    }
}
