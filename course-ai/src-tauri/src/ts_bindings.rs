//! 前端 `src/lib/ipc/bindings/` 里的类型由 ts-rs 从 Rust 结构体生成（`cargo test --lib export_bindings`）。
//!
//! 有几个字段在 Rust 里是普通字符串，取值另有常量列着（课程颜色、出题风格……）。为了让前端拿到
//! 准确的字面量类型，这些字段在生成时换成了只在测试里存在的枚举。这里核对那些枚举和真正的常量
//! 没有走样：常量加了一个值、枚举没跟上，测试就会失败。

use ts_rs::{Config, TS};

/// `"a" | "b" | "c"` 这样的字面量联合，按给出的顺序。
fn union_of(values: &[&str]) -> String {
    values
        .iter()
        .map(|value| format!("\"{value}\""))
        .collect::<Vec<_>>()
        .join(" | ")
}

fn inline<T: TS>() -> String {
    T::inline(&Config::default())
}

#[test]
fn course_color_matches_course_colors() {
    assert_eq!(
        inline::<crate::commands::courses::CourseColor>(),
        union_of(crate::commands::courses::COURSE_COLORS)
    );
}

#[test]
fn quiz_skill_matches_quiz_skills() {
    assert_eq!(
        inline::<crate::pipeline::ai::QuizSkill>(),
        union_of(&crate::pipeline::ai::QUIZ_SKILLS)
    );
}

#[test]
fn quiz_style_names_are_what_the_backend_parses() {
    use crate::pipeline::quiz::QuizStyle;
    let names = ["recall", "apply", "correct", "contrast", "reason", "code"];
    assert_eq!(inline::<QuizStyle>(), union_of(&names));
    for name in names {
        let style = QuizStyle::parse(name).expect(name);
        assert_eq!(style.id(), name);
    }
}

#[test]
fn quiz_set_style_is_quiz_style_plus_imported() {
    assert_eq!(
        inline::<crate::pipeline::ai::QuizSetStyle>(),
        union_of(&["recall", "apply", "correct", "contrast", "reason", "code", "imported"])
    );
}
