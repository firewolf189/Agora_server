import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/index.js";
import { getMemberByName } from "../src/members.js";
import { adminToken } from "./authHelper.js";

let authToken = null;

async function setup(t) {
  const app = createApp({ dbPath: ":memory:" });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  authToken = adminToken(app);
  const address = app.server.address();
  return {
    app,
    base: `http://127.0.0.1:${address.port}`,
    agent: getMemberByName(app.db, "coder"),
  };
}

async function request(base, path, agent, { method = "GET", body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      "X-Agent-Id": agent.id,
      ...body !== undefined ? { "Content-Type": "application/json" } : {},
    },
    ...body !== undefined ? { body: JSON.stringify(body) } : {},
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

test("agent T0 member, resolve, reaction, and search routes return canonical data", async (t) => {
  const { app, base, agent } = await setup(t);
  const first = await request(base, "/internal/agent-api/send", agent, {
    method: "POST",
    body: { target: "#general", content: "T0 searchable needle one" },
  });
  const second = await request(base, "/internal/agent-api/send", agent, {
    method: "POST",
    body: { target: "#general", content: "T0 searchable needle two" },
  });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);

  const members = await request(
    base,
    "/internal/agent-api/channel-members?channel=%23general",
    agent,
  );
  assert.equal(members.status, 200);
  assert.deepEqual(members.body.channel, { ref: "#general", type: "channel" });
  assert.deepEqual(members.body.agents, [{
    name: "coder",
    displayName: "coder",
    description: null,
    status: "inactive",
  }]);
  assert.equal(members.body.humans[0].name, "chencheng");
  assert.equal(members.body.humans[0].role, "member");

  const resolved = await request(
    base,
    `/internal/agent-api/messages/${first.body.messageId}/resolve`,
    agent,
  );
  assert.equal(resolved.status, 200);
  assert.equal(resolved.body.message.id, first.body.messageId);
  assert.equal(resolved.body.message.content, "T0 searchable needle one");
  assert.equal(resolved.body.message.channel_name, "ALL");
  assert.equal("parent_channel_name" in resolved.body.message, false);

  const reactionPath = `/internal/agent-api/messages/${first.body.messageId}/reactions`;
  const reacted = await request(base, reactionPath, agent, {
    method: "POST",
    body: { emoji: "👍" },
  });
  assert.equal(reacted.status, 200);
  assert.equal(reacted.body.id, first.body.messageId);
  await request(base, reactionPath, agent, { method: "POST", body: { emoji: "👍" } });
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM reaction").get().count, 1);
  const invalidReaction = await request(base, reactionPath, agent, {
    method: "POST",
    body: { emoji: "not valid" },
  });
  assert.equal(invalidReaction.status, 400);
  assert.equal(invalidReaction.body.code, "invalid_emoji");
  const unreacted = await request(base, reactionPath, agent, {
    method: "DELETE",
    body: { emoji: "👍" },
  });
  assert.equal(unreacted.status, 200);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM reaction").get().count, 0);

  const search = await request(
    base,
    "/internal/agent-api/search?q=searchable%20needle&channel=%23general&sender=coder&limit=1",
    agent,
  );
  assert.equal(search.status, 200);
  assert.equal(search.body.results.length, 1);
  assert.equal(search.body.hasMore, true);
  const result = search.body.results[0];
  assert.equal(result.senderId, agent.id);
  assert.equal(result.senderType, "agent");
  assert.equal(result.senderName, "coder");
  assert.equal(result.channelName, "ALL");
  assert.equal(result.channelType, "channel");
  assert.equal(result.parentChannelName, "ALL");
  assert.equal(result.parentChannelType, "channel");
  assert.equal(result.channelArchivedAt, null);
  assert.equal(result.parentChannelArchivedAt, null);
  assert.match(result.snippet, /T0 searchable needle/);
  assert.ok(Number.isInteger(result.seq));
  assert.ok(!Number.isNaN(Date.parse(result.createdAt)));

  const next = await request(
    base,
    "/internal/agent-api/search?q=searchable%20needle&limit=1&offset=1",
    agent,
  );
  assert.equal(next.body.results.length, 1);
  assert.equal(next.body.hasMore, false);
  const empty = await request(base, "/internal/agent-api/search?q=no-such-message", agent);
  assert.deepEqual(empty.body, { results: [], hasMore: false });

  const missing = await request(
    base,
    "/internal/agent-api/messages/00000000-0000-0000-0000-000000000000/resolve",
    agent,
  );
  assert.equal(missing.status, 404);
});

test("agent T0 inbox and wake hints peek without draining, with valid daemon-local schemas", async (t) => {
  const { app, base, agent } = await setup(t);
  const delivered = await request(base, "/_ctl/deliver", agent, {
    method: "POST",
    body: { content: "@coder T0 pending inbox" },
  });
  assert.equal(delivered.status, 200);
  assert.equal(delivered.body.fanout.length, 1);

  const inbox = await request(base, "/internal/agent-api/inbox", agent);
  assert.equal(inbox.status, 200);
  assert.equal(inbox.body.pending_targets, 1);
  assert.equal(inbox.body.pending_messages, 1);
  assert.equal(inbox.body.pending_app_items, 0);
  assert.deepEqual(inbox.body.acknowledged_app_sources, []);
  assert.equal(inbox.body.rows.length, 1);
  assert.deepEqual(inbox.body.items, [{ source: "message_target", row: inbox.body.rows[0] }]);
  const row = inbox.body.rows[0];
  assert.match(row.target, /^#ALL:[0-9a-f]{8}$/);
  assert.equal(row.channelType, "thread");
  assert.equal(row.pendingCount, 1);
  assert.equal(row.firstPendingMsgId, delivered.body.messageId);
  assert.equal(row.latestMsgId, delivered.body.messageId);
  assert.equal(row.latestSenderName, "chencheng");
  assert.equal(row.latestSenderType, "human");
  assert.deepEqual(new Set(row.flags), new Set(["mention", "thread"]));
  const inboxAgain = await request(base, "/internal/agent-api/inbox", agent);
  assert.deepEqual(inboxAgain.body, inbox.body);
  assert.equal(app.db.prepare("SELECT inbox_state FROM delivery").get().inbox_state, "pending");

  const hints = await request(base, "/internal/agent-api/wake-hints?since=0&limit=10", agent);
  assert.equal(hints.status, 200);
  assert.equal(hints.body.hints.length, 1);
  assert.deepEqual(hints.body.wake_hints, hints.body.hints);
  assert.equal(hints.body.hints[0].messageId, delivered.body.messageId);
  assert.equal(hints.body.hints[0].seq, 1);
  assert.equal(hints.body.hints[0].target, row.target);
  assert.equal(hints.body.hints[0].targetType, "thread");
  assert.equal(hints.body.hints[0].wake_reason, "message");
  assert.equal(hints.body.has_more, false);
  const hintsAgain = await request(base, "/internal/agent-api/wake-hints?since=0&limit=10", agent);
  assert.deepEqual(hintsAgain.body, hints.body);
  const latest = await request(base, "/internal/agent-api/wake-hints?since=latest", agent);
  assert.deepEqual(latest.body.hints, []);
  assert.equal(latest.body.last_hint_seq, 1);
  assert.equal(latest.body.last_seen_hint_seq, 1);

  const ack = await request(base, "/internal/agent-api/inbox/ack", agent, {
    method: "POST",
    body: { itemId: "app-item-1" },
  });
  assert.deepEqual(ack.body, { ok: true, itemId: "app-item-1", remaining_app_items: 0 });

  const runtime = await request(base, "/internal/agent-api/runtime-version", agent);
  assert.equal(runtime.status, 200);
  assert.ok(runtime.body.daemonVersion.length > 0);
  assert.equal(runtime.body.computerVersion, null);
  assert.equal(runtime.body.observation, "live_daemon_process");

  const activity = await request(base, "/internal/agent-api/activity", agent, {
    method: "POST",
    body: {
      schema: "raft-agent-activity-ingest.v1",
      events: [{ schema: "thinking" }, { detail: "working" }],
      dropped: 3,
    },
  });
  assert.deepEqual(activity.body, {
    ok: true,
    acceptedCount: 2,
    rejectedCount: 0,
    droppedCount: 3,
  });
  const emptyActivity = await request(base, "/internal/agent-api/activity", agent, {
    method: "POST",
    body: { schema: "raft-agent-activity-ingest.v1", events: [] },
  });
  assert.deepEqual(emptyActivity.body, {
    ok: true,
    acceptedCount: 0,
    rejectedCount: 0,
    droppedCount: 0,
  });

  const events = await request(base, "/internal/agent-api/events", agent);
  assert.equal(events.body.events.length, 1);
  assert.equal(events.body.events[0].id, delivered.body.messageId);
  const drainedInbox = await request(base, "/internal/agent-api/inbox", agent);
  assert.deepEqual(drainedInbox.body.rows, []);
  assert.equal(drainedInbox.body.pending_messages, 0);
  assert.equal(app.db.prepare("SELECT inbox_state FROM delivery").get().inbox_state, "drained");

  const unknown = await request(base, "/internal/agent-api/not-a-t0-route", agent);
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, "not_found");
});

test("agent DM delivery names the human peer and accepts a reply without self-DM errors", async (t) => {
  const { app, base, agent } = await setup(t);
  const dmResponse = await fetch(`${base}/api/agents/${agent.id}/dm`, {
    method: "POST",
    headers: { Authorization: `Bearer ${authToken}` },
  });
  const dm = await dmResponse.json();
  assert.equal(dmResponse.status, 200);

  const humanResponse = await fetch(`${base}/api/channels/${dm.channel.id}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "agent-dm-regression", Authorization: `Bearer ${authToken}` },
    body: JSON.stringify({ content: "DM regression question" }),
  });
  assert.equal(humanResponse.status, 201);

  const inbox = await request(base, "/internal/agent-api/inbox", agent);
  assert.equal(inbox.body.rows[0].target, "dm:@chencheng");
  const events = await request(base, "/internal/agent-api/events", agent);
  assert.equal(events.body.events.length, 1);
  assert.equal(events.body.events[0].channel_type, "dm");
  assert.equal(events.body.events[0].channel_name, "chencheng");

  const history = await request(base, "/internal/agent-api/history?channel=dm%3A%40chencheng", agent);
  assert.equal(history.status, 200);
  assert.equal(history.body.messages[0].channel_name, "chencheng");
  const reply = await request(base, "/internal/agent-api/send", agent, {
    method: "POST",
    body: { target: "dm:@chencheng", content: "DM regression reply" },
  });
  assert.equal(reply.status, 200);

  const selfDm = await request(base, "/internal/agent-api/send", agent, {
    method: "POST",
    body: { target: "dm:@coder", content: "must not create a self DM" },
  });
  assert.equal(selfDm.status, 404);
  assert.equal(selfDm.body.code, "channel_not_found");
  const messages = await fetch(`${base}/api/channels/${dm.channel.id}/messages`, {
    headers: { Authorization: `Bearer ${authToken}` },
  }).then((response) => response.json());
  assert.equal(messages.messages.at(-1).content, "DM regression reply");
  assert.equal(messages.messages.at(-1).senderName, agent.name);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM channel WHERE kind='dm'").get().count, 1);
});
