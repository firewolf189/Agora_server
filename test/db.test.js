import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { config } from "../src/config.js";
import { migrate, openDatabase, nextChannelSeq, now, withTransaction } from "../src/db.js";
import { upsertMember } from "../src/members.js";
import { ensureAdminAccount } from "../src/auth.js";
import { GENERAL_CHANNEL_ID } from "../src/channels.js";

function setup() {
  const db = openDatabase({ path: ":memory:" });
  const channelId = crypto.randomUUID();
  db.prepare(
    "INSERT INTO channel (id,server_id,kind,name,created_at) VALUES (?,?,?,?,?)",
  ).run(channelId, "server", "public", "general", now());
  return { db, channelId };
}

test("schema migration is repeatable", () => {
  const db = openDatabase({ path: ":memory:" });
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 24);
  assert.ok(db.prepare("SELECT 1 FROM member LIMIT 0").get() === undefined);
  migrate(db);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 24);
  db.close();
});

test("version 21 databases gain channel_member.muted_at without losing membership", () => {
  const { db, channelId } = setup();
  db.prepare("INSERT INTO channel_member (channel_id,member_id,role,joined_at) VALUES (?,?,?,?)")
    .run(channelId, "legacy-human", "member", now());
  // 模拟禁言功能上线前的旧库：没有 muted_at 列。
  db.exec("ALTER TABLE channel_member DROP COLUMN muted_at; PRAGMA user_version = 21;");

  migrate(db);

  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 24);
  const row = db.prepare("SELECT * FROM channel_member WHERE member_id='legacy-human'").get();
  assert.equal(row.channel_id, channelId);
  assert.equal(row.muted_at, null);
  migrate(db);
  db.close();
});

test("version 7 databases gain attachment tables without losing channels", () => {
  const { db, channelId } = setup();
  db.exec("DROP TABLE message_attachment; DROP TABLE attachment; PRAGMA user_version = 7;");

  migrate(db);

  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 24);
  assert.equal(db.prepare("SELECT id FROM channel WHERE id=?").get(channelId).id, channelId);
  assert.equal(db.prepare("SELECT 1 FROM attachment LIMIT 0").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM message_attachment LIMIT 0").get(), undefined);
  migrate(db);
  db.close();
});

test("version 1 delivery rows survive the automatic-route migration", () => {
  const db = openDatabase({ path: ":memory:" });
  db.exec("ALTER TABLE delivery DROP COLUMN route_reason; PRAGMA user_version = 1;");
  db.prepare(
    `INSERT INTO delivery
      (id,message_id,agent_id,seq,state,inbox_state,attempts,created_at,updated_at)
     VALUES ('existing','message','agent',1,'pending','pending',0,?,?)`,
  ).run(now(), now());

  migrate(db);
  const row = db.prepare("SELECT route_reason FROM delivery WHERE id='existing'").get();
  assert.equal(row.route_reason, "direct");
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 24);
  migrate(db);
  db.close();
});

test("version 2 machines, agents, messages, and deliveries survive the version 3 migration", () => {
  const db = openDatabase({ path: ":memory:" });
  const timestamp = now();
  const channelId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  db.prepare("INSERT INTO computer (id,server_id,name,api_key,last_seen_at) VALUES (?,?,?,?,?)")
    .run(config.machineId, config.serverId, "legacy-computer", "sk_computer_legacy", timestamp);
  db.prepare("INSERT INTO member (id,server_id,kind,name,created_at) VALUES (?,?,?,?,?)")
    .run("legacy-agent", config.serverId, "agent", "legacy", timestamp);
  db.prepare("INSERT INTO channel (id,server_id,kind,name,created_at) VALUES (?,?,?,?,?)")
    .run(channelId, config.serverId, "public", "legacy", timestamp);
  db.prepare(
    `INSERT INTO message (id,channel_id,seq,sender_id,sender_type,content,created_at)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(messageId, channelId, 1, "legacy-agent", "agent", "preserve me", timestamp);
  db.prepare(
    `INSERT INTO delivery
      (id,message_id,agent_id,seq,state,inbox_state,attempts,route_reason,created_at,updated_at)
     VALUES ('legacy-delivery',?,?,1,'pending','pending',0,'auto',?,?)`,
  ).run(messageId, "legacy-agent", timestamp, timestamp);
  db.exec(`ALTER TABLE computer DROP COLUMN server_machine_id;
    ALTER TABLE computer DROP COLUMN hostname;
    ALTER TABLE computer DROP COLUMN os;
    ALTER TABLE computer DROP COLUMN runtimes_json;
    ALTER TABLE computer DROP COLUMN ready_at;
    ALTER TABLE computer DROP COLUMN created_at;
    PRAGMA user_version = 2;`);

  migrate(db);
  const computer = db.prepare("SELECT * FROM computer WHERE id=?").get(config.machineId);
  assert.equal(computer.api_key, null);
  assert.equal(computer.api_key_hash, crypto.createHash("sha256").update("sk_computer_legacy").digest("hex"));
  assert.equal(computer.server_machine_id, config.serverMachineId);
  assert.equal(computer.created_at, timestamp);
  assert.equal(computer.runtimes_json, "[]");
  assert.equal(db.prepare("SELECT computer_id FROM member WHERE id='legacy-agent'").get().computer_id, config.machineId);
  assert.equal(db.prepare("SELECT content FROM message WHERE id=?").get(messageId).content, "preserve me");
  assert.equal(db.prepare("SELECT route_reason FROM delivery WHERE id='legacy-delivery'").get().route_reason, "auto");
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 24);
  migrate(db);
  assert.equal(db.prepare("SELECT api_key_hash FROM computer WHERE id=?").get(config.machineId).api_key_hash, computer.api_key_hash);
  db.close();
});

test("version 3 channels, agents, and messages survive the #ALL and description migration", () => {
  const db = openDatabase({ path: ":memory:" });
  const timestamp = now();
  const generalId = "66666666-6666-6666-6666-666666666666";
  db.exec(`ALTER TABLE member DROP COLUMN description;
    ALTER TABLE channel DROP COLUMN description;
    ALTER TABLE message DROP COLUMN mentions_json;
    PRAGMA user_version = 3;`);
  db.prepare("INSERT INTO member (id,server_id,kind,name,created_at) VALUES (?,?,?,?,?)")
    .run("active-agent", config.serverId, "agent", "active", timestamp);
  db.prepare("INSERT INTO member (id,server_id,kind,name,created_at,deleted_at) VALUES (?,?,?,?,?,?)")
    .run("deleted-agent", config.serverId, "agent", "deleted", timestamp, timestamp);
  db.prepare("INSERT INTO channel (id,server_id,kind,name,created_at,archived_at) VALUES (?,?,?,?,?,?)")
    .run(generalId, config.serverId, "public", "general", timestamp, timestamp);
  db.prepare("INSERT INTO channel_member (channel_id,member_id,joined_at) VALUES (?,?,?)")
    .run(generalId, "deleted-agent", timestamp);
  db.prepare(
    "INSERT INTO message (id,channel_id,seq,sender_id,sender_type,content,created_at) VALUES (?,?,?,?,?,?,?)",
  ).run("legacy-message", generalId, 1, "active-agent", "agent", "keep history", timestamp);

  migrate(db);
  const general = db.prepare("SELECT * FROM channel WHERE id=?").get(generalId);
  assert.equal(general.name, "ALL");
  assert.equal(general.archived_at, null);
  assert.equal(general.description, null);
  assert.equal(db.prepare("SELECT description FROM member WHERE id='active-agent'").get().description, null);
  assert.equal(db.prepare("SELECT content,mentions_json FROM message WHERE id='legacy-message'").get().content, "keep history");
  assert.ok(db.prepare(
    "SELECT 1 FROM channel_member WHERE channel_id=? AND member_id='active-agent' AND left_at IS NULL",
  ).get(generalId));
  assert.ok(db.prepare(
    "SELECT 1 FROM channel_member WHERE channel_id=? AND member_id='deleted-agent' AND left_at IS NOT NULL",
  ).get(generalId));
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 24);
  migrate(db);
  db.close();
});

test("version 4 machines keep binding names and gain independent display names", () => {
  const db = openDatabase({ path: ":memory:" });
  db.prepare("INSERT INTO computer (id,server_id,name,created_at) VALUES (?,?,?,?)")
    .run("v4-machine", config.serverId, "binding-name", now());
  db.exec("ALTER TABLE computer DROP COLUMN display_name; PRAGMA user_version = 4;");

  migrate(db);
  const computer = db.prepare("SELECT * FROM computer WHERE id='v4-machine'").get();
  assert.equal(computer.name, "binding-name");
  assert.equal(computer.display_name, "binding-name");
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 24);
  migrate(db);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM computer").get().count, 1);
  db.close();
});

test("version 5 channels and deliveries gain routing metadata without losing history", () => {
  const db = openDatabase({ path: ":memory:" });
  const timestamp = now();
  db.prepare("INSERT INTO member (id,server_id,kind,name,created_at) VALUES (?,?,?,?,?)")
    .run("v5-agent", config.serverId, "agent", "v5-agent", timestamp);
  db.prepare("INSERT INTO channel (id,server_id,kind,name,created_at) VALUES (?,?,?,?,?)")
    .run("v5-channel", config.serverId, "public", "v5-channel", timestamp);
  db.prepare(
    "INSERT INTO message (id,channel_id,seq,sender_id,sender_type,content,created_at) VALUES (?,?,?,?,?,?,?)",
  ).run("v5-message", "v5-channel", 1, "v5-agent", "agent", "preserve", timestamp);
  db.prepare(
    `INSERT INTO delivery
      (id,message_id,agent_id,seq,state,inbox_state,attempts,route_reason,created_at,updated_at)
     VALUES ('v5-delivery','v5-message','v5-agent',1,'pending','pending',0,'auto',?,?)`,
  ).run(timestamp, timestamp);
  db.exec("PRAGMA user_version = 5");

  migrate(db);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 24);
  assert.equal(db.prepare("SELECT default_agent_id FROM channel WHERE id='v5-channel'").get().default_agent_id, null);
  const delivery = db.prepare("SELECT * FROM delivery WHERE id='v5-delivery'").get();
  assert.equal(delivery.route_reason, "auto");
  assert.equal(delivery.route_detail, null);
  assert.equal(delivery.route_decision_id, null);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM delivery").get().count, 1);
  db.prepare(
    "INSERT INTO conversation_ownership (id,scope_type,scope_id,owner_agent_id,state,source,created_at,updated_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?)",
  ).run("owner", "channel", "v5-channel", "v5-agent", "candidate", "manual_selection", timestamp, timestamp, timestamp);
  db.close();
});

test("version 6 agents gain normalized mention keys and active display names are database-unique", () => {
  const db = openDatabase({ path: ":memory:" });
  const timestamp = now();
  const insert = db.prepare(
    "INSERT INTO member (id,server_id,kind,name,display_name,created_at,deleted_at) VALUES (?,?,?,?,?,?,?)",
  );
  insert.run("active-agent", config.serverId, "agent", "active", " Ｐｒｏｄｕｃｔ＿Ｏｗｎｅｒ ", timestamp, null);
  insert.run("deleted-agent", config.serverId, "agent", "deleted", "released_agent", timestamp, timestamp);
  db.exec("PRAGMA user_version = 6");

  migrate(db);
  assert.equal(db.prepare("SELECT mention_key FROM member WHERE id='active-agent'").get().mention_key, "product_owner");
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 24);
  assert.throws(() => upsertMember(db, {
    kind: "agent",
    name: "duplicate",
    displayName: "PRODUCT_OWNER",
    creatorId: config.humanId,
    credentialKey: "sk_agent_duplicate_display",
  }), /UNIQUE constraint failed/);
  const reused = upsertMember(db, {
    kind: "agent",
    name: "replacement",
    displayName: "released_agent",
    credentialKey: "sk_agent_replacement_display",
  });
  assert.equal(reused.name, "replacement");
  db.close();
});

test("version 8 databases gain task and attention tables without losing history", () => {
  const { db, channelId } = setup();
  const timestamp = now();
  db.prepare("INSERT INTO member (id,server_id,kind,name,created_at) VALUES (?,?,?,?,?)")
    .run("v8-agent", config.serverId, "agent", "v8-agent", timestamp);
  db.prepare(
    "INSERT INTO message (id,channel_id,seq,sender_id,sender_type,content,created_at) VALUES (?,?,?,?,?,?,?)",
  ).run("v8-message", channelId, 1, "v8-agent", "agent", "preserve", timestamp);
  db.exec(`DROP TABLE task_event; DROP TABLE task; DROP TABLE agent_attention;
    DROP INDEX IF EXISTS idx_message_sender_created;
    PRAGMA user_version = 8;`);

  migrate(db);

  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 24);
  assert.equal(db.prepare("SELECT content FROM message WHERE id='v8-message'").get().content, "preserve");
  assert.equal(db.prepare("SELECT 1 FROM task LIMIT 0").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM task_event LIMIT 0").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM agent_attention LIMIT 0").get(), undefined);
  assert.ok(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_message_sender_created'",
  ).get());
  migrate(db);
  db.close();
});

test("version 9 databases gain the human gate without losing routing history", () => {
  const { db, channelId } = setup();
  const timestamp = now();
  db.prepare("INSERT INTO member (id,server_id,kind,name,created_at) VALUES (?,?,?,?,?)")
    .run("v9-agent", config.serverId, "agent", "v9-agent", timestamp);
  db.prepare(
    "INSERT INTO message (id,channel_id,seq,sender_id,sender_type,content,created_at) VALUES (?,?,?,?,?,?,?)",
  ).run("v9-message", channelId, 1, "v9-agent", "agent", "preserve", timestamp);
  db.prepare(
    `INSERT INTO route_decision
      (id,message_id,channel_id,mode,state,route_reason,route_detail,created_at,updated_at,completed_at)
     VALUES ('v9-decision','v9-message',?,'jev','delivered','direct','explicit_mention',?,?,?)`,
  ).run(channelId, timestamp, timestamp, timestamp);
  db.exec(`DROP TABLE conversation_gate;
    ALTER TABLE message DROP COLUMN await_human;
    PRAGMA user_version = 9;`);

  migrate(db);

  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 24);
  const decision = db.prepare("SELECT * FROM route_decision WHERE id='v9-decision'").get();
  assert.equal(decision.state, "delivered");
  assert.equal(decision.route_detail, "explicit_mention");
  assert.equal(decision.held_reason, null);
  assert.equal(decision.released_at, null);
  assert.equal(db.prepare("SELECT await_human FROM message WHERE id='v9-message'").get().await_human, 0);
  assert.equal(db.prepare("SELECT 1 FROM conversation_gate LIMIT 0").get(), undefined);
  // The rebuilt CHECK constraint must accept the new held state.
  db.prepare(
    "INSERT INTO message (id,channel_id,seq,sender_id,sender_type,content,created_at,await_human) VALUES (?,?,?,?,?,?,?,1)",
  ).run("v10-message", channelId, 2, "v9-agent", "agent", "hold", timestamp);
  db.prepare(
    `INSERT INTO route_decision
      (id,message_id,channel_id,mode,state,held_reason,created_at,updated_at)
     VALUES ('v10-held','v10-message',?,'jev','held','waiting_human',?,?)`,
  ).run(channelId, timestamp, timestamp);
  migrate(db);
  db.close();
});

test("version 10 databases gain cloud_agent_state without losing data", () => {
  const { db, channelId } = setup();
  const timestamp = now();
  db.prepare("INSERT INTO member (id,server_id,kind,name,created_at) VALUES (?,?,?,?,?)")
    .run("v10-agent", config.serverId, "agent", "v10-agent", timestamp);
  db.exec("DROP TABLE cloud_agent_state; PRAGMA user_version = 10;");

  migrate(db);

  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 24);
  assert.equal(db.prepare("SELECT 1 FROM cloud_agent_state LIMIT 0").get(), undefined);
  db.prepare(
    "INSERT INTO cloud_agent_state (agent_id,session_id,workspace_path,provider,model,cursor,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
  ).run("v10-agent", "sess-1", "workspace/v10-agent", "claude", "", 0, timestamp, timestamp);
  assert.equal(db.prepare("SELECT session_id FROM cloud_agent_state WHERE agent_id='v10-agent'").get().session_id, "sess-1");
  migrate(db);
  db.close();
});

test("version 11 databases gain fam_agent_state and fam_context_map without losing data", () => {
  const { db, channelId } = setup();
  const timestamp = now();
  db.prepare("INSERT INTO member (id,server_id,kind,name,created_at) VALUES (?,?,?,?,?)")
    .run("v11-agent", config.serverId, "agent", "v11-agent", timestamp);
  db.prepare(
    "INSERT INTO message (id,channel_id,seq,sender_id,sender_type,content,created_at) VALUES (?,?,?,?,?,?,?)",
  ).run("v11-message", channelId, 1, "v11-agent", "agent", "preserve", timestamp);
  db.exec("DROP TABLE fam_agent_state; DROP TABLE fam_context_map; PRAGMA user_version = 11;");

  migrate(db);

  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 24);
  assert.equal(db.prepare("SELECT content FROM message WHERE id='v11-message'").get().content, "preserve");
  assert.equal(db.prepare("SELECT 1 FROM fam_agent_state LIMIT 0").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM fam_context_map LIMIT 0").get(), undefined);
  db.prepare(
    `INSERT INTO fam_agent_state (agent_id,agent_code,credential_id,user_id,env,created_at,updated_at)
     VALUES ('v11-agent','cc_test','18','69929','prod',?,?)`,
  ).run(timestamp, timestamp);
  db.prepare(
    `INSERT INTO fam_context_map (agent_id,scope_key,context_id,busy_task_id,queue_json,updated_at)
     VALUES ('v11-agent',?,'ctx-1',NULL,'[]',?)`,
  ).run(channelId, timestamp);
  assert.equal(db.prepare("SELECT context_id FROM fam_context_map WHERE agent_id='v11-agent'").get().context_id, "ctx-1");
  migrate(db);
  db.close();
});

test("migration rejects existing active duplicates without silently renaming them", () => {
  const db = openDatabase({ path: ":memory:" });
  const timestamp = now();
  const insert = db.prepare(
    "INSERT INTO member (id,server_id,kind,name,display_name,created_at) VALUES (?,?,?,?,?,?)",
  );
  insert.run("duplicate-a", config.serverId, "agent", "duplicate-a", "Ａｇｅｎｔ", timestamp);
  insert.run("duplicate-b", config.serverId, "agent", "duplicate-b", "agent", timestamp);
  db.exec("DROP INDEX IF EXISTS idx_member_active_mention; PRAGMA user_version = 6");

  assert.throws(() => migrate(db), (error) => error.code === "duplicate_display_name");
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 6);
  assert.equal(db.prepare("SELECT display_name FROM member WHERE id='duplicate-a'").get().display_name, "Ａｇｅｎｔ");
  assert.equal(db.prepare("SELECT display_name FROM member WHERE id='duplicate-b'").get().display_name, "agent");
  db.close();
});

test("100 sequence allocations are contiguous and unique", async () => {
  const { db, channelId } = setup();
  const seqs = await Promise.all(
    Array.from({ length: 100 }, () => Promise.resolve().then(() => nextChannelSeq(db, channelId))),
  );
  assert.deepEqual(seqs, Array.from({ length: 100 }, (_, i) => i + 1));
  assert.equal(new Set(seqs).size, 100);
  db.close();
});

test("a rolled-back message does not consume a sequence", () => {
  const { db, channelId } = setup();
  assert.throws(() => withTransaction(db, () => {
    assert.equal(nextChannelSeq(db, channelId), 1);
    throw new Error("force rollback");
  }), /force rollback/);
  assert.equal(nextChannelSeq(db, channelId), 1);
  db.close();
});

test("an idempotency key can only be stored once", () => {
  const { db, channelId } = setup();
  const key = crypto.randomUUID();
  const insert = db.prepare(
    `INSERT INTO message
     (id,channel_id,seq,sender_id,sender_type,content,idempotency_key,created_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  );
  withTransaction(db, () => {
    insert.run(crypto.randomUUID(), channelId, nextChannelSeq(db, channelId), "human", "human", "hello", key, now());
  });
  assert.throws(() => withTransaction(db, () => {
    insert.run(crypto.randomUUID(), channelId, nextChannelSeq(db, channelId), "human", "human", "hello again", key, now());
  }), /UNIQUE constraint failed/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM message").get().n, 1);
  assert.equal(db.prepare("SELECT seq_counter FROM channel WHERE id = ?").get(channelId).seq_counter, 1);
  db.close();
});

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

  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 24);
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
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 24);
  db.close();
});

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

  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 24);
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
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 24);
  db.close();
});
