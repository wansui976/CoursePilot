-- 一场考试可以考几门课（考研数学：高数、线代、概率）。第一门还记在 course_id（老版本照样读得懂），
-- 其余几门的 id 放在这里（JSON 数组，按选的先后）。
ALTER TABLE exam_plans ADD COLUMN more_course_ids TEXT NOT NULL DEFAULT '[]';

-- 模拟考成绩只和考同样几门课的比：scope 是这几门课的 id 排好序、逗号隔开。以前的都只考一门。
ALTER TABLE mock_exams ADD COLUMN scope TEXT NOT NULL DEFAULT '';
UPDATE mock_exams SET scope = course_id;
CREATE INDEX idx_mock_exams_scope ON mock_exams(scope, finished_at);
