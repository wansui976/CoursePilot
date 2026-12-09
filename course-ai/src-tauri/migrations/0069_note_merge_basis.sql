-- 笔记三方合并的底：上次与对端一致时的整份记录（只有笔记存，只存本机）。
-- 以前基准只存指纹，只能判断「并发了」；有了原文就能把两边的改动合在一起（`sync/note_merge.rs`）。
ALTER TABLE sync_apply_basis ADD COLUMN content TEXT;
