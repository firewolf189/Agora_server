import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/index.js";
import { mintAgentToken, upsertMember } from "../src/members.js";
import { adminToken } from "./authHelper.js";

let authToken = null;

async function request(base, path, options = {}) {
  const response = await fetch(`${base}${path}`, {
    method: options.method || "GET",
    headers: {
      "Content-Type": "application/json",
      ...authToken ? { Authorization: `Bearer ${authToken}` } : {},
      ...options.headers,
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  return { status: response.status, body: await response.json() };
}

test("human API exposes awaiting-selection and delivers exactly once after selection", async (t) => {
  const app = createApp({
    dbPath: ":memory:", routerMode: "jev",
    jevClient: { classify: async () => ({ accepted: false, reason: "low_confidence" }) },
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  t.after(() => app.close());
  authToken = adminToken(app);
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const first = upsertMember(app.db, { kind: "agent", name: "first", credentialKey: mintAgentToken(1) });
  const second = upsertMember(app.db, { kind: "agent", name: "second", credentialKey: mintAgentToken(2) });
  const created = await request(base, "/api/channels", {
    method: "POST", body: { name: "selection", agentIds: [first.id, second.id] },
  });
  const channelId = created.body.channel.id;
  const posted = await request(base, `/api/channels/${channelId}/messages`, {
    method: "POST", headers: { "Idempotency-Key": "route-api-1" }, body: { content: "choose someone" },
  });
  assert.equal(posted.status, 201);
  assert.equal(posted.body.route.state, "awaiting_selection");
  assert.equal(posted.body.message.route.state, "awaiting_selection");
  assert.deepEqual(posted.body.message.route.candidateIds.sort(), [first.id, second.id].sort());

  const selected = await request(base, `/api/messages/${posted.body.message.id}/recipients`, {
    method: "POST", body: { agentId: second.id },
  });
  assert.equal(selected.status, 200);
  assert.equal(selected.body.fanout.length, 1);
  assert.equal(selected.body.fanout[0].agentId, second.id);
  assert.equal(selected.body.message.route.state, "delivered");
  assert.equal(selected.body.message.route.suggestion.reason, "low_confidence");
  const repeated = await request(base, `/api/messages/${posted.body.message.id}/recipients`, {
    method: "POST", body: { agentId: first.id },
  });
  assert.deepEqual(repeated.body.fanout, []);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM delivery").get().count, 1);
});
