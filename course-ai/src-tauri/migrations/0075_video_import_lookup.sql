-- 单个和批量导入都按课程和原路径查重。回收站里的视频不参与查重。
CREATE INDEX IF NOT EXISTS idx_videos_active_path
ON videos(course_id, file_path) WHERE deleted_at IS NULL;

-- 只在用户自选步骤时记录。旧视频和未自选的视频沿用全局设置。
ALTER TABLE videos ADD COLUMN import_stages TEXT;
