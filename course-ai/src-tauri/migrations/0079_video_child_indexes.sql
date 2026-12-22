-- 删视频（清空回收站、删课程）时，外键 ON DELETE CASCADE 要在子表里按 video_id 找行。
-- 这两张表的 video_id 没有能用的索引（concept_occurrences 的唯一键以 concept_id 打头），
-- 每删一个视频就把整张表扫一遍；知识点出现位置多的课程里，一次删几百个视频要好几秒。
-- 截图面板按 video_id 列出截图也是全表扫描。
CREATE INDEX IF NOT EXISTS idx_concept_occurrences_video ON concept_occurrences(video_id);
CREATE INDEX IF NOT EXISTS idx_screenshots_video ON screenshots(video_id, at_ms);
