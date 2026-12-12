import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";

const SCHEMA_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "schema.sql");

const TASK_AND_ATTENTION_DDL = `
  CREATE TABLE IF NOT EXISTS task (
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
  CREATE TABLE IF NOT EXISTS task_event (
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
  CREATE TABLE IF NOT EXISTS agent_attention (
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
  CREATE INDEX IF NOT EXISTS idx_message_sender_created ON message(sender_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_task_channel ON task(channel_id, task_number);
  CREATE INDEX IF NOT EXISTS idx_task_claimed ON task(claimed_by_id, status);
  CREATE INDEX IF NOT EXISTS idx_task_event_task ON task_event(task_id, seq);
`;

export function openDatabase({ path: dbPath = config.dbPath } = {}) {
  if (dbPath !== ":memory:") mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF; PRAGMA busy_timeout = 5000;");
  migrate(db);
  return db;
}

export function migrate(db) {
  let version = Number(db.prepare("PRAGMA user_version").get().user_version);
  if (version < 1) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(readFileSync(SCHEMA_PATH, "utf8"));
      db.exec("PRAGMA user_version = 11");
      db.exec("COMMIT");
      version = 11;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  if (version < 2) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(
        "ALTER TABLE delivery ADD COLUMN route_reason TEXT NOT NULL DEFAULT 'direct' "
        + "CHECK (route_reason IN ('direct','auto'))",
      );
      db.exec("PRAGMA user_version = 2");
      db.exec("COMMIT");
      version = 2;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  if (version < 3) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const columns = new Set(db.prepare("PRAGMA table_info(computer)").all().map((column) => column.name));
      const additions = {
        server_machine_id: "TEXT",
        hostname: "TEXT",
        os: "TEXT",
        runtimes_json: "TEXT NOT NULL DEFAULT '[]'",
        ready_at: "TEXT",
        created_at: "TEXT",
      };
      for (const [name, type] of Object.entries(additions)) {
        if (!columns.has(name)) db.exec(`ALTER TABLE computer ADD COLUMN ${name} ${type}`);
      }
      for (const computer of db.prepare("SELECT id,api_key FROM computer WHERE api_key IS NOT NULL").all()) {
        const hash = crypto.createHash("sha256").update(computer.api_key).digest("hex");
        db.prepare("UPDATE computer SET api_key_hash=?,api_key=NULL WHERE id=?").run(hash, computer.id);
      }
      db.prepare(
        "UPDATE computer SET server_machine_id=COALESCE(server_machine_id,?),created_at=COALESCE(created_at,last_seen_at,?) WHERE id=?",
      ).run(config.serverMachineId, now(), config.machineId);
      db.prepare(
        "UPDATE computer SET server_machine_id=COALESCE(server_machine_id,id),created_at=COALESCE(created_at,last_seen_at,?) WHERE id<>?",
      ).run(now(), config.machineId);
      db.prepare("UPDATE member SET computer_id=? WHERE kind='agent' AND computer_id IS NULL")
        .run(config.machineId);
      db.exec("PRAGMA user_version = 3");
      db.exec("COMMIT");
      version = 3;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  if (version < 4) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const additions = {
        member: { description: "TEXT" },
        channel: { description: "TEXT" },
        message: { mentions_json: "TEXT" },
      };
      for (const [table, columns] of Object.entries(additions)) {
        const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
        for (const [name, type] of Object.entries(columns)) {
          if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
        }
      }
      const generalId = "66666666-6666-6666-6666-666666666666";
      db.prepare("UPDATE channel SET name='ALL',archived_at=NULL WHERE id=? AND kind='public'")
        .run(generalId);
      db.prepare(
        `INSERT INTO channel_member (channel_id,member_id,role,joined_at)
         SELECT ?,id,'member',? FROM member
         WHERE kind='agent' AND deleted_at IS NULL
           AND EXISTS (SELECT 1 FROM channel WHERE id=? AND kind='public')
         ON CONFLICT(channel_id,member_id) DO UPDATE SET left_at=NULL`,
      ).run(generalId, now(), generalId);
      db.prepare(
        `UPDATE channel_member SET left_at=? WHERE channel_id=? AND member_id IN (
           SELECT id FROM member WHERE kind='agent' AND deleted_at IS NOT NULL
         )`,
      ).run(now(), generalId);
      db.exec("PRAGMA user_version = 4");
      db.exec("COMMIT");
      version = 4;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  if (version < 5) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const columns = new Set(db.prepare("PRAGMA table_info(computer)").all().map((column) => column.name));
      if (!columns.has("display_name")) db.exec("ALTER TABLE computer ADD COLUMN display_name TEXT");
      db.exec("UPDATE computer SET display_name=name WHERE display_name IS NULL");
      db.exec("PRAGMA user_version = 5");
      db.exec("COMMIT");
      version = 5;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  if (version < 6) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const channelColumns = new Set(db.prepare("PRAGMA table_info(channel)").all().map((column) => column.name));
      if (!channelColumns.has("default_agent_id")) {
        db.exec("ALTER TABLE channel ADD COLUMN default_agent_id TEXT");
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS conversation_ownership (
          id TEXT PRIMARY KEY,
          scope_type TEXT NOT NULL CHECK (scope_type IN ('channel','thread')),
          scope_id TEXT NOT NULL,
          owner_agent_id TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('candidate','confirmed')),
          source TEXT NOT NULL,
          last_human_message_id TEXT,
          last_confirmed_message_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          version INTEGER NOT NULL DEFAULT 1,
          UNIQUE (scope_type, scope_id)
        );
        CREATE TABLE IF NOT EXISTS conversation_ownership_event (
          id TEXT PRIMARY KEY,
          scope_type TEXT NOT NULL,
          scope_id TEXT NOT NULL,
          from_agent_id TEXT,
          to_agent_id TEXT,
          event_type TEXT NOT NULL,
          source TEXT NOT NULL,
          message_id TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS route_decision (
          id TEXT PRIMARY KEY,
          message_id TEXT NOT NULL UNIQUE,
          channel_id TEXT NOT NULL,
          mode TEXT NOT NULL CHECK (mode IN ('legacy','shadow','jev')),
          state TEXT NOT NULL CHECK (state IN ('routing','delivered','awaiting_selection','no_recipient','skipped')),
          candidate_ids_json TEXT NOT NULL DEFAULT '[]',
          candidate_fingerprint TEXT,
          owner_agent_id TEXT,
          owner_version INTEGER,
          suggestion_json TEXT,
          final_agent_ids_json TEXT NOT NULL DEFAULT '[]',
          route_reason TEXT,
          route_detail TEXT,
          top1 REAL,
          top2 REAL,
          margin REAL,
          latency_ms INTEGER,
          breaker_state TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        );
        DROP INDEX IF EXISTS idx_delivery_agent_state;
        ALTER TABLE delivery RENAME TO delivery_v5;
        CREATE TABLE delivery (
          id TEXT PRIMARY KEY,
          message_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('pending','delivered','acked','failed')),
          inbox_state TEXT NOT NULL DEFAULT 'pending' CHECK (inbox_state IN ('pending','drained')),
          attempts INTEGER NOT NULL DEFAULT 0,
          route_reason TEXT NOT NULL DEFAULT 'direct' CHECK (route_reason IN (
            'direct','auto','broadcast_all','collective','conversation_owner','thread_participants',
            'jev_expert','jev_owner','channel_default','sole_available','manual_selection','handoff'
          )),
          route_detail TEXT,
          route_decision_id TEXT,
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (message_id, agent_id)
        );
        INSERT INTO delivery
          (id,message_id,agent_id,seq,state,inbox_state,attempts,route_reason,route_detail,
           route_decision_id,last_error,created_at,updated_at)
        SELECT id,message_id,agent_id,seq,state,inbox_state,attempts,route_reason,NULL,
               NULL,last_error,created_at,updated_at
        FROM delivery_v5;
        DROP TABLE delivery_v5;
        CREATE INDEX idx_delivery_agent_state ON delivery(agent_id, state, inbox_state);
        CREATE INDEX IF NOT EXISTS idx_ownership_scope ON conversation_ownership(scope_type, scope_id);
        CREATE INDEX IF NOT EXISTS idx_ownership_event_scope ON conversation_ownership_event(scope_type, scope_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_route_decision_channel ON route_decision(channel_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_delivery_decision ON delivery(route_decision_id);
      `);
      db.exec("PRAGMA user_version = 6");
      db.exec("COMMIT");
      version = 6;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  if (version < 7) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const columns = new Set(db.prepare("PRAGMA table_info(member)").all().map((column) => column.name));
      if (!columns.has("mention_key")) db.exec("ALTER TABLE member ADD COLUMN mention_key TEXT");
      const agents = db.prepare(
        "SELECT id,server_id,name,display_name,deleted_at FROM member WHERE kind='agent'",
      ).all();
      const active = [];
      for (const agent of agents) {
        const mentionKey = normalizeMentionKey(agent.display_name || agent.name);
        db.prepare("UPDATE member SET mention_key=? WHERE id=?").run(mentionKey, agent.id);
        if (agent.deleted_at) continue;
        const nameKey = normalizeMentionKey(agent.name);
        const conflict = active.find((other) => other.serverId === agent.server_id && (
          other.mentionKey === mentionKey
          || other.nameKey === mentionKey
          || other.mentionKey === nameKey
        ));
        if (conflict) {
          const error = new Error(
            `duplicate active agent mention identity: ${conflict.id} and ${agent.id}; clean up existing names before migration`,
          );
          error.code = "duplicate_display_name";
          throw error;
        }
        active.push({ id: agent.id, serverId: agent.server_id, nameKey, mentionKey });
      }
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_member_active_mention
        ON member(server_id,mention_key) WHERE kind='agent' AND deleted_at IS NULL`);
      db.exec("PRAGMA user_version = 7");
      db.exec("COMMIT");
      version = 7;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  if (version < 8) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS attachment (
          id TEXT PRIMARY KEY,
          uploader_agent_id TEXT NOT NULL,
          channel_id TEXT NOT NULL,
          filename TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
          sha256 TEXT NOT NULL,
          storage_key TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS message_attachment (
          message_id TEXT NOT NULL,
          attachment_id TEXT NOT NULL,
          position INTEGER NOT NULL CHECK (position >= 0),
          PRIMARY KEY (message_id, attachment_id),
          UNIQUE (message_id, position)
        );
        CREATE INDEX IF NOT EXISTS idx_message_attachment_attachment
          ON message_attachment(attachment_id);
        CREATE INDEX IF NOT EXISTS idx_attachment_channel ON attachment(channel_id, created_at);
      `);
      db.exec("PRAGMA user_version = 8");
      db.exec("COMMIT");
      version = 8;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  if (version < 9) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(TASK_AND_ATTENTION_DDL);
      db.exec("PRAGMA user_version = 9");
      db.exec("COMMIT");
      version = 9;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  if (version < 10) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const messageColumns = new Set(db.prepare("PRAGMA table_info(message)").all().map((column) => column.name));
      if (!messageColumns.has("await_human")) {
        db.exec("ALTER TABLE message ADD COLUMN await_human INTEGER NOT NULL DEFAULT 0");
      }
      // The state CHECK constraint gains 'held', so route_decision must be
      // rebuilt (same pattern as the v6 delivery rebuild). Existing rows keep
      // their state; held_reason/released_at start NULL.
      db.exec(`
        DROP INDEX IF EXISTS idx_route_decision_channel;
        ALTER TABLE route_decision RENAME TO route_decision_v9;
        CREATE TABLE route_decision (
          id TEXT PRIMARY KEY,
          message_id TEXT NOT NULL UNIQUE,
          channel_id TEXT NOT NULL,
          mode TEXT NOT NULL CHECK (mode IN ('legacy','shadow','jev')),
          state TEXT NOT NULL CHECK (state IN (
            'routing','delivered','awaiting_selection','no_recipient','skipped','held'
          )),
          candidate_ids_json TEXT NOT NULL DEFAULT '[]',
          candidate_fingerprint TEXT,
          owner_agent_id TEXT,
          owner_version INTEGER,
          suggestion_json TEXT,
          final_agent_ids_json TEXT NOT NULL DEFAULT '[]',
          route_reason TEXT,
          route_detail TEXT,
          held_reason TEXT,
          released_at TEXT,
          top1 REAL,
          top2 REAL,
          margin REAL,
          latency_ms INTEGER,
          breaker_state TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        );
        INSERT INTO route_decision
          (id,message_id,channel_id,mode,state,candidate_ids_json,candidate_fingerprint,
           owner_agent_id,owner_version,suggestion_json,final_agent_ids_json,route_reason,
           route_detail,top1,top2,margin,latency_ms,breaker_state,created_at,updated_at,completed_at)
        SELECT id,message_id,channel_id,mode,state,candidate_ids_json,candidate_fingerprint,
           owner_agent_id,owner_version,suggestion_json,final_agent_ids_json,route_reason,
           route_detail,top1,top2,margin,latency_ms,breaker_state,created_at,updated_at,completed_at
        FROM route_decision_v9;
        DROP TABLE route_decision_v9;
        CREATE INDEX idx_route_decision_channel ON route_decision(channel_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_route_decision_held ON route_decision(channel_id, state);
        CREATE TABLE IF NOT EXISTS conversation_gate (
          channel_id TEXT PRIMARY KEY,
          gate_message_id TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      db.exec("PRAGMA user_version = 10");
      db.exec("COMMIT");
      version = 10;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  if (version < 11) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("CREATE TABLE IF NOT EXISTS cloud_agent_state (agent_id TEXT PRIMARY KEY, session_id TEXT, workspace_path TEXT, provider TEXT, model TEXT, cursor INTEGER NOT NULL DEFAULT 0, created_at TEXT, updated_at TEXT)");
      db.exec("PRAGMA user_version = 11");
      db.exec("COMMIT");
      version = 11;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  if (version < 12) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // FAM-1 对话适配器：agent 级凭证维度状态 + 每 (agent, channel/thread/DM)
      // 一个 contextId 映射。JWT 本体只存 env，credential_id 仅作隔离维度。
      db.exec(`
        CREATE TABLE IF NOT EXISTS fam_agent_state (
          agent_id TEXT PRIMARY KEY,
          agent_code TEXT NOT NULL,
          credential_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          env TEXT NOT NULL,
          created_at TEXT,
          updated_at TEXT
        );
        CREATE TABLE IF NOT EXISTS fam_context_map (
          agent_id TEXT NOT NULL,
          scope_key TEXT NOT NULL,
          context_id TEXT,
          busy_task_id TEXT,
          queue_json TEXT NOT NULL DEFAULT '[]',
          updated_at TEXT,
          PRIMARY KEY (agent_id, scope_key)
        );
      `);
      db.exec("PRAGMA user_version = 12");
      db.exec("COMMIT");
      version = 12;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  if (version < 13) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // per-agent 云凭证（Devix/FAM）：secret 明文落库（决策 D1），API 严格
      // 脱敏；无行/空字段逐字段回退 env。Devix 换凭证凭 fingerprint 作废 session。
      db.exec(`
        CREATE TABLE IF NOT EXISTS agent_cloud_credential (
          agent_id TEXT PRIMARY KEY,
          runtime TEXT NOT NULL CHECK (runtime IN ('cloudagent','fam')),
          base_url TEXT,
          secret TEXT,
          user_id TEXT,
          env TEXT,
          created_at TEXT,
          updated_at TEXT
        );
      `);
      const columns = new Set(db.prepare("PRAGMA table_info(cloud_agent_state)").all().map((column) => column.name));
      if (!columns.has("credential_fingerprint")) {
        db.exec("ALTER TABLE cloud_agent_state ADD COLUMN credential_fingerprint TEXT");
      }
      db.exec("PRAGMA user_version = 13");
      db.exec("COMMIT");
      version = 13;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  if (version < 14) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // FAM 执行模式开关：0=纯对话（FAM-1），1=带沙箱容器（FAM-1.5，
      // 请求加 X-FAM-Use-Sandbox 头）。沙箱轮间回收且无法直连本服务器，
      // 故带容器仍非全对等，见 DOC/FAM平台A2A接入设计方案.md 2.6/2.7。
      const columns = new Set(db.prepare("PRAGMA table_info(agent_cloud_credential)").all().map((column) => column.name));
      if (!columns.has("use_sandbox")) {
        db.exec("ALTER TABLE agent_cloud_credential ADD COLUMN use_sandbox INTEGER NOT NULL DEFAULT 0");
      }
      db.exec("PRAGMA user_version = 14");
      db.exec("COMMIT");
      version = 14;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  if (version < 15) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // 记录每个 FAM context 创建时的执行模式：切换容器开关后旧 context
      // 的人设/能力声明与新模式不符，需重建 context 重新注入首轮 addendum。
      const columns = new Set(db.prepare("PRAGMA table_info(fam_context_map)").all().map((column) => column.name));
      if (!columns.has("use_sandbox")) {
        db.exec("ALTER TABLE fam_context_map ADD COLUMN use_sandbox INTEGER NOT NULL DEFAULT 0");
      }
      db.exec("PRAGMA user_version = 15");
      db.exec("COMMIT");
      version = 15;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  if (version < 16) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // 多用户账号体系：account/session 表 + owner 归属列 + 成员/频道
      // 命名空间唯一性。存量世界（人类/Agent/频道/机器）全部归属
      // 首个 admin（config.humanId）；虚拟云机器 owner 保持 NULL（共享）。
      db.exec(`
        CREATE TABLE IF NOT EXISTS account (
          id            TEXT PRIMARY KEY,
          username      TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          role          TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member')),
          member_id     TEXT NOT NULL,
          disabled_at   TEXT,
          created_at    TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS session (
          token_hash TEXT PRIMARY KEY,
          account_id TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_session_account ON session(account_id);
      `);
      const channelColumns = new Set(db.prepare("PRAGMA table_info(channel)").all().map((column) => column.name));
      if (!channelColumns.has("owner_id")) db.exec("ALTER TABLE channel ADD COLUMN owner_id TEXT");
      const computerColumns = new Set(db.prepare("PRAGMA table_info(computer)").all().map((column) => column.name));
      if (!computerColumns.has("owner_id")) db.exec("ALTER TABLE computer ADD COLUMN owner_id TEXT");
      db.prepare("UPDATE channel SET owner_id=? WHERE owner_id IS NULL").run(config.humanId);
      db.prepare("UPDATE member SET creator_id=? WHERE kind='agent' AND creator_id IS NULL").run(config.humanId);
      db.prepare("UPDATE computer SET owner_id=? WHERE owner_id IS NULL AND id NOT IN (?,?)")
        .run(config.humanId, config.cloudComputerId, config.famComputerId);
      // member 唯一性改造：旧表带 UNIQUE(server_id,name) 表约束，需重建；
      // 新装库（schema.sql 已含表达式索引）跳过重建。human 的 creator_id
      // 为 NULL，COALESCE 到 '' 域保证邮箱全局唯一；agent 按 creator 域内唯一。
      const rebuilt = db.prepare(
        "SELECT 1 AS ok FROM sqlite_master WHERE type='index' AND name='idx_member_creator_name'",
      ).get();
      if (!rebuilt) {
        db.exec(`
          DROP INDEX IF EXISTS idx_member_active_mention;
          ALTER TABLE member RENAME TO member_v15;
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
        `);
        // 旧库列序可能因历史 ALTER 追加而不同，按交集显式搬移。
        const newColumns = new Set(db.prepare("PRAGMA table_info(member)").all().map((column) => column.name));
        const shared = db.prepare("PRAGMA table_info(member_v15)").all()
          .map((column) => column.name).filter((name) => newColumns.has(name)).join(",");
        db.exec(`INSERT INTO member (${shared}) SELECT ${shared} FROM member_v15`);
        db.exec(`
          DROP TABLE member_v15;
          CREATE UNIQUE INDEX idx_member_creator_name ON member(server_id, COALESCE(creator_id,''), name);
          CREATE UNIQUE INDEX idx_member_active_mention ON member(server_id, COALESCE(creator_id,''), mention_key)
            WHERE kind='agent' AND deleted_at IS NULL;
        `);
      }
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_channel_owner_name ON channel(server_id, owner_id, name)
        WHERE kind IN ('public','private') AND archived_at IS NULL`);
      db.exec("PRAGMA user_version = 16");
      db.exec("COMMIT");
      version = 16;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  if (version < 17) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // 定时任务 Reminder：提醒本体 + 生命周期事件 + 逐次触发 ack。
      // fire_count 单调递增，兼作 inbox sourceRef.revision（逐次结算）。
      db.exec(`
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
      `);
      db.exec("PRAGMA user_version = 17");
      db.exec("COMMIT");
      version = 17;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  if (version < 18) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // 注册来源归因：account 加 10 个可空列 + 报表索引；存量成员账号回填 seed。
      const columns = new Set(db.prepare("PRAGMA table_info(account)").all().map((column) => column.name));
      const additions = {
        utm_source: "TEXT",
        utm_medium: "TEXT",
        utm_campaign: "TEXT",
        utm_content: "TEXT",
        utm_term: "TEXT",
        source: "TEXT",
        referrer: "TEXT",
        landing_path: "TEXT",
        signup_ip_country: "TEXT",
        signup_ip_hash: "TEXT",
      };
      for (const [name, type] of Object.entries(additions)) {
        if (!columns.has(name)) db.exec(`ALTER TABLE account ADD COLUMN ${name} ${type}`);
      }
      db.exec("CREATE INDEX IF NOT EXISTS idx_account_source ON account(source)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_account_created ON account(created_at)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_account_country ON account(signup_ip_country)");
      db.prepare("UPDATE account SET source='seed' WHERE source IS NULL AND role='member'").run();
      db.exec("PRAGMA user_version = 18");
      db.exec("COMMIT");
      version = 18;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  if (version < 19) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // Onboarding 步骤事件/状态 + 设备码授权持久化（替换内存 Map，修复 R-03）。
      db.exec(`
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
      `);
      db.exec("PRAGMA user_version = 19");
      db.exec("COMMIT");
      version = 19;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  if (version < 20) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // 账号安全兜底：人工重置审计表（操作人/动作/目标/原因）。
      db.exec(`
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
      `);
      // 运营看板聚合索引（均为 IF NOT EXISTS，旧库安全重入）。
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_account_role_created ON account(role, created_at);
        CREATE INDEX IF NOT EXISTS idx_message_type_created ON message(sender_type, created_at);
        CREATE INDEX IF NOT EXISTS idx_computer_owner ON computer(owner_id);
      `);
      db.exec("PRAGMA user_version = 20");
      db.exec("COMMIT");
      version = 20;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  if (version < 21) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // 群聊邀请人类：邀请链接只存 token 哈希；创建/撤销/移除审计复用
      // admin_audit，不另建审计表。回滚代码即可，空表无副作用。
      db.exec(`
        CREATE TABLE IF NOT EXISTS channel_invite (
          id            TEXT PRIMARY KEY,
          channel_id    TEXT NOT NULL,
          token_hash    TEXT NOT NULL UNIQUE,
          created_by_id TEXT NOT NULL,
          note          TEXT,
          created_at    TEXT NOT NULL,
          expires_at    TEXT NOT NULL,
          max_uses      INTEGER,
          used_count    INTEGER NOT NULL DEFAULT 0,
          revoked_at    TEXT,
          last_used_at  TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_channel_invite_channel ON channel_invite(channel_id, created_at);
      `);
      db.exec("PRAGMA user_version = 21");
      db.exec("COMMIT");
      version = 21;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  if (version < 22) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // 群主禁言人类成员：muted_at 非空即禁言（可逆，置 NULL 解除）。
      // 新库 schema.sql 已含该列，旧库在此补齐；PRAGMA 探测保证重入安全。
      const columns = new Set(db.prepare("PRAGMA table_info(channel_member)").all().map((column) => column.name));
      if (!columns.has("muted_at")) db.exec("ALTER TABLE channel_member ADD COLUMN muted_at TEXT");
      db.exec("PRAGMA user_version = 22");
      db.exec("COMMIT");
      version = 22;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  if (version < 23) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // 邀请链接支持在「已有邀请」里再次复制：明文 token 与哈希同存。
      // 链接是能力 URL，DB 即信任边界（与云端凭证明文存储同口径）；
      // 旧行 token 为 NULL，前端对其引导「重置链接」换新 token。
      const columns = new Set(db.prepare("PRAGMA table_info(channel_invite)").all().map((column) => column.name));
      if (!columns.has("token")) db.exec("ALTER TABLE channel_invite ADD COLUMN token TEXT");
      db.exec("PRAGMA user_version = 23");
      db.exec("COMMIT");
      version = 23;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  if (version < 24) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const columns = new Set(db.prepare("PRAGMA table_info(channel)").all().map((column) => column.name));
      if (!columns.has("avatar_url")) db.exec("ALTER TABLE channel ADD COLUMN avatar_url TEXT");
      db.exec("PRAGMA user_version = 24");
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  if (version < 25) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // 只读分享链接：每会话一行（channel_id UNIQUE），token_hash 校验、token 存明文便于
      // 分享人自己再复制；revoked_at 非空即链接失效，行仍可复用重新开启分享。
      // 新库 schema.sql 已含该表，IF NOT EXISTS 保证重入安全。
      db.exec(`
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
      `);
      db.exec("PRAGMA user_version = 25");
      db.exec("COMMIT");
      version = 25;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
}

export function normalizeMentionKey(value) {
  return String(value ?? "").trim().normalize("NFKC").toLowerCase();
}

export function withTransaction(db, fn) {
  if (db.isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function nextChannelSeq(db, channelId) {
  const row = db.prepare(
    "UPDATE channel SET seq_counter = seq_counter + 1 WHERE id = ? RETURNING seq_counter",
  ).get(channelId);
  if (!row) throw new Error(`unknown channel: ${channelId}`);
  return Number(row.seq_counter);
}

export function now() {
  return new Date().toISOString();
}
