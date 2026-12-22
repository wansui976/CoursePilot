//! 课程问答时顺便翻一下用户自己的 Obsidian 笔记：问题里提到了这门课的哪些知识点，
//! 就拿这几个词去 vault 里搜，把最相关的几条交给模型参考（「你在《…》里记过」）。
//!
//! 只拿知识点名去搜：整句问题在 vault 里几乎搜不到东西，随手切词又会搜出一堆无关的。
//! 搜不到、连不上都静静跳过，不耽误回答。

use super::{format, ObsidianService, SearchHit};

/// 最多拿几个词去搜、最多带几条回来。
const MAX_TERMS: usize = 3;
const MAX_HITS: usize = 5;
const SNIPPET_CHARS: usize = 160;

/// 问题里出现了哪些知识点名（不分大小写）：长的优先，被更长的名字包含的不再单列。
pub fn terms_in_question(question: &str, concept_names: &[String]) -> Vec<String> {
    let lower = question.to_lowercase();
    let mut names: Vec<&String> = concept_names
        .iter()
        .filter(|name| name.chars().count() >= 2 && lower.contains(&name.to_lowercase()))
        .collect();
    names.sort_by_key(|name| std::cmp::Reverse(name.chars().count()));
    let mut out: Vec<String> = Vec::new();
    for name in names {
        if out.len() >= MAX_TERMS {
            break;
        }
        if out
            .iter()
            .any(|kept| kept.to_lowercase().contains(&name.to_lowercase()))
        {
            continue;
        }
        out.push(name.clone());
    }
    out
}

/// 搜出来的几条笔记：给模型看的一段，和是哪几篇（界面「带上的资料」列出来）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Recalled {
    pub block: String,
    pub paths: Vec<String>,
}

/// 按这几个词搜，去重后最多 [`MAX_HITS`] 条，排成给模型看的一段（包在 vault_data 里，声明不是指令）。
pub async fn recall(service: &dyn ObsidianService, terms: &[String]) -> Option<Recalled> {
    let mut hits: Vec<SearchHit> = Vec::new();
    for term in terms {
        let Ok(found) = service.search(term, None, MAX_HITS).await else {
            continue;
        };
        for hit in found {
            if hits.len() >= MAX_HITS {
                break;
            }
            if !hits.iter().any(|known| known.path == hit.path) {
                hits.push(hit);
            }
        }
    }
    if hits.is_empty() {
        return None;
    }
    let lines: Vec<String> = hits
        .iter()
        .map(|hit| {
            let (snippet, _) = format::truncate_chars(hit.snippet.trim(), SNIPPET_CHARS);
            match hit.heading.as_deref().filter(|h| !h.trim().is_empty()) {
                Some(heading) => format!("- 《{}》「{}」：{snippet}", hit.path, heading.trim()),
                None => format!("- 《{}》：{snippet}", hit.path),
            }
        })
        .collect();
    let body = format!(
        "用户自己在 Obsidian 里记过这些相关内容（只作参考）。用到时写明「你在《路径》里记过……」，\
         和课程原文不一致时以课程为准并指出差别；用不上就不提。\n{}",
        lines.join("\n")
    );
    Some(Recalled {
        block: format::wrap_vault_data(&body),
        paths: hits.into_iter().map(|hit| hit.path).collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::obsidian::memory::MemoryVault;

    #[test]
    fn picks_concept_names_mentioned_in_the_question() {
        let names: Vec<String> = ["梯度", "梯度下降", "学习率", "SVD", "a"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(
            terms_in_question("梯度下降里学习率太大会怎样？svd 呢", &names),
            vec!["梯度下降", "学习率", "SVD"]
        );
        assert!(terms_in_question("这节课讲了什么", &names).is_empty());
    }

    #[tokio::test]
    async fn recalls_matching_notes_as_quoted_data() {
        let vault = MemoryVault::with(&[
            ("数学/优化.md", "# 优化\n梯度下降：学习率太大会震荡"),
            ("杂记.md", "今天天气不错"),
        ]);
        let Recalled { block, paths } = recall(&vault, &["梯度下降".into()]).await.unwrap();
        assert_eq!(paths, vec!["数学/优化.md"]);
        assert!(block.contains("<vault_data>"));
        assert!(block.contains("《数学/优化.md》：梯度下降：学习率太大会震荡"));
        assert!(!block.contains("杂记"));
        assert!(recall(&vault, &["傅里叶".into()]).await.is_none());
    }
}
