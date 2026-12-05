//! 脑图导出成 Obsidian 白板（JSON Canvas，`.canvas`）。
//!
//! 脑图存的是 Markmap 的 Markdown 大纲（`#` 标题和列表）。这里把它解析成一棵树，按「从左往右」排：
//! 每深一层往右挪一列，叶子从上往下依次排，父节点竖直居中在自己的子节点之间；节点是文字卡，
//! 卡里的 `[mm:ss]` 换成跳回这一讲那一秒的链接。导出后在 Obsidian 里能接着拖、接着连线。

use serde_json::{json, Value};

const COLUMN_GAP: i64 = 380;
const NODE_WIDTH: i64 = 300;
const ROW_GAP: i64 = 24;

#[derive(Debug, Clone, PartialEq)]
pub struct OutlineNode {
    pub text: String,
    pub children: Vec<OutlineNode>,
}

/// Markmap 大纲 → 树。`#` 是根（多个一级标题时套一个以讲名为文字的根），标题按级数、列表按缩进往下挂。
pub fn parse_outline(markdown: &str, fallback_title: &str) -> OutlineNode {
    // (深度, 文字)，深度从 0 起。
    let mut items: Vec<(usize, String)> = Vec::new();
    let mut heading_depth = 0usize;
    let mut in_fence = false;
    for raw in markdown.lines() {
        let trimmed = raw.trim_start();
        if trimmed.starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence || trimmed.is_empty() {
            continue;
        }
        let hashes = trimmed.chars().take_while(|c| *c == '#').count();
        if (1..=6).contains(&hashes) && trimmed[hashes..].starts_with(' ') {
            heading_depth = hashes - 1;
            items.push((heading_depth, trimmed[hashes..].trim().to_string()));
            continue;
        }
        let indent = raw.len() - trimmed.len();
        let bullet = trimmed
            .strip_prefix("- ")
            .or_else(|| trimmed.strip_prefix("* "))
            .or_else(|| trimmed.strip_prefix("+ "))
            .or_else(|| {
                let digits = trimmed.chars().take_while(|c| c.is_ascii_digit()).count();
                (digits > 0)
                    .then(|| trimmed[digits..].strip_prefix(". "))
                    .flatten()
            });
        if let Some(text) = bullet {
            items.push((heading_depth + 1 + indent / 2, text.trim().to_string()));
        }
    }
    let roots = items.iter().filter(|(d, _)| *d == 0).count();
    let shift = usize::from(roots != 1);
    let mut root = OutlineNode {
        text: fallback_title.to_string(),
        children: Vec::new(),
    };
    let mut first = true;
    for (depth, text) in items {
        let depth = depth + shift;
        if depth == 0 {
            if first {
                root.text = text;
                first = false;
            }
            continue;
        }
        insert_at(&mut root, depth, text);
    }
    root
}

fn insert_at(node: &mut OutlineNode, depth: usize, text: String) {
    if depth <= 1 || node.children.is_empty() {
        node.children.push(OutlineNode {
            text,
            children: Vec::new(),
        });
    } else {
        let last = node.children.last_mut().unwrap();
        insert_at(last, depth - 1, text);
    }
}

fn node_height(text: &str) -> i64 {
    // 一行大约 16 个汉字宽；卡片最矮 60。
    let lines = (text.chars().count() as i64 + 15) / 16;
    60.max(28 + lines * 26)
}

/// 树 → JSON Canvas。`linkify` 把卡片文字里的时间戳换成跳回链接。
pub fn to_canvas(root: &OutlineNode, linkify: impl Fn(&str) -> String) -> Value {
    let mut nodes = Vec::new();
    let mut edges = Vec::new();
    let mut next_y = 0i64;
    let mut counter = 0usize;
    place(
        root,
        0,
        &mut next_y,
        &mut counter,
        None,
        &mut nodes,
        &mut edges,
        &linkify,
    );
    json!({ "nodes": nodes, "edges": edges })
}

/// 返回这个节点的 (id, 中心 y)。叶子按顺序往下排，父节点居中在第一个和最后一个子节点之间。
#[allow(clippy::too_many_arguments)]
fn place(
    node: &OutlineNode,
    depth: i64,
    next_y: &mut i64,
    counter: &mut usize,
    parent: Option<&str>,
    nodes: &mut Vec<Value>,
    edges: &mut Vec<Value>,
    linkify: &impl Fn(&str) -> String,
) -> (String, i64) {
    *counter += 1;
    let id = format!("cp-{counter}");
    let height = node_height(&node.text);
    let mut child_centres = Vec::new();
    for child in &node.children {
        let (_, centre) = place(
            child,
            depth + 1,
            next_y,
            counter,
            Some(&id),
            nodes,
            edges,
            linkify,
        );
        child_centres.push(centre);
    }
    let centre = if child_centres.is_empty() {
        let centre = *next_y + height / 2;
        *next_y += height + ROW_GAP;
        centre
    } else {
        (child_centres[0] + child_centres[child_centres.len() - 1]) / 2
    };
    let mut card = json!({
        "id": id,
        "type": "text",
        "text": linkify(&node.text),
        "x": depth * COLUMN_GAP,
        "y": centre - height / 2,
        "width": NODE_WIDTH,
        "height": height,
    });
    if depth == 0 {
        card["color"] = json!("4");
    }
    nodes.push(card);
    if let Some(parent) = parent {
        edges.push(json!({
            "id": format!("e-{parent}-{id}"),
            "fromNode": parent,
            "fromSide": "right",
            "toNode": id,
            "toSide": "left",
        }));
    }
    (id, centre)
}

#[cfg(test)]
mod tests {
    use super::*;

    const MAP: &str = "# 梯度下降\n## 核心思想\n### 沿负梯度迭代 [03:00]\n## 学习率\n- 过大：震荡\n  - 甚至发散\n- 过小：收敛慢";

    #[test]
    fn outline_follows_headings_and_list_indents() {
        let root = parse_outline(MAP, "第 3 讲");
        assert_eq!(root.text, "梯度下降");
        assert_eq!(root.children.len(), 2);
        assert_eq!(root.children[0].children[0].text, "沿负梯度迭代 [03:00]");
        let rate = &root.children[1];
        assert_eq!(rate.children.len(), 2);
        assert_eq!(rate.children[0].children[0].text, "甚至发散");
    }

    #[test]
    fn several_top_headings_hang_under_the_lecture_title() {
        let root = parse_outline("# 甲\n## 甲一\n# 乙", "第 3 讲");
        assert_eq!(root.text, "第 3 讲");
        assert_eq!(
            root.children
                .iter()
                .map(|c| c.text.as_str())
                .collect::<Vec<_>>(),
            ["甲", "乙"]
        );
    }

    #[test]
    fn canvas_lays_columns_left_to_right_and_centres_parents() {
        let root = parse_outline(MAP, "x");
        let canvas = to_canvas(&root, |t| {
            t.replace("[03:00]", "[03:00](coursepilot://open?video=v&t=180)")
        });
        let nodes = canvas["nodes"].as_array().unwrap();
        let edges = canvas["edges"].as_array().unwrap();
        assert_eq!(nodes.len(), 7);
        assert_eq!(edges.len(), 6);
        let by_text = |t: &str| {
            nodes
                .iter()
                .find(|n| n["text"].as_str().unwrap().starts_with(t))
                .unwrap()
        };
        assert_eq!(by_text("梯度下降")["x"], 0);
        assert_eq!(by_text("学习率")["x"], COLUMN_GAP);
        assert_eq!(by_text("甚至发散")["x"], COLUMN_GAP * 3);
        assert!(by_text("沿负梯度")
            .get("text")
            .unwrap()
            .as_str()
            .unwrap()
            .contains("coursepilot://"));
        // 父节点在子节点之间。
        let y = |t: &str| {
            by_text(t)["y"].as_i64().unwrap() + by_text(t)["height"].as_i64().unwrap() / 2
        };
        assert!(y("梯度下降") > y("沿负梯度") && y("梯度下降") < y("过小"));
        assert!(edges
            .iter()
            .all(|e| e["fromSide"] == "right" && e["toSide"] == "left"));
    }
}
