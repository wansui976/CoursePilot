//! 诊断信息出门之前先过滤：Key 和令牌、网址、文件位置、邮箱、长引文都换成记号。
//!
//! 分两道。写日志时过 [`scrub`]：只看文字本身的样子，磁盘上的日志从一开始就不带这些。
//! 导出时再过 [`Known`]：把这台设备上真有的课名、讲名、文件夹名、账号照着库里的名字换掉。
//! 宁可多去掉一截：少一个文件名不影响查问题，多带一个课名出去就收不回来了。

use regex::{Captures, Regex};
use std::sync::LazyLock;

/// 一条日志最长写多少字（服务商偶尔把整页网页当报错回来）。
pub const MAX_CHARS: usize = 800;

const HIDDEN: &str = "‹隐去›";

/// 照原样写主机名的公开服务（含子域名）；别的地址可能是用户自己的服务器，只写「‹地址›」。
/// 国内那批和「国内站点直连」是同一份。
const PUBLIC_HOSTS: &[&str] = &[
    "github.com",
    "githubusercontent.com",
    "openai.com",
    "chatgpt.com",
    "anthropic.com",
    "googleapis.com",
    "google.com",
    "gstatic.com",
    "openrouter.ai",
    "opencode.ai",
    "huggingface.co",
    "hf.co",
    "hf-mirror.com",
    "modelscope.cn",
    "moonshot.ai",
    "siliconflow.com",
    "x.ai",
    "mistral.ai",
    "groq.com",
    "azure.com",
    "youtube.com",
    "googlevideo.com",
    "ytimg.com",
    "npmmirror.com",
    "npmjs.org",
    "jsdelivr.net",
    "open-meteo.com",
    "codebuddy.cn",
    "tencent.com",
    "qoder.com",
    "qoder.com.cn",
    "trae.cn",
    "trae.ai",
    // Trae 国内版的对话接口。
    "mchost.guru",
];

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("写死的正则")
}

static COOKIE: LazyLock<Regex> =
    LazyLock::new(|| regex(r"(?i)\b(set-cookie|cookie)\s*[:=][^\r\n]*"));
static AUTH: LazyLock<Regex> =
    LazyLock::new(|| regex(r#"(?i)\b(bearer|basic)\s+[A-Za-z0-9][^\s"',;，。]{7,}"#));
static KEY_VALUE: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r#"(?i)\b([\w-]*(?:api[-_]?key|access[-_]?key|token|secret|password|passwd|pwd|sessdata|bili_jct|authorization|signature|credential)[\w-]*)("?\s*[:=]\s*"?)([^\s"',;&}，。；]+)"#,
    )
});
static KEY_PREFIX: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r#"\b(?:(?:sk|pk|rk|drt)-|(?:gh[pousr]|github_pat|hf|xai|gsk)_|AIza)[^\s"',;，。；）)」]+"#,
    )
});
static URL: LazyLock<Regex> =
    LazyLock::new(|| regex(r#"(?i)\b([a-z][a-z0-9+.-]*)://([^\s"'<>，。；、）)」』】\]]*)"#));
static EMAIL: LazyLock<Regex> =
    LazyLock::new(|| regex(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"));
static IPV4: LazyLock<Regex> = LazyLock::new(|| regex(r"\b(\d{1,3})(?:\.\d{1,3}){3}\b"));
// 文件名里常有空格，所以一直吃到标点或行尾。
static WINDOWS_PATH: LazyLock<Regex> =
    LazyLock::new(|| regex(r#"(?i)(?:\b[a-z]:[\\/]|\\\\)[^\r\n"'“”「」<>|?*:：；，。]+"#));
static UNIX_PATH: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r#"(?:~|/(?:Users|home|root|Volumes|private|var|tmp|data|storage|sdcard|mnt|media))/[^\r\n"'“”「」<>|:：；，。]*"#,
    )
});
static FILE_NAME: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r#"(?i)[^\s/\\"'“”「」‹›<>|:：；，。（）()\[\]=]+\.(mp4|mkv|flv|mov|avi|webm|m4v|m4a|mp3|wav|aac|flac|pdf|docx?|epub|pptx?|srt|vtt|ass|ssa|md|ics)\b"#,
    )
});
static JSON_TEXT: LazyLock<Regex> =
    LazyLock::new(|| regex(r#""([\w-]+)"\s*:\s*"((?:[^"\\]|\\.)*)""#));
static QUOTED: LazyLock<Regex> =
    LazyLock::new(|| regex(r"「([^「」]{17,})」|“([^“”]{17,})”|『([^『』]{17,})』"));
static WORD: LazyLock<Regex> = LazyLock::new(|| regex(r"[A-Za-z0-9_\-+/=.]{20,}"));

/// 服务商报错里说明原因的那几项：留着，查问题全靠它们。别的长字符串多半是课程内容。
const JSON_KEEP: &[&str] = &[
    "message", "error", "msg", "detail", "reason", "code", "type", "status", "param", "model",
];

/// 只看文字的样子去掉不该带出去的，写日志时就过一遍。
pub fn scrub(text: &str) -> String {
    let text = shorten(text, MAX_CHARS);
    let text = COOKIE.replace_all(&text, |c: &Captures| format!("{}: {HIDDEN}", &c[1]));
    let text = AUTH.replace_all(&text, |c: &Captures| format!("{} {HIDDEN}", &c[1]));
    let text = KEY_VALUE.replace_all(&text, |c: &Captures| {
        // 「max_tokens: 4096」这种是用量，不是令牌。
        if c[3].len() <= 8 && c[3].chars().all(|ch| ch.is_ascii_digit()) {
            return c[0].to_string();
        }
        // 已经去掉过的（「Authorization: Bearer ‹隐去›」）不再改一遍。
        if c[3].eq_ignore_ascii_case("bearer") || c[3].eq_ignore_ascii_case("basic") {
            return c[0].to_string();
        }
        format!("{}{}{HIDDEN}", &c[1], &c[2])
    });
    let text = KEY_PREFIX.replace_all(&text, HIDDEN);
    let text = JSON_TEXT.replace_all(&text, |c: &Captures| {
        let chars = c[2].chars().count();
        if chars <= 16 || JSON_KEEP.contains(&c[1].to_ascii_lowercase().as_str()) {
            c[0].to_string()
        } else {
            format!("\"{}\":\"…{chars} 字…\"", &c[1])
        }
    });
    let text = URL.replace_all(&text, |c: &Captures| url_note(&c[1], &c[2]));
    let text = EMAIL.replace_all(&text, "‹邮箱›");
    let text = IPV4.replace_all(&text, |c: &Captures| {
        if &c[1] == "127" {
            c[0].to_string()
        } else {
            "‹IP›".to_string()
        }
    });
    let text = WINDOWS_PATH.replace_all(&text, |c: &Captures| path_note(&c[0]));
    let text = UNIX_PATH.replace_all(&text, |c: &Captures| path_note(&c[0]));
    let text = FILE_NAME.replace_all(&text, |c: &Captures| {
        // 上面刚换出来的「‹路径.mp4›」不再换一遍。
        if c[0].starts_with("路径.") {
            return c[0].to_string();
        }
        format!("‹文件.{}›", c[1].to_ascii_lowercase())
    });
    let text = QUOTED.replace_all(&text, |c: &Captures| {
        let inner = (1..=3)
            .find_map(|index| c.get(index))
            .map_or("", |m| m.as_str());
        format!("「…{} 字…」", inner.chars().count())
    });
    WORD.replace_all(&text, |c: &Captures| {
        if looks_like_token(&c[0]) {
            HIDDEN.to_string()
        } else {
            c[0].to_string()
        }
    })
    .into_owned()
}

/// 掐头留尾没用：报错的原因几乎都在最前面，太长就只留开头。
pub fn shorten(text: &str, max: usize) -> String {
    let text = text.trim();
    match text.char_indices().nth(max) {
        Some((at, _)) => format!(
            "{}…（后面还有 {} 字）",
            &text[..at],
            text[at..].chars().count()
        ),
        None => text.to_string(),
    }
}

/// 这个主机是公开服务就写出来，本机地址照写，别的只说是哪一类。
pub fn host_note(host: &str) -> String {
    let host = host.trim_matches(['[', ']']).to_ascii_lowercase();
    if host.is_empty() {
        return "‹地址›".into();
    }
    if host == "localhost" || host == "::1" || host.starts_with("127.") || host == "tauri.localhost"
    {
        return host;
    }
    let listed = |list: &[&str]| {
        list.iter().any(|known| {
            host == *known
                || host
                    .strip_suffix(known)
                    .is_some_and(|rest| rest.ends_with('.'))
        })
    };
    if listed(PUBLIC_HOSTS) || listed(crate::net_proxy::DOMESTIC_DIRECT) {
        return host;
    }
    if crate::net_proxy::is_local_host(&host) {
        return "‹内网地址›".into();
    }
    "‹地址›".into()
}

fn url_note(scheme: &str, rest: &str) -> String {
    let scheme = scheme.to_ascii_lowercase();
    // 界面自己的脚本（渲染报错的堆栈）：里面没有用户的东西，留着才对得上是哪一行。
    if scheme == "tauri" || rest.starts_with("tauri.localhost/assets/") {
        return format!("{scheme}://{rest}");
    }
    if !matches!(
        scheme.as_str(),
        "http" | "https" | "ws" | "wss" | "socks5" | "socks5h" | "webdav" | "webdavs"
    ) {
        return format!("{scheme}://{HIDDEN}");
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or("");
    let host = if host_port.starts_with('[') {
        host_port.split(']').next().unwrap_or("")
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    let more = if authority.len() < rest.trim_end_matches('/').len() {
        "/…"
    } else {
        ""
    };
    format!("{scheme}://{}{more}", host_note(host))
}

fn path_note(path: &str) -> String {
    let trimmed = path.trim_end();
    let tail = &path[trimmed.len()..];
    let name = trimmed.rsplit(['/', '\\']).next().unwrap_or("");
    let extension = name
        .rsplit_once('.')
        .map(|(_, extension)| extension)
        .filter(|ext| {
            (1..=5).contains(&ext.len()) && ext.chars().all(|c| c.is_ascii_alphanumeric())
        });
    match extension {
        Some(extension) => format!("‹路径.{}›{tail}", extension.to_ascii_lowercase()),
        None => format!("‹路径›{tail}"),
    }
}

/// 有一截 20 个以上字母数字混在一起、中间不断的，多半是 Key、令牌或签名。
/// 模型名（`doubao-seed-1-6-thinking-250715`）、视频 id（UUID）都有短横隔开，不算。
fn looks_like_token(word: &str) -> bool {
    word.split(|c: char| !c.is_ascii_alphanumeric()).any(|run| {
        run.len() >= 20
            && run.chars().any(|c| c.is_ascii_digit())
            && run.chars().any(|c| c.is_ascii_alphabetic())
    })
}

/// 这台设备上真有的名字（课、讲、文件夹、账号……），导出时照着换掉。
#[derive(Debug, Default)]
pub struct Known {
    names: Vec<(String, &'static str)>,
}

impl Known {
    pub fn add(&mut self, name: &str, label: &'static str) {
        let name = name.trim();
        // 太短的一换就把别的字也换了：汉字至少两个，纯英文、数字至少四个。
        let long_enough = if name.is_ascii() {
            name.len() >= 4
        } else {
            name.chars().count() >= 2
        };
        if long_enough {
            self.names.push((name.to_string(), label));
        }
    }

    /// 长的先换：「高数」和「高数（上）」都有时，不能只换掉前半截。
    pub fn sort(&mut self) {
        self.names
            .sort_by(|a, b| b.0.len().cmp(&a.0.len()).then_with(|| a.0.cmp(&b.0)));
        self.names.dedup_by(|a, b| a.0 == b.0);
    }

    pub fn hide(&self, text: &str) -> String {
        let mut text = text.to_string();
        for (name, label) in &self.names {
            if text.contains(name.as_str()) {
                text = replace_name(&text, name, label);
            }
        }
        text
    }
}

/// 换掉一个名字；英文的要两头都不挨着字母数字（课名叫「Test」时不动「latest」）。
fn replace_name(text: &str, name: &str, label: &str) -> String {
    let edge = |c: Option<char>| !c.is_some_and(|c| c.is_ascii_alphanumeric());
    let first_ascii = name.starts_with(|c: char| c.is_ascii_alphanumeric());
    let last_ascii = name.ends_with(|c: char| c.is_ascii_alphanumeric());
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(name) {
        let end = at + name.len();
        let before = rest[..at]
            .chars()
            .next_back()
            .or_else(|| out.chars().next_back());
        let whole =
            (!first_ascii || edge(before)) && (!last_ascii || edge(rest[end..].chars().next()));
        out.push_str(&rest[..at]);
        out.push_str(if whole { label } else { name });
        rest = &rest[end..];
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_and_tokens_never_reach_the_log() {
        for (raw, secret) in [
            ("Incorrect API key provided: sk-proj-abc123", "abc123"),
            (
                "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.e30.abc",
                "eyJhbGciOiJIUzI1NiJ9",
            ),
            (r#"{"api_key":"0123abcd","model":"m"}"#, "0123abcd"),
            ("access_token=ya29.a0AfH6&expires=3600", "ya29"),
            ("Cookie: SESSDATA=1a2b3c; bili_jct=9f8e", "1a2b3c"),
            ("bili_jct=9f8e7d", "9f8e7d"),
            ("签名不对：0f3a9b2c4d5e6f708192a3b4c5d6e7f8", "0f3a9b2c"),
            ("hf_AbCdEf", "AbCdEf"),
            ("password: 我的密码123", "我的密码"),
        ] {
            let clean = scrub(raw);
            assert!(!clean.contains(secret), "{raw} → {clean}");
        }
    }

    #[test]
    fn what_helps_debugging_stays() {
        for kept in [
            "max_tokens: 4096",
            "模型 doubao-seed-1-6-thinking-250715 不存在",
            "claude-haiku-4-5-20251001",
            "视频 6f9619ff-8b86-4d01-b42d-00cf4fc964ff 建索引失败",
            "HTTP 429 Too Many Requests",
            "no such column: subtitle_only",
            "没有「numpy」这个包",
            "connect to 127.0.0.1:11434 refused",
        ] {
            assert_eq!(scrub(kept), kept);
        }
        assert_eq!(
            scrub(
                r#"HTTP 400 {"error":{"message":"The model does not support images","type":"invalid_request_error"}}"#
            ),
            r#"HTTP 400 {"error":{"message":"The model does not support images","type":"invalid_request_error"}}"#
        );
    }

    #[test]
    fn urls_keep_only_a_public_host() {
        assert_eq!(
            scrub(
                "error sending request for url (https://api.deepseek.com/v1/chat/completions?x=1)"
            ),
            "error sending request for url (https://api.deepseek.com/…)"
        );
        assert_eq!(
            scrub("https://pan.zhangsan.com:8443/dav/课程"),
            "https://‹地址›/…"
        );
        assert_eq!(
            scrub("http://user:pw@192.168.1.4:5244/dav/"),
            "http://‹内网地址›/…"
        );
        assert_eq!(scrub("https://evil-github.com/x"), "https://‹地址›/…");
        assert_eq!(
            scrub("asset://localhost/%2FUsers%2Fme%2Fa.mp4"),
            "asset://‹隐去›"
        );
        assert_eq!(
            scrub("at Xe (tauri://localhost/assets/index-Dk3.js:12:3456)"),
            "at Xe (tauri://localhost/assets/index-Dk3.js:12:3456)"
        );
        assert_eq!(scrub("dns 192.168.1.4 没有应答"), "dns ‹IP› 没有应答");
    }

    #[test]
    fn file_places_and_names_are_hidden() {
        assert_eq!(
            scrub("/Users/zhangsan/网课/高数 第 1 讲.mp4: Invalid data found"),
            "‹路径.mp4›: Invalid data found"
        );
        assert_eq!(
            scrub(r"打不开 C:\Users\张三\Desktop\线代.flv：拒绝访问。 (os error 5)"),
            "打不开 ‹路径.flv›：拒绝访问。 (os error 5)"
        );
        assert_eq!(
            scrub("第三讲 梯度下降.mp4 转码失败"),
            "第三讲 ‹文件.mp4› 转码失败"
        );
        // 系统自带的位置里没有用户的东西。
        assert_eq!(
            scrub("/opt/homebrew/bin/ffmpeg 起不来"),
            "/opt/homebrew/bin/ffmpeg 起不来"
        );
        assert_eq!(scrub("写信给 me@example.com"), "写信给 ‹邮箱›");
    }

    #[test]
    fn long_quotes_are_course_content() {
        assert_eq!(
            scrub("题干「下列关于随机梯度下降法的说法中正确的是哪一项」没有答案"),
            "题干「…22 字…」没有答案"
        );
        let json =
            scrub(r#"{"stem":"下列关于随机梯度下降法的说法中正确的是哪一项","type":"single"}"#);
        assert_eq!(json, r#"{"stem":"…22 字…","type":"single"}"#);
    }

    #[test]
    fn long_messages_keep_their_beginning() {
        let clean = scrub(&"错".repeat(MAX_CHARS + 5));
        assert!(clean.ends_with("…（后面还有 5 字）"));
    }

    #[test]
    fn known_names_are_replaced_longest_first() {
        let mut known = Known::default();
        known.add("高数", "‹课程›");
        known.add("高数（上）第三讲", "‹视频›");
        known.add("Test", "‹课程›");
        known.add("AI", "‹课程›");
        known.sort();
        assert_eq!(
            known.hide("「高数（上）第三讲」没处理成，高数里还有"),
            "「‹视频›」没处理成，‹课程›里还有"
        );
        // 英文名按整词换，太短的不换。
        assert_eq!(
            known.hide("Test 用的是 latest，AI 步骤"),
            "‹课程› 用的是 latest，AI 步骤"
        );
    }
}
