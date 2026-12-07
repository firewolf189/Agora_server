// 运营看板 v0（P0-5）：口径聚合、admin 权限、周窗口与 CSV 导出。
import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/index.js";
import { adminToken } from "./authHelper.js";

const DAY_MS = 24 * 60 * 60 * 1000;

async function setup(t) {
  const app = createApp({ dbPath: ":memory:" });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  return { app, admin: adminToken(app), base: `http://127.0.0.1:${app.server.address().port}` };
}

async function request(base, path, { token = null } = {}) {
  const response = await fetch(`${base}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text };
}

function bjDate(ms) {
  return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function register(base, email) {
  return fetch(`${base}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "password123", displayName: email.split("@")[0], acceptedTerms: true }),
  }).then((response) => response.json());
}

function insertComputer(app, id, ownerId, { bound = true } = {}) {
  app.db.prepare(
    "INSERT INTO computer (id, server_id, owner_id, name, api_key_hash) VALUES (?, 's1', ?, ?, ?)",
  ).run(id, ownerId, id, bound ? `hash-${id}` : null);
}

let seq = 0;
function insertHumanMessage(app, memberId, createdAt) {
  seq += 1;
  app.db.prepare(
    "INSERT INTO message (id, channel_id, seq, sender_id, sender_type, content, created_at) " +
      "VALUES (?, 'c1', ?, ?, 'human', 'hi', ?)",
  ).run(`m${seq}`, seq, memberId, createdAt);
}

test("metrics aggregate the selected week with the documented rules", async (t) => {
  const { app, base, admin } = await setup(t);
  const now = Date.now();
  const alice = await register(base, "alice@example.com");
  const bob = await register(base, "bob@example.com");
  const created = new Date(now - 3600 * 1000).toISOString();
  app.db.prepare("UPDATE account SET created_at=?, source='utm:zhihu', signup_ip_country='CN' WHERE id=?")
    .run(created, alice.user.accountId);
  app.db.prepare("UPDATE account SET created_at=?, source='direct', signup_ip_country=NULL WHERE id=?")
    .run(created, bob.user.accountId);
  insertComputer(app, "comp-a", alice.user.id);
  insertHumanMessage(app, alice.user.id, new Date(now - 60 * 1000).toISOString());

  const week = bjDate(now);
  const response = await request(base, `/api/admin/metrics?week=${week}`, { token: admin });
  assert.equal(response.status, 200);
  const metrics = JSON.parse(response.body);
  assert.equal(metrics.totals.registrations, 2);
  assert.equal(metrics.totals.effective, 1);
  assert.equal(metrics.totals.activated, 1);
  assert.equal(metrics.activeUsers, 1);
  const channel = metrics.channels.find((row) => row.source === "utm:zhihu");
  assert.deepEqual(channel, { source: "utm:zhihu", registrations: 1, effective: 1, activated: 1 });
  assert.ok(metrics.countries.some((row) => row.country === "unknown" && row.registrations === 1));
  const dailySum = metrics.daily.reduce((sum, row) => sum + row.registrations, 0);
  assert.equal(dailySum, 2);
});

test("pending computers (created but never attached) do not count as effective", async (t) => {
  const { app, base, admin } = await setup(t);
  const now = Date.now();
  const carol = await register(base, "carol@example.com");
  app.db.prepare("UPDATE account SET created_at=? WHERE id=?")
    .run(new Date(now - 3600 * 1000).toISOString(), carol.user.accountId);
  insertComputer(app, "comp-pending", carol.user.id, { bound: false });

  const week = bjDate(now);
  const before = JSON.parse((await request(base, `/api/admin/metrics?week=${week}`, { token: admin })).body);
  assert.equal(before.totals.registrations, 1);
  assert.equal(before.totals.effective, 0);

  app.db.prepare("UPDATE computer SET api_key_hash='hash-comp-pending' WHERE id='comp-pending'").run();
  const after = JSON.parse((await request(base, `/api/admin/metrics?week=${week}`, { token: admin })).body);
  assert.equal(after.totals.effective, 1);
});

test("W4 retention checks the D22-D28 window and separates pending accounts", async (t) => {
  const { app, base, admin } = await setup(t);
  const now = Date.now();
  const user = await register(base, "retained@example.com");
  const registeredMs = now - 30 * DAY_MS;
  app.db.prepare("UPDATE account SET created_at=? WHERE id=?")
    .run(new Date(registeredMs).toISOString(), user.user.accountId);
  insertHumanMessage(app, user.user.id, new Date(registeredMs + 24 * DAY_MS).toISOString());
  const fresh = await register(base, "fresh@example.com");
  assert.ok(fresh.user.accountId);

  const metrics = JSON.parse((await request(base, `/api/admin/metrics?week=${bjDate(registeredMs)}`, { token: admin })).body);
  assert.equal(metrics.retentionW4.eligible, 1);
  assert.equal(metrics.retentionW4.retained, 1);
  assert.equal(metrics.retentionW4.pending, 0);

  const current = JSON.parse((await request(base, `/api/admin/metrics?week=${bjDate(now)}`, { token: admin })).body);
  assert.equal(current.retentionW4.pending, 1);
  assert.equal(current.retentionW4.eligible, 0);
});

test("metrics API is admin only and validates the week parameter", async (t) => {
  const { base, admin } = await setup(t);
  const member = await register(base, "plain@example.com");
  const forbidden = await fetch(`${base}/api/admin/metrics`, {
    headers: { Authorization: `Bearer ${member.token}` },
  });
  assert.equal(forbidden.status, 403);

  const invalid = await request(base, "/api/admin/metrics?week=2026-13-99", { token: admin });
  assert.equal(invalid.status, 400);
  assert.equal(JSON.parse(invalid.body).code, "invalid_week");
});

test("CSV export carries BOM, filename and the same window", async (t) => {
  const { base, admin } = await setup(t);
  const week = "2026-12-07";
  const response = await fetch(`${base}/api/admin/metrics/export.csv?week=${week}`, {
    headers: { Authorization: `Bearer ${admin}` },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/csv/);
  assert.match(response.headers.get("content-disposition"), /agora-metrics-2026-12-07\.csv/);
  const buffer = new Uint8Array(await response.arrayBuffer());
  assert.deepEqual([...buffer.slice(0, 3)], [0xef, 0xbb, 0xbf]);
  const text = new TextDecoder().decode(buffer);
  assert.match(text, /# totals/);
  assert.match(text, /date,registrations,effective,activated/);
});
