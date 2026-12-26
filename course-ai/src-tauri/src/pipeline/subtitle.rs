//! 字幕（SRT / VTT / ASS / SSA）解析与入库消化：B站自带字幕、本地视频旁边的字幕文件、手动导入的字幕。
//!
//! yt-dlp `--convert-subs srt` 落地的字幕统一为 SRT；本地字幕文件可能是 SRT、VTT 或 ASS / SSA。
//! 这里解析为带毫秒时间轴的段落，复用 ASR 的写库逻辑写入 transcripts，
//! 使字幕成为「另一种来源的文稿」。

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::Provider;
use crate::pipeline::asr::{store_segments_with_backup, StoredSegment};
use crate::pipeline::transcript_correction;
use std::path::{Path, PathBuf};

/// 一段字幕：时间轴（毫秒）+ 文本。
#[derive(Debug, Clone, PartialEq)]
pub struct SubSegment {
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
}

/// 把 `HH:MM:SS,mmm`（或 `.mmm`；VTT 还允许省掉小时 `MM:SS.mmm`）解析为毫秒；
/// 不合法返回 None。
fn parse_srt_time(token: &str) -> Option<i64> {
    let token = token.trim().replace('.', ",");
    let (hms, millis) = token.split_once(',')?;
    let ms: i64 = millis.parse().ok()?;
    let parts: Vec<i64> = hms
        .split(':')
        .map(|part| part.parse().ok())
        .collect::<Option<_>>()?;
    let (h, m, s) = match parts[..] {
        [h, m, s] => (h, m, s),
        [m, s] => (0, m, s),
        _ => return None,
    };
    Some(((h * 60 + m) * 60 + s) * 1000 + ms)
}

/// 时间轴行 `00:00:01,200 --> 00:00:03,400`（后面可能还跟着 VTT 的位置设置）。
fn parse_timing_line(line: &str) -> Option<(i64, i64)> {
    let (start, rest) = line.split_once("-->")?;
    let end = rest.split_whitespace().next()?;
    Some((parse_srt_time(start)?, parse_srt_time(end)?))
}

/// 一条字幕：时间轴 + 各行文字（还没拼接）。
struct Cue {
    start_ms: i64,
    end_ms: i64,
    lines: Vec<String>,
    /// YouTube 自动字幕的 VTT 里，正在滚出来的那一行带逐词时间
    /// （`hi<00:00:08.940><c> this</c>…`）：第几行、每个词什么时候说。
    timed: Option<(usize, Vec<TimedWord>)>,
}

/// VTT 逐词时间里的一个词。
#[derive(Clone)]
struct TimedWord {
    at_ms: i64,
    text: String,
    /// 原文里这个词前面有没有空格（英文有，中文没有）。
    spaced: bool,
}

/// 逐行读出每条字幕。不按空行切块：YouTube 自动字幕转出来的 SRT 在时间轴和文字之间
/// 常夹一个空行（原本只有一个 `\r`），按空行切会把文字和时间轴拆散、整条丢掉。
fn parse_cues(input: &str) -> Vec<Cue> {
    let input = input.replace("\r\n", "\n").replace('\r', "\n");
    let mut cues: Vec<Cue> = Vec::new();
    // 上一行是不是空行；当前这条在空行之后有没有又出现文字。
    let mut after_blank = true;
    let mut index_candidate = false;
    for raw in input.lines() {
        let line = raw.trim();
        if line.is_empty() {
            after_blank = true;
            continue;
        }
        if let Some((start_ms, end_ms)) = parse_timing_line(line) {
            // 紧挨在时间轴上面、单独一行的数字是下一条的序号，不是上一条的文字。
            if index_candidate {
                if let Some(cue) = cues.last_mut() {
                    cue.lines.pop();
                }
            }
            cues.push(Cue {
                start_ms,
                end_ms,
                lines: Vec::new(),
                timed: None,
            });
            after_blank = false;
            index_candidate = false;
            continue;
        }
        index_candidate = after_blank && line.bytes().all(|b| b.is_ascii_digit());
        if let Some(cue) = cues.last_mut() {
            // 空行之后的文字只在这一条还没有文字时才算它的（上面说的 YouTube 空行）；
            // 否则是两条之间的游离文字（或下一条的序号），先收下，序号遇到时间轴再丢。
            if !after_blank || cue.lines.is_empty() || index_candidate {
                cue.lines.push(line.to_string());
            }
        }
        after_blank = false;
    }
    cues
}

/// 尖括号里的是不是字幕标记：VTT 的逐词时间 `<00:00:08.940>`、`<c>` / `<c.colorE5E5E5>`、
/// `<v 讲者>`，SRT / VTT 里的 `<i>` `<b>` `<u>` `<font …>`。讲课里的「a < b」不算。
fn is_markup_tag(inner: &str) -> bool {
    let tag = inner.strip_prefix('/').unwrap_or(inner);
    let name: String = tag
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric())
        .collect();
    tag.starts_with(|c: char| c.is_ascii_digit()) && tag.contains(':')
        || matches!(
            name.as_str(),
            "c" | "i" | "b" | "u" | "v" | "font" | "ruby" | "rt" | "lang"
        ) && tag[name.len()..]
            .chars()
            .next()
            .is_none_or(|c| c == '.' || c == ' ')
}

fn decode_entities(text: &str) -> String {
    text.replace("&nbsp;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
}

/// 去掉一行里的字幕标记；行里带逐词时间时一并拆出每个词和它的时间（第一个词从这一条的
/// 开头算）。返回（干净的文字，逐词时间）。
fn strip_markup(line: &str, cue_start: i64) -> (String, Option<Vec<TimedWord>>) {
    let mut text = String::new();
    let mut words: Vec<TimedWord> = Vec::new();
    let mut timed = false;
    let mut at_ms = cue_start;
    let mut pending = String::new();
    let flush = |pending: &mut String, at_ms: i64, words: &mut Vec<TimedWord>| {
        let chunk = decode_entities(pending);
        let mut spaced = chunk.starts_with(char::is_whitespace);
        for word in chunk.split_whitespace() {
            words.push(TimedWord {
                at_ms,
                text: word.to_string(),
                spaced,
            });
            spaced = true;
        }
        pending.clear();
    };
    let mut rest = line;
    while let Some(open) = rest.find('<') {
        let Some(close) = rest[open..].find('>').map(|i| open + i) else {
            break;
        };
        let inner = &rest[open + 1..close];
        text.push_str(&rest[..open]);
        pending.push_str(&rest[..open]);
        if is_markup_tag(inner) {
            if let Some(ms) = inner
                .starts_with(|c: char| c.is_ascii_digit())
                .then(|| parse_srt_time(inner))
                .flatten()
            {
                timed = true;
                flush(&mut pending, at_ms, &mut words);
                at_ms = ms;
            }
        } else {
            text.push_str(&rest[open..=close]);
            pending.push_str(&rest[open..=close]);
        }
        rest = &rest[close + 1..];
    }
    text.push_str(rest);
    pending.push_str(rest);
    flush(&mut pending, at_ms, &mut words);
    (decode_entities(&text), timed.then_some(words))
}

/// 每条字幕去掉标记，拆出逐词时间。
fn strip_cue_markup(cues: Vec<Cue>) -> Vec<Cue> {
    cues.into_iter()
        .map(|mut cue| {
            let mut timed = None;
            for (i, line) in cue.lines.iter_mut().enumerate() {
                let (text, words) = strip_markup(line, cue.start_ms);
                *line = text;
                if let Some(words) = words {
                    timed = Some((i, words));
                }
            }
            cue.timed = timed;
            cue
        })
        .collect()
}

/// 方括号里的音效标注（YouTube 自动字幕的 [music] / [Music] / [音乐] / [laughter] / [applause]，
/// 手打字幕里的 [Applause] 之类）：不是说的话，读着碍眼，翻译、摘要也会把它当内容。
/// 只认这张表里的词：B 站 CC 字幕里的「[第三章附录]」、讲课里的 [a b]、[sic] 都是正文，
/// 按「括号里是不是纯字母」去猜会把它们一起删掉。
fn is_sound_tag(inner: &str) -> bool {
    const TAGS: [&str; 26] = [
        "music",
        "music playing",
        "applause",
        "laughter",
        "laughing",
        "laughs",
        "laugh",
        "cheering",
        "cheers",
        "snorts",
        "chuckles",
        "chuckling",
        "sighs",
        "silence",
        "inaudible",
        "noise",
        "background noise",
        "foreign",
        "sound",
        "musik",
        "música",
        "musique",
        "音乐",
        "音樂",
        "掌声",
        "笑声",
    ];
    let inner = inner.trim().to_lowercase();
    TAGS.contains(&inner.as_str())
}

/// 去掉一行字幕里的音效标注和 ♪，顺手把 VTT 的不断行空格（ffmpeg 转出来写成 `\h`，
/// YouTube 脏话码 `[\h__\h]` 里就有）还原成空格。返回清理后的文字（可能为空）。
fn strip_sound_tags(line: &str) -> String {
    let line = line.replace("\\h", " ").replace('♪', " ");
    let mut out = String::with_capacity(line.len());
    let mut rest = line.as_str();
    while let Some(open) = rest.find(['[', '［']) {
        let open_len = rest[open..].chars().next().map_or(1, char::len_utf8);
        let after = &rest[open + open_len..];
        let Some(close) = after.find([']', '］']) else {
            break;
        };
        let inner = &after[..close];
        let close_len = after[close..].chars().next().map_or(1, char::len_utf8);
        out.push_str(&rest[..open]);
        if is_sound_tag(inner) {
            // 中文里去掉标注不留空格（「我们[音乐]开始」→「我们开始」）。
            let next = after[close + close_len..].chars().next();
            if !(out.chars().last().is_some_and(is_cjk) || next.is_some_and(is_cjk)) {
                out.push(' ');
            }
        } else {
            out.push_str(&rest[open..open + open_len + close + close_len]);
        }
        rest = &after[close + close_len..];
    }
    out.push_str(rest);
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 逐词时间里去掉音效标注。两个词的标注（「[music playing]」）会被切成「[music」「playing]」
/// 两个词，各自都认不出来：先把方括号里那一小段拼回去再认，是标注就整段不要。
fn strip_timed_sound_tags(words: &[TimedWord]) -> Vec<TimedWord> {
    let mut out = Vec::with_capacity(words.len());
    let mut i = 0;
    while i < words.len() {
        let first = words[i].text.trim_start();
        if (first.starts_with('[') || first.starts_with('［')) && !first.contains([']', '］']) {
            // 标注最多三四个词，再往后找不到收尾的方括号就不是标注。
            let closing =
                (i + 1..words.len().min(i + 4)).find(|&j| words[j].text.contains([']', '］']));
            if let Some(end) = closing {
                let joined = words[i..=end]
                    .iter()
                    .map(|word| word.text.trim())
                    .collect::<Vec<_>>()
                    .join(" ");
                if strip_sound_tags(&joined).is_empty() {
                    i = end + 1;
                    continue;
                }
            }
        }
        let text = strip_sound_tags(&words[i].text);
        if !text.is_empty() {
            out.push(TimedWord {
                text,
                ..words[i].clone()
            });
        }
        i += 1;
    }
    out
}

/// 每条字幕去掉音效标注；去完只剩空的行不要了（逐词时间跟着对齐）。
fn strip_cue_sound_tags(cues: Vec<Cue>) -> Vec<Cue> {
    cues.into_iter()
        .map(|cue| {
            let mut lines = Vec::with_capacity(cue.lines.len());
            let mut timed = None;
            for (i, line) in cue.lines.iter().enumerate() {
                let text = strip_sound_tags(line);
                if text.is_empty() {
                    continue;
                }
                if let Some((_, words)) = cue.timed.as_ref().filter(|(at, _)| *at == i) {
                    let words = strip_timed_sound_tags(words);
                    timed = (!words.is_empty()).then_some((lines.len(), words));
                }
                lines.push(text);
            }
            Cue {
                lines,
                timed,
                ..cue
            }
        })
        .collect()
}

/// 是不是 YouTube 那种「滚动」自动字幕：每条显示「上一行 + 正在滚出来的新一行」，
/// 中间还夹着只有 10 毫秒、重复上一行的定格条。
fn is_rolling(cues: &[Cue]) -> bool {
    let repeats = cues
        .windows(2)
        .filter(|pair| {
            pair[0].lines.last().is_some() && pair[1].lines.first() == pair[0].lines.last()
        })
        .count();
    // 普通字幕偶尔也会连着两条一样（「对。」「对。」），要成规模才算滚动字幕。
    repeats >= 3 && repeats * 3 >= cues.len()
}

/// 滚动字幕原样入库，同一句话会出现两三遍（翻译也跟着译几遍）：把每条开头和上一条
/// 末尾重复的行去掉，只留新滚出来的那一行；什么都不剩的定格条并进上一段。
fn collapse_rolling_captions(cues: Vec<Cue>) -> Vec<Cue> {
    let mut out: Vec<Cue> = Vec::with_capacity(cues.len() / 2);
    let mut shown: Vec<String> = Vec::new();
    for mut cue in cues {
        // 去掉开头那些已经显示过的行（上一条的末尾几行）。
        let overlap = (1..=cue.lines.len().min(shown.len()))
            .rev()
            .find(|&n| cue.lines[..n] == shown[shown.len() - n..])
            .unwrap_or(0);
        let fresh = cue.lines.split_off(overlap);
        if fresh.is_empty() {
            if let Some(last) = out.last_mut() {
                last.end_ms = last.end_ms.max(cue.end_ms);
            }
            continue;
        }
        let timed = cue
            .timed
            .filter(|(at, _)| *at >= overlap)
            .map(|(at, words)| (at - overlap, words));
        shown = cue.lines.into_iter().chain(fresh.iter().cloned()).collect();
        out.push(Cue {
            start_ms: cue.start_ms,
            end_ms: cue.end_ms,
            lines: fresh,
            timed,
        });
    }
    out
}

/// 一段最长多久，到了就在行尾断开。老的自动字幕整篇没有标点，只能这样分段；
/// 有标点的只给特别长的句子兜底。
const MAX_UNPUNCTUATED_MS: i64 = 8_000;
const MAX_SENTENCE_MS: i64 = 25_000;

/// 一个词（或一段不带空格的中日文）和它大约什么时候说出来。
struct Token {
    text: String,
    at_ms: i64,
    /// 和前一个词之间要不要空格。
    spaced: bool,
    /// 这一条字幕的最后一个词：这里可以在行尾断开。
    line_end: bool,
}

fn is_cjk(c: char) -> bool {
    matches!(
        c as u32,
        0x3000..=0x303F
            | 0x3040..=0x30FF
            | 0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xF900..=0xFAFF
            | 0xFF00..=0xFFEF
    )
}

/// 把一条字幕拆成词。VTT 带逐词时间就用它；没有（SRT 里已经丢了）就按字数在这条的
/// 时间里摊开估（一行只有两三秒，估出来差不到一秒）。中文没有空格，在句末标点后面断开。
fn tokenize_cue(cue: &Cue, prev_last: Option<char>, out: &mut Vec<Token>) {
    if let Some((0, words)) = cue.timed.as_ref().filter(|_| cue.lines.len() == 1) {
        let first = out.len();
        for (i, word) in words.iter().enumerate() {
            let spaced = if i == 0 {
                prev_last.is_some_and(|last| {
                    !(is_cjk(last) && word.text.chars().next().is_some_and(is_cjk))
                })
            } else {
                word.spaced
            };
            out.push(Token {
                text: word.text.clone(),
                at_ms: word.at_ms.clamp(cue.start_ms, cue.end_ms.max(cue.start_ms)),
                spaced,
                line_end: false,
            });
        }
        if out.len() > first {
            if let Some(last) = out.last_mut() {
                last.line_end = true;
            }
        }
        return;
    }
    let text = cue.lines.join(" ");
    let total = text.chars().count().max(1) as i64;
    let span = (cue.end_ms - cue.start_ms).max(0);
    let first = out.len();
    let mut word = String::new();
    let mut word_start = 0usize;
    // 和上一条之间：英文照常空一格，中文接中文不空。
    let mut spaced = prev_last.is_some_and(|last| {
        !(is_cjk(last) && text.trim_start().chars().next().is_some_and(is_cjk))
    });
    for (i, c) in text.chars().enumerate() {
        if c.is_whitespace() {
            if !word.is_empty() {
                out.push(Token {
                    text: std::mem::take(&mut word),
                    at_ms: cue.start_ms + span * word_start as i64 / total,
                    spaced,
                    line_end: false,
                });
            }
            spaced = true;
            continue;
        }
        if word.is_empty() {
            word_start = i;
        }
        word.push(c);
        if matches!(c, '。' | '！' | '？') {
            out.push(Token {
                text: std::mem::take(&mut word),
                at_ms: cue.start_ms + span * word_start as i64 / total,
                spaced,
                line_end: false,
            });
            spaced = false;
        }
    }
    if !word.is_empty() {
        out.push(Token {
            text: word,
            at_ms: cue.start_ms + span * word_start as i64 / total,
            spaced,
            line_end: false,
        });
    }
    if out.len() > first {
        if let Some(last) = out.last_mut() {
            last.line_end = true;
        }
    }
}

/// 这个词是不是一句话的结尾。缩写（Mr. / e.g. / U.S.）和小数不算。
fn ends_sentence(word: &str) -> bool {
    let core = word.trim_end_matches(['"', '\'', '”', '’', ')', '）', '」', '』']);
    let Some(last) = core.chars().last() else {
        return false;
    };
    if matches!(last, '。' | '！' | '？' | '?' | '!') {
        return true;
    }
    if last != '.' || core.ends_with("..") {
        return core.ends_with("...") || core.ends_with('…');
    }
    let stem = core.trim_end_matches('.').to_lowercase();
    const ABBREVIATIONS: [&str; 12] = [
        "mr", "mrs", "ms", "dr", "prof", "st", "vs", "etc", "e.g", "i.e", "jr", "sr",
    ];
    // 单个字母（「A.」）和中间也带点的（「U.S.」）多半是缩写。
    !(ABBREVIATIONS.contains(&stem.as_str()) || stem.chars().count() == 1 || stem.contains('.'))
}

/// 滚动字幕按屏幕上的一行切，一句话常被拦腰截成两段（翻译也只能一段段译半句）。
/// 去重后把各行连成词流，在句末标点处重新断句；没有标点的攒到七八秒在行尾断开。
fn regroup_into_sentences(cues: Vec<Cue>) -> Vec<Cue> {
    let Some(final_end) = cues.last().map(|cue| cue.end_ms) else {
        return cues;
    };
    let mut tokens: Vec<Token> = Vec::new();
    for cue in &cues {
        let prev_last = tokens.last().and_then(|token| token.text.chars().last());
        tokenize_cue(cue, prev_last, &mut tokens);
    }
    // 平均几十个词才有一个句末标点，就当这份字幕没有标点。
    let sentence_ends = tokens
        .iter()
        .filter(|token| ends_sentence(&token.text))
        .count();
    let max_ms = if sentence_ends * 60 >= tokens.len() {
        MAX_SENTENCE_MS
    } else {
        MAX_UNPUNCTUATED_MS
    };
    let mut out = Vec::new();
    let mut text = String::new();
    let mut start_ms = 0;
    for (i, token) in tokens.iter().enumerate() {
        if text.is_empty() {
            start_ms = token.at_ms;
        } else if token.spaced {
            text.push(' ');
        }
        text.push_str(&token.text);
        let next_at = tokens.get(i + 1).map_or(final_end, |next| next.at_ms);
        let too_long = token.line_end && next_at - start_ms >= max_ms;
        if ends_sentence(&token.text) || too_long || i + 1 == tokens.len() {
            out.push(Cue {
                start_ms,
                end_ms: next_at.max(start_ms),
                lines: vec![std::mem::take(&mut text)],
                timed: None,
            });
        }
    }
    out
}

/// 解析 SRT / VTT 字幕为段落。容错：忽略空条目、缺时间轴的文字；多行文本用空格拼接；
/// 去掉 `<i>`、VTT 逐词时间这类标记和 [music] 这类音效标注。YouTube 的滚动自动字幕
/// 会去掉重复的行，并按句子重新分段（VTT 带逐词时间时句子的起止是准的）。
pub fn parse_srt(input: &str) -> Vec<SubSegment> {
    let cues = strip_cue_sound_tags(strip_cue_markup(parse_cues(input)));
    let cues = if is_rolling(&cues) {
        regroup_into_sentences(collapse_rolling_captions(cues))
    } else {
        cues
    };
    cues.into_iter()
        .filter_map(|cue| {
            let text = cue.lines.join(" ").trim().to_string();
            (!text.is_empty()).then_some(SubSegment {
                start_ms: cue.start_ms,
                end_ms: cue.end_ms,
                text,
            })
        })
        .collect()
}

/// ASS / SSA 的时间 `H:MM:SS.cc`（百分之一秒；小数位数不是两位的也按小数算）。
fn parse_ass_time(token: &str) -> Option<i64> {
    let (hms, frac) = token.trim().split_once('.')?;
    if frac.is_empty() || frac.len() > 3 || !frac.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let ms = frac.parse::<i64>().ok()? * 10_i64.pow(3 - frac.len() as u32);
    let parts: Vec<i64> = hms
        .split(':')
        .map(|part| part.trim().parse().ok())
        .collect::<Option<_>>()?;
    let [h, m, s] = parts[..] else {
        return None;
    };
    Some(((h * 60 + m) * 60 + s) * 1000 + ms)
}

/// ASS 一行台词里的文字：去掉 `{…}` 里的样式覆盖（和注释），`\N` `\n` 换行、`\h` 硬空格
/// 都当空格；`{\p1}` 到 `{\p0}` 之间是矢量绘图指令，不是字，整段丢掉。
fn ass_text(raw: &str) -> String {
    let mut out = String::new();
    let mut drawing = false;
    let mut rest = raw;
    while let Some(c) = rest.chars().next() {
        if c == '{' {
            let Some(close) = rest.find('}') else {
                // 没合上的花括号不是覆盖块，原样留着。
                if !drawing {
                    out.push_str(rest);
                }
                break;
            };
            let block = &rest[1..close];
            // 一个块里可以有好几个 \p，以最后一个为准；\pos、\pbo 不是绘图开关。
            for tag in block.split('\\').skip(1) {
                if let Some(scale) = tag.strip_prefix('p') {
                    if let Ok(scale) = scale.trim().parse::<u32>() {
                        drawing = scale > 0;
                    }
                }
            }
            rest = &rest[close + 1..];
            continue;
        }
        if c == '\\' {
            if let Some('N' | 'n' | 'h') = rest[1..].chars().next() {
                if !drawing {
                    out.push(' ');
                }
                rest = &rest[2..];
                continue;
            }
        }
        if !drawing {
            out.push(c);
        }
        rest = &rest[c.len_utf8()..];
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 看起来是不是 ASS / SSA：有 `[Events]` 段。
fn looks_like_ass(input: &str) -> bool {
    input
        .lines()
        .any(|line| line.trim().eq_ignore_ascii_case("[events]"))
}

/// 解析 ASS / SSA 的 `[Events]` 段：按 `Format:` 找 Start / End / Text 在第几列（缺省按
/// ASS 标准的十列），只认 `Dialogue:`（`Comment:` 是注释掉的台词）。同一时间轴上的几行
/// （双语字幕常把中英文拆成两个样式）合成一条；按开始时间排序，ASS 不保证事件有序。
fn parse_ass_cues(input: &str) -> Vec<Cue> {
    let input = input.replace("\r\n", "\n").replace('\r', "\n");
    let mut in_events = false;
    // 默认 ASS v4+：Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
    let (mut start_col, mut end_col, mut columns) = (1usize, 2usize, 10usize);
    let mut cues: Vec<Cue> = Vec::new();
    for raw in input.lines() {
        let line = raw.trim();
        if line.starts_with('[') && line.ends_with(']') {
            in_events = line.eq_ignore_ascii_case("[events]");
            continue;
        }
        if !in_events {
            continue;
        }
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let key = key.trim();
        if key.eq_ignore_ascii_case("format") {
            let names: Vec<String> = value
                .split(',')
                .map(|name| name.trim().to_ascii_lowercase())
                .collect();
            let position = |want: &str| names.iter().position(|name| name == want);
            if let (Some(start), Some(end), Some(text)) =
                (position("start"), position("end"), position("text"))
            {
                // Text 永远是最后一列（台词里可以有逗号）；不是的话这份 Format 不可信，保留默认。
                if text == names.len() - 1 {
                    (start_col, end_col, columns) = (start, end, names.len());
                }
            }
            continue;
        }
        if !key.eq_ignore_ascii_case("dialogue") {
            continue;
        }
        let fields: Vec<&str> = value.splitn(columns, ',').collect();
        if fields.len() < columns {
            continue;
        }
        let (Some(start_ms), Some(end_ms)) = (
            parse_ass_time(fields[start_col]),
            parse_ass_time(fields[end_col]),
        ) else {
            continue;
        };
        let text = ass_text(fields[columns - 1]);
        if text.is_empty() || end_ms < start_ms {
            continue;
        }
        if let Some(cue) = cues
            .iter_mut()
            .rev()
            .take(4)
            .find(|cue| cue.start_ms == start_ms && cue.end_ms == end_ms)
        {
            if !cue.lines.contains(&text) {
                cue.lines.push(text);
            }
            continue;
        }
        cues.push(Cue {
            start_ms,
            end_ms,
            lines: vec![text],
            timed: None,
        });
    }
    cues.sort_by_key(|cue| (cue.start_ms, cue.end_ms));
    cues
}

/// 解析一份字幕文本：`{` 开头的按 B 站的字幕 JSON 读，有 `[Events]` 段的按 ASS / SSA 读，
/// 其余按 SRT / VTT（[`parse_srt`]）。
pub fn parse_subtitle(input: &str) -> Vec<SubSegment> {
    let trimmed = input.trim_start_matches('\u{feff}').trim_start();
    if trimmed.starts_with('{') {
        // 读不懂就当没有字幕，由调用方说「没有读出带时间轴的字幕」。
        return super::bilibili_subtitle::parse_body(trimmed.as_bytes()).unwrap_or_default();
    }
    if !looks_like_ass(input) {
        return parse_srt(input);
    }
    strip_cue_sound_tags(parse_ass_cues(input))
        .into_iter()
        .filter_map(|cue| {
            let text = cue.lines.join(" ").trim().to_string();
            (!text.is_empty()).then_some(SubSegment {
                start_ms: cue.start_ms,
                end_ms: cue.end_ms,
                text,
            })
        })
        .collect()
}

/// 字幕文件能认的扩展名（小写）。
pub const SUBTITLE_EXTENSIONS: &[&str] = &["srt", "vtt", "ass", "ssa"];

/// 用户选的文件里没有认得出的字幕。
pub const UNREADABLE_SUBTITLE_MESSAGE: &str =
    "没有读出带时间轴的字幕：目前支持 SRT、VTT、ASS / SSA 和 B 站的 JSON 字幕";

/// 手动导入的字幕文件上限：一节课的字幕通常几十 KB，再大多半是选错了文件。
pub const MAX_SUBTITLE_BYTES: usize = 8 * 1024 * 1024;

/// 把字幕文件的字节解成文本。
///
/// 带 BOM 的照 BOM（UTF-8 / UTF-16LE / UTF-16BE）；没有 BOM 时先当 UTF-8，
/// 不合法再按 GB18030（GBK 的超集）——中文 Windows 上做的字幕大多是这个。
pub fn decode_subtitle_bytes(bytes: &[u8]) -> String {
    if let Some((encoding, bom_len)) = encoding_rs::Encoding::for_bom(bytes) {
        return encoding
            .decode_without_bom_handling(&bytes[bom_len..])
            .0
            .into_owned();
    }
    match std::str::from_utf8(bytes) {
        Ok(text) => text.to_owned(),
        Err(_) => encoding_rs::GB18030
            .decode_without_bom_handling(bytes)
            .0
            .into_owned(),
    }
}

/// 读一个字幕文件（编码规则见 [`decode_subtitle_bytes`]）。
pub async fn read_subtitle_file(path: &Path) -> AppResult<String> {
    Ok(decode_subtitle_bytes(&tokio::fs::read(path).await?))
}

/// 字幕文件名里的语言标记是不是中文（`zh` / `zh-Hans` / `ai-zh` / `chs` / `简体`…）。
fn is_chinese_lang(lang: &str) -> bool {
    let lang = lang.to_lowercase();
    lang.split(['.', '-', '_']).any(|part| {
        matches!(
            part,
            "zh" | "chs" | "cht" | "sc" | "tc" | "chi" | "cn" | "hans" | "hant"
        )
    }) || ["chinese", "中文", "简体", "繁体", "简中", "繁中", "中字"]
        .iter()
        .any(|tag| lang.contains(tag))
}

/// 只在一次导入里复用目录快照。按文件名排好序后，从「视频名.」开始找，
/// 既不必逐个视频重新读目录，又能处理「课.1.zh.srt」这类多点文件名。
#[derive(Default)]
pub(crate) struct SiblingSubtitles {
    directories: std::collections::HashMap<PathBuf, std::collections::BTreeSet<String>>,
}

impl SiblingSubtitles {
    pub(crate) fn find(&mut self, video: &Path) -> Option<(PathBuf, Option<String>)> {
        let dir = video.parent()?;
        let stem = video.file_stem()?.to_str()?;
        let names = self.directories.entry(dir.to_owned()).or_insert_with(|| {
            let Ok(entries) = std::fs::read_dir(dir) else {
                return Default::default();
            };
            entries
                .flatten()
                .filter_map(|entry| entry.file_name().into_string().ok())
                .filter(|name| {
                    name.rsplit_once('.').is_some_and(|(_, ext)| {
                        SUBTITLE_EXTENSIONS
                            .iter()
                            .any(|known| ext.eq_ignore_ascii_case(known))
                    })
                })
                .collect()
        });
        let prefix = format!("{stem}.");
        let candidates = names
            .range(prefix.clone()..)
            .take_while(|name| name.starts_with(&prefix));
        best_subtitle(dir, stem, candidates)
    }
}

/// 本地视频旁边同名的字幕文件：`课.mp4` 配 `课.srt`、`课.vtt`、`课.zh.srt`、`课.ai-zh.srt`。
///
/// 有好几份时中文优先，其次不带语言标记的，再其次别的语言；同档按 SRT、VTT、ASS、SSA 的顺序，再按文件名。
/// 返回字幕路径和文件名里的语言标记（没有就是 None）。
pub fn find_sibling_subtitle(video: &Path) -> Option<(PathBuf, Option<String>)> {
    SiblingSubtitles::default().find(video)
}

fn best_subtitle<'a>(
    dir: &Path,
    stem: &str,
    names: impl Iterator<Item = &'a String>,
) -> Option<(PathBuf, Option<String>)> {
    // 排序键：(语言档, 格式档, 文件名)，越小越好。
    type Rank = (u8, u8, String);
    let mut best: Option<(Rank, PathBuf, Option<String>)> = None;
    for name in names {
        let path = dir.join(name);
        if !path.is_file() {
            continue;
        }
        let Some((base, ext)) = name.rsplit_once('.') else {
            continue;
        };
        let lang = if base == stem {
            None
        } else {
            match base
                .strip_prefix(stem)
                .and_then(|rest| rest.strip_prefix('.'))
            {
                Some(rest) if !rest.is_empty() => Some(rest.to_string()),
                _ => continue,
            }
        };
        let lang_rank = match lang.as_deref() {
            Some(lang) if is_chinese_lang(lang) => 0,
            None => 1,
            Some(_) => 2,
        };
        let format_rank = SUBTITLE_EXTENSIONS
            .iter()
            .position(|known| ext.eq_ignore_ascii_case(known))
            .unwrap_or(SUBTITLE_EXTENSIONS.len()) as u8;
        let rank = (lang_rank, format_rank, name.to_string());
        if best.as_ref().is_none_or(|(current, _, _)| rank < *current) {
            best = Some((rank, path, lang));
        }
    }
    best.map(|(_, path, lang)| (path, lang))
}

/// 该视频是否应做字幕 AI 纠错：视频级偏好（B站导入时勾选）优先，
/// NULL 回落全局设置 subtitle_autocorrect（默认开）。是否有可用 LLM 由调用方再判。
pub async fn autocorrect_enabled(db: &Db, video_id: &str) -> AppResult<bool> {
    let per_video: Option<Option<bool>> =
        sqlx::query_scalar("SELECT subtitle_autocorrect FROM videos WHERE id=?")
            .bind(video_id)
            .fetch_optional(&db.pool)
            .await?;
    if let Some(Some(preference)) = per_video {
        return Ok(preference);
    }
    Ok(sqlx::query_scalar::<_, String>(
        "SELECT value FROM settings WHERE key='subtitle_autocorrect'",
    )
    .fetch_optional(&db.pool)
    .await?
    .map(|value| value != "false")
    .unwrap_or(true))
}

/// 消化一份 SRT 字幕：解析 → 存原始快照(bilibili_sub) → 写文稿 →（可选）AI 纠错。
/// `resegment`：纠错前先按意思重新分行（网上抓的字幕按画面切，常断在半句话中间；
/// 用户自己放在视频旁边的字幕文件不动它的分行）。返回写入的段数。
pub async fn ingest_subtitle(
    db: &Db,
    video_id: &str,
    srt_text: &str,
    correct: Option<(Provider, String)>,
    resegment: bool,
    progress: crate::pipeline::ai::Progress<'_>,
) -> AppResult<usize> {
    let segs: Vec<StoredSegment> = parse_subtitle(srt_text)
        .into_iter()
        .map(|s| StoredSegment {
            start_ms: s.start_ms,
            end_ms: s.end_ms,
            text: s.text,
            words_json: "[]".into(),
        })
        .collect();
    let count = store_segments_with_backup(db, video_id, "bilibili_sub", &segs).await?;
    // 字幕到底还是来了（比如之后手动导入）：「没拿到字幕」的说明作废。
    sqlx::query("UPDATE videos SET subtitle_missing=NULL WHERE id=?")
        .bind(video_id)
        .execute(&db.pool)
        .await?;
    if let Some((provider, model)) = correct {
        if resegment {
            let first =
                |at: f64, message: &str| crate::pipeline::ai::report(progress, at * 0.3, message);
            if let Err(error) = crate::pipeline::resegment::resegment_transcript(
                db,
                &provider,
                &model,
                video_id,
                false,
                Some(&first),
            )
            .await
            {
                tracing::warn!(%video_id, %error, "字幕按意思断句没成，照原来的分行纠错");
            }
            let rest = |at: f64, message: &str| {
                crate::pipeline::ai::report(progress, 0.3 + at * 0.7, message)
            };
            let corrected = transcript_correction::autocorrect_transcript(
                db,
                &provider,
                &model,
                video_id,
                Some(&rest),
            )
            .await;
            keep_subtitle_if_correction_failed(video_id, corrected, progress);
        } else {
            let corrected = transcript_correction::autocorrect_transcript(
                db, &provider, &model, video_id, progress,
            )
            .await;
            keep_subtitle_if_correction_failed(video_id, corrected, progress);
        }
    }
    Ok(count)
}

/// 字幕已经落库，AI 纠错只是锦上添花：没成（余额不足、断网、模型名不对）就用原字幕，
/// 和语音识别那条路一样。以前这里直接报错，`subtitle_path` 又没清，每次重试都重新导入、
/// 再失败一遍，这一讲一直处理不完，只能去关掉纠错。
fn keep_subtitle_if_correction_failed(
    video_id: &str,
    corrected: AppResult<()>,
    progress: crate::pipeline::ai::Progress<'_>,
) {
    if let Err(error) = corrected {
        tracing::warn!(%video_id, %error, "字幕 AI 纠错没成，先用原字幕");
        crate::pipeline::ai::report(progress, 1.0, "AI 纠错没成功，先用原字幕");
    }
}

/// 用户手动给视频导入一份字幕文件：替换现有文稿（原样留一份快照），不做 AI 纠错。
///
/// 解不出带时间轴的字幕、或字幕整段都落在视频时长之外（多半选错了视频的字幕）时报错，
/// 现有文稿不动。导入后「识别」这一步记为完成：之后再点处理只补跑 AI 步骤，不会拿语音
/// 识别把导入的字幕盖掉；基于旧文稿生成的摘要、笔记等按指纹自动标成已过期。
pub async fn import_subtitle_bytes(db: &Db, video_id: &str, bytes: &[u8]) -> AppResult<usize> {
    if bytes.len() > MAX_SUBTITLE_BYTES {
        return Err(AppError::Other(
            "字幕文件太大（超过 8 MB），请确认选的是字幕文件".into(),
        ));
    }
    let duration_ms: Option<Option<i64>> =
        sqlx::query_scalar("SELECT duration_ms FROM videos WHERE id=? AND deleted_at IS NULL")
            .bind(video_id)
            .fetch_optional(&db.pool)
            .await?;
    let Some(duration_ms) = duration_ms else {
        return Err(AppError::NotFound(format!("video {video_id}")));
    };
    let segments = parse_subtitle(&decode_subtitle_bytes(bytes));
    if segments.is_empty() {
        return Err(AppError::Other(UNREADABLE_SUBTITLE_MESSAGE.into()));
    }
    if let Some(duration) = duration_ms.filter(|duration| *duration > 0) {
        if segments.iter().all(|segment| segment.start_ms >= duration) {
            return Err(AppError::Other(
                "字幕的时间轴全在视频结束之后，可能不是这个视频的字幕".into(),
            ));
        }
    }

    adopt_subtitle_segments(db, video_id, segments, "字幕文件").await
}

/// 拿一份带时间轴的字幕替换视频的文稿（原样留一份快照），并把「识别」记为完成、
/// 「抽音轨」记为跳过：之后再点处理只补 AI 步骤，不会拿语音识别把它盖掉。
/// 导入字幕文件和从画面认出的硬字幕都走这里，`source` 写进识别那一步的说明。返回句数。
pub async fn adopt_subtitle_segments(
    db: &Db,
    video_id: &str,
    segments: Vec<SubSegment>,
    source: &str,
) -> AppResult<usize> {
    let stored: Vec<StoredSegment> = segments
        .into_iter()
        .map(|segment| StoredSegment {
            start_ms: segment.start_ms,
            end_ms: segment.end_ms,
            text: segment.text,
            words_json: "[]".into(),
        })
        .collect();
    // 备份来源沿用 bilibili_sub：它在表约束里代表「导入的字幕」，重新纠错会以它为原文。
    let count = store_segments_with_backup(db, video_id, "bilibili_sub", &stored).await?;
    // 已经有字幕了：「没拿到字幕」的说明和待消化的字幕路径都作废。
    sqlx::query("UPDATE videos SET subtitle_missing=NULL, subtitle_path=NULL WHERE id=?")
        .bind(video_id)
        .execute(&db.pool)
        .await?;

    let jobs = crate::jobs::ensure_jobs(db, video_id).await?;
    let message = format!("{count} segments（来源：{source}）");
    for job in &jobs {
        match job.stage.as_str() {
            "asr" => {
                crate::jobs::update_progress(db, &job.id, 1.0, Some(&message)).await?;
                crate::jobs::finish(db, &job.id).await?;
            }
            "audio" if job.status != "done" => {
                crate::jobs::cancel(db, &job.id, "自带字幕，无需抽音轨").await?;
            }
            _ => {}
        }
    }
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_standard_srt() {
        let srt = "1\n00:00:01,200 --> 00:00:03,400\n你好世界\n\n2\n00:00:03,400 --> 00:00:05,000\n第二句";
        let segs = parse_srt(srt);
        assert_eq!(segs.len(), 2);
        assert_eq!(
            segs[0],
            SubSegment {
                start_ms: 1200,
                end_ms: 3400,
                text: "你好世界".into()
            }
        );
        assert_eq!(segs[1].start_ms, 3400);
    }

    #[test]
    fn parses_crlf_srt() {
        // SRT 标准用 CRLF；yt-dlp/ffmpeg 落地的字幕常带 \r\n，块分隔为 \r\n\r\n。
        let srt = "1\r\n00:00:01,200 --> 00:00:03,400\r\n你好世界\r\n\r\n2\r\n00:00:03,400 --> 00:00:05,000\r\n第二句";
        let segs = parse_srt(srt);
        assert_eq!(segs.len(), 2);
        assert_eq!(segs[0].start_ms, 1200);
        assert_eq!(segs[0].text, "你好世界");
        assert_eq!(segs[1].start_ms, 3400);
        assert_eq!(segs[1].text, "第二句");
    }

    #[test]
    fn joins_multiline_and_skips_blank_blocks() {
        let srt = "1\n00:00:00,000 --> 00:00:02,000\n第一行\n第二行\n\n\n\n2\n00:00:02,000 --> 00:00:04,000\n下一段";
        let segs = parse_srt(srt);
        assert_eq!(segs.len(), 2);
        assert_eq!(segs[0].text, "第一行 第二行");
    }

    #[test]
    fn reads_the_json_subtitles_bilibili_serves() {
        let segments = parse_subtitle(
            "\u{feff}\n{\"font_size\":0.4,\"body\":[{\"from\":1.5,\"to\":3,\"content\":\"向量是什么\"}]}",
        );
        assert_eq!(segments.len(), 1);
        assert_eq!((segments[0].start_ms, segments[0].end_ms), (1500, 3000));
        assert_eq!(segments[0].text, "向量是什么");
        assert!(parse_subtitle("{\"别的\": 1}").is_empty());
        assert!(parse_subtitle("{不是 JSON").is_empty());
    }

    #[test]
    fn tolerates_dot_millis_and_drops_timeless_blocks() {
        let srt = "00:00:01.500 --> 00:00:02.500\nA\n\nnonsense block without arrow\n\n00:01:00,000 --> 00:01:01,000\nB";
        let segs = parse_srt(srt);
        assert_eq!(segs.len(), 2);
        assert_eq!(segs[0].start_ms, 1500);
        assert_eq!(segs[1].start_ms, 60_000);
    }

    /// yt-dlp 把 YouTube 自动字幕（VTT）转成 SRT 后的原样片段（MIT 18.06 第一讲开头）。
    const YOUTUBE_ROLLING_SRT: &str = "1\r\n00:00:07,940 --> 00:00:12,140\r\n\r\n\
        hi this is the first lecture in MIT s\r\n\r\n\
        2\r\n00:00:12,140 --> 00:00:12,150\r\nhi this is the first lecture in MIT s\r\n \r\n\r\n\
        3\r\n00:00:12,150 --> 00:00:16,670\r\nhi this is the first lecture in MIT s\r\ncourse 1806 linear algebra and I'm\r\n\r\n\
        4\r\n00:00:16,670 --> 00:00:16,680\r\ncourse 1806 linear algebra and I'm\r\n \r\n\r\n\
        5\r\n00:00:16,680 --> 00:00:20,630\r\ncourse 1806 linear algebra and I'm\r\nGilbert Strang the text for the course\r\n\r\n\
        6\r\n00:00:20,630 --> 00:00:20,640\r\nGilbert Strang the text for the course\r\n \r\n\r\n\
        7\r\n00:00:20,640 --> 00:00:24,710\r\nGilbert Strang the text for the course\r\nis this book introduction to linear\r\n";

    #[test]
    fn youtube_rolling_captions_keep_each_line_once() {
        // 这份没有标点：去重后攒到七八秒在行尾断开。
        let segs = parse_srt(YOUTUBE_ROLLING_SRT);
        let texts: Vec<&str> = segs.iter().map(|s| s.text.as_str()).collect();
        assert_eq!(
            texts,
            vec![
                "hi this is the first lecture in MIT s course 1806 linear algebra and I'm",
                "Gilbert Strang the text for the course is this book introduction to linear",
            ]
        );
        // 第一条（时间轴和文字之间夹着空行）不能丢。
        assert_eq!((segs[0].start_ms, segs[0].end_ms), (7940, 16680));
        assert_eq!((segs[1].start_ms, segs[1].end_ms), (16680, 24710));
    }

    /// 按 yt-dlp 转出来的样子拼一份滚动字幕：每行一条「上一行 + 新行」，后面跟一条 10 毫秒的定格条。
    fn rolling_srt(lines: &[(i64, &str)], end_ms: i64) -> String {
        let fmt = |ms: i64| {
            format!(
                "{:02}:{:02}:{:02},{:03}",
                ms / 3_600_000,
                ms / 60_000 % 60,
                ms / 1000 % 60,
                ms % 1000
            )
        };
        let mut out = String::new();
        let mut index = 1;
        for (i, (start, text)) in lines.iter().enumerate() {
            let next = lines.get(i + 1).map_or(end_ms, |(at, _)| *at);
            let prev = if i == 0 { "" } else { lines[i - 1].1 };
            out += &format!(
                "{index}\r\n{} --> {}\r\n{prev}\r\n{text}\r\n\r\n",
                fmt(*start),
                fmt(next - 10)
            );
            out += &format!(
                "{}\r\n{} --> {}\r\n{text}\r\n \r\n\r\n",
                index + 1,
                fmt(next - 10),
                fmt(next)
            );
            index += 2;
        }
        out
    }

    #[test]
    fn youtube_rolling_captions_are_regrouped_into_sentences() {
        // 「Yes, you should panic about AI」开头：句号常落在一行中间。
        let srt = rolling_srt(
            &[
                (0, "Imagine you've got two groups of"),
                (2000, "experts. Group one says all kinds of"),
                (4319, "reasonable things you intuitively agree"),
                (6319, "with, but they've been wrong again and"),
                (8480, "again for over a decade. Then there's"),
                (10960, "group two. They say Mr. Smith was right"),
            ],
            13360,
        );
        let segs = parse_srt(&srt);
        let texts: Vec<&str> = segs.iter().map(|s| s.text.as_str()).collect();
        assert_eq!(
            texts,
            vec![
                "Imagine you've got two groups of experts.",
                "Group one says all kinds of reasonable things you intuitively agree with, \
                 but they've been wrong again and again for over a decade.",
                "Then there's group two.",
                "They say Mr. Smith was right",
            ]
        );
        // 句中断开的地方按字数在那一行里估时间：「Group」大约在第二行的四分之一处。
        assert_eq!(segs[0].start_ms, 0);
        assert!(
            (2000..2900).contains(&segs[1].start_ms),
            "{}",
            segs[1].start_ms
        );
        assert_eq!(segs[0].end_ms, segs[1].start_ms);
        assert_eq!(segs.last().unwrap().end_ms, 13360);
    }

    #[test]
    fn chinese_rolling_captions_split_after_full_stops() {
        let srt = rolling_srt(
            &[
                (0, "我们先回忆一下上节课的"),
                (2000, "损失函数。梯度指向函数"),
                (4000, "值增长最快的方向。"),
                (6000, "所以要沿着负梯度走"),
            ],
            8000,
        );
        let texts: Vec<String> = parse_srt(&srt).into_iter().map(|s| s.text).collect();
        assert_eq!(
            texts,
            vec![
                "我们先回忆一下上节课的损失函数。",
                "梯度指向函数值增长最快的方向。",
                "所以要沿着负梯度走",
            ]
        );
    }

    #[test]
    fn sound_tags_are_dropped_but_other_brackets_stay() {
        assert_eq!(
            strip_sound_tags("than you [music] think."),
            "than you think."
        );
        assert_eq!(strip_sound_tags("[Music]"), "");
        assert_eq!(strip_sound_tags("［music］ Next, we"), "Next, we");
        assert_eq!(
            strip_sound_tags("pause either. [snorts] Anthropic"),
            "pause either. Anthropic"
        );
        assert_eq!(strip_sound_tags("我们[音乐]开始"), "我们开始");
        assert_eq!(strip_sound_tags("♪ la la ♪"), "la la");
        // YouTube 的脏话码、区间、数字这些不是音效，原样留着（\h 还原成空格）。
        assert_eq!(
            strip_sound_tags("wanted to [\\h__\\h] an entire"),
            "wanted to [ __ ] an entire"
        );
        assert_eq!(strip_sound_tags("on [a, b] we have"), "on [a, b] we have");
        assert_eq!(strip_sound_tags("see [1] and [x]"), "see [1] and [x]");
        assert_eq!(
            strip_sound_tags("请看[第三章附录]的推导"),
            "请看[第三章附录]的推导"
        );
        assert_eq!(
            strip_sound_tags("the interval [a b], [sic]"),
            "the interval [a b], [sic]"
        );
        assert_eq!(strip_sound_tags("[Applause] thanks"), "thanks");
        assert_eq!(strip_sound_tags("word\\hword"), "word word");
    }

    #[test]
    fn rolling_captions_drop_music_tags_without_breaking_sentences() {
        let srt = rolling_srt(
            &[
                (0, "It's right. [music]"),
                (2000, "[music]"),
                (4000, "Today's models are [music] better."),
            ],
            6000,
        );
        let texts: Vec<String> = parse_srt(&srt).into_iter().map(|s| s.text).collect();
        assert_eq!(texts, vec!["It's right.", "Today's models are better."]);
    }

    #[test]
    fn a_cue_that_is_only_a_sound_tag_disappears() {
        let srt = "1\n00:00:01,000 --> 00:00:02,000\n[Applause]\n\n2\n00:00:02,000 --> 00:00:03,000\n谢谢大家";
        let texts: Vec<String> = parse_srt(srt).into_iter().map(|s| s.text).collect();
        assert_eq!(texts, vec!["谢谢大家"]);
    }

    #[test]
    fn two_word_sound_tags_split_across_timed_words_are_dropped_too() {
        let word = |at_ms: i64, text: &str| TimedWord {
            at_ms,
            text: text.into(),
            spaced: true,
        };
        let words = vec![
            word(0, "[music"),
            word(100, " playing]"),
            word(200, " so"),
            word(300, " today"),
            word(400, " [see"),
            word(500, " slide]"),
        ];
        let kept: Vec<String> = strip_timed_sound_tags(&words)
            .into_iter()
            .map(|word| word.text.trim().to_string())
            .collect();
        assert_eq!(
            kept,
            ["so", "today", "[see", "slide]"],
            "不是音效的方括号原样留着"
        );
    }

    /// yt-dlp 下到的 YouTube 自动字幕原文（「Yes, you should panic about AI」开头）。
    const YOUTUBE_ROLLING_VTT: &str = "WEBVTT\nKind: captions\nLanguage: en\n\n\
00:00:00.000 --> 00:00:01.990 align:start position:0%\n \n\
Imagine<00:00:00.800><c> you've</c><00:00:01.120><c> got</c><00:00:01.280><c> two</c><00:00:01.520><c> groups</c><00:00:01.760><c> of</c>\n\n\
00:00:01.990 --> 00:00:02.000 align:start position:0%\nImagine you've got two groups of\n \n\n\
00:00:02.000 --> 00:00:04.309 align:start position:0%\nImagine you've got two groups of\n\
experts.<00:00:02.800><c> Group</c><00:00:03.040><c> one</c><00:00:03.439><c> says</c><00:00:03.679><c> all</c><00:00:03.919><c> kinds</c><00:00:04.080><c> of</c>\n\n\
00:00:04.309 --> 00:00:04.319 align:start position:0%\nexperts. Group one says all kinds of\n \n\n\
00:00:04.319 --> 00:00:06.309 align:start position:0%\nexperts. Group one says all kinds of\n\
reasonable<00:00:04.880><c> things</c><00:00:05.120><c> you</c><00:00:05.359><c> intuitively</c><00:00:06.000><c> agree.</c>\n\n\
00:00:06.309 --> 00:00:06.319 align:start position:0%\nreasonable things you intuitively agree.\n \n\n\
00:00:06.319 --> 00:00:08.470 align:start position:0%\nreasonable things you intuitively agree.\n\
[&nbsp;__&nbsp;]<00:00:06.900><c> right.</c>\n";

    #[test]
    fn youtube_vtt_sentences_start_on_the_spoken_word() {
        let segs = parse_srt(YOUTUBE_ROLLING_VTT);
        let texts: Vec<&str> = segs.iter().map(|s| s.text.as_str()).collect();
        assert_eq!(
            texts,
            vec![
                "Imagine you've got two groups of experts.",
                "Group one says all kinds of reasonable things you intuitively agree.",
                "[ __ ] right.",
            ]
        );
        // 逐词时间：「Group」在 2.800 秒说出来，不是按字数估的 2.6 秒左右。
        assert_eq!((segs[0].start_ms, segs[0].end_ms), (0, 2800));
        assert_eq!((segs[1].start_ms, segs[1].end_ms), (2800, 6319));
        assert_eq!((segs[2].start_ms, segs[2].end_ms), (6319, 8470));
    }

    #[test]
    fn markup_is_stripped_but_comparisons_stay() {
        assert_eq!(
            strip_markup("<i>斜体</i> 和 <font color=\"red\">红字</font>", 0).0,
            "斜体 和 红字"
        );
        assert_eq!(
            strip_markup("if a < b and c > d", 0).0,
            "if a < b and c > d"
        );
        assert_eq!(strip_markup("Q&amp;A &lt;3", 0).0, "Q&A <3");
        let (text, words) = strip_markup("hi<00:00:08.940><c> this</c>", 7940);
        assert_eq!(text, "hi this");
        let words = words.unwrap();
        assert_eq!(
            words
                .iter()
                .map(|w| (w.at_ms, w.text.as_str()))
                .collect::<Vec<_>>(),
            vec![(7940, "hi"), (8940, "this")]
        );
    }

    #[test]
    fn vtt_times_may_leave_out_the_hours() {
        let segs = parse_srt("WEBVTT\n\n01:02.500 --> 01:04.000\n短的时间轴");
        assert_eq!((segs[0].start_ms, segs[0].end_ms), (62_500, 64_000));
    }

    #[test]
    fn ordinary_subtitles_with_a_repeated_line_are_left_alone() {
        let srt = "1\n00:00:01,000 --> 00:00:02,000\n对。\n\n2\n00:00:02,000 --> 00:00:03,000\n对。\n\n\
                   3\n00:00:03,000 --> 00:00:04,000\n我们开始吧\n\n4\n00:00:04,000 --> 00:00:05,000\n今天讲梯度";
        let texts: Vec<String> = parse_srt(srt).into_iter().map(|s| s.text).collect();
        assert_eq!(texts, vec!["对。", "对。", "我们开始吧", "今天讲梯度"]);
    }

    #[test]
    fn a_numeric_line_inside_a_cue_is_text_not_an_index() {
        let srt = "1\n00:00:01,000 --> 00:00:02,000\n答案是\n42\n\n2\n00:00:02,000 --> 00:00:03,000\n下一句";
        let texts: Vec<String> = parse_srt(srt).into_iter().map(|s| s.text).collect();
        assert_eq!(texts, vec!["答案是 42", "下一句"]);
    }

    const ASS: &str = "[Script Info]\r\nTitle: 线代第一讲\r\nScriptType: v4.00+\r\n\r\n\
[V4+ Styles]\r\nFormat: Name, Fontname, Fontsize\r\nStyle: Default,Arial,20\r\n\r\n\
[Events]\r\n\
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\r\n\
Dialogue: 0,0:00:05.50,0:00:07.00,Default,,0,0,0,,{\\an8}第二句，带逗号, 也不拆\r\n\
Dialogue: 0,0:00:01.00,0:00:03.20,中文,,0,0,0,,{\\b1}矩阵{\\b0}是一张数表\\N第二行\r\n\
Dialogue: 0,0:00:01.00,0:00:03.20,English,,0,0,0,,A matrix is a table\r\n\
Comment: 0,0:00:04.00,0:00:05.00,Default,,0,0,0,,注释掉的台词\r\n\
Dialogue: 0,0:00:04.00,0:00:05.00,Sign,,0,0,0,,{\\p1}m 0 0 l 100 0 100 100{\\p0}\r\n\
Dialogue: 0,0:00:08.00,0:00:09.00,Default,,0,0,0,,[音乐]\r\n";

    #[test]
    fn parses_ass_dialogue_lines() {
        let segs = parse_subtitle(ASS);
        assert_eq!(
            segs,
            vec![
                SubSegment {
                    start_ms: 1000,
                    end_ms: 3200,
                    text: "矩阵是一张数表 第二行 A matrix is a table".into(),
                },
                SubSegment {
                    start_ms: 5500,
                    end_ms: 7000,
                    text: "第二句，带逗号, 也不拆".into(),
                },
            ]
        );
    }

    #[test]
    fn ssa_format_line_picks_the_columns() {
        let ssa = "[Script Info]\nScriptType: v4.00\n\n[Events]\n\
Format: Marked, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n\
Dialogue: Marked=0,0:01:02.5,0:01:04.25,Default,NTP,0000,0000,0000,!Effect,讲到 {\\i1}特征值{\\i0}\\h了\n";
        assert_eq!(
            parse_subtitle(ssa),
            vec![SubSegment {
                start_ms: 62_500,
                end_ms: 64_250,
                text: "讲到 特征值 了".into(),
            }]
        );
        // 不是 ASS 的照旧走 SRT。
        let srt = "1\n00:00:01,000 --> 00:00:02,000\n你好";
        assert_eq!(parse_subtitle(srt), parse_srt(srt));
    }

    #[test]
    fn ass_times_and_text_edge_cases() {
        assert_eq!(parse_ass_time("1:02:03.04"), Some(3_723_040));
        assert_eq!(parse_ass_time("0:00:01.5"), Some(1_500));
        assert_eq!(parse_ass_time("0:00:01"), None);
        assert_eq!(parse_ass_time("0:00:01.ab"), None);
        assert_eq!(ass_text("{\\pos(10,20)\\pbo0}a {注释}b\\nc"), "a b c");
        assert_eq!(ass_text("未合上的 {花括号"), "未合上的 {花括号");
    }

    async fn seed_video_for_gate(dir: &tempfile::TempDir) -> (crate::db::Db, String) {
        let db = crate::db::Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "c".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let vpath = dir.path().join("v.mp4");
        std::fs::write(&vpath, b"x").unwrap();
        let video = crate::commands::videos::add_local_video(&db, &course.id, vpath, None)
            .await
            .unwrap();
        (db, video.id)
    }

    #[tokio::test]
    async fn autocorrect_gate_prefers_per_video_over_global() {
        let dir = tempfile::tempdir().unwrap();
        let (db, video_id) = seed_video_for_gate(&dir).await;

        // 都未设置：默认开。
        assert!(autocorrect_enabled(&db, &video_id).await.unwrap());

        // 全局关、视频未设置 → 跟随全局：关。
        sqlx::query("INSERT INTO settings(key,value) VALUES('subtitle_autocorrect','false')")
            .execute(&db.pool)
            .await
            .unwrap();
        assert!(!autocorrect_enabled(&db, &video_id).await.unwrap());

        // 视频级 true 覆盖全局 false。
        sqlx::query("UPDATE videos SET subtitle_autocorrect=1 WHERE id=?")
            .bind(&video_id)
            .execute(&db.pool)
            .await
            .unwrap();
        assert!(autocorrect_enabled(&db, &video_id).await.unwrap());

        // 视频级 false 覆盖全局 true。
        sqlx::query("UPDATE settings SET value='true' WHERE key='subtitle_autocorrect'")
            .execute(&db.pool)
            .await
            .unwrap();
        sqlx::query("UPDATE videos SET subtitle_autocorrect=0 WHERE id=?")
            .bind(&video_id)
            .execute(&db.pool)
            .await
            .unwrap();
        assert!(!autocorrect_enabled(&db, &video_id).await.unwrap());
    }

    #[tokio::test]
    async fn ingest_writes_segments_without_correction() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "c".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let vpath = dir.path().join("v.mp4");
        std::fs::write(&vpath, b"x").unwrap();
        let video = crate::commands::videos::add_local_video(&db, &course.id, vpath, None)
            .await
            .unwrap();

        let srt =
            "1\n00:00:00,000 --> 00:00:01,000\n第一句\n\n2\n00:00:01,000 --> 00:00:02,000\n第二句";
        let n = ingest_subtitle(&db, &video.id, srt, None, false, None)
            .await
            .unwrap();
        assert_eq!(n, 2);
        let cnt: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM transcripts WHERE video_id=?")
            .bind(&video.id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(cnt, 2);
        // 字幕到底还是导进来了：下载时记下的「没拿到字幕」作废。
        sqlx::query("UPDATE videos SET subtitle_missing='rateLimited' WHERE id=?")
            .bind(&video.id)
            .execute(&db.pool)
            .await
            .unwrap();
        ingest_subtitle(&db, &video.id, srt, None, false, None)
            .await
            .unwrap();
        let missing: Option<String> =
            sqlx::query_scalar("SELECT subtitle_missing FROM videos WHERE id=?")
                .bind(&video.id)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(missing, None);
    }

    /// 字幕纠错也要逐批报进度：此前整段停在 60%，进度条只靠前端按时间估着往前挪。
    #[tokio::test]
    async fn subtitle_correction_reports_progress() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "c".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let vpath = dir.path().join("v.mp4");
        std::fs::write(&vpath, b"x").unwrap();
        let video = crate::commands::videos::add_local_video(&db, &course.id, vpath, None)
            .await
            .unwrap();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(f64, String)>::new()));
        let sink = {
            let seen = std::sync::Arc::clone(&seen);
            move |at: f64, message: &str| seen.lock().unwrap().push((at, message.to_string()))
        };

        let srt = "1\n00:00:00,000 --> 00:00:01,000\n第一句";
        // 空补丁：不改任何字，这里只看进度有没有报出来。
        let correct = Some((
            Provider::Mock {
                canned: "[]".into(),
            },
            "m".to_string(),
        ));
        ingest_subtitle(&db, &video.id, srt, correct, false, Some(&sink))
            .await
            .unwrap();

        let seen = seen.lock().unwrap().clone();
        assert_eq!(seen.last().map(|(at, _)| *at), Some(1.0), "实际 {seen:?}");
    }

    #[tokio::test]
    async fn subtitle_is_kept_when_ai_correction_fails() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "c".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let vpath = dir.path().join("v.mp4");
        std::fs::write(&vpath, b"x").unwrap();
        let video = crate::commands::videos::add_local_video(&db, &course.id, vpath, None)
            .await
            .unwrap();
        let correct = Some((
            Provider::Failing {
                permanent: true,
                message: "余额不足".into(),
                calls: std::sync::atomic::AtomicUsize::new(0),
            },
            "m".to_string(),
        ));
        let srt = "1\n00:00:00,000 --> 00:00:01,000\n第一句";

        let count = ingest_subtitle(&db, &video.id, srt, correct, true, None)
            .await
            .unwrap();

        assert_eq!(count, 1);
        let text: String = sqlx::query_scalar("SELECT text FROM transcripts WHERE video_id=?")
            .bind(&video.id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(text, "第一句");
    }

    #[tokio::test]
    async fn invalid_subtitle_does_not_erase_existing_transcript() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "c".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let vpath = dir.path().join("v.mp4");
        std::fs::write(&vpath, b"x").unwrap();
        let video = crate::commands::videos::add_local_video(&db, &course.id, vpath, None)
            .await
            .unwrap();
        let valid = "1\n00:00:00,000 --> 00:00:01,000\n原文";
        ingest_subtitle(&db, &video.id, valid, None, false, None)
            .await
            .unwrap();
        let backups_before: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM transcript_backups WHERE video_id=?")
                .bind(&video.id)
                .fetch_one(&db.pool)
                .await
                .unwrap();

        assert!(
            ingest_subtitle(&db, &video.id, "not an srt file", None, false, None)
                .await
                .is_err()
        );

        let texts: Vec<String> = sqlx::query_scalar(
            "SELECT text FROM transcripts WHERE video_id=? ORDER BY segment_idx",
        )
        .bind(&video.id)
        .fetch_all(&db.pool)
        .await
        .unwrap();
        assert_eq!(texts, vec!["原文"]);
        let backups_after: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM transcript_backups WHERE video_id=?")
                .bind(&video.id)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(backups_after, backups_before);
    }

    #[test]
    fn decodes_utf8_gbk_and_utf16_subtitles() {
        let srt = "1\n00:00:01,000 --> 00:00:02,000\n梯度下降\n";
        assert_eq!(decode_subtitle_bytes(srt.as_bytes()), srt);
        let mut with_bom = vec![0xEF, 0xBB, 0xBF];
        with_bom.extend_from_slice(srt.as_bytes());
        assert_eq!(decode_subtitle_bytes(&with_bom), srt);
        // 中文 Windows 上做的字幕：GBK。
        let (gbk, _, _) = encoding_rs::GBK.encode(srt);
        assert_eq!(decode_subtitle_bytes(&gbk), srt);
        // 记事本「Unicode」存出来的：UTF-16LE 带 BOM。
        let mut utf16 = vec![0xFF, 0xFE];
        for unit in srt.encode_utf16() {
            utf16.extend_from_slice(&unit.to_le_bytes());
        }
        assert_eq!(decode_subtitle_bytes(&utf16), srt);
        assert_eq!(parse_srt(&decode_subtitle_bytes(&gbk))[0].text, "梯度下降");
    }

    #[test]
    fn sibling_subtitle_prefers_chinese_then_untagged_then_srt() {
        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("第3讲 梯度下降.mp4");
        std::fs::write(&video, b"x").unwrap();
        assert_eq!(find_sibling_subtitle(&video), None);

        // 不同名的、不是字幕的、名字只是前缀相同的，都不算。
        for name in ["别的课.srt", "第3讲 梯度下降.txt", "第3讲 梯度下降2.srt"] {
            std::fs::write(dir.path().join(name), b"x").unwrap();
        }
        assert_eq!(find_sibling_subtitle(&video), None);

        std::fs::write(dir.path().join("第3讲 梯度下降.en.srt"), b"x").unwrap();
        assert_eq!(
            find_sibling_subtitle(&video),
            Some((dir.path().join("第3讲 梯度下降.en.srt"), Some("en".into())))
        );
        std::fs::write(dir.path().join("第3讲 梯度下降.ass"), b"x").unwrap();
        assert_eq!(
            find_sibling_subtitle(&video).unwrap().0,
            dir.path().join("第3讲 梯度下降.ass")
        );
        std::fs::write(dir.path().join("第3讲 梯度下降.vtt"), b"x").unwrap();
        assert_eq!(
            find_sibling_subtitle(&video).unwrap().0,
            dir.path().join("第3讲 梯度下降.vtt")
        );
        std::fs::write(dir.path().join("第3讲 梯度下降.SRT"), b"x").unwrap();
        assert_eq!(
            find_sibling_subtitle(&video),
            Some((dir.path().join("第3讲 梯度下降.SRT"), None))
        );
        std::fs::write(dir.path().join("第3讲 梯度下降.ai-zh.srt"), b"x").unwrap();
        assert_eq!(
            find_sibling_subtitle(&video),
            Some((
                dir.path().join("第3讲 梯度下降.ai-zh.srt"),
                Some("ai-zh".into())
            ))
        );
    }

    #[tokio::test]
    async fn local_import_records_a_sibling_subtitle() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("v.zh.srt"), b"x").unwrap();
        let (db, vid) = seed_video_for_gate(&dir).await;
        let (path, lang): (Option<String>, Option<String>) =
            sqlx::query_as("SELECT subtitle_path, subtitle_lang FROM videos WHERE id=?")
                .bind(&vid)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(
            path.as_deref(),
            Some(dir.path().join("v.zh.srt").to_string_lossy().as_ref())
        );
        assert_eq!(lang.as_deref(), Some("zh"));
    }

    #[tokio::test]
    async fn manual_import_replaces_transcript_and_marks_recognition_done() {
        let dir = tempfile::tempdir().unwrap();
        let (db, vid) = seed_video_for_gate(&dir).await;
        let srt = "1\n00:00:01,000 --> 00:00:02,000\n第一句\n\n2\n00:00:02,000 --> 00:00:04,000\n第二句\n";
        let (gbk, _, _) = encoding_rs::GBK.encode(srt);

        assert_eq!(import_subtitle_bytes(&db, &vid, &gbk).await.unwrap(), 2);
        let texts: Vec<String> = sqlx::query_scalar(
            "SELECT text FROM transcripts WHERE video_id=? ORDER BY segment_idx",
        )
        .bind(&vid)
        .fetch_all(&db.pool)
        .await
        .unwrap();
        assert_eq!(texts, ["第一句", "第二句"]);

        let jobs = crate::jobs::list_for_video(&db, &vid).await.unwrap();
        let status = |stage: &str| {
            jobs.iter()
                .find(|job| job.stage == stage)
                .map(|job| job.status.clone())
        };
        // 之后再处理只补 AI 步骤，不会拿语音识别盖掉导入的字幕。
        assert_eq!(status("asr").as_deref(), Some("done"));
        assert_eq!(status("audio").as_deref(), Some("canceled"));

        // 再导一份：照样替换。
        let again = "00:00:00.500 --> 00:00:03.000\n换过的字幕\n";
        assert_eq!(
            import_subtitle_bytes(&db, &vid, again.as_bytes())
                .await
                .unwrap(),
            1
        );
        let texts: Vec<String> =
            sqlx::query_scalar("SELECT text FROM transcripts WHERE video_id=?")
                .bind(&vid)
                .fetch_all(&db.pool)
                .await
                .unwrap();
        assert_eq!(texts, ["换过的字幕"]);
    }

    #[tokio::test]
    async fn manual_import_rejects_unusable_files_and_keeps_the_transcript() {
        let dir = tempfile::tempdir().unwrap();
        let (db, vid) = seed_video_for_gate(&dir).await;
        let good = "00:00:01.000 --> 00:00:02.000\n原来的文稿\n";
        import_subtitle_bytes(&db, &vid, good.as_bytes())
            .await
            .unwrap();

        let not_subtitles = import_subtitle_bytes(&db, &vid, "只是一段笔记".as_bytes())
            .await
            .unwrap_err();
        assert!(not_subtitles.to_string().contains("SRT"));

        sqlx::query("UPDATE videos SET duration_ms=60000 WHERE id=?")
            .bind(&vid)
            .execute(&db.pool)
            .await
            .unwrap();
        let wrong_video = "01:00:00.000 --> 01:00:02.000\n另一节课\n";
        let error = import_subtitle_bytes(&db, &vid, wrong_video.as_bytes())
            .await
            .unwrap_err();
        assert!(error.to_string().contains("视频结束之后"));

        let too_big = vec![b'a'; MAX_SUBTITLE_BYTES + 1];
        assert!(import_subtitle_bytes(&db, &vid, &too_big).await.is_err());

        let texts: Vec<String> =
            sqlx::query_scalar("SELECT text FROM transcripts WHERE video_id=?")
                .bind(&vid)
                .fetch_all(&db.pool)
                .await
                .unwrap();
        assert_eq!(texts, ["原来的文稿"]);
    }
}
