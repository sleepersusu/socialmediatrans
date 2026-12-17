CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  apify_token TEXT,            -- 加密後的金鑰
  apify_token_hint TEXT,       -- 只存末 4 碼，用來顯示
  created_at INTEGER NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

-- 同一使用者重複貼同一篇時直接回傳，不重複扣額度
CREATE TABLE items (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  shortcode TEXT NOT NULL,
  status TEXT NOT NULL,        -- processing / done
  result TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, shortcode)
);

CREATE TABLE usage (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (user_id, day)
);
