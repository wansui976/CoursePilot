-- 助手记忆可以只对一门课有效（「这门课术语给英文原词」「只考前五章」）：
-- course_id 为空是所有课程都带；有值时只在问这门课（或它的视频）时带上。
-- 不挂外键：同步时记忆可能比课程先到，那时只是先不带（同 exam_plans）。
-- 课程移进回收站时留着（还能恢复）；课程行真被删掉（清空回收站、过期清理、同步删除）时
-- 跟着删，删除照常经 assistant_memories 自己的触发器进出件箱。
ALTER TABLE assistant_memories ADD COLUMN course_id TEXT;

CREATE TRIGGER IF NOT EXISTS courses_purge_assistant_memories
AFTER DELETE ON courses
BEGIN
  DELETE FROM assistant_memories WHERE course_id = OLD.id;
END;
