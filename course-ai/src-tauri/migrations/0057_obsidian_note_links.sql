-- 「发送到 Obsidian」之后记下两边当时的样子，下次打开这一讲的笔记时比对：
-- Obsidian 那一节改过就提示拉回来（双向同步）。只存本机，不参与多设备同步。
CREATE TABLE IF NOT EXISTS obsidian_note_links (
    video_id TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    -- 发送后 Obsidian 里「课堂笔记（CoursePilot）」那一节的指纹
    sent_hash TEXT NOT NULL,
    -- 发送时本机笔记（Markdown）的指纹
    local_hash TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
