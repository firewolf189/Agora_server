import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { config } from "../src/config.js";
import { migrate, openDatabase, now } from "../src/db.js";
import { ensureAdminAccount } from "../src/auth.js";
import { GENERAL_CHANNEL_ID } from "../src/channels.js";

test("version 15 databases gain accounts and tenant ownership without losing history", () => {
  const db = openDatabase({ path: ":memory:" });
  const timestamp = now();
  const legacyChannelId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  // 存量世界：原 human、无归属的 Agent/频道/机器、历史消息。
  db.prepare("INSERT INTO member (id,server_id,kind,name,created_at) VALUES (?,?,?,?,?)")
    .run(config.humanId, config.serverId, "human", "chencheng", timestamp);
  db.prepare("INSERT INTO member (id,server_id,kind,name,created_at) VALUES (?,?,?,?,?)")
    .run("legacy-agent", config.serverId, "agent", "legacy", timestamp);
  db.prepare("INSERT INTO channel (id,server_id,kind,name,created_at) VALUES (?,?,?,?,?)")
    .run(GENERAL_CHANNEL_ID, config.serverId, "public", "ALL", timestamp);
  db.prepare("INSERT INTO channel (id,server_id,kind,name,created_at) VALUES (?,?,?,?,?)")
    .run(legacyChannelId, config.serverId, "public", "legacy", timestamp);
  db.prepare("INSERT INTO computer (id,server_id,name,api_key_hash,created_at) VALUES (?,?,?,?,?)")
    .run("legacy-computer", config.serverId, "legacy-box", "legacy-hash", timestamp);
  db.prepare(
    `INSERT INTO message (id,channel_id,seq,sender_id,sender_type,content,created_at)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(messageId, legacyChannelId, 1, config.humanId, "human", "preserve me", timestamp);

  // 回退到 v15 物理形态：无 account/session、无 owner 列、member 全局 UNIQUE(server_id,name)。
  const memberColumns = db.prepare("PRAGMA table_info(member)").all().map((column) => column.name);
  db.exec(`
    DROP INDEX idx_channel_owner_name;
    DROP INDEX idx_member_creator_name;
    DROP INDEX idx_member_active_mention;
    DROP TABLE account;
    DROP TABLE session;
    ALTER TABLE channel DROP COLUMN owner_id;
    DROP INDEX IF EXISTS idx_computer_owner;
    ALTER TABLE computer DROP COLUMN owner_id;
    ALTER TABLE member RENAME TO member_v16;
  `);
  db.exec(`CREATE TABLE member (
    id TEXT PRIMARY KEY, server_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('human','agent')),
    name TEXT NOT NULL, display_name TEXT, mention_key TEXT, description TEXT, avatar_url TEXT,
    role TEXT NOT NULL DEFAULT 'member', email TEXT, status TEXT, runtime TEXT, model TEXT,
    computer_id TEXT, creator_id TEXT, credential_key TEXT UNIQUE, workspace_path TEXT,
    delivery_seq INTEGER NOT NULL DEFAULT 0, agent_burst INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, deleted_at TEXT,
    UNIQUE (server_id, name)
  )`);
  const newColumns = new Set(db.prepare("PRAGMA table_info(member)").all().map((column) => column.name));
  const shared = memberColumns.filter((name) => newColumns.has(name)).join(",");
  db.exec(`INSERT INTO member (${shared}) SELECT ${shared} FROM member_v16; DROP TABLE member_v16;`);
  db.exec("PRAGMA user_version = 15");

  migrate(db);

  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 21);
  // 存量频道/Agent/机器归属回填为首个 admin；原 #ALL 固定 ID 不变；消息不丢。
  assert.equal(db.prepare("SELECT owner_id FROM channel WHERE id=?").get(legacyChannelId).owner_id, config.humanId);
  assert.equal(db.prepare("SELECT owner_id FROM channel WHERE id=?").get(GENERAL_CHANNEL_ID).owner_id, config.humanId);
  assert.equal(db.prepare("SELECT creator_id FROM member WHERE id='legacy-agent'").get().creator_id, config.humanId);
  assert.equal(db.prepare("SELECT owner_id FROM computer WHERE id='legacy-computer'").get().owner_id, config.humanId);
  assert.equal(db.prepare("SELECT content FROM message WHERE id=?").get(messageId).content, "preserve me");

  // 升级后原 human 成为首个 admin 账号。
  const seed = ensureAdminAccount(db);
  assert.equal(seed.created, true);
  assert.equal(seed.username, config.adminUsername);
  const account = db.prepare("SELECT * FROM account WHERE role='admin'").get();
  assert.equal(account.member_id, config.humanId);

  // 唯一性已改为 creator 域内：不同用户可各自拥有同名 Agent。
  db.prepare("INSERT INTO member (id,server_id,kind,name,creator_id,created_at) VALUES (?,?,?,?,?,?)")
    .run("tenant-agent", config.serverId, "agent", "legacy", "other-user", timestamp);
  migrate(db);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 21);
  db.close();
});