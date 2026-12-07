import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { addChannelMember, ensureGeneral } from "../src/channels.js";
import { attachComputer } from "../src/computers.js";
import { config } from "../src/config.js";
import { createApp } from "../src/index.js";
import { getMemberByName, mintAgentToken, upsertMember } from "../src/members.js";
import { connectDaemonSocket } from "./daemonClient.js";
import { adminToken } from "./authHelper.js";

let authToken = null;

async function listen(app) {
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  authToken = adminToken(app);
  return `http://127.0.0.1:${app.server.address().port}`;
}

async function request(base, route, { method = "GET", body, agent, computerKey } = {}) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: {
      ...body !== undefined ? { "Content-Type": "application/json" } : {},
      ...agent ? { "X-Agent-Id": agent.id } : {},
      ...computerKey ? { Authorization: `Bearer ${computerKey}` } : {},
      ...!computerKey && authToken ? { Authorization: `Bearer ${authToken}` } : {},
    },
    ...body !== undefined ? { body: JSON.stringify(body) } : {},
  });
  return { status: response.status, body: await response.json() };
}

async function eventually(check, timeout = 2_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await delay(20);
  }
  throw new Error("condition was not met before timeout");
}

async function connectDaemon(app, runningAgents, apiKey = config.computerApiKey, metadata = {}) {
  const ws = await connectDaemonSocket(app, apiKey);
  const { frames } = ws;
  await eventually(() => frames.find((frame) => frame.type === "machine:context"));
  ws.send({ type: "ready", runningAgents, runtimes: ["codex"], ...metadata });
  await eventually(() => app.hub.snapshot().computers.some((computer) => computer.ready
    && computer.id === frames.find((frame) => frame.type === "machine:context").machineId));
  return { ws, frames };
}

async function closeDaemon(client) {
  await client.ws.close();
}

test("offline delivery is rebuilt from SQLite, replayed with its ID, and not repeated after ACK", async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "raft-s2-reconnect-"));
  const dbPath = path.join(directory, "server.sqlite");
  let app = createApp({ dbPath });
  t.after(async () => {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  });

  let base = await listen(app);
  const agent = getMemberByName(app.db, "coder");
  const posted = await request(base, "/_ctl/deliver", {
    method: "POST",
    body: { content: "@coder survive a server restart" },
  });
  assert.equal(posted.body.fanout[0].sent, false);
  const deliveryId = posted.body.fanout[0].deliveryId;
  assert.equal(app.db.prepare("SELECT attempts FROM delivery WHERE id=?").get(deliveryId).attempts, 0);
  await app.close();

  app = createApp({ dbPath });
  base = await listen(app);
  const first = await connectDaemon(app, [agent.id]);
  const replayed = await eventually(() => first.frames.find((frame) => frame.type === "agent:deliver"));
  assert.equal(replayed.deliveryId, deliveryId);
  assert.equal(replayed.message.content, "@coder survive a server restart");
  assert.equal(replayed.message.mentioned, true);
  assert.equal(app.db.prepare("SELECT attempts FROM delivery WHERE id=?").get(deliveryId).attempts, 1);

  const events = await request(base, "/internal/agent-api/events", { agent });
  assert.equal(events.body.events.length, 1);
  assert.equal(events.body.events[0].content, "@coder survive a server restart");
  const drained = await request(base, "/internal/agent-api/events", { agent });
  assert.equal(drained.body.events.length, 0);

  first.ws.send(JSON.stringify({
    type: "agent:deliver:ack",
    agentId: agent.id,
    seq: replayed.seq,
    deliveryId,
  }));
  await eventually(() => app.db.prepare(
    "SELECT 1 AS ok FROM delivery WHERE id=? AND state='acked'",
  ).get(deliveryId));
  await closeDaemon(first);

  const second = await connectDaemon(app, [agent.id]);
  await delay(100);
  assert.equal(second.frames.filter((frame) => frame.type === "agent:deliver").length, 0);
  assert.equal(app.db.prepare("SELECT attempts FROM delivery WHERE id=?").get(deliveryId).attempts, 1);
  await closeDaemon(second);
});

test("server-initiated start replays inbox stranded while the daemon was offline", async (t) => {
  const app = createApp({ dbPath: ":memory:" });
  const base = await listen(app);
  t.after(() => app.close());
  const coder = getMemberByName(app.db, "coder");
  // daemon 离线窗口：消息只能落库 pending（sent=false）。
  const posted = await request(base, "/_ctl/deliver", {
    method: "POST",
    body: { content: "@coder stranded while offline" },
  });
  assert.equal(posted.body.fanout[0].sent, false);
  const deliveryId = posted.body.fanout[0].deliveryId;

  // daemon 重连但 agent 没在跑（进程随 daemon 一起没了）：ready 补发只覆盖
  // runningAgents，不会覆盖它；随后服务端发起 start。
  const daemon = await connectDaemon(app, []);
  await delay(50);
  assert.equal(daemon.frames.filter((frame) => frame.type === "agent:deliver").length, 0);

  // agent:start 送达即 bind+置 started，首帧 justStarted 补偿恒不成立，
  // 必须由 start 路径自行补发，否则投递永远卡 pending。
  const started = app.hub.startAgents([coder], {}, { strict: true });
  assert.equal(started.sent, 1);
  const replayed = await eventually(() => daemon.frames.find((frame) => frame.type === "agent:deliver"));
  assert.equal(replayed.deliveryId, deliveryId);
  assert.equal(replayed.message.content, "@coder stranded while offline");
  assert.equal(app.db.prepare("SELECT attempts FROM delivery WHERE id=?").get(deliveryId).attempts, 1);

  // agent 随后上报 active：sentDeliveries 去重，不应重复补发。
  daemon.ws.send({ type: "agent:status", agentId: coder.id, status: "active" });
  await delay(80);
  assert.equal(daemon.frames.filter((frame) => frame.type === "agent:deliver").length, 1);
  await closeDaemon(daemon);
});

test("structured display-name mentions survive agent rename and server restart", async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "raft-s2-mentions-"));
  const dbPath = path.join(directory, "server.sqlite");
  let app = createApp({ dbPath });
  t.after(async () => {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  });

  let base = await listen(app);
  const general = ensureGeneral(app.db);
  const agent = getMemberByName(app.db, "coder");
  app.db.prepare("UPDATE member SET display_name=? WHERE id=?").run("陈诚的 Agent", agent.id);
  const posted = await request(base, `/api/channels/${general.id}/messages`, {
    method: "POST",
    body: {
      content: "@陈诚的 Agent 请处理这个任务",
      mentionIds: [agent.id],
      idempotencyKey: "structured-mention-restart",
    },
  });
  assert.equal(posted.status, 201);
  assert.deepEqual(posted.body.fanout.map((delivery) => delivery.agentId), [agent.id]);
  assert.deepEqual(posted.body.message.mentionIds, [agent.id]);
  assert.equal(app.db.prepare("SELECT mentions_json FROM message WHERE id=?")
    .get(posted.body.message.id).mentions_json, JSON.stringify([agent.id]));
  const invalid = await request(base, `/api/channels/${general.id}/messages`, {
    method: "POST",
    body: { content: "invalid mention", mentionIds: ["not-a-channel-agent"] },
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, "invalid_mentions");
  const renamed = await request(base, `/api/agents/${agent.id}`, {
    method: "PATCH",
    body: { displayName: "改名后的 Agent" },
  });
  assert.equal(renamed.status, 200);
  await app.close();

  app = createApp({ dbPath });
  base = await listen(app);
  const daemon = await connectDaemon(app, [agent.id]);
  const replayed = await eventually(() => daemon.frames.find((frame) => frame.type === "agent:deliver"));
  assert.equal(replayed.message.content, "@陈诚的 Agent 请处理这个任务");
  assert.equal(replayed.message.mentioned, true);
  assert.deepEqual(replayed.message.mentioned_ids, [agent.id]);
  assert.deepEqual(replayed.message.mentions, [agent.name]);
  await closeDaemon(daemon);
});

test("runtime model responses are correlated to the requesting machine", async (t) => {
  const app = createApp({ dbPath: ":memory:", modelDetectionTimeoutMs: 200 });
  await listen(app);
  t.after(() => app.close());
  const remote = attachComputer(app.db, "remote-models");
  const localDaemon = await connectDaemon(app, []);
  const remoteDaemon = await connectDaemon(app, [], remote.apiKey);
  let settled = false;
  const pending = app.hub.detectRuntimeModels(config.machineId, "codex");
  pending.then(() => { settled = true; });
  const detect = await eventually(() => localDaemon.frames
    .find((frame) => frame.type === "machine:runtime_models:detect"));
  remoteDaemon.ws.send({
    type: "machine:runtime_models:result",
    requestId: detect.requestId,
    outcome: {
      kind: "live",
      value: { models: [{ id: "wrong-machine/model" }], default: "wrong-machine/model" },
    },
  });
  await delay(30);
  assert.equal(settled, false);
  localDaemon.ws.send({
    type: "machine:runtime_models:result",
    requestId: detect.requestId,
    outcome: {
      kind: "live",
      value: { models: [{ id: "right-machine/model" }], default: "right-machine/model" },
    },
  });
  const result = await pending;
  assert.equal(result.machineId, config.machineId);
  assert.equal(result.default, "right-machine/model");
  await closeDaemon(localDaemon);
  await closeDaemon(remoteDaemon);
});

test("two daemons receive only their owned agents and replay every undrained inbox item", async (t) => {
  // 断连后立即判停是本用例的前提：注入极小宽限期，跳过默认 120s 等待。
  const app = createApp({ dbPath: ":memory:", disconnectGraceMs: 30 });
  const base = await listen(app);
  t.after(() => app.close());
  const general = ensureGeneral(app.db);
  const coder = getMemberByName(app.db, "coder");
  const secondComputer = attachComputer(app.db, "planner-computer");
  const planner = upsertMember(app.db, {
    kind: "agent",
    name: "planner",
    credentialKey: mintAgentToken(1),
    computerId: secondComputer.computer.id,
  });
  addChannelMember(app.db, general.id, planner.id);

  let coderDaemon = await connectDaemon(app, [coder.id]);
  const plannerDaemon = await connectDaemon(app, [planner.id], secondComputer.apiKey);
  const started = app.hub.startAgents([coder, planner], {}, { strict: true });
  assert.equal(started.sent, 2);
  await eventually(() => coderDaemon.frames.some((frame) => frame.type === "agent:start"));
  await eventually(() => plannerDaemon.frames.some((frame) => frame.type === "agent:start"));
  assert.ok(coderDaemon.frames.filter((frame) => frame.type === "agent:start")
    .every((frame) => frame.agentId === coder.id));
  assert.ok(plannerDaemon.frames.filter((frame) => frame.type === "agent:start")
    .every((frame) => frame.agentId === planner.id));

  const plannerRoster = await request(base, "/internal/computer/runners", {
    computerKey: secondComputer.apiKey,
  });
  assert.deepEqual(plannerRoster.body.runners.map((runner) => runner.agentId), [planner.id]);
  const forbiddenStop = await request(base, `/internal/computer/runners/${coder.id}/stop`, {
    method: "POST",
    body: {},
    computerKey: secondComputer.apiKey,
  });
  assert.equal(forbiddenStop.status, 403);

  const first = await request(base, "/_ctl/deliver", {
    method: "POST",
    body: { content: "@coder @planner route one" },
  });
  assert.ok(first.body.fanout.every((delivery) => delivery.sent));
  const coderFirst = await eventually(() => coderDaemon.frames.find((frame) => frame.type === "agent:deliver"));
  const plannerFirst = await eventually(() => plannerDaemon.frames.find((frame) => frame.type === "agent:deliver"));
  assert.equal(coderFirst.agentId, coder.id);
  assert.equal(plannerFirst.agentId, planner.id);

  plannerDaemon.ws.send({
    type: "agent:deliver:ack",
    agentId: coder.id,
    seq: coderFirst.seq,
    deliveryId: coderFirst.deliveryId,
  });
  await delay(50);
  assert.equal(app.db.prepare("SELECT state FROM delivery WHERE id=?").get(coderFirst.deliveryId).state, "delivered");

  for (const [client, frame] of [[coderDaemon, coderFirst], [plannerDaemon, plannerFirst]]) {
    client.ws.send(JSON.stringify({
      type: "agent:deliver:ack",
      agentId: frame.agentId,
      seq: frame.seq,
      deliveryId: frame.deliveryId,
    }));
  }
  await eventually(() => app.db.prepare("SELECT COUNT(*) AS n FROM delivery WHERE state='acked'").get().n === 2);

  await closeDaemon(coderDaemon);
  await delay(50);
  assert.equal(app.hub.snapshot().daemons, 1);
  await eventually(() => app.hub.snapshot().computers.find((computer) => computer.id === config.machineId)?.status === "offline");
  assert.equal(app.hub.snapshot().agents.find((agent) => agent.id === coder.id).started, false);
  const second = await request(base, "/_ctl/deliver", {
    method: "POST",
    body: { content: "@coder @planner route two" },
  });
  const coderSecondResult = second.body.fanout.find((delivery) => delivery.agentId === coder.id);
  assert.equal(coderSecondResult.sent, false);
  assert.equal(second.body.fanout.find((delivery) => delivery.agentId === planner.id).sent, true);
  await eventually(() => plannerDaemon.frames.filter((frame) => frame.type === "agent:deliver").length === 2);

  coderDaemon = await connectDaemon(app, [coder.id]);
  await eventually(() => coderDaemon.frames.filter((frame) => frame.type === "agent:deliver").length === 2);
  const coderFrames = coderDaemon.frames.filter((frame) => frame.type === "agent:deliver");
  // An ack only proves the transport frame arrived, not that the agent ever read
  // it. Both the acked-but-undrained message and the one that landed while the
  // daemon was offline have to come back, in delivery order.
  assert.deepEqual(coderFrames.map((frame) => frame.deliveryId), [
    coderFirst.deliveryId,
    coderSecondResult.deliveryId,
  ]);
  assert.deepEqual(coderFrames.map((frame) => frame.message.content), [
    "@coder @planner route one",
    "@coder @planner route two",
  ]);
  assert.ok(plannerDaemon.frames.filter((frame) => frame.type === "agent:deliver")
    .every((frame) => frame.agentId === planner.id));
  assert.ok(coderFrames.every((frame) => frame.agentId === coder.id));

  // Once the agent actually consumes its inbox there is nothing left to replay.
  app.hub.drainEvents(coder);
  await closeDaemon(coderDaemon);
  await delay(50);
  coderDaemon = await connectDaemon(app, [coder.id]);
  await delay(80);
  assert.equal(coderDaemon.frames.filter((frame) => frame.type === "agent:deliver").length, 0);

  await closeDaemon(coderDaemon);
  await closeDaemon(plannerDaemon);
});
