-- B 站在线学习的笔记存在设置表里（bilibili_online_course_<课程 id>，只在本机）。
-- 课程移进回收站时要留着（还能恢复），只有课程行真被删掉（清空回收站、过期清理、
-- 同步删除）时才跟着删，免得留下孤儿设置。
CREATE TRIGGER IF NOT EXISTS courses_purge_bilibili_online_notes
AFTER DELETE ON courses
BEGIN
  DELETE FROM settings WHERE key = 'bilibili_online_course_' || OLD.id;
END;
