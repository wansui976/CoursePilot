-- 错题变式：连对三次的错题再做对一道换了数字 / 情境 / 问法的同类题，才离开错题本。
-- 出好的变式只存在出题的这台设备上；作答记进学习事件（kind = quiz，meta 带 variantOf），随事件同步，
-- 所以别的设备也知道这道错题的变式做对了没有。
CREATE TABLE mistake_variants (
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  -- 校验过的整道题（和 quizzes.questions_json 里的一项同一种写法）。
  question_json TEXT NOT NULL,
  -- 换了什么：number / context / reverse / wording。
  changed TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  answered_at INTEGER
);
CREATE INDEX idx_mistake_variants_card ON mistake_variants(card_id, created_at);

-- 没做对的变式自己也进错题本（kind = variant 的卡）：题目不在题库里，跟着卡存。
ALTER TABLE cards ADD COLUMN question_json TEXT;
