//! WorkBuddy 上的 DeepSeek 偶尔把自己的工具调用记号漏进正文：一行只有
//! `<｜DSML｜function_calls>`、`</｜DSML｜function_calls>` 这种光秃秃的标签。
//! 这里把「整行只有这种标签」的行去掉；带属性的（`<｜DSML｜invoke name="…">`）、
//! 和别的字挤在一行的都不动，宁可漏掉几行也不吃掉正文。
//!
//! 流式时一行还没写完就得先判断：开头还可能是这种标签的，先压着不发；一看出
//! 不是就整段放行，这一行剩下的照直发。

/// 逐片过滤正文。`push` 交出现在可以发的字，`finish` 交出压到最后的那点。
#[derive(Debug, Default)]
pub(crate) struct DsmlFilter {
    /// 当前行压着没发的开头。
    pending: String,
    /// 当前行已经放行过一部分：到换行为止都照直发。
    passing: bool,
}

impl DsmlFilter {
    pub(crate) fn push(&mut self, piece: &str) -> String {
        let mut out = String::new();
        for ch in piece.chars() {
            if self.passing {
                out.push(ch);
                if ch == '\n' {
                    self.passing = false;
                }
                continue;
            }
            if ch == '\n' {
                if scan(&self.pending) != Scan::Complete {
                    out.push_str(&self.pending);
                    out.push('\n');
                }
                self.pending.clear();
                continue;
            }
            self.pending.push(ch);
            if scan(&self.pending) == Scan::Invalid {
                out.push_str(&self.pending);
                self.pending.clear();
                self.passing = true;
            }
        }
        out
    }

    pub(crate) fn finish(&mut self) -> String {
        self.passing = false;
        let rest = std::mem::take(&mut self.pending);
        if scan(&rest) == Scan::Complete {
            String::new()
        } else {
            rest
        }
    }
}

/// 一整段话去掉漏出来的标签行（非流式的最终正文用）。
pub(crate) fn strip(text: &str) -> String {
    if !text.contains("DSML") {
        return text.to_string();
    }
    let mut filter = DsmlFilter::default();
    let mut out = filter.push(text);
    out.push_str(&filter.finish());
    out
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Scan {
    /// 已经不可能是标签行了。
    Invalid,
    /// 还可能是（空行、写了一半的标签）。
    Partial,
    /// 是一行或几个光秃秃的标签。
    Complete,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum State {
    /// 标签之间（或行首）。
    Between,
    /// 读过 `<`。
    Open,
    /// 读过 `</`。
    Slash,
    BarsBefore,
    /// 读过 `DSML` 的前几个字母。
    Dsml(usize),
    BarsAfter,
    Name,
    /// 名字后面的空格：只许接 `>`，有属性就不算。
    Space,
}

fn is_bar(ch: char) -> bool {
    ch == '|' || ch == '｜'
}

fn is_name(ch: char) -> bool {
    ch.is_ascii_alphabetic() || ch == '_'
}

fn scan(line: &str) -> Scan {
    const WORD: [char; 4] = ['D', 'S', 'M', 'L'];
    let mut state = State::Between;
    let mut saw_tag = false;
    for ch in line.chars() {
        state = match (state, ch) {
            (State::Between, ' ' | '\t' | '\r') => State::Between,
            (State::Between, '<') => State::Open,
            (State::Open, '/') => State::Slash,
            (State::Open | State::Slash | State::BarsBefore, c) if is_bar(c) => State::BarsBefore,
            (State::Open | State::Slash | State::BarsBefore, 'D') => State::Dsml(1),
            (State::Dsml(n), c) if n < WORD.len() && c == WORD[n] => State::Dsml(n + 1),
            (State::Dsml(4) | State::BarsAfter, c) if is_bar(c) => State::BarsAfter,
            (State::Dsml(4) | State::BarsAfter | State::Name, c) if is_name(c) => State::Name,
            (State::Name | State::Space, ' ') => State::Space,
            (State::Name | State::Space, '>') => {
                saw_tag = true;
                State::Between
            }
            _ => return Scan::Invalid,
        };
    }
    if state == State::Between && saw_tag {
        Scan::Complete
    } else {
        Scan::Partial
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn streamed(pieces: &[&str]) -> String {
        let mut filter = DsmlFilter::default();
        let mut out: String = pieces.iter().map(|p| filter.push(p)).collect();
        out.push_str(&filter.finish());
        out
    }

    #[test]
    fn bare_tag_lines_are_dropped() {
        let text = "先查一下。\n<｜DSML｜function_calls>\n</｜DSML｜function_calls>\n好了。";
        assert_eq!(strip(text), "先查一下。\n好了。");
        // 半角竖线、几个标签挤在一行、行首行尾的空白也认。
        assert_eq!(
            strip("a\n  <|DSML|tool_calls></|DSML|tool_calls> \nb"),
            "a\nb"
        );
        // 最后一行没有换行。
        assert_eq!(strip("答案\n</｜DSML｜function_calls>"), "答案\n");
    }

    #[test]
    fn tags_with_attributes_or_text_stay() {
        for text in [
            "<｜DSML｜invoke name=\"search\">\n",
            "调用 <｜DSML｜function_calls> 之后\n",
            "<div>\n",
            "<DSML>\n",
            "a < b 且 DSML 是缩写\n",
            "\n\n空行留着\n",
        ] {
            assert_eq!(strip(text), text, "{text:?}");
        }
    }

    #[test]
    fn streaming_holds_back_only_what_could_still_be_a_tag() {
        let mut filter = DsmlFilter::default();
        assert_eq!(filter.push("梯度"), "梯度", "普通字马上发");
        assert_eq!(filter.push("下降\n<｜DS"), "下降\n", "像标签的开头先压着");
        assert_eq!(filter.push("ML｜function_calls>"), "");
        assert_eq!(filter.push("\n继续"), "继续", "整行是标签，连换行一起丢");
        assert_eq!(filter.push("讲\n<"), "讲\n");
        assert_eq!(
            filter.push("div>"),
            "<div>",
            "<d 之后就不可能是了，压着的一起放"
        );
        assert_eq!(filter.finish(), "");
    }

    #[test]
    fn pieces_split_anywhere_give_the_same_text() {
        let text = "第一行\n<｜DSML｜function_calls>\n<｜DSML｜invoke name=\"x\">\n</｜DSML｜function_calls>\n末行";
        let whole = strip(text);
        let chars: Vec<String> = text.chars().map(String::from).collect();
        let pieces: Vec<&str> = chars.iter().map(String::as_str).collect();
        assert_eq!(streamed(&pieces), whole);
        assert_eq!(whole, "第一行\n<｜DSML｜invoke name=\"x\">\n末行");
    }
}
