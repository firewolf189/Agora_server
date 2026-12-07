import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/index.js";
import { createChannel, createThread } from "../src/channels.js";
import { config } from "../src/config.js";
import { appendHumanMessage, appendMessage } from "../src/messages.js";
import { mintAgentToken, upsertMember } from "../src/members.js";

function setup(t, classify, options = {}) {
  const app = createApp({
    dbPath: ":memory:",
    routerMode: "jev",
    jevClient: { classify },
    ...options,
  });
  t.after(() => app.close());
  const first = upsertMember(app.db, { kind: "agent", name: "generalist", credentialKey: mintAgentToken(1) });
  const second = upsertMember(app.db, { kind: "agent", name: "insurance", description: "保险咨询与理赔", credentialKey: mintAgentToken(2) });
  const channel = createChannel(app.db, {
    name: "routing", memberIds: [config.humanId, first.id, second.id], defaultAgentId: first.id,
  });
  return { app, first, second, channel };
}

function human(app, channel, content) {
  return appendHumanMessage(app.db, {
    channel, senderId: config.humanId, senderType: "human", content,
  }).message;
}

function agent(app, channel, sender, content) {
  return appendMessage(app.db, {
    channelId: channel.id, senderId: sender.id, senderType: "agent", content,
  }).message;
}

test("a human confirmation in the agent's task thread resets parent-channel collaboration hops", async (t) => {
  const { app, first, second, channel } = setup(t, async () => ({ accepted: false, reason: "none" }), { maxAgentHops: 2 });
  await app.fanout(human(app, channel, "实现单文件 demo"));

  const firstReply = agent(app, channel, first, `@${second.name} 请先评审`);
  assert.deepEqual((await app.fanout(firstReply)).map((delivery) => delivery.agentId), [second.id]);
  const secondReply = agent(app, channel, second, `@${first.name} 评审完成`);
  assert.deepEqual((await app.fanout(secondReply)).map((delivery) => delivery.agentId), [first.id]);
  const firstProgress = agent(app, channel, first, `@${second.name} 已完成首轮修改`);
  await app.fanout(firstProgress);

  const thread = createThread(app.db, channel.id, firstReply.id);
  const confirmation = human(app, thread, "确认按 MVP 继续");
  await app.fanout(confirmation);
  const continued = agent(app, channel, first, `@${second.name} 按确认基线实现并验证`);
  const deliveries = await app.fanout(continued);

  assert.deepEqual(deliveries.map((delivery) => delivery.agentId), [second.id]);
  assert.equal(deliveries.decision.state, "delivered");
  assert.equal(deliveries.decision.routeDetail, "explicit_mention");
});

test("an unrelated thread cannot reset hops and blocked routing remains observable", async (t) => {
  const { app, first, second, channel } = setup(t, async () => ({ accepted: false, reason: "none" }), { maxAgentHops: 2 });
  await app.fanout(human(app, channel, "实现单文件 demo"));

  const firstReply = agent(app, channel, first, `@${second.name} 请先评审`);
  await app.fanout(firstReply);
  const secondReply = agent(app, channel, second, `@${first.name} 评审完成`);
  await app.fanout(secondReply);
  const firstProgress = agent(app, channel, first, `@${second.name} 已完成首轮修改`);
  await app.fanout(firstProgress);

  const unrelatedThread = createThread(app.db, channel.id, secondReply.id);
  await app.fanout(human(app, unrelatedThread, "这是另一任务的人类确认"));
  const blocked = agent(app, channel, first, `@${second.name} 不应无限接力`);
  const deliveries = await app.fanout(blocked);

  assert.deepEqual(deliveries, []);
  assert.equal(deliveries.decision.state, "skipped");
  assert.match(deliveries.decision.routeDetail, /max_agent_hops_exceeded/);
  const saved = app.db.prepare("SELECT state,route_detail FROM route_decision WHERE message_id=?").get(blocked.id);
  assert.equal(saved.state, "skipped");
  assert.match(saved.route_detail, /max_agent_hops_exceeded/);
});

test("JEV expert routing waits for classification and records the decision", async (t) => {
  let calls = 0;
  const { app, second, channel } = setup(t, async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { accepted: true, agentId: second.id, reason: "jev_expert", top1: 0.95, top2: 0.03, margin: 0.92 };
  });
  const deliveries = await app.fanout(human(app, channel, "重疾险理赔材料"));
  assert.equal(calls, 1);
  assert.deepEqual(deliveries.map((delivery) => delivery.agentId), [second.id]);
  assert.equal(deliveries[0].routeReason, "jev_expert");
  const decision = app.db.prepare("SELECT * FROM route_decision").get();
  assert.equal(decision.state, "delivered");
  assert.equal(decision.route_reason, "jev_expert");
  assert.equal(decision.top1, 0.95);
  assert.ok(app.db.prepare("SELECT 1 FROM conversation_ownership WHERE owner_agent_id=? AND state='candidate'").get(second.id));
});

test("collective requests bypass JEV, reach all agents, and clear unique ownership", async (t) => {
  let calls = 0;
  const { app, channel } = setup(t, async () => { calls += 1; return { accepted: false }; });
  const first = await app.fanout(human(app, channel, "普通问题"));
  assert.equal(first.length, 1);
  const callsBeforeCollective = calls;
  const deliveries = await app.fanout(human(app, channel, "大家都介绍自己"));
  assert.equal(calls, callsBeforeCollective);
  assert.equal(deliveries.length, 2);
  assert.ok(deliveries.every((delivery) => delivery.routeReason === "collective"));
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM conversation_ownership").get().count, 0);
});

test("low-confidence routing waits for one idempotent human selection", async (t) => {
  const { app, second, channel } = setup(t, async () => ({ accepted: false, reason: "low_confidence", top1: 0.6, top2: 0.4, margin: 0.2 }));
  app.db.prepare("UPDATE channel SET default_agent_id=NULL WHERE id=?").run(channel.id);
  const message = human(app, channel, "跨领域问题");
  const [first, duplicate] = await Promise.all([app.fanout(message), app.fanout(message)]);
  assert.equal(first, duplicate);
  assert.equal(first.length, 0);
  assert.equal(first.decision.state, "awaiting_selection");
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM delivery").get().count, 0);

  const selected = await app.fanout.selectRecipient(message, second.id);
  const repeated = await app.fanout.selectRecipient(message, second.id);
  assert.deepEqual(selected.map((delivery) => delivery.agentId), [second.id]);
  assert.deepEqual(repeated, []);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM delivery").get().count, 1);
  assert.equal(app.db.prepare("SELECT state FROM route_decision WHERE message_id=?").get(message.id).state, "delivered");
});

test("agent replies confirm ownership and follow-ups preserve it when JEV is inconclusive", async (t) => {
  const { app, first, second, channel } = setup(t, async () => ({ accepted: false, reason: "none" }));
  const initial = human(app, channel, "你好");
  await app.fanout(initial);
  const reply = appendMessage(app.db, {
    channelId: channel.id, senderId: first.id, senderType: "agent", content: "你好，我在",
  }).message;
  await app.fanout(reply);
  assert.equal(app.db.prepare("SELECT state FROM conversation_ownership WHERE owner_agent_id=?").get(first.id).state, "confirmed");
  const followup = await app.fanout(human(app, channel, "继续"));
  assert.deepEqual(followup.map((delivery) => delivery.agentId), [first.id]);
  assert.equal(followup[0].routeReason, "conversation_owner");
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM delivery WHERE agent_id=?").get(second.id).count, 0);
});

test("expired ownership does not block a later deterministic delivery", async (t) => {
  const { app, first, channel } = setup(t, async () => ({ accepted: false, reason: "none" }));
  await app.fanout(human(app, channel, "first question"));
  app.db.prepare("UPDATE conversation_ownership SET expires_at='2000-01-01T00:00:00.000Z'").run();

  const followup = await app.fanout(human(app, channel, "question after owner expiry"));

  assert.deepEqual(followup.map((delivery) => delivery.agentId), [first.id]);
  assert.equal(followup.decision.state, "delivered");
  const decision = app.db.prepare(
    "SELECT state,final_agent_ids_json FROM route_decision ORDER BY created_at DESC LIMIT 1",
  ).get();
  assert.equal(decision.state, "delivered");
  assert.deepEqual(JSON.parse(decision.final_agent_ids_json), [first.id]);
});

test("shadow mode records expert advice while using deterministic local delivery", async (t) => {
  const app = createApp({
    dbPath: ":memory:", routerMode: "shadow",
    jevClient: { classify: async ({ candidates }) => ({
      accepted: true, agentId: candidates[1].id, reason: "jev_expert", top1: 0.99, top2: 0.01, margin: 0.98,
    }) },
  });
  t.after(() => app.close());
  const first = upsertMember(app.db, { kind: "agent", name: "first", credentialKey: mintAgentToken(1) });
  const second = upsertMember(app.db, { kind: "agent", name: "second", credentialKey: mintAgentToken(2) });
  const channel = createChannel(app.db, {
    name: "shadow", memberIds: [config.humanId, first.id, second.id], defaultAgentId: first.id,
  });
  const deliveries = await app.fanout(human(app, channel, "保险问题"));
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].agentId, first.id);
  assert.equal(deliveries[0].routeReason, "channel_default");
  assert.match(deliveries.decision.routeDetail, /shadow_local_delivery/);
  assert.equal(deliveries.decision.suggestion.reason, "jev_expert");
  const saved = app.db.prepare("SELECT mode,suggestion_json FROM route_decision").get();
  assert.equal(saved.mode, "shadow");
  assert.equal(JSON.parse(saved.suggestion_json).accepted, true);
});

test("technical failures open the breaker and later messages use local fallback immediately", async (t) => {
  let calls = 0;
  const { app, first, channel } = setup(t, async () => { calls += 1; throw new Error("offline"); });
  for (const content of ["one", "two", "three"]) {
    const deliveries = await app.fanout(human(app, channel, content));
    assert.deepEqual(deliveries.map((delivery) => delivery.agentId), [first.id]);
  }
  assert.equal(calls, 3);
  const blocked = await app.fanout(human(app, channel, "four"));
  assert.equal(calls, 3);
  assert.match(blocked.decision.routeDetail, /breaker_open/);
});

test("concurrent messages cannot overwrite a newly assigned owner with stale suggestions", async (t) => {
  const { app, first, second, channel } = setup(t, async ({ message }) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return {
      accepted: true, agentId: message === "first" ? first.id : second.id,
      reason: "jev_expert", top1: 0.9, top2: 0.1, margin: 0.8,
    };
  });
  const [left, right] = await Promise.all([
    app.fanout(human(app, channel, "first")),
    app.fanout(human(app, channel, "second")),
  ]);
  assert.equal(left[0].agentId, first.id);
  assert.equal(right[0].agentId, first.id);
  assert.equal(right[0].routeReason, "conversation_owner");
  assert.match(right.decision.routeDetail, /jev_stale_decision/);
});

test("explicit mentions and empty channels bypass JEV with observable outcomes", async (t) => {
  let calls = 0;
  const { app, second, channel } = setup(t, async () => { calls += 1; return { accepted: false }; });
  const mentioned = human(app, channel, `@${second.name} only you`);
  const direct = await app.fanout(mentioned);
  assert.deepEqual(direct.map((delivery) => delivery.agentId), [second.id]);
  assert.equal(calls, 0);
  const empty = createChannel(app.db, { name: "empty", memberIds: [config.humanId] });
  const none = await app.fanout(human(app, empty, "anyone"));
  assert.equal(none.length, 0);
  assert.equal(none.decision.state, "no_recipient");
  assert.equal(calls, 0);
});

test("candidate changes during JEV wait invalidate its suggestion", async (t) => {
  const { app, first, second, channel } = setup(t, async () => {
    const { removeChannelMember } = await import("../src/channels.js");
    removeChannelMember(app.db, channel.id, second.id);
    return { accepted: true, agentId: second.id, reason: "jev_expert", top1: 1, top2: 0, margin: 1 };
  });
  const deliveries = await app.fanout(human(app, channel, "保险问题"));
  assert.deepEqual(deliveries.map((delivery) => delivery.agentId), [first.id]);
  assert.equal(deliveries[0].routeReason, "channel_default");
  assert.match(deliveries.decision.routeDetail, /jev_stale_decision/);
});
