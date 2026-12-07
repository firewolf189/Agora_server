import test from "node:test";
import assert from "node:assert/strict";
import { openDatabase } from "../src/db.js";
import { formatTarget, parseTarget, shortId } from "../src/ids.js";
import {
  callerAgent,
  getMemberByName,
  listMembers,
  mintAgentToken,
  publicMember,
  seedMembers,
  upsertMember,
} from "../src/members.js";
import {
  addChannelMember,
  createChannel,
  createThread,
  ensureDm,
  ensureGeneral,
  getChannelById,
  listChannelMembers,
  listChannels,
  removeChannelMember,
  resolveTarget,
} from "../src/channels.js";
import {
  appendMessage,
  getMessageById,
  listMessages,
  markRead,
  toEnvelope,
  toHumanMessage,
} from "../src/messages.js";

function setup(t) {
  const db = openDatabase({ path: ":memory:" });
  t.after(() => db.close());
  seedMembers(db);
  const general = ensureGeneral(db);
  const human = getMemberByName(db, "chencheng");
  const agent = getMemberByName(db, "coder");
  return { db, general, human, agent };
}

function addMessages(db, channel, sender, count) {
  return Array.from({ length: count }, (_, index) => appendMessage(db, {
    channelId: channel.id,
    senderId: sender.id,
    senderType: sender.kind,
    content: `message ${index + 1}`,
  }).message);
}

function seqs(page) {
  return page.messages.map((message) => Number(message.seq));
}

test("target parsing recognizes channels, threads, DMs, and formatted targets", () => {
  assert.deepEqual(parseTarget("#general"), { kind: "channel", name: "general" });
  assert.deepEqual(parseTarget("general"), { kind: "channel", name: "general" });
  assert.deepEqual(parseTarget("dm:@Coder"), { kind: "dm", name: "Coder" });
  assert.deepEqual(parseTarget("dm:@dm:44444444-4444-4444-4444-444444444444:55555555-5555-5555-5555-555555555555"), {
    kind: "channel",
    name: "dm:44444444-4444-4444-4444-444444444444:55555555-5555-5555-5555-555555555555",
  });
  assert.deepEqual(parseTarget(" #general:1A2b3C4d "), {
    kind: "thread",
    name: "general",
    shortId: "1a2b3c4d",
  });
  // DM 下的线程：dm:@dm:<uuid>:<uuid>:<short> 与旧式 #dm:<uuid>:<uuid>:<short> 均可解析。
  assert.deepEqual(parseTarget("dm:@dm:44444444-4444-4444-4444-444444444444:55555555-5555-5555-5555-555555555555:1A2b3C4d"), {
    kind: "thread",
    name: "dm:44444444-4444-4444-4444-444444444444:55555555-5555-5555-5555-555555555555",
    shortId: "1a2b3c4d",
  });
  assert.deepEqual(parseTarget("#dm:44444444-4444-4444-4444-444444444444:55555555-5555-5555-5555-555555555555:1a2b3c4d"), {
    kind: "thread",
    name: "dm:44444444-4444-4444-4444-444444444444:55555555-5555-5555-5555-555555555555",
    shortId: "1a2b3c4d",
  });
  assert.deepEqual(parseTarget("@Coder"), { kind: "dm", name: "Coder" });
  assert.equal(parseTarget("  "), null);
  assert.equal(formatTarget({ kind: "public", name: "general" }), "#general");
  assert.equal(formatTarget(
    { kind: "thread", short_id: "1a2b3c4d" },
    { name: "general" },
  ), "#general:1a2b3c4d");
  assert.equal(formatTarget(
    { kind: "thread", short_id: "1a2b3c4d" },
    { name: "dm:44444444-4444-4444-4444-444444444444:55555555-5555-5555-5555-555555555555" },
  ), "dm:@dm:44444444-4444-4444-4444-444444444444:55555555-5555-5555-5555-555555555555:1a2b3c4d");
});

test("DM thread targets round-trip through formatTarget and resolveTarget", (t) => {
  const { db, human, agent } = setup(t);
  const dm = ensureDm(db, human.id, agent.id);
  const { message: root } = appendMessage(db, {
    channelId: dm.id, senderId: human.id, senderType: "human", content: "root",
  });
  const thread = createThread(db, dm.id, root.id);
  const target = formatTarget(thread, { name: dm.name });
  assert.equal(target, `dm:@${dm.name}:${thread.short_id}`);
  assert.equal(resolveTarget(db, target, { senderId: agent.id }).id, thread.id);
  // 旧式 # 前缀写法同样可解析（存量消息/CLI 兼容）。
  assert.equal(resolveTarget(db, `#${dm.name}:${thread.short_id}`, { senderId: agent.id }).id, thread.id);
  // 线程内消息的 envelope target 必须可回解到本线程。
  const { message: reply } = appendMessage(db, {
    channelId: thread.id, senderId: human.id, senderType: "human", content: "in thread",
    threadId: thread.id, rootMessageId: root.id,
  });
  const envelope = toHumanMessage(db, getMessageById(db, reply.id));
  assert.equal(resolveTarget(db, envelope.target, { senderId: agent.id }).id, thread.id);
});

test("members keep human and agent identities distinct without exposing credentials", (t) => {
  const { db, human, agent } = setup(t);
  const reviewer = upsertMember(db, {
    kind: "agent",
    name: "reviewer",
    credentialKey: mintAgentToken(1),
  });

  assert.equal(human.kind, "human");
  assert.equal(agent.kind, "agent");
  assert.deepEqual(listMembers(db, "agent").map((member) => member.name), ["coder", "reviewer"]);
  assert.equal(publicMember(agent).credential_key, undefined);
  assert.equal(publicMember(agent).credentialKey, undefined);

  const byHeader = callerAgent({
    headers: { "x-agent-id": agent.id, authorization: `Bearer ${reviewer.credential_key}` },
  }, db);
  const byBearer = callerAgent({
    headers: { authorization: `Bearer ${reviewer.credential_key}` },
  }, db);
  assert.equal(byHeader.id, agent.id);
  assert.equal(byBearer.id, reviewer.id);
});

test("channels, membership, DM reuse, and all target forms resolve correctly", (t) => {
  const { db, general, human, agent } = setup(t);
  const research = createChannel(db, {
    kind: "private",
    name: "research",
    memberIds: [human.id],
  });

  addChannelMember(db, research.id, agent.id);
  assert.deepEqual(listChannelMembers(db, research.id).map((member) => member.id), [agent.id, human.id]);
  removeChannelMember(db, research.id, agent.id);
  assert.deepEqual(listChannelMembers(db, research.id).map((member) => member.id), [human.id]);
  addChannelMember(db, research.id, agent.id);

  const dm = ensureDm(db, human.id, agent.id);
  assert.equal(ensureDm(db, agent.id, human.id).id, dm.id);
  assert.equal(resolveTarget(db, "dm:@DM:44444444-4444-4444-4444-444444444444:55555555-5555-5555-5555-555555555555", { senderId: agent.id }).id, dm.id);
  assert.equal(resolveTarget(db, "dm:@chencheng", { senderId: agent.id }).id, dm.id);
  assert.equal(resolveTarget(db, "@CODER", { senderId: human.id }).id, dm.id);
  assert.equal(resolveTarget(db, dm.id, { senderId: human.id }).id, dm.id);
  assert.equal(resolveTarget(db, general.id).id, general.id);
  assert.equal(resolveTarget(db, "#research").id, research.id);
  assert.equal(resolveTarget(db, "research").id, research.id);
  assert.equal(resolveTarget(db, "#missing"), null);
  assert.equal(resolveTarget(db, "@coder"), null);
  assert.equal(resolveTarget(db, "@coder", { senderId: human.id }).id, dm.id);

  const visible = listChannels(db, { memberId: human.id });
  assert.deepEqual(new Set(visible.map((channel) => channel.id)), new Set([
    general.id,
    research.id,
    dm.id,
  ]));
  assert.throws(() => ensureDm(db, human.id, human.id), /yourself/);
});

test("message insertion is idempotent and does not consume a sequence on retry", (t) => {
  const { db, general, human } = setup(t);
  const first = appendMessage(db, {
    channelId: general.id,
    senderId: human.id,
    senderType: "human",
    content: "hello",
    idempotencyKey: "human-request-1",
  });
  const retry = appendMessage(db, {
    channelId: general.id,
    senderId: human.id,
    senderType: "human",
    content: "a different retry body",
    idempotencyKey: "human-request-1",
  });
  const second = appendMessage(db, {
    channelId: general.id,
    senderId: human.id,
    senderType: "human",
    content: "world",
  });

  assert.equal(first.duplicate, false);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.message.id, first.message.id);
  assert.equal(retry.message.content, "hello");
  assert.equal(first.message.seq, 1);
  assert.equal(second.message.seq, 2);
  assert.equal(getMessageById(db, first.message.id).id, first.message.id);
  assert.equal(getMessageById(db, first.message.id.slice(0, 8)).id, first.message.id);
});

test("message pagination handles latest, before, after, around, and empty boundaries", (t) => {
  const { db, general, human } = setup(t);
  const empty = listMessages(db, general.id, { limit: 3 });
  assert.deepEqual(empty, { messages: [], has_more: false, has_older: false, has_newer: false });
  addMessages(db, general, human, 7);

  const latest = listMessages(db, general.id, { limit: 3 });
  assert.deepEqual(seqs(latest), [5, 6, 7]);
  assert.deepEqual([latest.has_older, latest.has_newer, latest.has_more], [true, false, true]);

  const before = listMessages(db, general.id, { before: 5, limit: 2 });
  assert.deepEqual(seqs(before), [3, 4]);
  assert.deepEqual([before.has_older, before.has_newer, before.has_more], [true, true, true]);

  const after = listMessages(db, general.id, { after: 2, limit: 2 });
  assert.deepEqual(seqs(after), [3, 4]);
  assert.deepEqual([after.has_older, after.has_newer, after.has_more], [true, true, true]);

  const tailAfter = listMessages(db, general.id, { after: 5, limit: 2 });
  assert.deepEqual(seqs(tailAfter), [6, 7]);
  assert.deepEqual([tailAfter.has_older, tailAfter.has_newer], [true, false]);

  const around = listMessages(db, general.id, { around: 4, limit: 4 });
  assert.deepEqual(seqs(around), [2, 3, 4, 5]);
  assert.deepEqual([around.has_older, around.has_newer], [true, true]);

  const aroundStart = listMessages(db, general.id, { around: 1, limit: 4 });
  assert.deepEqual(seqs(aroundStart), [1, 2, 3, 4]);
  assert.deepEqual([aroundStart.has_older, aroundStart.has_newer], [false, true]);

  const aroundEnd = listMessages(db, general.id, { around: 7, limit: 3 });
  assert.deepEqual(seqs(aroundEnd), [6, 7]);
  assert.deepEqual([aroundEnd.has_older, aroundEnd.has_newer], [true, false]);
});

test("threads have stable targets, reject nesting, and emit contract-safe envelopes", (t) => {
  const { db, general, human, agent } = setup(t);
  const root = appendMessage(db, {
    channelId: general.id,
    senderId: human.id,
    senderType: "human",
    content: "@coder please investigate",
  }).message;
  const thread = createThread(db, general.id, root.id);

  assert.equal(thread.short_id, shortId(thread.id));
  assert.equal(thread.parent_channel_id, general.id);
  assert.equal(thread.root_message_id, root.id);
  assert.equal(createThread(db, general.id, root.id).id, thread.id);
  assert.equal(resolveTarget(db, `#general:${thread.short_id}`).id, thread.id);
  assert.equal(resolveTarget(db, thread.id).id, thread.id);

  const reply = appendMessage(db, {
    channelId: thread.id,
    senderId: agent.id,
    senderType: "agent",
    content: "investigating",
    threadId: thread.id,
    rootMessageId: root.id,
  }).message;
  const rootEnvelope = toEnvelope(getMessageById(db, root.id));
  const replyEnvelope = toEnvelope(getMessageById(db, reply.id));

  assert.equal(rootEnvelope.channel_type, "channel");
  assert.equal("parent_channel_type" in rootEnvelope, false);
  assert.equal("parent_channel_name" in rootEnvelope, false);
  assert.equal(replyEnvelope.channel_type, "thread");
  assert.equal(replyEnvelope.channel_name, thread.short_id);
  assert.equal(`#${replyEnvelope.parent_channel_name}:${replyEnvelope.channel_name}`, `#ALL:${thread.short_id}`);
  assert.equal(replyEnvelope.parent_channel_type, "channel");
  assert.equal(replyEnvelope.parent_channel_name, "ALL");
  assert.equal(replyEnvelope.threadId, thread.id);

  const humanRoot = toHumanMessage(db, getMessageById(db, root.id));
  const humanReply = toHumanMessage(db, getMessageById(db, reply.id));
  assert.equal(humanRoot.target, "#ALL");
  assert.equal(humanRoot.replyCount, 1);
  assert.equal(humanReply.target, `#ALL:${thread.short_id}`);
  assert.equal(humanReply.rootMessageId, root.id);
  assert.deepEqual(seqs(listMessages(db, thread.id)), [1]);
  assert.throws(() => createThread(db, thread.id, reply.id), /cannot be nested/);
});

test("read cursors are monotonic per member and channel", (t) => {
  const { db, general, human } = setup(t);
  addMessages(db, general, human, 3);
  markRead(db, human.id, general.id, 2);
  markRead(db, human.id, general.id, 1);
  assert.equal(db.prepare(
    "SELECT last_read_seq FROM member_read WHERE member_id=? AND channel_id=?",
  ).get(human.id, general.id).last_read_seq, 2);
  markRead(db, human.id, general.id, 3);
  assert.equal(db.prepare(
    "SELECT last_read_seq FROM member_read WHERE member_id=? AND channel_id=?",
  ).get(human.id, general.id).last_read_seq, 3);
  assert.equal(getChannelById(db, general.id).seq_counter, 3);
});

test("a deleted seed agent is not resurrected by re-seeding", (t) => {
  const { db, agent } = setup(t);
  assert.ok(agent, "fresh database seeds the default agent");
  db.prepare("UPDATE member SET deleted_at=? WHERE id=?").run(new Date().toISOString(), agent.id);
  seedMembers(db);
  assert.ok(
    db.prepare("SELECT deleted_at FROM member WHERE id=?").get(agent.id).deleted_at,
    "re-seeding must not clear the soft-delete of a user-removed seed agent",
  );
});

test("a fresh database still seeds the default agent exactly once", (t) => {
  const db = openDatabase({ path: ":memory:" });
  t.after(() => db.close());
  seedMembers(db);
  seedMembers(db);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS count FROM member WHERE kind='agent' AND name='coder'").get().count,
    1,
  );
});

test("an existing database with user agents skips seed bootstrap entirely", (t) => {
  const db = openDatabase({ path: ":memory:" });
  t.after(() => db.close());
  upsertMember(db, { kind: "agent", name: "user-owned", credentialKey: mintAgentToken(3) });
  seedMembers(db);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM member WHERE name='coder'").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM member WHERE kind='agent'").get().count, 1);
});
