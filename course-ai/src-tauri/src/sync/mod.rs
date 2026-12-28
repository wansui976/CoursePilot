pub mod apply;
pub mod compact;
pub mod content;
pub mod crypt;
pub mod e2ee;
pub mod envelope;
pub mod identity;
pub mod llm_config;
pub mod media;
pub mod note_merge;
pub mod outbox;
pub mod placement;
pub mod probe;
pub mod remote;
pub mod slide_images;
pub mod slides;
pub mod spool;
pub mod webdav;

/// 从网盘同步来、又要拿去当本地路径一段的标识（视频 id、文件扩展名）是否安全：
/// 只许字母、数字、`-`、`_`，不许空、不许太长。
///
/// 同步文件夹是别的设备写的；没开端到端加密时，能写这个文件夹的人就能写任何内容。
/// 视频 id 会拼进数据目录、下载目录，`../../..` 这样的 id 会把文件写到应用目录外面。
pub fn is_safe_path_component(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[cfg(test)]
mod path_component_tests {
    use super::is_safe_path_component;

    #[test]
    fn only_plain_ids_are_safe_path_components() {
        assert!(is_safe_path_component(
            "6f1c2a0e-8d3b-4c5e-9f7a-1b2c3d4e5f60"
        ));
        assert!(is_safe_path_component("mp4"));
        assert!(is_safe_path_component("BV1xx411c7mD_p2"));
        for bad in [
            "", "..", "../x", "a/b", "a\\b", "C:", "名字", "a b", "x.plist",
        ] {
            assert!(!is_safe_path_component(bad), "{bad}");
        }
        assert!(!is_safe_path_component(&"a".repeat(129)));
    }
}
