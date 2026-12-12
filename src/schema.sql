CREATE TABLE member (
  id             TEXT PRIMARY KEY,
  server_id      TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('human','agent')),
  name           TEXT NOT NULL,
  display_name   TEXT,
  mention_key    TEXT,
  description    TEXT,
  avatar_url     TEXT,
  role           TEXT NOT NULL DEFAULT 'member',
  email          TEXT,
  status         TEXT,
  runtime        TEXT,
  model          TEXT,
  computer_id    TEXT,
  creator_id     TEXT,
  credential_key TEXT UNIQUE,
  workspace_path TEXT,
  delivery_seq   INTEGER NOT NULL DEFAULT 0,
  agent_burst    INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL,
  deleted_at     TEXT
);

-- 登录账号与聊天身份分离：member 仍是消息/频道/@ 的统一身份，
-- account 只管登录凭证（普通用户 username=邮箱，种子 admin=ADMIN_USERNAME）。
CREATE TABLE IF NOT EXISTS account (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member')),
  member_id     TEXT NOT NULL,
  disabled_at   TEXT,
  created_at    TEXT NOT NULL,
  -- 注册来源归因（《埋点方案 v1.0.0》）：utm 原值、归一化 source、
  -- referrer（域名+路径）、首次落地路径、IP 国家与加盐哈希（不存明文 IP）。
  utm_source         TEXT,
  utm_medium         TEXT,
  utm_campaign       TEXT,
  utm_content        TEXT,
  utm_term           TEXT,
  source             TEXT,
  referrer           TEXT,
  landing_path       TEXT,
  signup_ip_country  TEXT,
  signup_ip_hash     TEXT
);
CREATE INDEX IF NOT EXISTS idx_account_source ON account(source);
CREATE INDEX IF NOT EXISTS idx_account_created ON account(created_at);
CREATE INDEX IF NOT EXISTS idx_account_country ON account(signup_ip_country);

-- 会话 token 明文只下发一次，落库存哈希。
CREATE TABLE IF NOT EXISTS session (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_account ON session(account_id);

-- 账号安全兜底：人工重置等管理操作的审计留痕（操作人/动作/目标/原因）。
CREATE TABLE IF NOT EXISTS admin_audit (
  id         TEXT PRIMARY KEY,
  actor      TEXT NOT NULL,
  action     TEXT NOT NULL,
  target     TEXT NOT NULL,
  target_ref TEXT,
  reason     TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_target ON admin_audit(target);

CREATE TABLE computer (
  id                TEXT PRIMARY KEY,
  server_id         TEXT NOT NULL,
  owner_id          TEXT,
  server_machine_id TEXT,
  name              TEXT NOT NULL,
  display_name      TEXT,
  api_key           TEXT UNIQUE,
  api_key_hash      TEXT,
  hostname          TEXT,
  os                TEXT,
  runtimes_json     TEXT NOT NULL DEFAULT '[]',
  daemon_version    TEXT,
  ready_at          TEXT,
  created_at        TEXT,
  last_seen_at      TEXT
);

CREATE TABLE channel (
  id                TEXT PRIMARY KEY,
  server_id         TEXT NOT NULL,
  owner_id          TEXT,
  kind              TEXT NOT NULL CHECK (kind IN ('public','private','dm','thread')),
  name              TEXT NOT NULL,
  description       TEXT,
  avatar_url        TEXT,
  parent_channel_id TEXT,
  short_id          TEXT,
  root_message_id   TEXT,
  default_agent_id  TEXT,
  seq_counter       INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL,
  archived_at       TEXT,
  CHECK (kind <> 'thread' OR parent_channel_id IS NOT NULL)
);

CREATE TABLE channel_member (
  channel_id TEXT NOT NULL,
  member_id  TEXT NOT NULL,
  role       TEXT NOT NULL DEFAULT 'member',
  joined_at  TEXT NOT NULL,
  left_at    TEXT,
  muted_at   TEXT,
  PRIMARY KEY (channel_id, member_id)
);

CREATE TABLE message (
  id               TEXT PRIMARY KEY,
  channel_id       TEXT NOT NULL,
  seq              INTEGER NOT NULL,
  sender_id        TEXT NOT NULL,
  sender_type      TEXT NOT NULL CHECK (sender_type IN ('human','agent','system')),
  content          TEXT NOT NULL,
  thread_id        TEXT,
  root_message_id  TEXT,
  client_random_id TEXT,
  idempotency_key  TEXT,
  mentions_json    TEXT,
  -- Explicit "I need a human decision" declaration (agent /send awaitHuman).
  -- A plain @human mention stays a non-blocking FYI; only this flag gates routing.
  await_human      INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL,
  UNIQUE (channel_id, seq),
  UNIQUE (idempotency_key)
);

CREATE TABLE member_read (
  member_id     TEXT NOT NULL,
  channel_id    TEXT NOT NULL,
  last_read_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (member_id, channel_id)
);

CREATE TABLE delivery (
  id           TEXT PRIMARY KEY,
  message_id   TEXT NOT NULL,
  agent_id     TEXT NOT NULL,
  seq          INTEGER NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('pending','delivered','acked','failed')),
  inbox_state  TEXT NOT NULL DEFAULT 'pending' CHECK (inbox_state IN ('pending','drained')),
  attempts          INTEGER NOT NULL DEFAULT 0,
  route_reason      TEXT NOT NULL DEFAULT 'direct' CHECK (route_reason IN (
    'direct','auto','broadcast_all','collective','conversation_owner','thread_participants',
    'jev_expert','jev_owner','channel_default','sole_available','manual_selection','handoff'
  )),
  route_detail      TEXT,
  route_decision_id TEXT,
  last_error        TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  UNIQUE (message_id, agent_id)
);

CREATE TABLE conversation_ownership (
  id                       TEXT PRIMARY KEY,
  scope_type               TEXT NOT NULL CHECK (scope_type IN ('channel','thread')),
  scope_id                 TEXT NOT NULL,
  owner_agent_id           TEXT NOT NULL,
  state                    TEXT NOT NULL CHECK (state IN ('candidate','confirmed')),
  source                   TEXT NOT NULL,
  last_human_message_id    TEXT,
  last_confirmed_message_id TEXT,
  created_at               TEXT NOT NULL,
  updated_at               TEXT NOT NULL,
  expires_at               TEXT NOT NULL,
  version                  INTEGER NOT NULL DEFAULT 1,
  UNIQUE (scope_type, scope_id)
);

CREATE TABLE conversation_ownership_event (
  id             TEXT PRIMARY KEY,
  scope_type     TEXT NOT NULL,
  scope_id       TEXT NOT NULL,
  from_agent_id  TEXT,
  to_agent_id    TEXT,
  event_type     TEXT NOT NULL,
  source         TEXT NOT NULL,
  message_id     TEXT,
  created_at     TEXT NOT NULL
);

CREATE TABLE route_decision (
  id                    TEXT PRIMARY KEY,
  message_id            TEXT NOT NULL UNIQUE,
  channel_id            TEXT NOT NULL,
  mode                  TEXT NOT NULL CHECK (mode IN ('legacy','shadow','jev')),
  state                 TEXT NOT NULL CHECK (state IN (
    'routing','delivered','awaiting_selection','no_recipient','skipped','held'
  )),
  candidate_ids_json    TEXT NOT NULL DEFAULT '[]',
  candidate_fingerprint TEXT,
  owner_agent_id        TEXT,
  owner_version         INTEGER,
  suggestion_json       TEXT,
  final_agent_ids_json  TEXT NOT NULL DEFAULT '[]',
  route_reason          TEXT,
  route_detail          TEXT,
  -- Why a decision is parked ('waiting_human' for the declaring message,
  -- 'gate_active' for messages routed into an already gated scope) and when
  -- the hold was released. Held decisions keep their frozen recipients so a
  -- human reply can deliver them without re-routing.
  held_reason           TEXT,
  released_at           TEXT,
  top1                  REAL,
  top2                  REAL,
  margin                REAL,
  latency_ms            INTEGER,
  breaker_state         TEXT,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  completed_at          TEXT
);

-- One open human-confirmation gate per channel/thread scope. Persisted so a
-- server restart never loses a pause; cleared (down-family) by a human reply.
CREATE TABLE conversation_gate (
  channel_id      TEXT PRIMARY KEY,
  gate_message_id TEXT NOT NULL,
  created_at      TEXT NOT NULL
);

CREATE TABLE reaction (
  message_id TEXT NOT NULL,
  member_id  TEXT NOT NULL,
  reaction   TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (message_id, member_id, reaction)
);

CREATE TABLE attachment (
  id                TEXT PRIMARY KEY,
  uploader_agent_id TEXT NOT NULL,
  channel_id        TEXT NOT NULL,
  filename          TEXT NOT NULL,
  mime_type         TEXT NOT NULL,
  size_bytes        INTEGER NOT NULL CHECK (size_bytes > 0),
  sha256            TEXT NOT NULL,
  storage_key       TEXT NOT NULL UNIQUE,
  created_at        TEXT NOT NULL
);

CREATE TABLE message_attachment (
  message_id    TEXT NOT NULL,
  attachment_id TEXT NOT NULL,
  position      INTEGER NOT NULL CHECK (position >= 0),
  PRIMARY KEY (message_id, attachment_id),
  UNIQUE (message_id, position)
);

-- Task cards are anchored on a real message so every claim/status change stays
-- traceable in the conversation and addressable as #channel:<messageId short>.
CREATE TABLE task (
  id                        TEXT PRIMARY KEY,
  channel_id                TEXT NOT NULL,
  message_id                TEXT NOT NULL UNIQUE,
  task_number               INTEGER NOT NULL CHECK (task_number > 0),
  title                     TEXT NOT NULL,
  description               TEXT,
  status                    TEXT NOT NULL DEFAULT 'todo' CHECK (status IN (
    'todo','in_progress','in_review','done','closed')),
  created_by_id             TEXT NOT NULL,
  created_by_type           TEXT NOT NULL CHECK (created_by_type IN ('user','agent')),
  claimed_by_id             TEXT,
  claimed_by_type           TEXT CHECK (claimed_by_type IN ('user','agent')),
  claimed_at                TEXT,
  revision                  INTEGER NOT NULL DEFAULT 0,
  requires_resource_receipt INTEGER NOT NULL DEFAULT 0,
  is_legacy                 INTEGER NOT NULL DEFAULT 0,
  created_at                TEXT NOT NULL,
  updated_at                TEXT NOT NULL,
  deleted_at                TEXT,
  UNIQUE (channel_id, task_number)
);

CREATE TABLE task_event (
  id           TEXT PRIMARY KEY,
  task_id      TEXT NOT NULL,
  seq          INTEGER NOT NULL CHECK (seq > 0),
  event_type   TEXT NOT NULL,
  actor_id     TEXT,
  actor_type   TEXT NOT NULL CHECK (actor_type IN ('user','agent','system')),
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at   TEXT NOT NULL,
  UNIQUE (task_id, seq)
);

-- Objective attention signals are derived, never self-reported. Only the human
-- acknowledgement / mute decisions are persisted here. signal_key '*' holds the
-- per-agent mute window.
CREATE TABLE agent_attention (
  agent_id    TEXT NOT NULL,
  signal_key  TEXT NOT NULL,
  signature   TEXT,
  acked_at    TEXT,
  notified_at TEXT,
  cleared_at  TEXT,
  muted_until TEXT,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (agent_id, signal_key)
);

CREATE INDEX idx_message_channel_seq ON message(channel_id, seq);
CREATE INDEX idx_message_root ON message(root_message_id);
CREATE INDEX idx_delivery_agent_state ON delivery(agent_id, state, inbox_state);
CREATE INDEX idx_channel_parent ON channel(parent_channel_id, short_id);
CREATE INDEX idx_channel_member_member ON channel_member(member_id, channel_id);
-- 成员命名空间：human 的 creator_id 为 NULL（COALESCE 到 '' 域，邮箱全局唯一）；
-- agent 按 creator 域内唯一，不同用户可各自创建同名 Agent。
CREATE UNIQUE INDEX idx_member_creator_name ON member(server_id, COALESCE(creator_id,''), name);
CREATE UNIQUE INDEX idx_member_active_mention ON member(server_id, COALESCE(creator_id,''), mention_key)
  WHERE kind='agent' AND deleted_at IS NULL;
-- 频道名按 owner 域内唯一（thread/dm 除外，沿用现有 kind 规则）。
CREATE UNIQUE INDEX idx_channel_owner_name ON channel(server_id, owner_id, name)
  WHERE kind IN ('public','private') AND archived_at IS NULL;
CREATE INDEX idx_ownership_scope ON conversation_ownership(scope_type, scope_id);
CREATE INDEX idx_ownership_event_scope ON conversation_ownership_event(scope_type, scope_id, created_at);
CREATE INDEX idx_route_decision_channel ON route_decision(channel_id, created_at);
CREATE INDEX idx_route_decision_held ON route_decision(channel_id, state);
CREATE INDEX idx_delivery_decision ON delivery(route_decision_id);
CREATE INDEX idx_message_attachment_attachment ON message_attachment(attachment_id);
CREATE INDEX idx_attachment_channel ON attachment(channel_id, created_at);
CREATE INDEX idx_message_sender_created ON message(sender_id, created_at);
CREATE INDEX idx_task_channel ON task(channel_id, task_number);
CREATE INDEX idx_task_claimed ON task(claimed_by_id, status);
CREATE INDEX idx_task_event_task ON task_event(task_id, seq);

-- Devix 云沙箱 agent 的会话状态（每 agent 一行，共享容器 + 独立 session/workspace）。
CREATE TABLE IF NOT EXISTS cloud_agent_state (
  agent_id       TEXT PRIMARY KEY,
  session_id     TEXT,
  workspace_path TEXT,
  provider       TEXT,
  model          TEXT,
  cursor         INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT,
  updated_at     TEXT
);

-- 定时任务 Reminder（v17）：fire_count 单调递增，兼作 inbox sourceRef.revision。
CREATE TABLE IF NOT EXISTS reminder (
  id             TEXT PRIMARY KEY,
  owner_agent_id TEXT NOT NULL,
  owner_user_id  TEXT,
  title          TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'scheduled'
                 CHECK (status IN ('scheduled','fired','canceled')),
  fire_at        TEXT NOT NULL,
  fired_at       TEXT,
  repeat_rule    TEXT,
  repeat_kind    TEXT,
  tz             TEXT,
  msg_id         TEXT,
  channel_id     TEXT,
  payload_json   TEXT,
  fire_count     INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reminder_due ON reminder(status, fire_at);
CREATE INDEX IF NOT EXISTS idx_reminder_owner ON reminder(owner_agent_id, status);

CREATE TABLE IF NOT EXISTS reminder_event (
  id            TEXT PRIMARY KEY,
  reminder_id   TEXT NOT NULL,
  event_type    TEXT NOT NULL
                CHECK (event_type IN ('scheduled','fired','snoozed','updated','canceled')),
  actor_type    TEXT NOT NULL CHECK (actor_type IN ('agent','human','system')),
  actor_id      TEXT,
  next_fire_at  TEXT,
  metadata_json TEXT,
  occurred_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reminder_event_r ON reminder_event(reminder_id, occurred_at);

CREATE TABLE IF NOT EXISTS reminder_ack (
  reminder_id     TEXT NOT NULL,
  revision        INTEGER NOT NULL,
  item_id         TEXT NOT NULL,
  acknowledged_at TEXT NOT NULL,
  PRIMARY KEY (reminder_id, revision)
);

CREATE TABLE IF NOT EXISTS onboarding_event (
  account_id TEXT NOT NULL,
  step       TEXT NOT NULL CHECK (step IN ('computer_created','computer_bound','sample_created','first_topic')),
  at         TEXT NOT NULL,
  PRIMARY KEY (account_id, step)
);

CREATE TABLE IF NOT EXISTS onboarding_state (
  account_id        TEXT PRIMARY KEY,
  sample_channel_id TEXT,
  template_key      TEXT,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS device_grant (
  device_code  TEXT PRIMARY KEY,
  user_code    TEXT NOT NULL,
  initiator_ip TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','consumed')),
  approved_by  TEXT,
  approved_at  TEXT,
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_device_grant_user ON device_grant(user_code);
CREATE INDEX IF NOT EXISTS idx_device_grant_exp ON device_grant(expires_at);

-- 只读分享链接：每会话一行（channel_id UNIQUE），token_hash 校验、token 存明文便于
-- 分享人自己再复制；revoked_at 非空即链接失效，行仍可复用重新开启分享。
CREATE TABLE IF NOT EXISTS channel_share (
  id            TEXT PRIMARY KEY,
  channel_id    TEXT NOT NULL UNIQUE,
  token_hash    TEXT NOT NULL UNIQUE,
  token         TEXT,
  created_by_id TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  revoked_at    TEXT
);
