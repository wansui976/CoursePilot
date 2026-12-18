//! 扫码登录拿到的 B 站 Cookie：解析 `Set-Cookie`、写成 yt-dlp 认的 Netscape
//! cookies.txt、判断已存 cookies 文件里的登录 Cookie 是否过期。
//!
//! 这里只用标准库、不碰网络，方便单独测；请求在上一层 `bilibili_login`。

/// 网页扫码轮询接口 `data.code` 的含义（bilibili-API-collect「二维码登录」一节）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PollState {
    /// 86101：还没扫。
    Waiting,
    /// 86090：扫了，等手机上点确认。
    Scanned,
    /// 86038：二维码失效（超时或已被用过），得重新生成。
    Expired,
    /// 0：手机上确认了，这次响应带着登录 Cookie。
    Confirmed,
    /// 文档里没有的码：原样带出去，界面当错误显示。
    Other(i64),
}

pub fn poll_state(code: i64) -> PollState {
    match code {
        0 => PollState::Confirmed,
        86101 => PollState::Waiting,
        86090 => PollState::Scanned,
        86038 => PollState::Expired,
        other => PollState::Other(other),
    }
}

/// 一条要写进 cookies.txt 的 Cookie。`expires` 是 Unix 秒；写文件前一定是正数
/// （会话 Cookie 在 yt-dlp 读取 cookies.txt 时可能被当成已丢弃）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cookie {
    pub name: String,
    pub value: String,
    pub domain: String,
    pub path: String,
    pub secure: bool,
    pub expires: i64,
}

/// 下载、字幕、收藏夹都要的三条；缺一条就当这次登录没拿全。
pub const REQUIRED_COOKIES: [&str; 3] = ["SESSDATA", "bili_jct", "DedeUserID"];

const DEFAULT_DOMAIN: &str = ".bilibili.com";
/// 响应里没给过期时间时的兜底：一个月后重新扫一次。
const FALLBACK_LIFETIME_SECS: i64 = 30 * 24 * 3600;

/// Cookie 只能落在 bilibili.com 及其子域；别的域一律不收。
fn is_bilibili_domain(domain: &str) -> bool {
    let bare = domain.trim_start_matches('.');
    bare == "bilibili.com" || bare.ends_with(".bilibili.com")
}

/// cookies.txt 是按制表符分列、按行分条的：名字或值里带这些字符会把文件写坏。
fn is_clean_field(value: &str) -> bool {
    !value.is_empty() && !value.chars().any(|c| c.is_control() || c == ' ')
}

/// 解析一条 `Set-Cookie` 头。值为空或 `Max-Age<=0`（服务端在删 Cookie）、
/// 不属于 bilibili.com、名字/值里带控制字符的都返回 None。
pub fn parse_set_cookie(header: &str, now: i64) -> Option<Cookie> {
    let mut parts = header.split(';');
    let (name, value) = parts.next()?.split_once('=')?;
    let (name, value) = (name.trim(), value.trim());
    if !is_clean_field(name) || !is_clean_field(value) {
        return None;
    }
    let mut cookie = Cookie {
        name: name.to_string(),
        value: value.to_string(),
        domain: DEFAULT_DOMAIN.to_string(),
        path: "/".to_string(),
        secure: false,
        expires: 0,
    };
    let mut max_age: Option<i64> = None;
    let mut expires_at: Option<i64> = None;
    for attr in parts {
        let (key, val) = match attr.split_once('=') {
            Some((key, val)) => (key.trim(), val.trim()),
            None => (attr.trim(), ""),
        };
        match key.to_ascii_lowercase().as_str() {
            "domain" if !val.is_empty() => {
                cookie.domain = format!(".{}", val.trim_start_matches('.').to_ascii_lowercase());
            }
            "path" if val.starts_with('/') && is_clean_field(val) => cookie.path = val.to_string(),
            "secure" => cookie.secure = true,
            "expires" => {
                if let Some(at) = parse_http_date(val) {
                    expires_at = Some(at);
                }
            }
            "max-age" => max_age = val.parse().ok(),
            _ => {}
        }
    }
    if !is_bilibili_domain(&cookie.domain) {
        return None;
    }
    // Max-Age 优先于 Expires（RFC 6265 5.3 第 3 步）；两样都没给就用兜底寿命。
    cookie.expires = match (max_age, expires_at) {
        (Some(age), _) => now.saturating_add(age),
        (None, Some(at)) => at,
        (None, None) => now + FALLBACK_LIFETIME_SECS,
    };
    // 已经过期（含 Max-Age<=0）的 Set-Cookie 是服务端在删 Cookie。
    (cookie.expires > now).then_some(cookie)
}

/// 把一次响应里所有 `Set-Cookie` 收成列表；同名的后一条覆盖前一条。
pub fn collect_set_cookies<'a>(
    headers: impl IntoIterator<Item = &'a str>,
    now: i64,
) -> Vec<Cookie> {
    let mut out: Vec<Cookie> = Vec::new();
    for header in headers {
        if let Some(cookie) = parse_set_cookie(header, now) {
            out.retain(|existing| existing.name != cookie.name);
            out.push(cookie);
        }
    }
    out
}

/// 兜底：轮询成功时 `data.url` 是跨域登录链接，查询串里也带着登录 Cookie
/// （`DedeUserID`、`DedeUserID__ckMd5`、`SESSDATA`、`bili_jct`，`Expires` 是过期时刻）。
/// 只在 `Set-Cookie` 没拿全时补缺，值按原样使用，不做解码。
pub fn cookies_from_cross_domain_url(url: &str, now: i64) -> Vec<Cookie> {
    const NAMES: [&str; 4] = ["DedeUserID", "DedeUserID__ckMd5", "SESSDATA", "bili_jct"];
    let Some((_, query)) = url.split_once('?') else {
        return Vec::new();
    };
    let query = query.split('#').next().unwrap_or("");
    let pairs: Vec<(&str, &str)> = query
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .collect();
    let expires = pairs
        .iter()
        .find(|(key, _)| *key == "Expires")
        .and_then(|(_, value)| value.parse::<i64>().ok())
        .filter(|at| *at > now)
        .unwrap_or(now + FALLBACK_LIFETIME_SECS);
    pairs
        .iter()
        .filter(|(key, value)| NAMES.contains(key) && is_clean_field(value))
        .map(|(key, value)| Cookie {
            name: key.to_string(),
            value: value.to_string(),
            domain: DEFAULT_DOMAIN.to_string(),
            path: "/".to_string(),
            secure: *key == "SESSDATA",
            expires,
        })
        .collect()
}

/// 把 `extra` 里 `base` 没有的 Cookie 补进去（不覆盖已有的）。
pub fn fill_missing(base: &mut Vec<Cookie>, extra: Vec<Cookie>) {
    for cookie in extra {
        if !base.iter().any(|existing| existing.name == cookie.name) {
            base.push(cookie);
        }
    }
}

/// 还缺哪几条必需的登录 Cookie。
pub fn missing_required(cookies: &[Cookie]) -> Vec<&'static str> {
    REQUIRED_COOKIES
        .iter()
        .copied()
        .filter(|name| !cookies.iter().any(|cookie| cookie.name == *name))
        .collect()
}

/// 写成 Netscape cookies.txt（yt-dlp `--cookies` 与 `bilibili_extra` 都读这种格式）。
pub fn netscape_file(cookies: &[Cookie]) -> String {
    let mut out = String::from(
        "# Netscape HTTP Cookie File\n# Generated by CoursePilot Bilibili QR login. Keep this file private.\n",
    );
    for cookie in cookies {
        let subdomains = if cookie.domain.starts_with('.') {
            "TRUE"
        } else {
            "FALSE"
        };
        let secure = if cookie.secure { "TRUE" } else { "FALSE" };
        out.push_str(&format!(
            "{}\t{}\t{}\t{}\t{}\t{}\t{}\n",
            cookie.domain,
            subdomains,
            cookie.path,
            secure,
            cookie.expires,
            cookie.name,
            cookie.value
        ));
    }
    out
}

/// cookies.txt 里 `SESSDATA` 的过期时刻（Unix 秒）。没有这一条、或过期列写的是 0
/// （会话 Cookie）时返回 None。
pub fn sessdata_expiry(content: &str) -> Option<i64> {
    content.lines().find_map(|line| {
        let line = line.strip_prefix("#HttpOnly_").unwrap_or(line);
        if line.starts_with('#') {
            return None;
        }
        let cols: Vec<&str> = line.split('\t').collect();
        if cols.len() < 7 || cols[5].trim() != "SESSDATA" {
            return None;
        }
        cols[4].trim().parse::<i64>().ok().filter(|at| *at > 0)
    })
}

/// 文件里的 SESSDATA 是否已经过期。没有 SESSDATA 的文件这里不下结论（返回 false），
/// 交给 nav 接口去查登录态。
pub fn login_cookie_expired(content: &str, now: i64) -> bool {
    sessdata_expiry(content).is_some_and(|at| at <= now)
}

/// 解析 `Expires` 里的 HTTP 日期：`Sat, 04 Mar 2023 07:30:09 GMT`，
/// 也认老式的 `Sat, 04-Mar-2023 07:30:09 GMT`。只认 GMT。
pub fn parse_http_date(value: &str) -> Option<i64> {
    let rest = value.split_once(',').map_or(value, |(_, rest)| rest).trim();
    let tokens: Vec<&str> = rest
        .split(|c: char| c == ' ' || c == '-')
        .filter(|token| !token.is_empty())
        .collect();
    let [day, month, year, time, zone] = tokens.as_slice() else {
        return None;
    };
    if !zone.eq_ignore_ascii_case("GMT") && !zone.eq_ignore_ascii_case("UTC") {
        return None;
    }
    let day: i64 = day.parse().ok()?;
    let month = month_number(month)?;
    let mut year: i64 = year.parse().ok()?;
    if year < 100 {
        year += if year < 70 { 2000 } else { 1900 };
    }
    let mut hms = time.split(':').map(|part| part.parse::<i64>().ok());
    let (hour, minute, second) = (hms.next()??, hms.next()??, hms.next()??);
    if hms.next().is_some() || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    Some(days_from_civil(year, month, day) * 86_400 + hour * 3600 + minute * 60 + second)
}

fn month_number(name: &str) -> Option<i64> {
    const MONTHS: [&str; 12] = [
        "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
    ];
    let lower = name.to_ascii_lowercase();
    MONTHS
        .iter()
        .position(|month| lower.starts_with(month))
        .map(|index| index as i64 + 1)
}

/// 公历日期到 1970-01-01 起的天数（Howard Hinnant 的 days_from_civil）。
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let month_from_march = (month + 9) % 12;
    let day_of_year = (153 * month_from_march + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2023-03-04 07:30:09 GMT，文档示例里那几条 Set-Cookie 的过期时刻。
    const DOC_EXPIRES: i64 = 1_677_915_009;
    /// 文档示例响应的时刻（2022-09-05），早于上面的过期时刻。
    const DOC_NOW: i64 = 1_662_363_009;

    #[test]
    fn maps_poll_codes_from_the_docs() {
        assert_eq!(poll_state(86101), PollState::Waiting);
        assert_eq!(poll_state(86090), PollState::Scanned);
        assert_eq!(poll_state(86038), PollState::Expired);
        assert_eq!(poll_state(0), PollState::Confirmed);
        assert_eq!(poll_state(-1), PollState::Other(-1));
    }

    #[test]
    fn parses_http_dates() {
        assert_eq!(
            parse_http_date("Sat, 04 Mar 2023 07:30:09 GMT"),
            Some(DOC_EXPIRES)
        );
        assert_eq!(
            parse_http_date("Sat, 04-Mar-2023 07:30:09 GMT"),
            Some(DOC_EXPIRES)
        );
        assert_eq!(parse_http_date("Thu, 01 Jan 1970 00:00:00 GMT"), Some(0));
        // 闰年 2 月 29 日。
        assert_eq!(
            parse_http_date("Thu, 29 Feb 2024 00:00:00 GMT"),
            Some(1_709_164_800)
        );
        assert_eq!(parse_http_date("Sat, 04 Mar 2023 07:30:09 +0800"), None);
        assert_eq!(parse_http_date("not a date"), None);
        assert_eq!(parse_http_date("Sat, 04 Foo 2023 07:30:09 GMT"), None);
    }

    #[test]
    fn parses_the_login_cookies_from_the_docs() {
        let headers = [
            "SESSDATA=abc%2C1677915009%2Cdef*91; Path=/; Domain=bilibili.com; Expires=Sat, 04 Mar 2023 07:30:09 GMT; HttpOnly; Secure",
            "bili_jct=0123456789abcdef; Path=/; Domain=bilibili.com; Expires=Sat, 04 Mar 2023 07:30:09 GMT",
            "DedeUserID=12345; Path=/; Domain=bilibili.com; Expires=Sat, 04 Mar 2023 07:30:09 GMT",
            "DedeUserID__ckMd5=feedface; Path=/; Domain=bilibili.com; Expires=Sat, 04 Mar 2023 07:30:09 GMT",
            "sid=xyz; Path=/; Domain=bilibili.com; Expires=Sat, 04 Mar 2023 07:30:09 GMT",
        ];
        let cookies = collect_set_cookies(headers, DOC_NOW);
        assert_eq!(cookies.len(), 5);
        assert!(missing_required(&cookies).is_empty());
        let sessdata = cookies.iter().find(|c| c.name == "SESSDATA").unwrap();
        assert_eq!(sessdata.value, "abc%2C1677915009%2Cdef*91");
        assert_eq!(sessdata.domain, ".bilibili.com");
        assert_eq!(sessdata.path, "/");
        assert!(sessdata.secure);
        assert_eq!(sessdata.expires, DOC_EXPIRES);
        assert!(
            !cookies
                .iter()
                .find(|c| c.name == "bili_jct")
                .unwrap()
                .secure
        );
    }

    #[test]
    fn skips_deleted_foreign_and_malformed_cookies() {
        let now = DOC_NOW;
        assert_eq!(parse_set_cookie("SESSDATA=; Path=/", now), None);
        assert_eq!(parse_set_cookie("SESSDATA=x; Max-Age=0", now), None);
        assert_eq!(
            parse_set_cookie("SESSDATA=x; Expires=Thu, 01 Jan 1970 00:00:00 GMT", now),
            None
        );
        assert_eq!(
            parse_set_cookie("SESSDATA=x; Domain=example.com", now),
            None
        );
        assert_eq!(
            parse_set_cookie("SESSDATA=x; Domain=evilbilibili.com", now),
            None
        );
        assert_eq!(parse_set_cookie("SESSDATA=a\tb", now), None);
        assert_eq!(parse_set_cookie("no-equals-sign", now), None);
        let sub = parse_set_cookie("a=b; Domain=passport.bilibili.com", now).unwrap();
        assert_eq!(sub.domain, ".passport.bilibili.com");
    }

    #[test]
    fn max_age_wins_and_missing_expiry_gets_a_fallback() {
        let now = 1_000_000;
        let cookie = parse_set_cookie(
            "a=b; Max-Age=60; Expires=Sat, 04 Mar 2023 07:30:09 GMT",
            now,
        )
        .unwrap();
        assert_eq!(cookie.expires, now + 60);
        let session = parse_set_cookie("a=b", now).unwrap();
        assert_eq!(session.expires, now + FALLBACK_LIFETIME_SECS);
    }

    #[test]
    fn later_duplicates_replace_earlier_ones() {
        let cookies = collect_set_cookies(["a=1", "b=2", "a=3"], 0);
        assert_eq!(cookies.len(), 2);
        assert_eq!(cookies.iter().find(|c| c.name == "a").unwrap().value, "3");
    }

    #[test]
    fn falls_back_to_the_cross_domain_url() {
        let url = "https://passport.biligame.com/x/passport-login/web/crossDomain?DedeUserID=12345&DedeUserID__ckMd5=feedface&Expires=1677915009&SESSDATA=abc%2C1%2Cdef&bili_jct=0123&gourl=https%3A%2F%2Fwww.bilibili.com";
        let from_url = cookies_from_cross_domain_url(url, DOC_NOW);
        assert_eq!(from_url.len(), 4);
        assert!(from_url.iter().all(|c| c.expires == DOC_EXPIRES));
        assert_eq!(
            from_url
                .iter()
                .find(|c| c.name == "SESSDATA")
                .unwrap()
                .value,
            "abc%2C1%2Cdef"
        );

        let mut cookies = collect_set_cookies(["sid=xyz", "bili_jct=from-header"], DOC_NOW);
        assert_eq!(missing_required(&cookies), vec!["SESSDATA", "DedeUserID"]);
        fill_missing(&mut cookies, from_url);
        assert!(missing_required(&cookies).is_empty());
        // 头里已有的不被查询串覆盖。
        assert_eq!(
            cookies.iter().find(|c| c.name == "bili_jct").unwrap().value,
            "from-header"
        );
        assert!(cookies_from_cross_domain_url("https://example.com/no-query", 0).is_empty());
    }

    #[test]
    fn writes_a_netscape_file_the_existing_reader_understands() {
        let cookies = collect_set_cookies(
            [
                "SESSDATA=s%2C1; Domain=bilibili.com; Path=/; Expires=Sat, 04 Mar 2023 07:30:09 GMT; Secure",
                "bili_jct=j; Domain=bilibili.com; Path=/; Expires=Sat, 04 Mar 2023 07:30:09 GMT",
            ],
            DOC_NOW,
        );
        let file = netscape_file(&cookies);
        assert!(file.starts_with("# Netscape HTTP Cookie File\n"));
        assert!(file.contains(".bilibili.com\tTRUE\t/\tTRUE\t1677915009\tSESSDATA\ts%2C1\n"));
        assert!(file.contains(".bilibili.com\tTRUE\t/\tFALSE\t1677915009\tbili_jct\tj\n"));
        assert_eq!(sessdata_expiry(&file), Some(DOC_EXPIRES));
        assert!(!login_cookie_expired(&file, DOC_NOW));
        assert!(login_cookie_expired(&file, DOC_EXPIRES));
    }

    #[test]
    fn reads_expiry_from_browser_exported_files() {
        let exported = "# Netscape HTTP Cookie File\n\
            #HttpOnly_.bilibili.com\tTRUE\t/\tTRUE\t1700000000\tSESSDATA\tx\n\
            .bilibili.com\tTRUE\t/\tFALSE\t1700000000\tbili_jct\ty\n";
        assert_eq!(sessdata_expiry(exported), Some(1_700_000_000));
        let session_only = ".bilibili.com\tTRUE\t/\tTRUE\t0\tSESSDATA\tx\n";
        assert_eq!(sessdata_expiry(session_only), None);
        assert!(!login_cookie_expired(session_only, i64::MAX));
        assert!(!login_cookie_expired("# empty\n", 0));
    }
}
