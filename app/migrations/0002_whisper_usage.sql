-- 全站每天轉錄的秒數，用來估算 Workers AI 免費額度還剩多少
CREATE TABLE whisper_usage (
  day TEXT PRIMARY KEY,
  seconds REAL NOT NULL
);
