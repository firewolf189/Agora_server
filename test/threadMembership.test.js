import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { ensureAdminAccount } from "../src/auth.js";
import { accessibleAttachment } from "../src/attachments.js";
import {
  addChannelMember,
  backfillThreadMembers,
  createChannel,
  createThread,
  ensureGeneral,
  listChannelMembers,
  removeChannelMember,
  syncGeneralMembers,
} from "../src/channels.js";
import { config } from "../src/config.js";
import { now, openDatabase } from "../src/db.js";
import { getMemberByName, seedMembers, upsertMember } from "../src/members.js";

function insertMessage(db, channelId, senderId, senderType = "human") {
  const id = crypto.randomUUID();
  db.prepare(
    `INSERT INTO message (id,channel_id,seq,sender_id,sender_type,content,created_at)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(id, channelId, 1, senderId, senderType, "root", now());
  return id;
}

function insertThreadAttachment(db, threadId, uploaderId) {
  const messageId = insertMessage(db, threadId, uploaderId, "agent");
  const attachmentId = crypto.randomUUID();
  db.prepare(
    `INSERT INTO attachment (id,uploader_agent_id,channel_id,filename,mime_type,size_bytes,sha256,storage_key,created_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  ).run(attachmentId, uploaderId, threadId, "doc.md", "text/markdown", 10, "sha", crypto.randomUUID(), now());
  db.prepare("INSERT INTO message_attachment (message_id,attachment_id,position) VALUES (?,?,0)")
    .run(messageId, attachmentId);
  return attachmentId;
}

function activeMemberIds(db, channelId) {
  return listChannelMembers(db, channelId).map((member) => member.id);
}

test("addChannelMember propagates to existing threads and unlocks thread attachments", () => {
  const db = openDatabase({ path: ":memory:" });
  seedMembers(db);
  const general = ensureGeneral(db);
  const coder = getMemberByName(db, "coder");
  const rootId = insertMessage(db, general.id, config.humanId);
  const thread = createThread(db, general.id, rootId);
  const attachmentId = insertThreadAttachment(db, thread.id, coder.id);

  const lateAgent = upsertMember(db, { kind: "agent", name: "late-joiner" });
  // 加入前：历史 thread 内的附件不可见（本次修复的缺口）。
  assert.equal(accessibleAttachment(db, attachmentId, lateAgent.id), null);
  assert.ok(!activeMemberIds(db, thread.id).includes(lateAgent.id));

  addChannelMember(db, general.id, lateAgent.id);
  assert.ok(activeMemberIds(db, thread.id).includes(lateAgent.id));
  assert.ok(accessibleAttachment(db, attachmentId, lateAgent.id));
  db.close();
});

test("removeChannelMember propagates removal to existing threads", () => {
  const db = openDatabase({ path: ":memory:" });
  seedMembers(db);
  const lab = createChannel(db, { kind: "public", name: "lab" });
  const agent = upsertMember(db, { kind: "agent", name: "lab-worker" });
  addChannelMember(db, lab.id, agent.id);
  const rootId = insertMessage(db, lab.id, config.humanId);
  const thread = createThread(db, lab.id, rootId);
  assert.ok(activeMemberIds(db, thread.id).includes(agent.id));

  removeChannelMember(db, lab.id, agent.id);
  assert.ok(!activeMemberIds(db, lab.id).includes(agent.id));
  assert.ok(!activeMemberIds(db, thread.id).includes(agent.id));
  db.close();
});

test("syncGeneralMembers propagates agent joins and leaves to existing #ALL threads", () => {
  const db = openDatabase({ path: ":memory:" });
  seedMembers(db);
  const general = ensureGeneral(db);
  const rootId = insertMessage(db, general.id, config.humanId);
  const thread = createThread(db, general.id, rootId);

  // 重启主路径：新 Agent 入库后裸 SQL 同步，必须同时进 #ALL 与已有 thread。
  const agent = upsertMember(db, { kind: "agent", name: "restart-agent" });
  syncGeneralMembers(db);
  assert.ok(activeMemberIds(db, general.id).includes(agent.id));
  assert.ok(activeMemberIds(db, thread.id).includes(agent.id));

  // 删除的 Agent 同步移出 #ALL 与全部 thread。
  db.prepare("UPDATE member SET deleted_at=? WHERE id=?").run(now(), agent.id);
  syncGeneralMembers(db);
  assert.ok(!activeMemberIds(db, general.id).includes(agent.id));
  assert.ok(!activeMemberIds(db, thread.id).includes(agent.id));
  db.close();
});

test("backfillThreadMembers fills never-joined members idempotently without resurrecting removals", () => {
  const db = openDatabase({ path: ":memory:" });
  seedMembers(db);
  const general = ensureGeneral(db);
  const coder = getMemberByName(db, "coder");
  const rootId = insertMessage(db, general.id, config.humanId);
  const thread = createThread(db, general.id, rootId);
  const planner = upsertMember(db, { kind: "agent", name: "backfill-planner" });
  addChannelMember(db, general.id, planner.id);

  // 模拟存量脏数据：coder 从未进过 thread（历史缺口）；planner 被显式移出 thread。
  db.prepare("DELETE FROM channel_member WHERE channel_id=? AND member_id=?").run(thread.id, coder.id);
  db.prepare("UPDATE channel_member SET left_at=? WHERE channel_id=? AND member_id=?")
    .run(now(), thread.id, planner.id);

  backfillThreadMembers(db);
  assert.ok(activeMemberIds(db, thread.id).includes(coder.id));
  assert.ok(!activeMemberIds(db, thread.id).includes(planner.id));

  // 幂等：重复执行不新增行、不复活显式移出。
  const countBefore = db.prepare("SELECT COUNT(*) AS count FROM channel_member WHERE channel_id=?")
    .get(thread.id).count;
  backfillThreadMembers(db);
  const countAfter = db.prepare("SELECT COUNT(*) AS count FROM channel_member WHERE channel_id=?")
    .get(thread.id).count;
  assert.equal(countAfter, countBefore);
  assert.ok(!activeMemberIds(db, thread.id).includes(planner.id));
  db.close();
});

test("ensureAdminAccount binds the real seeded human when legacy id diverges from config", () => {
  const db = openDatabase({ path: ":memory:" });
  // 存量库：人类 id 与 config.humanId 不同但同名（upsertMember 按 name 复用旧行）。
  db.prepare("INSERT INTO member (id,server_id,kind,name,created_at) VALUES (?,?,?,?,?)")
    .run("legacy-human", config.serverId, "human", config.humanName, now());
  seedMembers(db);
  assert.equal(getMemberByName(db, config.humanName, null).id, "legacy-human");

  const seed = ensureAdminAccount(db);
  assert.equal(seed.created, true);
  const account = db.prepare("SELECT * FROM account WHERE role='admin'").get();
  assert.equal(account.member_id, "legacy-human");
  db.close();
});

test("ensureAdminAccount heals an existing admin bound to a missing member", () => {
  const db = openDatabase({ path: ":memory:" });
  db.prepare("INSERT INTO member (id,server_id,kind,name,created_at) VALUES (?,?,?,?,?)")
    .run("legacy-human", config.serverId, "human", config.humanName, now());
  seedMembers(db);
  // 存量脏绑定：admin 指向不存在的成员。
  db.prepare("INSERT INTO account (id,username,password_hash,role,member_id,created_at) VALUES (?,?,?,?,?,?)")
    .run(crypto.randomUUID(), config.adminUsername, "scrypt$x$y", "admin", "ghost-member", now());

  const seed = ensureAdminAccount(db);
  assert.equal(seed.created, false);
  const account = db.prepare("SELECT * FROM account WHERE role='admin'").get();
  assert.equal(account.member_id, "legacy-human");
  db.close();
});