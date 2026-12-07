import test from "node:test";
import assert from "node:assert/strict";
import { config } from "../src/config.js";
import { createApp } from "../src/index.js";
import { getMemberById } from "../src/members.js";
import { adminToken } from "./authHelper.js";

let authToken = null;

// The daemon refuses to spawn a managed runner without a credential mint, and it
// refuses to fall back to the machine key. A missing route here failed every
// start with `runner_credential_mint_failed: HTTP 404`, which in turn left a
// buffered inbox behind and poisoned the shared no-residency invariant.
async function setup(t) {
  const app = createApp({
    dbPath: ":memory:",
    publicUrl: "http://127.0.0.1:8787",
    agentOperationTimeoutMs: 500,
    activityBoardRefreshMs: 600_000,
  });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  authToken = adminToken(app);
  app.db.prepare("UPDATE computer SET runtimes_json=? WHERE id=?")
    .run(JSON.stringify(["builtin", "codex", "pi"]), config.machineId);
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}

async function request(base, path, { method = "GET", body, key = config.computerApiKey } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...key ? { Authorization: `Bearer ${key}` } : {},
      ...body !== undefined ? { "Content-Type": "application/json" } : {},
    },
    ...body !== undefined ? { body: JSON.stringify(body) } : {},
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function createAgent(base, name, computerId = config.machineId) {
  const response = await fetch(`${base}/api/agents`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
    body: JSON.stringify({ name, description: "职责", computerId, runtime: "codex", model: "m" }),
  });
  assert.equal(response.status, 201);
  return (await response.json()).agent;
}

const SCOPES = [
  "messages:read", "messages:write", "channels:read", "tasks:read", "tasks:write",
  "attachments:read", "attachments:write", "members:read", "computer:read",
];

test("a runner credential mint returns an agent key the agent surface accepts", async (t) => {
  const { app, base } = await setup(t);
  const agent = await createAgent(base, "fin_mint");
  const identity = getMemberById(app.db, agent.id).credential_key;

  const minted = await request(base, `/internal/computer/runners/${agent.id}/credentials`, {
    method: "POST",
    body: { scopes: SCOPES, name: `runner:codex:${agent.id.slice(0, 8)}` },
  });
  assert.equal(minted.status, 201);
  // The daemon validates the prefix before it will inject the credential.
  assert.ok(minted.body.apiKey.startsWith("sk_agent_"));
  assert.equal(minted.body.agentId, agent.id);
  assert.equal(minted.body.credentialId, `runner:${agent.id}`);
  assert.deepEqual(minted.body.scopes, SCOPES);
  // The runner authenticates as the agent itself, so an existing identity is
  // handed back rather than replaced by a parallel one.
  assert.equal(minted.body.apiKey, identity);
  assert.equal(minted.body.reused, true);
  assert.equal(getMemberById(app.db, agent.id).credential_key, identity);

  // The whole point of reusing the agent identity: every other agent-facing
  // endpoint resolves the very same key.
  const probe = await request(base, "/internal/agent-api/attachment-upload-capabilities", {
    key: minted.body.apiKey,
  });
  assert.equal(probe.status, 200);
  assert.equal(typeof probe.body.maxBytes, "number");

  // A second launch reuses the identity instead of rotating it mid-session.
  const again = await request(base, `/internal/computer/runners/${agent.id}/credentials`, {
    method: "POST", body: { scopes: SCOPES },
  });
  assert.equal(again.status, 201);
  assert.equal(again.body.apiKey, identity);
  assert.equal(again.body.reused, true);
  assert.equal(again.body.name, `runner:codex:${agent.id.slice(0, 8)}`);

  // An agent that somehow has no key yet gets a usable one minted and persisted.
  app.db.prepare("UPDATE member SET credential_key=NULL WHERE id=?").run(agent.id);
  const fresh = await request(base, `/internal/computer/runners/${agent.id}/credentials`, {
    method: "POST", body: { scopes: SCOPES },
  });
  assert.equal(fresh.status, 201);
  assert.equal(fresh.body.reused, false);
  assert.ok(fresh.body.apiKey.startsWith("sk_agent_"));
  assert.notEqual(fresh.body.apiKey, identity);
  assert.equal(getMemberById(app.db, agent.id).credential_key, fresh.body.apiKey);
});

test("the mint is scoped to the calling machine and rejects unknown runners", async (t) => {
  const { app, base } = await setup(t);
  const agent = await createAgent(base, "fin_scope");
  const identity = getMemberById(app.db, agent.id).credential_key;

  const unauthenticated = await request(base, `/internal/computer/runners/${agent.id}/credentials`, {
    method: "POST", body: { scopes: SCOPES }, key: null,
  });
  assert.equal(unauthenticated.status, 401);

  const missing = await request(base, "/internal/computer/runners/does-not-exist/credentials", {
    method: "POST", body: { scopes: SCOPES },
  });
  assert.equal(missing.status, 404);

  const human = await request(base, `/internal/computer/runners/${config.humanId}/credentials`, {
    method: "POST", body: { scopes: SCOPES },
  });
  assert.equal(human.status, 404, "a human is not a runner");

  const other = await request(base, "/api/computer/attach", {
    method: "POST", body: { serverSlug: config.serverSlug, name: "other-machine" }, key: authToken,
  });
  assert.equal(other.status, 201);
  const foreign = await request(base, `/internal/computer/runners/${agent.id}/credentials`, {
    method: "POST", body: { scopes: SCOPES }, key: other.body.apiKey,
  });
  assert.equal(foreign.status, 403);
  assert.equal(getMemberById(app.db, agent.id).credential_key, identity);
});

test("revoking a runner credential never destroys the agent identity", async (t) => {
  const { app, base } = await setup(t);
  const agent = await createAgent(base, "fin_revoke");
  const minted = await request(base, `/internal/computer/runners/${agent.id}/credentials`, {
    method: "POST", body: { scopes: SCOPES },
  });
  assert.equal(minted.status, 201);

  const revoked = await request(
    base,
    `/internal/computer/runners/${agent.id}/credentials/${encodeURIComponent(minted.body.credentialId)}`,
    { method: "DELETE" },
  );
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.ok, true);
  assert.equal(revoked.body.revoked, false);
  assert.equal(getMemberById(app.db, agent.id).credential_key, minted.body.apiKey);

  const stillWorks = await request(base, "/internal/agent-api/attachment-upload-capabilities", {
    key: minted.body.apiKey,
  });
  assert.equal(stillWorks.status, 200);

  const missing = await request(base, `/internal/computer/runners/nope/credentials/${minted.body.credentialId}`, {
    method: "DELETE",
  });
  assert.equal(missing.status, 404);
});
