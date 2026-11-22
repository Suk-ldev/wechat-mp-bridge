-- 登录态存储：挑战码 / 授权码 / access_token 共用一张表。
-- key 形如 ch_<code> / auth_<code> / token_<token>，value 是 JSON，exp 是过期秒。
CREATE TABLE state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  exp   INTEGER NOT NULL
);
CREATE INDEX idx_state_exp ON state (exp);
