-- 助手记忆可以只记到某一天（「12 月 26 日期末」「这周只复习线代」）：
-- expires_on 是最后有效的那天（YYYY-MM-DD，本机的日子，和 exam_plans.exam_date 同一种写法），空的一直有效。
-- 过期的不带进提问、也不自动删：留在设置里标着，能续能删。
ALTER TABLE assistant_memories ADD COLUMN expires_on TEXT;
