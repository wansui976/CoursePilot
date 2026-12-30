//! 模型结构化输出里的时间：解析、认单位、核对。
//!
//! 讲稿每行只标 `[mm:ss]`。以前的提示词却要模型「照抄毫秒」，等于让它自己换算——小模型
//! 经常直接写秒数，应用按毫秒存下来，整节课的章节就全挤在 00:00。现在提示词改成照抄
//! `mm:ss`；模型仍然写成数字时，拿讲稿行首的时间去对，看它写的是秒还是毫秒。

use serde_json::Value;
use std::collections::HashSet;

/// 模型给出的一个时间。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelTime {
    /// 写成了 `mm:ss` / `h:mm:ss`，单位没有歧义。毫秒。
    Clock(i64),
    /// 写成了一个数，单位要对照讲稿才知道。
    Number(i64),
}

impl ModelTime {
    /// 认字符串、数字，以及写成字符串的数字；其余、负数返回 None。
    pub fn parse(value: &Value) -> Option<Self> {
        let number = |n: f64| {
            (0.0..1e12)
                .contains(&n)
                .then_some(Self::Number(n.round() as i64))
        };
        match value {
            Value::Number(n) => number(n.as_f64()?),
            Value::String(text) => match first_clock(text) {
                Some(ms) => Some(Self::Clock(ms)),
                None => number(text.trim().parse().ok()?),
            },
            _ => None,
        }
    }
}

/// 文字里的第一个时间点：`[12:30]`、`12:30-15:00`、全角冒号都认。
fn first_clock(text: &str) -> Option<i64> {
    text.replace('：', ":")
        .split(|c: char| !(c.is_ascii_digit() || c == ':'))
        .find_map(super::assistant::evidence::parse_clock)
}

/// 模型看到的那份讲稿的时间线。
pub struct Timeline {
    /// 行首出现过的时间（秒）。
    stamps: HashSet<i64>,
    /// 视频在哪里结束（毫秒）。
    pub end_ms: i64,
}

impl Timeline {
    /// `context` 是交给模型的讲稿（长视频是提要稿，时间同样写在方括号里）。
    /// `end_ms` 拿不到时用最后一个行首时间。
    pub fn new(context: &str, end_ms: Option<i64>) -> Self {
        let stamps: HashSet<i64> = context
            .split('[')
            .skip(1)
            .filter_map(|rest| super::assistant::evidence::parse_clock(rest.split(']').next()?))
            .map(|ms| ms / 1000)
            .collect();
        let last = stamps.iter().max().copied().unwrap_or(0) * 1000;
        Self {
            stamps,
            end_ms: end_ms.unwrap_or(0).max(last),
        }
    }

    /// 这个时间（精确到秒）在讲稿行首出现过。
    pub fn has(&self, ms: i64) -> bool {
        self.stamps.contains(&(ms / 1000))
    }

    /// 把同一次输出里的时间都换成毫秒。单位按整批判断：同一次输出里的写法是一致的，
    /// 单看一个 `2000` 分不清是 2 秒还是 33 分 20 秒。
    pub fn to_ms(&self, times: &[ModelTime]) -> Vec<i64> {
        let numbers: Vec<i64> = times
            .iter()
            .filter_map(|time| match time {
                ModelTime::Number(n) if *n > 0 => Some(*n),
                _ => None,
            })
            .collect();
        let scale = if self.written_in_seconds(&numbers) {
            1000
        } else {
            1
        };
        times
            .iter()
            .map(|time| match time {
                ModelTime::Clock(ms) => *ms,
                ModelTime::Number(n) => n * scale,
            })
            .collect()
    }

    /// 这批数字是秒而不是毫秒：哪种单位能对上更多讲稿行首就是哪种，一样多按毫秒。
    /// 两种都一处对不上时看范围：按毫秒全挤在开头二十分之一里，按秒又都没超出视频，就是秒。
    fn written_in_seconds(&self, numbers: &[i64]) -> bool {
        let as_seconds = numbers.iter().filter(|n| self.stamps.contains(n)).count();
        let as_ms = numbers
            .iter()
            .filter(|n| **n % 1000 == 0 && self.stamps.contains(&(**n / 1000)))
            .count();
        if as_seconds + as_ms > 0 {
            return as_seconds > as_ms;
        }
        numbers
            .iter()
            .max()
            .is_some_and(|max| max * 20 < self.end_ms && max * 1000 <= self.end_ms)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn timeline() -> Timeline {
        Timeline::new(
            "以下是课程视频的完整内容（每行格式 [mm:ss] 文本）：\n[00:00] 甲\n[00:32] 乙\n[00:44] (板书) 丙\n[00:58] 丁",
            Some(68_000),
        )
    }

    fn ms(timeline: &Timeline, raw: &[Value]) -> Vec<i64> {
        let times: Vec<ModelTime> = raw.iter().filter_map(ModelTime::parse).collect();
        timeline.to_ms(&times)
    }

    #[test]
    fn clock_text_is_read_without_guessing_a_unit() {
        let t = timeline();
        assert_eq!(
            ms(
                &t,
                &[json!("00:32"), json!("[00:44]"), json!("00：58-01:08")]
            ),
            vec![32_000, 44_000, 58_000]
        );
        // 讲稿超过一小时后分钟数会到三位，也可能写成 h:mm:ss。
        assert_eq!(
            ms(&t, &[json!("92:50"), json!("1:32:50")]),
            vec![5_570_000, 5_570_000]
        );
        assert_eq!(ModelTime::parse(&json!("开头")), None);
        assert_eq!(ModelTime::parse(&json!(-5)), None);
        assert_eq!(ModelTime::parse(&json!(null)), None);
    }

    #[test]
    fn seconds_written_as_numbers_are_recognised_by_the_transcript_lines() {
        // 功能测试里真实出现过的一组：0/32/44/58/68 是秒，按毫秒存章节全是 00:00。
        let t = timeline();
        assert_eq!(
            ms(&t, &[json!(0), json!(32), json!(44), json!(58), json!(68)]),
            vec![0, 32_000, 44_000, 58_000, 68_000]
        );
        assert_eq!(ms(&t, &[json!("44")]), vec![44_000]);
    }

    #[test]
    fn milliseconds_stay_milliseconds() {
        let t = timeline();
        assert_eq!(
            ms(&t, &[json!(0), json!(32_000), json!(58_000)]),
            vec![0, 32_000, 58_000]
        );
        // 2000 既可能是 2 秒也可能是 33:20，两种都对得上行首时按约定的毫秒算。
        let long = Timeline::new("[00:02] 甲\n[33:20] 乙", Some(3_600_000));
        assert_eq!(ms(&long, &[json!(2000)]), vec![2000]);
    }

    #[test]
    fn numbers_that_match_no_line_fall_back_to_the_range() {
        let t = Timeline::new("[00:00] 甲\n[10:00] 乙\n[50:00] 丙", Some(3_600_000));
        // 不是行首时间：按毫秒全在前 3 秒里，按秒正好铺满一小时。
        assert_eq!(ms(&t, &[json!(605), json!(3005)]), vec![605_000, 3_005_000]);
        assert_eq!(
            ms(&t, &[json!(605_123), json!(3_005_456)]),
            vec![605_123, 3_005_456]
        );
    }

    #[test]
    fn the_timeline_knows_which_seconds_the_model_could_see() {
        let t = timeline();
        assert!(t.has(32_000) && t.has(32_900));
        assert!(!t.has(33_000));
        assert_eq!(t.end_ms, 68_000);
        assert_eq!(Timeline::new("[01:00] 甲", None).end_ms, 60_000);
    }
}
