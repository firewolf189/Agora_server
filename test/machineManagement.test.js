import test from "node:test";
import assert from "node:assert/strict";
import { attachComputer, ensureDefaultComputer, getComputerById } from "../src/computers.js";
import { config } from "../src/config.js";
import { createApp } from "../src/index.js";
import { now } from "../src/db.js";
import { upsertMember } from "../src/members.js";
import { connectDaemonSocket } from "./daemonClient.js";
import { adminToken, withAdminAuth } from "./authHelper.js";

let authToken = null;

async function setup(t) {
  const app = createApp({ dbPath: ":memory:", publicUrl: "http://127.0.0.1:8787" });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  authToken = adminToken(app);
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}

async function request(base, path, { method = "GET", body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: withAdminAuth(authToken, body === undefined ? {} : { "Content-Type": "application/json" }),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

test("machine editing separates pending binding names from attached display names", async (t) => {
  const { app, base } = await setup(t);
  const created = await request(base, "/api/computers", {
    method: "POST",
    body: { name: "pending-machine" },
  });
  const id = created.body.computer.id;
  const renamed = await request(base, `/api/computers/${id}`, {
    method: "PATCH",
    body: { name: "构建机器2号" },
  });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.computer.name, "构建机器2号");
  assert.equal(renamed.body.computer.displayName, "构建机器2号");
  assert.match(renamed.body.computer.attachCommand, /--name 构建机器2号$/);

  const attached = attachComputer(app.db, "构建机器2号");
  const displayNamed = await request(base, `/api/computers/${id}`, {
    method: "PATCH",
    body: { displayName: "研发构建机" },
  });
  assert.equal(displayNamed.status, 200);
  assert.equal(displayNamed.body.computer.name, "构建机器2号");
  assert.equal(displayNamed.body.computer.displayName, "研发构建机");
  assert.equal(displayNamed.body.computer.isDefault, false);
  assert.equal(displayNamed.body.computer.deletable, true);

  const immutable = await request(base, `/api/computers/${id}`, {
    method: "PATCH",
    body: { name: "different-binding" },
  });
  assert.equal(immutable.status, 400);
  assert.equal(immutable.body.code, "computer_name_immutable");
  assert.equal(app.db.prepare("SELECT name FROM computer WHERE id=?").get(id).name, attached.computer.name);
});

test("machine list view exposes deletable so the dialog delete button works", async (t) => {
  const { app, base } = await setup(t);
  const created = await request(base, "/api/computers", {
    method: "POST",
    body: { name: "list-pending" },
  });
  const pendingId = created.body.computer.id;
  const { computer: occupied } = attachComputer(app.db, "list-occupied");
  upsertMember(app.db, {
    kind: "agent",
    name: "list-owner",
    credentialKey: "sk_agent_list_owner",
    computerId: occupied.id,
  });

  const listed = await request(base, "/api/computers");
  assert.equal(listed.status, 200);
  const byId = new Map(listed.body.computers.map((item) => [item.id, item]));
  // 默认机器含种子 Agent，故不可删——这是「有 Agent」通用规则，而非默认机器特殊保护（方案A）。
  assert.equal(byId.get(config.machineId).deletable, false);
  assert.equal(byId.get(pendingId).deletable, true);
  assert.equal(byId.get(occupied.id).deletable, false);
});

test("machine deletion protects agents, revokes credentials, and disconnects daemons", async (t) => {
  const { app, base } = await setup(t);
  // 默认机器含种子 Agent：有 Agent 时禁止删除（与普通机器同口径，非特殊保护）。
  const blockedDefault = await request(base, `/api/computers/${config.machineId}`, { method: "DELETE" });
  assert.equal(blockedDefault.status, 409);
  assert.equal(blockedDefault.body.code, "computer_has_agents");
  // 清空默认机器上的 Agent 后，它即可像普通机器一样删除（方案A：不再特殊保护）。
  app.db.prepare("UPDATE member SET deleted_at=? WHERE kind='agent' AND computer_id=?").run(now(), config.machineId);
  const defaultDeleted = await request(base, `/api/computers/${config.machineId}`, { method: "DELETE" });
  assert.equal(defaultDeleted.status, 200);
  assert.equal(defaultDeleted.body.deleted, true);

  const { computer, apiKey } = attachComputer(app.db, "disposable-machine");
  const agent = upsertMember(app.db, {
    kind: "agent",
    name: "machine-owner",
    credentialKey: "sk_agent_machine_owner",
    computerId: computer.id,
  });
  const blocked = await request(base, `/api/computers/${computer.id}`, { method: "DELETE" });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code, "computer_has_agents");

  app.db.prepare("UPDATE member SET deleted_at=? WHERE id=?").run(now(), agent.id);
  const daemon = await connectDaemonSocket(app, apiKey);
  const deleted = await request(base, `/api/computers/${computer.id}`, { method: "DELETE" });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.credentialsRevoked, true);
  assert.equal(deleted.body.disconnected, 1);
  await daemon.closed;
  assert.equal(app.db.prepare("SELECT 1 FROM computer WHERE id=?").get(computer.id), undefined);
  await assert.rejects(connectDaemonSocket(app, apiKey), /401/);
});

test("a deleted default machine is not resurrected on re-bootstrap", async (t) => {
  const { app } = await setup(t);
  // 首启已 bootstrap 默认机器，且虚拟云机器常驻使 computer 表非空。
  assert.ok(getComputerById(app.db, config.machineId));
  app.db.prepare("DELETE FROM computer WHERE id=?").run(config.machineId);
  // 模拟重启再次执行启动逻辑：表非空 → 跳过重建，删除后不复活。
  ensureDefaultComputer(app.db);
  assert.equal(getComputerById(app.db, config.machineId), null);
});

test("a fresh database still bootstraps the default machine once", async (t) => {
  const { app } = await setup(t);
  const defaultComputer = getComputerById(app.db, config.machineId);
  assert.ok(defaultComputer);
  assert.equal(defaultComputer.name, "local-computer");
});
