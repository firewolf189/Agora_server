import test from "node:test";
import assert from "node:assert/strict";
import { openDatabase, now } from "../src/db.js";
import { config } from "../src/config.js";
import { createCloudAgentClient, CloudAgentApiError } from "../src/cloudAgentClient.js";
import { createCloudAgentRunner } from "../src/cloudAgentRunner.js";
import { renderConcreteMessage, computeTarget, messageShortId } from "../src/cloudMessageFormat.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(fn, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error("waitUntil timeout");
    await sleep(5);
  }
}

function setup() {
  const db = openDatabase({ path: ":memory:" });
  const member = {
    id: "agent-1", server_id: "server", kind: "agent", name: "alice",
    display_name: "Alice", description: "tester",
    computer_id: config.cloudComputerId,
  };
  db.prepare(
    `INSERT INTO member (id,server_id,kind,name,display_name,description,computer_id,created_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(member.id, member.server_id, member.kind, member.name,
    member.display_name, member.description, member.computer_id, now());
  return { db, member };
}

function mockClient(overrides = {}) {
  const calls = [];
  const record = (name, impl) => async (...args) => {
    calls.push({ name, args });
    return impl(...args);
  };
  const client = {
    calls,
    createWorkspace: record("createWorkspace", async () => ({})),
    createSession: record("createSession", async () => ({ session_id: "sess-1" })),
    getSession: record("getSession", async (id) => ({ session_id: id })),
    sendMessage: record("sendMessage", async () => ({})),
    events: record("events", async () => ({ events: [], has_more: false, is_processing: false })),
    stop: record("stop", async () => ({})),
    uploadFile: record("uploadFile", async () => ({})),
  };
  for (const [key, impl] of Object.entries(overrides)) {
    client[key] = record(key, impl);
  }
  return client;
}

function makeRunner(db, client, opts = {}) {
  const frames = [];
  const replays = [];
  const runner = createCloudAgentRunner({
    db,
    publicUrl: "http://server.test",
    client,
    cloudConfig: { workspace: "/ws", provider: "claude", model: "", pollMs: 5 },
    buildSystemPrompt: () => "PROMPT",
    receiveFrame: (frame) => frames.push(frame),
    replay: (agentId) => replays.push(agentId),
    pollMs: 5,
    startTimeoutMs: 300,
    sleep: async () => {},
    ...opts,
  });
  return { runner, frames, replays };
}

function envelope(overrides = {}) {
  return {
    message_id: "m-123456789",
    timestamp: "2026-11-13T10:00:00.000Z",
    sender_type: "human",
    sender_name: "chen",
    sender_description: "Chen Cheng",
    channel_type: "channel",
    channel_name: "general",
    content: "hello cloud",
    attachments: [],
    ...overrides,
  };
}

test("concrete message keeps the daemon header contract", () => {
  const text = renderConcreteMessage(envelope());
  assert.match(text, /^New message received:\n\n/);
  assert.match(text, /\[target=#general msg=m-123456 time=\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} type=human\] @chen — Chen Cheng: hello cloud/);
  assert.match(text, /Respond as appropriate\. If the message is from a human/);
});

test("concrete message targets threads and dms, mentions agora attachments", () => {
  assert.equal(computeTarget("thread", "thread-abcd1234", "general", "channel"), "#general:abcd1234");
  assert.equal(computeTarget("thread", "abcd1234", "chen", "dm"), "dm:@chen:abcd1234");
  assert.equal(computeTarget("dm", "chen"), "dm:@chen");
  assert.equal(messageShortId("thread-abcd1234"), "abcd1234");
  const text = renderConcreteMessage(envelope({
    attachments: [{ id: "att-1", filename: "a.png" }],
    sender_description: null,
  }));
  assert.match(text, /@chen: hello cloud \[1 attachment: a\.png \(id:att-1\) — use `agora attachment view/);
});

test("client posts the probe-verified session contract with bearer auth", async () => {
  const seen = [];
  const client = createCloudAgentClient({
    baseUrl: "http://cloud.test/open-api",
    token: "tok",
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), init });
      return { ok: true, status: 200, text: async () => JSON.stringify({ session_id: "s-1" }) };
    },
  });
  const created = await client.createSession({ projectPath: "/ws/a", prompt: "P", provider: "claude", model: "" });
  assert.equal(created.session_id, "s-1");
  assert.equal(seen[0].url, "http://cloud.test/open-api/sessions");
  assert.equal(seen[0].init.headers.Authorization, "Bearer tok");
  assert.deepEqual(JSON.parse(seen[0].init.body), { project_path: "/ws/a", prompt: "P", provider: "claude" });
  await client.events("s-1", 7);
  assert.equal(seen[1].url, "http://cloud.test/open-api/sessions/s-1/events?after=7");
  await client.createWorkspace("workspace/agora-x");
  assert.equal(seen[2].url, "http://cloud.test/open-api/workspaces");
  assert.deepEqual(JSON.parse(seen[2].init.body), { name: "workspace/agora-x" });
});

test("client maps 404 and disabled configuration to typed errors", async () => {
  const client = createCloudAgentClient({
    baseUrl: "http://cloud.test",
    token: "tok",
    fetchImpl: async () => ({ ok: false, status: 404, text: async () => '{"error":"gone"}' }),
  });
  await assert.rejects(client.getSession("x"), (error) => {
    assert.ok(error instanceof CloudAgentApiError);
    assert.equal(error.status, 404);
    assert.equal(error.code, "cloud_agent_not_found");
    return true;
  });
  const disabled = createCloudAgentClient({ baseUrl: "", token: "" });
  await assert.rejects(disabled.listWorkspaces(), (error) => error.code === "cloud_agent_disabled");
});

function startFrame(launchId = "L1") {
  return { type: "agent:start", agentId: "agent-1", launchId, config: {} };
}

async function startRunner(db, member, client, opts = {}) {
  const ctx = makeRunner(db, client, opts);
  assert.equal(ctx.runner.send("agent-1", startFrame(), member), 1);
  await waitUntil(() => ctx.runner.isStarted("agent-1"));
  return ctx;
}

test("runner start creates a session, waits for the first turn, then goes active", async () => {
  const { db, member } = setup();
  let eventCalls = 0;
  const client = mockClient({
    events: async () => {
      eventCalls += 1;
      if (eventCalls === 1) return { events: [], has_more: false, is_processing: true };
      return {
        events: [{ cursor: 3, type: "text", role: "assistant", content: "ready", timestamp: "2026-11-13T10:00:00Z" }],
        has_more: false, is_processing: false,
      };
    },
  });
  const { runner, frames, replays } = await startRunner(db, member, client);
  const created = client.calls.find((c) => c.name === "createSession");
  assert.deepEqual(created.args[0], { projectPath: "/ws/agora-alice", prompt: "PROMPT", provider: "claude", model: "" });
  assert.ok(frames.some((f) => f.type === "agent:session" && f.sessionId === "sess-1"));
  const active = frames.find((f) => f.type === "agent:status" && f.status === "active");
  assert.equal(active.launchId, "L1");
  assert.ok(frames.some((f) => f.type === "agent:activity" && f.detailKind === "model_response_started"));
  assert.deepEqual(replays, ["agent-1"]);
  const row = db.prepare("SELECT * FROM cloud_agent_state WHERE agent_id='agent-1'").get();
  assert.equal(row.session_id, "sess-1");
  assert.equal(row.workspace_path, "/ws/agora-alice");
  assert.equal(db.prepare("SELECT workspace_path FROM member WHERE id='agent-1'").get().workspace_path, "/ws/agora-alice");
  runner.close();
  db.close();
});

test("runner restores a live session and never relocates the workspace on rename", async () => {
  const { db, member } = setup();
  db.prepare(
    `INSERT INTO cloud_agent_state (agent_id,session_id,workspace_path,provider,model,cursor,created_at,updated_at)
     VALUES ('agent-1','old-sess','/ws/agora-oldname','claude','',9,?,?)`,
  ).run(now(), now());
  const client = mockClient();
  const { runner, frames } = await startRunner(db, member, client);
  assert.ok(client.calls.some((c) => c.name === "getSession" && c.args[0] === "old-sess"));
  assert.ok(!client.calls.some((c) => c.name === "createSession"));
  assert.equal(runner.stateView("agent-1").sessionId, "old-sess");
  assert.equal(runner.stateView("agent-1").workspacePath, "/ws/agora-oldname");
  assert.ok(frames.some((f) => f.type === "agent:session" && f.sessionId === "old-sess"));
  runner.close();
  db.close();
});

test("runner recreates the session when the stored one is gone", async () => {
  const { db, member } = setup();
  db.prepare(
    `INSERT INTO cloud_agent_state (agent_id,session_id,workspace_path,provider,model,cursor,created_at,updated_at)
     VALUES ('agent-1','dead-sess','/ws/agora-alice','claude','',9,?,?)`,
  ).run(now(), now());
  const client = mockClient({
    getSession: async () => { throw new CloudAgentApiError("gone", { status: 404, code: "cloud_agent_not_found" }); },
    events: async () => ({
      events: [{ cursor: 1, type: "text", content: "ok" }], has_more: false, is_processing: false,
    }),
  });
  const { runner } = await startRunner(db, member, client);
  assert.ok(client.calls.some((c) => c.name === "createSession"));
  assert.equal(runner.stateView("agent-1").sessionId, "sess-1");
  assert.equal(runner.stateView("agent-1").cursor >= 1, true);
  runner.close();
  db.close();
});

test("runner delivers concrete text and acks; unstarted agents reject delivery", async () => {
  const { db, member } = setup();
  const client = mockClient({
    events: async () => ({ events: [{ cursor: 1, type: "text", content: "ok" }], has_more: false, is_processing: false }),
  });
  const { runner, frames } = makeRunner(db, client);
  const frame = { type: "agent:deliver", agentId: "agent-1", deliveryId: "d-1", seq: 1, message: envelope() };
  assert.equal(runner.send("agent-1", frame, member), 0);
  const first = await startRunner(db, member, client, {});
  first.runner.close();
  runner.close();
  const ctx = makeRunner(db, client);
  ctx.runner.send("agent-1", startFrame(), member);
  await waitUntil(() => ctx.runner.isStarted("agent-1"));
  assert.equal(ctx.runner.send("agent-1", frame, member), 1);
  await waitUntil(() => ctx.frames.some((f) => f.type === "agent:deliver:ack"));
  const sent = client.calls.filter((c) => c.name === "sendMessage").at(-1);
  assert.equal(sent.args[0], "sess-1");
  assert.match(sent.args[1], /New message received:/);
  assert.match(sent.args[1], /\[target=#general msg=m-123456 /);
  const ack = ctx.frames.find((f) => f.type === "agent:deliver:ack");
  assert.equal(ack.deliveryId, "d-1");
  ctx.runner.close();
  db.close();
});

test("runner marks delivery failed after retries and surfaces a fault activity", async () => {
  const { db, member } = setup();
  db.prepare(
    `INSERT INTO delivery (id,message_id,agent_id,seq,state,inbox_state,attempts,created_at,updated_at)
     VALUES ('d-2','m-1','agent-1',1,'delivered','pending',1,?,?)`,
  ).run(now(), now());
  const client = mockClient({
    events: async () => ({ events: [{ cursor: 1, type: "text", content: "ok" }], has_more: false, is_processing: false }),
    sendMessage: async () => { throw new CloudAgentApiError("boom", { status: 500 }); },
  });
  const { runner, frames } = await startRunner(db, member, client);
  runner.send("agent-1", { type: "agent:deliver", agentId: "agent-1", deliveryId: "d-2", seq: 1, message: envelope() }, member);
  await waitUntil(() => db.prepare("SELECT state FROM delivery WHERE id='d-2'").get().state === "failed");
  assert.equal(client.calls.filter((c) => c.name === "sendMessage").length, 3);
  assert.ok(frames.some((f) => f.detailKind === "computer_operation_failed" && /Devix delivery failed/.test(f.detail)));
  runner.close();
  db.close();
});

test("runner stop keeps the session id for the next restore", async () => {
  const { db, member } = setup();
  const client = mockClient({
    events: async () => ({ events: [{ cursor: 1, type: "text", content: "ok" }], has_more: false, is_processing: false }),
  });
  const { runner, frames } = await startRunner(db, member, client);
  assert.equal(runner.send("agent-1", { type: "agent:stop", agentId: "agent-1" }, member), 1);
  await waitUntil(() => !runner.isStarted("agent-1"));
  assert.ok(client.calls.some((c) => c.name === "stop" && c.args[0] === "sess-1"));
  assert.equal(db.prepare("SELECT session_id FROM cloud_agent_state WHERE agent_id='agent-1'").get().session_id, "sess-1");
  assert.equal(frames.at(-1).type, "agent:status");
  assert.equal(frames.at(-1).status, "inactive");
  runner.close();
  db.close();
});

test("runner start failure emits inactive plus a fault activity", async () => {
  const { db, member } = setup();
  const client = mockClient({
    createSession: async () => { throw new CloudAgentApiError("no capacity", { status: 500 }); },
  });
  const { runner, frames } = makeRunner(db, client);
  runner.send("agent-1", startFrame(), member);
  await waitUntil(() => frames.some((f) => f.detailKind === "computer_operation_failed"));
  assert.ok(!runner.isStarted("agent-1"));
  const inactive = frames.find((f) => f.type === "agent:status" && f.status === "inactive");
  assert.equal(inactive.launchId, "L1");
  assert.match(frames.find((f) => f.detailKind === "computer_operation_failed").detail, /Devix start failed/);
  runner.close();
  db.close();
});

test("polling degrades to inactive when the cloud session disappears", async () => {
  const { db, member } = setup();
  let lost = false;
  const client = mockClient({
    events: async () => {
      if (lost) throw new CloudAgentApiError("gone", { status: 404, code: "cloud_agent_not_found" });
      return { events: [{ cursor: 1, type: "text", content: "ok" }], has_more: false, is_processing: false };
    },
  });
  const { runner, frames } = await startRunner(db, member, client);
  lost = true;
  await waitUntil(() => !runner.isStarted("agent-1"));
  assert.equal(db.prepare("SELECT session_id FROM cloud_agent_state WHERE agent_id='agent-1'").get().session_id, null);
  assert.ok(frames.some((f) => f.detailKind === "runtime_interrupted"));
  runner.close();
  db.close();
});