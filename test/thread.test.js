import test from "node:test";
import assert from "node:assert/strict";
import { addChannelMember, ensureGeneral, getChannelById, listThreads, resolveTarget } from "../src/channels.js";
import { createApp } from "../src/index.js";
import { getMemberByName, mintAgentToken, upsertMember } from "../src/members.js";
import { getMessageById, listMessages, toHumanMessage } from "../src/messages.js";
import { adminToken, withAdminAuth } from "./authHelper.js";

let authToken = null;

async function setup(t) {
  const app = createApp({ dbPath: ":memory:" });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  authToken = adminToken(app);
  const general = ensureGeneral(app.db);
  const coder = getMemberByName(app.db, "coder");
  const planner = upsertMember(app.db, {
    kind: "agent",
    name: "planner",
    credentialKey: mintAgentToken(1),
  });
  addChannelMember(app.db, general.id, planner.id);
  return {
    app,
    general,
    coder,
    planner,
    base: `http://127.0.0.1:${app.server.address().port}`,
  };
}

async function request(base, path, { method = "GET", body, agent } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: withAdminAuth(authToken, {
      ...body !== undefined ? { "content-type": "application/json" } : {},
      ...agent ? { "x-agent-id": agent.id } : {},
    }),
    ...body !== undefined ? { body: JSON.stringify(body) } : {},
  });
  return { status: response.status, body: await response.json() };
}

test("human mentions create one stable thread and agent replies remain inside it", async (t) => {
  const { app, base, general, coder, planner } = await setup(t);
  const delivered = await request(base, "/_ctl/deliver", {
    method: "POST",
    body: {
      content: "@coder investigate this and ask a teammate for review",
      idempotencyKey: "thread-root-1",
    },
  });
  assert.equal(delivered.status, 200);
  assert.deepEqual(delivered.body.fanout.map((delivery) => delivery.agentName), ["coder"]);

  const root = getMessageById(app.db, delivered.body.messageId);
  const thread = getChannelById(app.db, root.channel_id);
  const target = `#ALL:${thread.short_id}`;
  assert.equal(thread.kind, "thread");
  assert.equal(thread.parent_channel_id, general.id);
  assert.equal(thread.root_message_id, root.id);
  assert.equal(root.thread_id, thread.id);
  assert.equal(root.root_message_id, root.id);
  assert.equal(resolveTarget(app.db, target).id, thread.id);
  assert.equal(listThreads(app.db, general.id).length, 1);

  const parentMessages = listMessages(app.db, general.id).messages;
  assert.equal(parentMessages.length, 1);
  assert.equal(parentMessages[0].thread_id, thread.id);
  assert.equal(parentMessages[0].root_message_id, root.id);
  assert.deepEqual(listMessages(app.db, thread.id).messages.map((message) => message.id), [root.id]);

  const events = await request(base, "/internal/agent-api/events", { agent: coder });
  assert.equal(events.body.events.length, 1);
  const envelope = events.body.events[0];
  assert.equal(envelope.channel_type, "thread");
  assert.equal(envelope.channel_name, thread.short_id);
  assert.equal(`#${envelope.parent_channel_name}:${envelope.channel_name}`, target);
  assert.equal(envelope.parent_channel_type, "channel");
  assert.equal(envelope.parent_channel_name, "ALL");
  assert.equal(envelope.threadId, thread.id);
  assert.equal(envelope.mentioned, true);

  const reply = await request(base, "/internal/agent-api/send", {
    method: "POST",
    agent: coder,
    body: { target, content: "@planner please review", idempotencyKey: "thread-reply-1" },
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.messageSeq, 2);
  const plannerEvents = await request(base, "/internal/agent-api/events", { agent: planner });
  assert.equal(plannerEvents.body.events.length, 1);
  assert.equal(plannerEvents.body.events[0].channel_name, thread.short_id);
  assert.equal(plannerEvents.body.events[0].mentioned, true);

  const reviewed = await request(base, "/internal/agent-api/send", {
    method: "POST",
    agent: planner,
    body: { target, content: "@coder review complete", idempotencyKey: "thread-reply-2" },
  });
  assert.equal(reviewed.body.messageSeq, 3);
  assert.equal(listThreads(app.db, general.id).length, 1);

  const history = await request(base, `/internal/agent-api/history?channel=${encodeURIComponent(target)}`, {
    agent: planner,
  });
  assert.equal(history.status, 200);
  assert.deepEqual(history.body.messages.map((message) => message.content), [
    "@coder investigate this and ask a teammate for review",
    "@planner please review",
    "@coder review complete",
  ]);
  assert.ok(history.body.messages.every((message) => message.channel_type === "thread"));
  assert.ok(history.body.messages.every((message) => message.parent_channel_name === "ALL"));

  const parentHistory = await request(base, "/internal/agent-api/history?channel=%23general", { agent: coder });
  assert.equal(parentHistory.body.messages.length, 1);
  const summary = toHumanMessage(app.db, parentMessages[0]);
  assert.equal(summary.replyCount, 2);
  assert.equal(summary.rootMessageId, root.id);

  const retry = await request(base, "/_ctl/deliver", {
    method: "POST",
    body: {
      content: "@coder investigate this and ask a teammate for review",
      idempotencyKey: "thread-root-1",
    },
  });
  assert.equal(retry.body.messageId, root.id);
  assert.deepEqual(retry.body.fanout, []);
  assert.equal(listThreads(app.db, general.id).length, 1);
  assert.equal(listMessages(app.db, general.id).messages.length, 1);
  assert.equal(listMessages(app.db, thread.id).messages.length, 3);
});

test("unmentioned human follow-ups wake only existing thread agent participants", async (t) => {
  const { app, base, general, coder } = await setup(t);
  const rootResponse = await request(base, "/_ctl/deliver", {
    method: "POST",
    body: { content: "@coder start a thread", idempotencyKey: "thread-follow-up-root" },
  });
  assert.equal(rootResponse.status, 200);
  assert.deepEqual(rootResponse.body.fanout.map((delivery) => delivery.agentName), ["coder"]);

  const root = getMessageById(app.db, rootResponse.body.messageId);
  const thread = getChannelById(app.db, root.channel_id);
  const target = `#ALL:${thread.short_id}`;
  const firstFollowUp = await request(base, "/_ctl/deliver", {
    method: "POST",
    body: {
      target,
      content: "please continue without another mention",
      idempotencyKey: "thread-follow-up-human-1",
    },
  });
  assert.equal(firstFollowUp.status, 200);
  assert.deepEqual(firstFollowUp.body.fanout.map((delivery) => delivery.agentName), ["coder"]);

  const invite = await request(base, "/internal/agent-api/send", {
    method: "POST",
    agent: coder,
    body: {
      target,
      content: "@planner please join this thread",
      idempotencyKey: "thread-follow-up-invite",
    },
  });
  assert.equal(invite.status, 200);

  const secondFollowUp = await request(base, "/_ctl/deliver", {
    method: "POST",
    body: {
      target,
      content: "both participants should continue now",
      idempotencyKey: "thread-follow-up-human-2",
    },
  });
  assert.deepEqual(
    secondFollowUp.body.fanout.map((delivery) => delivery.agentName),
    ["coder", "planner"],
  );

  const explicitFollowUp = await request(base, "/_ctl/deliver", {
    method: "POST",
    body: {
      target,
      content: "@planner only you should answer",
      idempotencyKey: "thread-follow-up-human-3",
    },
  });
  assert.deepEqual(explicitFollowUp.body.fanout.map((delivery) => delivery.agentName), ["planner"]);
  assert.equal(listMessages(app.db, general.id).messages.length, 1);
  assert.equal(listMessages(app.db, thread.id).messages.length, 5);
});

test("@all creates one thread and broadcasts follow-ups to every agent", async (t) => {
  const { app, base, general, coder, planner } = await setup(t);
  const rootResponse = await request(base, "/_ctl/deliver", {
    method: "POST",
    body: { content: "@all review this with @coder", idempotencyKey: "thread-all-root" },
  });
  assert.equal(rootResponse.status, 200);
  assert.deepEqual(rootResponse.body.fanout.map((delivery) => delivery.agentName), ["coder", "planner"]);
  assert.ok(rootResponse.body.fanout.every((delivery) => delivery.mentioned));

  const root = getMessageById(app.db, rootResponse.body.messageId);
  const thread = getChannelById(app.db, root.channel_id);
  assert.equal(thread.kind, "thread");
  assert.equal(thread.parent_channel_id, general.id);
  assert.equal(listThreads(app.db, general.id).length, 1);

  for (const agent of [coder, planner]) {
    const events = await request(base, "/internal/agent-api/events", { agent });
    assert.equal(events.body.events.length, 1);
    assert.equal(events.body.events[0].mentioned, true);
    assert.deepEqual(events.body.events[0].non_member_mentions, []);
  }

  const followUp = await request(base, "/_ctl/deliver", {
    method: "POST",
    body: {
      target: `#general:${thread.short_id}`,
      content: "@all please continue",
      idempotencyKey: "thread-all-follow-up",
    },
  });
  assert.deepEqual(followUp.body.fanout.map((delivery) => delivery.agentName), ["coder", "planner"]);
  assert.equal(new Set(followUp.body.fanout.map((delivery) => delivery.agentId)).size, 2);
  assert.equal(listThreads(app.db, general.id).length, 1);
});

test("replying to an existing message creates a stable thread and preserves its root context", async (t) => {
  const { app, base, general, coder } = await setup(t);
  const root = await request(base, `/api/channels/${general.id}/messages`, {
    method: "POST",
    body: { content: "ordinary message" },
  });
  assert.equal(root.body.message.channelId, general.id);
  const created = await request(base, `/api/messages/${root.body.message.id}/thread`, { method: "POST" });
  const reopened = await request(base, `/api/messages/${root.body.message.id}/thread`, { method: "POST" });
  assert.equal(created.status, 200);
  assert.equal(reopened.body.thread.id, created.body.thread.id);
  assert.equal(created.body.thread.rootMessageId, root.body.message.id);
  const parent = await request(base, `/api/channels/${general.id}/messages`);
  assert.equal(parent.body.messages[0].threadId, created.body.thread.id);
  assert.equal(parent.body.messages[0].replyCount, 0);
  const members = await request(base, `/api/channels/${created.body.thread.id}/members`);
  assert.deepEqual(members.body.agents.map((agent) => agent.name).sort(), ["coder", "planner"]);
  const reply = await request(base, `/api/channels/${created.body.thread.id}/messages`, {
    method: "POST",
    body: { content: "@coder reply in this real thread" },
  });
  assert.equal(reply.body.fanout.length, 1);
  assert.equal(reply.body.fanout[0].agentId, coder.id);
  const thread = await request(base, `/api/channels/${created.body.thread.id}/messages`);
  assert.equal(thread.body.rootMessage.id, root.body.message.id);
  assert.equal(thread.body.messages.length, 1);
  assert.equal(thread.body.messages[0].id, reply.body.message.id);
  const parentAfter = await request(base, `/api/channels/${general.id}/messages`);
  assert.equal(parentAfter.body.messages[0].replyCount, 1);
  assert.equal(listThreads(app.db, general.id).length, 1);
});

test("replying to an agent root inherits that agent for unaddressed thread replies", async (t) => {
  const { app, base, coder, planner } = await setup(t);
  const root = await request(base, "/internal/agent-api/send", {
    method: "POST",
    agent: coder,
    body: { target: "#general", content: "agent root" },
  });
  const thread = await request(base, `/api/messages/${root.body.messageId}/thread`, { method: "POST" });
  const message = await request(base, `/api/channels/${thread.body.thread.id}/messages`, {
    method: "POST",
    body: { content: "continue without a mention" },
  });
  assert.equal(message.body.fanout.length, 1);
  assert.equal(message.body.fanout[0].agentId, coder.id);
  assert.equal(message.body.fanout[0].mentioned, false);
  assert.equal(message.body.fanout.some((item) => item.agentId === planner.id), false);
  assert.equal(getMessageById(app.db, root.body.messageId).sender_id, coder.id);
});

test("@all works in a thread created by replying to an existing message", async (t) => {
  const { base, general, coder, planner } = await setup(t);
  const root = await request(base, `/api/channels/${general.id}/messages`, {
    method: "POST",
    body: { content: "ordinary root for a broadcast" },
  });
  const thread = await request(base, `/api/messages/${root.body.message.id}/thread`, { method: "POST" });
  const message = await request(base, `/api/channels/${thread.body.thread.id}/messages`, {
    method: "POST",
    body: { content: "@all continue this thread" },
  });
  assert.deepEqual(new Set(message.body.fanout.map((item) => item.agentId)), new Set([coder.id, planner.id]));
});

test("an unaddressed reply to a human root does not invent a thread participant", async (t) => {
  const { base, general } = await setup(t);
  const root = await request(base, `/api/channels/${general.id}/messages`, {
    method: "POST",
    body: { content: "human root without a mention" },
  });
  const thread = await request(base, `/api/messages/${root.body.message.id}/thread`, { method: "POST" });
  const message = await request(base, `/api/channels/${thread.body.thread.id}/messages`, {
    method: "POST",
    body: { content: "still no participant" },
  });
  assert.deepEqual(message.body.fanout, []);
});

test("human messages without a resolved agent mention stay in the parent channel", async (t) => {
  const { app, base, general } = await setup(t);
  for (const [index, content] of ["hello nobody", "@unknown hello"].entries()) {
    const response = await request(base, "/_ctl/deliver", {
      method: "POST",
      body: { content, idempotencyKey: `no-thread-${index}` },
    });
    assert.equal(response.status, 200);
    assert.equal(getMessageById(app.db, response.body.messageId).channel_id, general.id);
  }
  assert.equal(listThreads(app.db, general.id).length, 0);
  assert.equal(listMessages(app.db, general.id).messages.length, 2);
});
