import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createApp } from "../src/index.js";
import { ensureGeneral } from "../src/channels.js";
import { getMemberByName, mintAgentToken, upsertMember } from "../src/members.js";
import { adminToken, withAdminAuth, withTokenQuery } from "./authHelper.js";

let authToken = null;

async function setup(t) {
  const app = createApp({ dbPath: ":memory:" });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  authToken = adminToken(app);
  return {
    app,
    general: ensureGeneral(app.db),
    agent: getMemberByName(app.db, "coder"),
    base: `http://127.0.0.1:${app.server.address().port}`,
  };
}

async function request(base, path, {
  method = "GET",
  body,
  headers = {},
  agent = null,
} = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...body !== undefined ? { "Content-Type": "application/json" } : {},
      ...agent ? { "X-Agent-Id": agent.id } : {},
      ...withAdminAuth(authToken, headers),
    },
    ...body !== undefined ? { body: JSON.stringify(body) } : {},
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

function openSse(base, path, headers = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.get(`${base}${withTokenQuery(path, authToken)}`, { headers }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`SSE returned HTTP ${res.statusCode}`));
        return;
      }
      const queued = [];
      const waiters = [];
      let buffer = "";
      const client = {
        next(predicate = () => true, timeout = 2_000) {
          const index = queued.findIndex(predicate);
          if (index >= 0) return Promise.resolve(queued.splice(index, 1)[0]);
          return new Promise((resolveNext, rejectNext) => {
            const waiter = { predicate, resolve: resolveNext, timer: null };
            waiter.timer = setTimeout(() => {
              const waiterIndex = waiters.indexOf(waiter);
              if (waiterIndex >= 0) waiters.splice(waiterIndex, 1);
              rejectNext(new Error("timed out waiting for SSE event"));
            }, timeout);
            waiters.push(waiter);
          });
        },
        close() {
          for (const waiter of waiters.splice(0)) clearTimeout(waiter.timer);
          req.destroy();
        },
      };
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buffer += chunk;
        for (;;) {
          const boundary = buffer.indexOf("\n\n");
          if (boundary < 0) break;
          const raw = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (!raw || raw.startsWith(":")) continue;
          const event = { event: "message", id: null, data: null };
          const data = [];
          for (const line of raw.split("\n")) {
            if (line.startsWith("event:")) event.event = line.slice(6).trim();
            else if (line.startsWith("id:")) event.id = line.slice(3).trim();
            else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
          }
          event.data = data.length ? JSON.parse(data.join("\n")) : null;
          const waiterIndex = waiters.findIndex((waiter) => waiter.predicate(event));
          if (waiterIndex >= 0) {
            const [waiter] = waiters.splice(waiterIndex, 1);
            clearTimeout(waiter.timer);
            waiter.resolve(event);
          } else {
            queued.push(event);
          }
        }
      });
      settled = true;
      resolve(client);
    });
    req.on("error", (error) => {
      if (!settled) reject(error);
    });
  });
}

function postHuman(base, channelId, content, key) {
  return request(base, `/api/channels/${channelId}/messages`, {
    method: "POST",
    headers: { "Idempotency-Key": key },
    body: { content },
  });
}

test("human REST lists channels and agents, preserves idempotency, and serves thread history", async (t) => {
  const { app, base, general, agent } = await setup(t);
  const channels = await request(base, "/api/channels");
  assert.equal(channels.status, 200);
  assert.equal(channels.body.channels.length, 1);
  assert.equal(channels.body.channels[0].id, general.id);
  assert.equal(channels.body.channels[0].target, "#ALL");

  const agents = await request(base, "/api/agents");
  assert.equal(agents.status, 200);
  assert.equal(agents.body.agents.length, 1);
  assert.equal(agents.body.agents[0].id, agent.id);
  assert.equal(agents.body.agents[0].runtime, "codex");
  assert.equal(agents.body.agents[0].started, false);
  assert.equal(agents.body.agents[0].credential_key, undefined);

  const posted = await postHuman(base, general.id, "hello from human REST", "human-rest-1");
  assert.equal(posted.status, 201);
  assert.equal(posted.body.duplicate, false);
  assert.equal(posted.body.message.seq, 1);
  assert.equal(posted.body.message.channelId, general.id);
  assert.equal(posted.body.message.senderId, getMemberByName(app.db, "chencheng").id);
  assert.equal(posted.body.summary, null);

  const retry = await postHuman(base, general.id, "hello from human REST", "human-rest-1");
  assert.equal(retry.status, 200);
  assert.equal(retry.body.duplicate, true);
  assert.equal(retry.body.message.id, posted.body.message.id);
  assert.deepEqual(retry.body.fanout, []);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM message").get().count, 1);

  const threaded = await postHuman(base, general.id, "@coder inspect this", "human-rest-2");
  assert.equal(threaded.status, 201);
  assert.equal(threaded.body.thread.kind, "thread");
  assert.equal(threaded.body.thread.seq, 1);
  assert.equal(threaded.body.thread.messageCount, 1);
  assert.equal(threaded.body.message.channelId, threaded.body.thread.id);
  assert.equal(threaded.body.summary.channelId, general.id);
  assert.equal(threaded.body.summary.threadId, threaded.body.thread.id);
  assert.equal(threaded.body.fanout.length, 1);
  assert.equal(threaded.body.message.fanout.length, 1);
  assert.equal(threaded.body.message.fanout[0].state, "pending");
  assert.equal(threaded.body.summary.fanout[0].deliveryId, threaded.body.fanout[0].deliveryId);

  const parentHistory = await request(base, `/api/channels/${general.id}/messages`);
  assert.equal(parentHistory.status, 200);
  assert.deepEqual(parentHistory.body.messages.map((message) => message.content), [
    "hello from human REST",
    "@coder inspect this",
  ]);
  assert.equal(parentHistory.body.messages[1].replyCount, 0);
  assert.equal(parentHistory.body.messages[0].senderId, getMemberByName(app.db, "chencheng").id);
  assert.equal(parentHistory.body.messages[1].fanout[0].state, "pending");
  assert.equal(parentHistory.body.messages[1].fanout[0].agentName, "coder");

  const target = threaded.body.thread.target;
  const reply = await request(base, "/internal/agent-api/send", {
    method: "POST",
    agent,
    body: { target, content: "agent REST thread reply" },
  });
  assert.equal(reply.status, 200);
  const threadHistory = await request(base, `/api/channels/${threaded.body.thread.id}/messages`);
  assert.equal(threadHistory.body.rootMessage, null);
  assert.deepEqual(threadHistory.body.messages.map((message) => message.content), [
    "@coder inspect this",
    "agent REST thread reply",
  ]);
  assert.equal(threadHistory.body.messages[0].fanout[0].deliveryId, threaded.body.fanout[0].deliveryId);
  const updatedParent = await request(base, `/api/channels/${general.id}/messages`);
  assert.equal(updatedParent.body.messages[1].replyCount, 1);

  const channelList = await request(base, "/api/channels");
  assert.equal(channelList.body.channels.length, 2);
  assert.ok(channelList.body.channels.some((channel) => channel.id === threaded.body.thread.id));
  const generalEntry = channelList.body.channels.find((channel) => channel.id === general.id);
  assert.equal(generalEntry.lastMessage.preview, "@coder inspect this");
  assert.ok(generalEntry.lastMessage.senderName);
  assert.ok(generalEntry.lastMessage.at);
});

test("human and agent group sends use display names while DM content stays unchanged", async (t) => {
  const { app, base, general, agent } = await setup(t);
  const planner = upsertMember(app.db, {
    kind: "agent",
    name: "planner",
    credentialKey: mintAgentToken(11),
  });
  ensureGeneral(app.db);
  app.db.prepare("UPDATE member SET display_name=? WHERE id=?").run("开发 工程师", agent.id);
  app.db.prepare("UPDATE member SET display_name=? WHERE id=?").run("产品经理", planner.id);

  const human = await postHuman(base, general.id, "@coder 请实现", "display-name-human");
  assert.equal(human.status, 201);
  assert.equal(human.body.message.content, "@开发 工程师 请实现");
  assert.equal(human.body.summary.content, "@开发 工程师 请实现");
  assert.deepEqual(human.body.message.mentionIds, [agent.id]);

  const sent = await request(base, "/internal/agent-api/send", {
    method: "POST",
    agent,
    body: { target: "#ALL", content: "@planner 请确认需求" },
  });
  assert.equal(sent.status, 200);
  const saved = app.db.prepare("SELECT content,mentions_json FROM message WHERE id=?").get(sent.body.messageId);
  assert.equal(saved.content, "@产品经理 请确认需求");
  assert.equal(saved.mentions_json, JSON.stringify([planner.id]));

  const dm = await request(base, `/api/agents/${agent.id}/dm`, { method: "POST" });
  const privateMessage = await postHuman(base, dm.body.channel.id, "@coder 原样保留", "display-name-dm");
  assert.equal(privateMessage.status, 201);
  assert.equal(privateMessage.body.message.content, "@coder 原样保留");
});

test("agent sends can preserve an explicit task-thread reply context on a parent summary", async (t) => {
  const { app, base, general, agent } = await setup(t);
  const threaded = await postHuman(base, general.id, "@coder inspect this", "reply-context-1");
  const confirmation = await postHuman(
    base,
    threaded.body.thread.id,
    "确认按这个方案继续",
    "reply-context-2",
  );

  const sent = await request(base, "/internal/agent-api/send", {
    method: "POST",
    agent,
    body: {
      target: "#ALL",
      content: "交接实现与验证",
      replyToMessageId: confirmation.body.message.id,
    },
  });

  assert.equal(sent.status, 200);
  const saved = app.db.prepare("SELECT thread_id,root_message_id FROM message WHERE id=?").get(sent.body.messageId);
  assert.equal(saved.thread_id, threaded.body.thread.id);
  assert.equal(saved.root_message_id, threaded.body.thread.rootMessageId);

  const ordinary = await request(base, "/internal/agent-api/send", {
    method: "POST",
    agent,
    body: { target: "#ALL", content: "独立父频道消息" },
  });
  assert.equal(ordinary.status, 200);
  assert.equal(
    app.db.prepare("SELECT thread_id FROM message WHERE id=?").get(ordinary.body.messageId).thread_id,
    null,
  );
});

test("channel members are scoped and direct messages are reusable", async (t) => {
  const { app, base, general, agent } = await setup(t);
  const planner = upsertMember(app.db, {
    kind: "agent",
    name: "planner",
    credentialKey: mintAgentToken(1),
  });
  ensureGeneral(app.db);
  const allAgents = await request(base, "/api/agents");
  const channelAgents = await request(base, `/api/channels/${general.id}/members`);
  assert.equal(allAgents.body.agents.length, 2);
  assert.deepEqual(channelAgents.body.agents.map((member) => member.id), [agent.id, planner.id]);
  assert.equal(channelAgents.body.agents[0].credential_key, undefined);

  const first = await request(base, `/api/agents/${agent.id}/dm`, { method: "POST" });
  const second = await request(base, `/api/agents/${agent.id}/dm`, { method: "POST" });
  assert.equal(first.status, 200);
  assert.equal(second.body.channel.id, first.body.channel.id);
  assert.equal(first.body.channel.kind, "dm");
  assert.equal(first.body.channel.name, "coder");
  assert.equal(first.body.channel.target, "dm:@coder");
  assert.equal(first.body.channel.peer.id, agent.id);
  assert.equal(first.body.channel.peer.credential_key, undefined);
  const channels = await request(base, "/api/channels");
  const dm = channels.body.channels.find((channel) => channel.id === first.body.channel.id);
  assert.equal(dm.peer.id, agent.id);
  const sent = await postHuman(base, dm.id, "private hello", "human-dm-1");
  assert.equal(sent.status, 201);
  assert.deepEqual(sent.body.fanout.map((delivery) => delivery.agentId), [agent.id]);

  const missing = await request(base, "/api/agents/missing/dm", { method: "POST" });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, "agent_not_found");
});

test("channel creation and explicit membership isolate agent access and message fanout", async (t) => {
  const { app, base, general, agent } = await setup(t);
  const planner = upsertMember(app.db, {
    kind: "agent",
    name: "planner",
    credentialKey: mintAgentToken(1),
  });
  ensureGeneral(app.db);

  const created = await request(base, "/api/channels", {
    method: "POST",
    body: { name: "#Research", agentIds: [agent.id] },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.channel.name, "research");
  assert.equal(created.body.channel.kind, "public");
  assert.equal(created.body.channel.lastMessage, null);
  const research = created.body.channel;
  const initialMembers = await request(base, `/api/channels/${research.id}/members`);
  assert.deepEqual(initialMembers.body.agents.map((member) => member.name), ["coder"]);

  const chinese = await request(base, "/api/channels", {
    method: "POST",
    body: { name: "#测试2群", agentIds: [agent.id] },
  });
  assert.equal(chinese.status, 201);
  assert.equal(chinese.body.channel.name, "测试2群");
  const chineseMembers = await request(base, `/api/channels/${chinese.body.channel.id}/members`);
  assert.deepEqual(chineseMembers.body.agents.map((member) => member.name), ["coder"]);

  const empty = await request(base, "/api/channels", {
    method: "POST",
    body: { name: "empty-room" },
  });
  assert.equal(empty.status, 201);
  const emptyMembers = await request(base, `/api/channels/${empty.body.channel.id}/members`);
  assert.deepEqual(emptyMembers.body.agents, []);
  const emptyFanout = await postHuman(base, empty.body.channel.id, "@all nobody is assigned", "channel-empty-all");
  assert.deepEqual(emptyFanout.body.fanout, []);

  const duplicate = await request(base, "/api/channels", {
    method: "POST",
    body: { name: "RESEARCH" },
  });
  assert.equal(duplicate.status, 409);
  const invalid = await request(base, "/api/channels", {
    method: "POST",
    body: { name: "not a channel" },
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, "invalid_channel_name");

  const forbiddenHistory = await request(base, `/internal/agent-api/history?channel=${research.id}`, {
    agent: planner,
  });
  assert.equal(forbiddenHistory.status, 403);
  assert.equal(forbiddenHistory.body.code, "channel_membership_required");
  const forbiddenSend = await request(base, "/internal/agent-api/send", {
    method: "POST",
    agent: planner,
    body: { target: "#research", content: "must not cross channel boundaries" },
  });
  assert.equal(forbiddenSend.status, 403);

  const nonMemberMention = await postHuman(base, research.id, "@planner not assigned", "channel-non-member-mention");
  assert.deepEqual(nonMemberMention.body.fanout, []);
  const coderOnly = await postHuman(base, research.id, "@all research review", "channel-coder-only");
  assert.deepEqual(coderOnly.body.fanout.map((delivery) => delivery.agentName), ["coder"]);

  const added = await request(base, `/api/channels/${research.id}/members`, {
    method: "POST",
    body: { agentId: planner.id },
  });
  assert.equal(added.status, 200);
  assert.deepEqual(added.body.agents.map((member) => member.name), ["coder", "planner"]);
  assert.ok(app.db.prepare(
    "SELECT 1 FROM channel_member WHERE channel_id=? AND member_id=? AND left_at IS NULL",
  ).get(coderOnly.body.thread.id, planner.id));

  const allowedHistory = await request(base, `/internal/agent-api/history?channel=${research.id}`, {
    agent: planner,
  });
  assert.equal(allowedHistory.status, 200);
  const both = await postHuman(base, research.id, "@all assigned agents only", "channel-both");
  assert.deepEqual(both.body.fanout.map((delivery) => delivery.agentName), ["coder", "planner"]);

  const removed = await request(base, `/api/channels/${research.id}/members/${agent.id}`, {
    method: "DELETE",
  });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body.agents.map((member) => member.name), ["planner"]);
  assert.equal(app.db.prepare(
    "SELECT 1 FROM channel_member WHERE channel_id=? AND member_id=? AND left_at IS NULL",
  ).get(coderOnly.body.thread.id, agent.id), undefined);

  const revokedEvents = await request(base, "/internal/agent-api/events", { agent });
  assert.equal(revokedEvents.status, 200);
  assert.deepEqual(revokedEvents.body.events, []);
  const revokedStates = app.db.prepare("SELECT state FROM delivery WHERE agent_id=?").all(agent.id);
  assert.ok(revokedStates.length > 0);
  assert.ok(revokedStates.every((delivery) => delivery.state === "failed"));

  const plannerOnly = await postHuman(base, research.id, "@all after removal", "channel-planner-only");
  assert.deepEqual(plannerOnly.body.fanout.map((delivery) => delivery.agentName), ["planner"]);
  const generalOnly = await postHuman(base, general.id, "@all general stays separate", "channel-general-only");
  assert.deepEqual(generalOnly.body.fanout.map((delivery) => delivery.agentName), ["coder", "planner"]);
});

test("channel default agents are validated, editable, and cleared on removal", async (t) => {
  const { app, base, agent } = await setup(t);
  const planner = upsertMember(app.db, {
    kind: "agent",
    name: "planner",
    credentialKey: mintAgentToken(1),
  });

  const rejected = await request(base, "/api/channels", {
    method: "POST",
    body: { name: "invalid-default", agentIds: [agent.id], defaultAgentId: planner.id },
  });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.code, "invalid_channel_default_agent");

  const created = await request(base, "/api/channels", {
    method: "POST",
    body: { name: "default-agent", agentIds: [agent.id, planner.id], defaultAgentId: agent.id },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.channel.defaultAgentId, agent.id);
  assert.equal(created.body.channel.defaultAgent.name, "coder");
  const channelId = created.body.channel.id;

  const changed = await request(base, `/api/channels/${channelId}`, {
    method: "PATCH",
    body: { defaultAgentId: planner.id },
  });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.channel.defaultAgent.name, "planner");

  const removed = await request(base, `/api/channels/${channelId}/members/${planner.id}`, { method: "DELETE" });
  assert.equal(removed.status, 200);
  assert.equal(app.db.prepare("SELECT default_agent_id FROM channel WHERE id=?").get(channelId).default_agent_id, null);

  const cleared = await request(base, `/api/channels/${channelId}`, {
    method: "PATCH",
    body: { defaultAgentId: agent.id },
  });
  assert.equal(cleared.body.channel.defaultAgentId, agent.id);
  const withoutDefault = await request(base, `/api/channels/${channelId}`, {
    method: "PATCH",
    body: { agentIds: [] },
  });
  assert.equal(withoutDefault.status, 200);
  assert.equal(withoutDefault.body.channel.defaultAgentId, null);
});

test("human SSE backfills from channel sequence and streams live messages and agent state", async (t) => {
  const { app, base, general, agent } = await setup(t);
  await postHuman(base, general.id, "SSE first", "sse-1");
  await postHuman(base, general.id, "SSE second", "sse-2");

  const first = await openSse(base, `/api/events?channel=${general.id}&since=1`);
  try {
    const backfilled = await first.next((event) => event.event === "message.created");
    assert.equal(backfilled.id, "2");
    assert.equal(backfilled.data.message.content, "SSE second");
    assert.equal(backfilled.data.message.channelId, general.id);

    await postHuman(base, general.id, "SSE third", "sse-3");
    const third = await first.next((event) => event.event === "message.created");
    assert.equal(third.id, "3");
    assert.equal(third.data.message.content, "SSE third");

    app.hub.events.emit("agent.status", { agentId: agent.id, status: "active" });
    app.hub.events.emit("agent.activity", {
      type: "agent:activity",
      agentId: agent.id,
      detail: "thinking",
    });
    const status = await first.next((event) => event.event === "agent.status");
    assert.equal(status.id, null);
    assert.deepEqual(status.data, { agentId: agent.id, status: "active" });
    const activity = await first.next((event) => event.event === "agent.activity");
    assert.equal(activity.id, null);
    assert.equal(activity.data.agentId, agent.id);
    assert.equal(activity.data.detail, "thinking");
    app.hub.events.emit("machine.status", { id: "machine-1", status: "online", ready: true });
    const machine = await first.next((event) => event.event === "machine.status");
    assert.equal(machine.id, null);
    assert.deepEqual(machine.data, { id: "machine-1", status: "online", ready: true });

    const reply = await request(base, "/internal/agent-api/send", {
      method: "POST",
      agent,
      body: { target: "#general", content: "SSE agent reply" },
    });
    assert.equal(reply.status, 200);
    const fourth = await first.next((event) => event.event === "message.created");
    assert.equal(fourth.id, "4");
    assert.equal(fourth.data.message.senderType, "agent");
    assert.equal(fourth.data.message.content, "SSE agent reply");
  } finally {
    first.close();
  }

  const resumed = await openSse(base, `/api/events?channel=${general.id}`, {
    "Last-Event-ID": "2",
  });
  try {
    const third = await resumed.next((event) => event.event === "message.created");
    const fourth = await resumed.next((event) => event.event === "message.created");
    assert.equal(third.id, "3");
    assert.equal(third.data.message.content, "SSE third");
    assert.equal(fourth.id, "4");
    assert.equal(fourth.data.message.content, "SSE agent reply");

    await postHuman(base, general.id, "SSE fifth", "sse-5");
    const fifth = await resumed.next((event) => event.event === "message.created");
    assert.equal(fifth.id, "5");
    assert.equal(fifth.data.message.content, "SSE fifth");
  } finally {
    resumed.close();
  }
});
