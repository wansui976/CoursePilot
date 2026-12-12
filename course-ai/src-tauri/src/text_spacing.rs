//! 中英文之间补空格（借鉴 Vditor / MarkText 的「中西文自动空格」，规则同 pangu）：
//! 汉字、假名和英文字母、数字挨着时中间加一个空格——「用GPU算5个batch」写成
//! 「用 GPU 算 5 个 batch」。行内代码两边也补（「运行`ls`命令」→「运行 `ls` 命令」）。
//!
//! 只动正文：代码块、行内代码、公式、链接和图片地址、裸网址、HTML 标签、`[[互链]]` 的名字
//! 一个字都不改（互链按名字找，改了就找不到了）。用在 AI 生成的笔记和导出的 Markdown 上；
//! 编辑器里显示靠 CSS `text-autospace`，不改用户在编辑器里写的字。设置里可以关。

use crate::commands::settings::get_setting;
use crate::db::Db;
use crate::error::AppResult;

/// 设置项：`"false"` 是关，没设过算开。
pub const SETTING: &str = "cjk_latin_spacing";

pub async fn enabled(db: &Db) -> AppResult<bool> {
    Ok(get_setting(db, SETTING).await?.as_deref() != Some("false"))
}

/// 开着才补：AI 笔记、导出、发送到 Obsidian 都走这里。
pub async fn space_if_enabled(db: &Db, markdown: String) -> AppResult<String> {
    Ok(if enabled(db).await? {
        space_markdown(&markdown)
    } else {
        markdown
    })
}

fn is_cjk(c: char) -> bool {
    matches!(c as u32,
        0x3040..=0x30FF       // 平假名、片假名
        | 0x3400..=0x4DBF     // 扩展 A
        | 0x4E00..=0x9FFF     // 基本汉字
        | 0xF900..=0xFAFF     // 兼容汉字
        | 0x20000..=0x2FFFF) // 扩展 B 及以后
}

fn is_latin(c: char) -> bool {
    c.is_ascii_alphanumeric()
}

/// 前一个字和后一个字之间该不该补空格。`%` `°` 跟着前面的数字走（「50%的」→「50% 的」）。
fn needs_space(prev: char, next: char) -> bool {
    (is_cjk(prev) && is_latin(next))
        || ((is_latin(prev) || prev == '%' || prev == '°') && is_cjk(next))
}

fn push_spaced(out: &mut String, c: char) {
    if let Some(prev) = out.chars().next_back() {
        if needs_space(prev, c) {
            out.push(' ');
        }
    }
    out.push(c);
}

/// 从 `start` 起（指向开头的反引号）找成对的反引号串，返回整段的结束位置（不含）。
fn code_span_end(chars: &[char], start: usize) -> Option<usize> {
    let ticks = chars[start..].iter().take_while(|&&c| c == '`').count();
    let mut i = start + ticks;
    while i < chars.len() {
        if chars[i] == '`' {
            let run = chars[i..].iter().take_while(|&&c| c == '`').count();
            if run == ticks {
                return Some(i + run);
            }
            i += run;
        } else {
            i += 1;
        }
    }
    None
}

/// `$…$` 或 `$$…$$`（同一行里收尾）：返回结束位置。
fn math_span_end(chars: &[char], start: usize) -> Option<usize> {
    let double = chars.get(start + 1) == Some(&'$');
    let open = if double { 2 } else { 1 };
    let mut i = start + open;
    while i < chars.len() {
        if chars[i] == '\\' {
            i += 2;
            continue;
        }
        if chars[i] == '$' {
            if !double {
                return (i > start + 1).then_some(i + 1);
            }
            if chars.get(i + 1) == Some(&'$') {
                return Some(i + 2);
            }
        }
        i += 1;
    }
    None
}

/// `](` 后面的链接地址：到配对的右括号为止。
fn link_target_end(chars: &[char], start: usize) -> Option<usize> {
    let mut depth = 0usize;
    for (offset, &c) in chars[start..].iter().enumerate() {
        match c {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    return Some(start + offset + 1);
                }
            }
            '\n' => return None,
            _ => {}
        }
    }
    None
}

/// `http://` / `https://` 开头的裸网址：到空白、尖括号或汉字为止。
fn bare_url_end(chars: &[char], start: usize) -> Option<usize> {
    let rest: String = chars[start..chars.len().min(start + 8)].iter().collect();
    if !(rest.starts_with("http://") || rest.starts_with("https://")) {
        return None;
    }
    let len = chars[start..]
        .iter()
        .take_while(|&&c| !c.is_whitespace() && c != '<' && c != '>' && !is_cjk(c))
        .count();
    Some(start + len)
}

/// `<br>`、`</span>`、`<https://…>` 这类：尖括号里第一个字是字母、`/` 或 `!`，同一行收尾。
fn angle_end(chars: &[char], start: usize) -> Option<usize> {
    let first = *chars.get(start + 1)?;
    if !(first.is_ascii_alphabetic() || first == '/' || first == '!') {
        return None;
    }
    chars[start..]
        .iter()
        .position(|&c| c == '>')
        .map(|offset| start + offset + 1)
}

/// `[[名字]]`：名字原样留着。
fn wiki_link_end(chars: &[char], start: usize) -> Option<usize> {
    if chars.get(start + 1) != Some(&'[') {
        return None;
    }
    let mut i = start + 2;
    while i + 1 < chars.len() {
        match chars[i] {
            '\n' | '[' => return None,
            ']' if chars[i + 1] == ']' => return Some(i + 2),
            _ => i += 1,
        }
    }
    None
}

fn copy(out: &mut String, chars: &[char]) {
    out.extend(chars);
}

fn space_line(line: &str, out: &mut String) {
    let chars: Vec<char> = line.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        let protected = match c {
            '`' => code_span_end(&chars, i).map(|end| (end, true)),
            '$' => math_span_end(&chars, i).map(|end| (end, false)),
            '<' => angle_end(&chars, i).map(|end| (end, false)),
            '[' => wiki_link_end(&chars, i).map(|end| (end, false)),
            '(' if i > 0 && chars[i - 1] == ']' => {
                link_target_end(&chars, i).map(|end| (end, false))
            }
            // 裸网址和行内代码一样，两边挨着汉字时补空格。
            'h' => bare_url_end(&chars, i).map(|end| (end, true)),
            _ => None,
        };
        match protected {
            Some((end, spaced)) => {
                if spaced && out.chars().next_back().is_some_and(is_cjk) {
                    out.push(' ');
                }
                copy(out, &chars[i..end]);
                if spaced && chars.get(end).is_some_and(|&next| is_cjk(next)) {
                    out.push(' ');
                }
                i = end;
            }
            None => {
                push_spaced(out, c);
                i += 1;
            }
        }
    }
}

/// 整篇 Markdown 补空格。围栏代码块（``` / ~~~）、独占几行的 `$$` 公式块原样留着。
pub fn space_markdown(markdown: &str) -> String {
    let mut out = String::with_capacity(markdown.len() + markdown.len() / 16);
    let mut fence: Option<String> = None;
    let mut math_block = false;
    for raw in markdown.split_inclusive('\n') {
        let (line, newline) = match raw.strip_suffix('\n') {
            Some(line) => (line, "\n"),
            None => (raw, ""),
        };
        let trimmed = line.trim_start();
        if let Some(marker) = &fence {
            if trimmed.starts_with(marker.as_str()) {
                fence = None;
            }
            out.push_str(raw);
            continue;
        }
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            let marker: String = trimmed
                .chars()
                .take_while(|&c| c == '`' || c == '~')
                .collect();
            fence = Some(marker);
            out.push_str(raw);
            continue;
        }
        if trimmed.trim_end() == "$$" {
            math_block = !math_block;
            out.push_str(raw);
            continue;
        }
        if math_block {
            out.push_str(raw);
            continue;
        }
        // 每行单独排：行首的上一行末字不算「挨着」。
        let mut spaced = String::with_capacity(line.len() + 8);
        space_line(line, &mut spaced);
        out.push_str(&spaced);
        out.push_str(newline);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spaces_between_han_and_latin_or_digits() {
        assert_eq!(space_markdown("用GPU算5个batch"), "用 GPU 算 5 个 batch");
        assert_eq!(space_markdown("准确率50%的模型"), "准确率 50% 的模型");
        assert_eq!(
            space_markdown("已经有 空格的 GPU 不动"),
            "已经有 空格的 GPU 不动"
        );
        // 标点挨着不补。
        assert_eq!(space_markdown("梯度（gradient）。"), "梯度（gradient）。");
        assert_eq!(space_markdown("ひらがなとABC"), "ひらがなと ABC");
    }

    #[test]
    fn leaves_code_math_links_urls_and_wiki_links_alone() {
        let md = "运行`ls -la`命令，见[文档](https://例子.com/路径a)和https://x.org/中文b。\n\
                  公式$f(x)=x^2$里不动，<br>标签也不动，[[GPU加速]]是互链。";
        assert_eq!(
            space_markdown(md),
            "运行 `ls -la` 命令，见[文档](https://例子.com/路径a)和 https://x.org/ 中文 b。\n\
             公式$f(x)=x^2$里不动，<br>标签也不动，[[GPU加速]]是互链。"
        );
    }

    #[test]
    fn leaves_fenced_code_and_math_blocks_alone() {
        let md = "## 第1步\n\n```python\nprint(\"中文abc\")\n```\n\n$$\n\\text{损失}L\n$$\n结尾2行";
        assert_eq!(
            space_markdown(md),
            "## 第 1 步\n\n```python\nprint(\"中文abc\")\n```\n\n$$\n\\text{损失}L\n$$\n结尾 2 行"
        );
    }

    #[tokio::test]
    async fn the_setting_turns_it_off() {
        let db = Db::connect_and_migrate(&crate::db::test_db_path("text_spacing"))
            .await
            .unwrap();
        assert_eq!(
            space_if_enabled(&db, "第1讲".into()).await.unwrap(),
            "第 1 讲"
        );
        sqlx::query("INSERT INTO settings(key,value) VALUES (?, 'false')")
            .bind(SETTING)
            .execute(&db.pool)
            .await
            .unwrap();
        assert_eq!(
            space_if_enabled(&db, "第1讲".into()).await.unwrap(),
            "第1讲"
        );
    }

    #[test]
    fn keeps_timestamps_images_and_trailing_newline() {
        let md = "- 讲到[02:15]时\n![截图3](note-image:abc)\n";
        assert_eq!(
            space_markdown(md),
            "- 讲到[02:15]时\n![截图 3](note-image:abc)\n"
        );
    }
}
