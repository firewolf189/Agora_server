import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { attachComputer } from "../src/computers.js";
import { config } from "../src/config.js";
import { createApp } from "../src/index.js";
import { connectDaemonSocket } from "./daemonClient.js";
import { adminToken, withAdminAuth } from "./authHelper.js";

let authToken = null;

// 发布源临时目录：根 manifest 声明 version，升级端点据此校验可用性。
function makeReleaseDir(t, version = "9.9.9") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-upgrade-test-"));
  if (version) {
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ version }));
  }
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function setup(t, options = {}) {
  const app = createApp({
    dbPath: ":memory:",
    publicUrl: "http://127.0.0.1:8787",
    ...options,
  });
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
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function eventually(check, timeout = 2_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(20);
  }
  throw new Error("condition was not met before timeout");
}

function collectUpgradeEvents(app) {
  const events = [];
  app.hub.events.on("machine.upgrade", (payload) => events.push(payload));
  return events;
}

async function readyDaemon(app, name) {
  const { computer, apiKey } = attachComputer(app.db, name);
  const daemon = await connectDaemonSocket(app, apiKey);
  await eventually(() => daemon.frames.find((frame) => frame.type === "machine:context"));
  daemon.send({ type: "ready", runtimes: ["codex"], runningAgents: [] });
  await eventually(() => app.hub.snapshot().computers.find((item) => item.id === computer.id)?.ready);
  return { computer, daemon, apiKey };
}

test("upgrade relays computer:upgrade and streams progress/done over machine.upgrade events", async (t) => {
  const releaseDir = makeReleaseDir(t, "9.9.9");
  const { app, base } = await setup(t, { releaseDir });
  const { computer, daemon } = await readyDaemon(app, "upgrade-happy");
  const events = collectUpgradeEvents(app);

  // 机器视图附带发布源当前版本。
  const listed = await request(base, "/api/computers");
  const view = listed.body.computers.find((item) => item.id === computer.id);
  assert.equal(view.latestVersion, "9.9.9");

  const started = await request(base, `/api/computers/${computer.id}/upgrade`, { method: "POST", body: {} });
  assert.equal(started.status, 202);
  assert.equal(started.body.ok, true);
  assert.equal(started.body.version, "9.9.9");

  // daemon 收到升级请求帧：requestId 与 operationId 一致（幂等键）。
  const frame = await eventually(() => daemon.frames.find((item) => item.type === "computer:upgrade"));
  assert.ok(frame.requestId);
  assert.equal(frame.operationId, frame.requestId);

  daemon.send({
    type: "computer:upgrade:progress",
    requestId: frame.requestId,
    stage: "downloading",
    version: "9.9.9",
    downloaded: 50,
    total: 100,
  });
  const progress = await eventually(() => events.find((item) => item.phase === "progress"));
  assert.equal(progress.machineId, computer.id);
  assert.equal(progress.stage, "downloading");
  assert.equal(progress.downloaded, 50);
  assert.equal(progress.total, 100);

  daemon.send({ type: "computer:upgrade:done", requestId: frame.requestId, ok: true });
  const done = await eventually(() => events.find((item) => item.phase === "done"));
  assert.equal(done.ok, true);
  assert.equal(done.error, null);
  assert.equal(done.machineId, computer.id);
  // 终态只广播一次：迟到回执不得重复。
  daemon.send({ type: "computer:upgrade:done", requestId: frame.requestId, ok: true });
  await delay(40);
  assert.equal(events.filter((item) => item.phase === "done").length, 1);
  await daemon.close();
});

test("upgrade rejects when no release manifest is published", async (t) => {
  const releaseDir = makeReleaseDir(t, null);
  const { app, base } = await setup(t, { releaseDir });
  const { computer, daemon } = await readyDaemon(app, "upgrade-no-release");
  const rejected = await request(base, `/api/computers/${computer.id}/upgrade`, { method: "POST", body: {} });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.code, "release_not_found");
  await daemon.close();
});

test("upgrade rejects offline machines and protects virtual cloud machines", async (t) => {
  const releaseDir = makeReleaseDir(t);
  const { app, base } = await setup(t, { releaseDir });
  const { computer } = attachComputer(app.db, "upgrade-offline");
  const offline = await request(base, `/api/computers/${computer.id}/upgrade`, { method: "POST", body: {} });
  assert.equal(offline.status, 409);
  assert.equal(offline.body.code, "machine_offline");

  const cloud = await request(base, `/api/computers/${config.cloudComputerId}/upgrade`, { method: "POST", body: {} });
  assert.equal(cloud.status, 400);
  assert.equal(cloud.body.code, "cloud_computer_protected");

  const missing = await request(base, "/api/computers/does-not-exist/upgrade", { method: "POST", body: {} });
  assert.equal(missing.status, 404);
});

test("daemon drop mid-upgrade becomes restarting, timeout settles when no reconcile comes", async (t) => {
  const releaseDir = makeReleaseDir(t);
  const { app, base } = await setup(t, { releaseDir, upgradeTimeoutMs: 120 });
  const { computer, daemon } = await readyDaemon(app, "upgrade-disconnect");
  const events = collectUpgradeEvents(app);
  const started = await request(base, `/api/computers/${computer.id}/upgrade`, { method: "POST", body: {} });
  assert.equal(started.status, 202);
  await eventually(() => daemon.frames.find((item) => item.type === "computer:upgrade"));
  await daemon.close();
  // 升级在途断连不判失败（handover 竞态：客户端可能来不及回传 handing-over）：
  // 转 restarting 挂起等 reconcile；始终无补报时由超时兜底结算。
  const restarting = await eventually(() => events.find((item) => item.phase === "progress" && item.stage === "restarting"));
  assert.equal(restarting.machineId, computer.id);
  assert.equal(events.filter((item) => item.phase === "done").length, 0);
  const done = await eventually(() => events.find((item) => item.phase === "done"));
  assert.equal(done.ok, false);
  assert.equal(done.error, "upgrade_timeout");
});

test("disconnect during downloading settles via reconcile failure with real reason", async (t) => {
  const releaseDir = makeReleaseDir(t, "9.9.9");
  const { app, base } = await setup(t, { releaseDir, upgradeTimeoutMs: 300 });
  const { computer, daemon, apiKey } = await readyDaemon(app, "upgrade-race-rollback");
  const events = collectUpgradeEvents(app);
  await request(base, `/api/computers/${computer.id}/upgrade`, { method: "POST", body: {} });
  const frame = await eventually(() => daemon.frames.find((item) => item.type === "computer:upgrade"));
  daemon.send({ type: "computer:upgrade:progress", requestId: frame.requestId, stage: "downloading", version: "9.9.9", downloaded: 42, total: 100 });
  await eventually(() => events.find((item) => item.stage === "downloading"));

  // handover 竞态复现：最后可见相位是 downloading 时 daemon 即断连。
  await daemon.close();
  const restarting = await eventually(() => events.find((item) => item.phase === "progress" && item.stage === "restarting"));
  assert.equal(restarting.machineId, computer.id);
  assert.equal(events.filter((item) => item.phase === "done").length, 0);

  // 回滚后旧版本 resident 重连，reconcile 补报失败终态（requestId=operation id，
  // 与在途请求一致）：挂起请求按真实 reason 结算，而非 machine_disconnected/超时。
  const reconnected = await connectDaemonSocket(app, apiKey);
  reconnected.send({ type: "ready", runtimes: ["codex"], runningAgents: [] });
  reconnected.send({
    type: "computer:upgrade:done",
    requestId: frame.requestId,
    ok: false,
    newVersion: "1.1.5",
    rolledBack: true,
    error: "experiment probe failed: K_HOST_PROBE_UNAVAILABLE",
  });
  const done = await eventually(() => events.find((item) => item.phase === "done"));
  assert.equal(done.ok, false);
  assert.match(done.error, /K_HOST_PROBE_UNAVAILABLE/);
  await delay(360);
  assert.equal(events.filter((item) => item.phase === "done").length, 1);
  await reconnected.close();
});

test("upgrade settles with upgrade_timeout when the daemon never answers", async (t) => {
  const releaseDir = makeReleaseDir(t);
  const { app, base } = await setup(t, { releaseDir, upgradeTimeoutMs: 80 });
  const { computer, daemon } = await readyDaemon(app, "upgrade-timeout");
  const events = collectUpgradeEvents(app);
  const started = await request(base, `/api/computers/${computer.id}/upgrade`, { method: "POST", body: {} });
  assert.equal(started.status, 202);
  const done = await eventually(() => events.find((item) => item.phase === "done"));
  assert.equal(done.ok, false);
  assert.equal(done.error, "upgrade_timeout");
  // 超时后的迟到 done 不得再次广播。
  const frame = daemon.frames.find((item) => item.type === "computer:upgrade");
  daemon.send({ type: "computer:upgrade:done", requestId: frame.requestId, ok: true });
  await delay(40);
  assert.equal(events.filter((item) => item.phase === "done").length, 1);
  await daemon.close();
});

test("upgrade failure done carries the daemon error string", async (t) => {
  const releaseDir = makeReleaseDir(t);
  const { app, base } = await setup(t, { releaseDir });
  const { computer, daemon } = await readyDaemon(app, "upgrade-failure");
  const events = collectUpgradeEvents(app);
  await request(base, `/api/computers/${computer.id}/upgrade`, { method: "POST", body: {} });
  const frame = await eventually(() => daemon.frames.find((item) => item.type === "computer:upgrade"));
  daemon.send({ type: "computer:upgrade:done", requestId: frame.requestId, ok: false, error: "control_busy" });
  const done = await eventually(() => events.find((item) => item.phase === "done"));
  assert.equal(done.ok, false);
  assert.equal(done.error, "control_busy");
  await daemon.close();
});

test("reconcile done after reconnect is broadcast even with a foreign requestId", async (t) => {
  const releaseDir = makeReleaseDir(t);
  const { app, base } = await setup(t, { releaseDir });
  const { computer, apiKey } = attachComputer(app.db, "upgrade-reconcile");
  const daemon = await connectDaemonSocket(app, apiKey);
  await eventually(() => daemon.frames.find((frame) => frame.type === "machine:context"));
  daemon.send({ type: "ready", runtimes: ["codex"], runningAgents: [] });
  await eventually(() => app.hub.snapshot().computers.find((item) => item.id === computer.id)?.ready);
  const events = collectUpgradeEvents(app);

  // Web 发起升级后 daemon 自重启断连：在途请求转 restarting 挂起（不判失败）。
  await request(base, `/api/computers/${computer.id}/upgrade`, { method: "POST", body: {} });
  await eventually(() => daemon.frames.find((item) => item.type === "computer:upgrade"));
  await daemon.close();
  const restarting = await eventually(() => events.find((item) => item.phase === "progress" && item.stage === "restarting"));
  assert.equal(restarting.machineId, computer.id);
  assert.equal(events.filter((item) => item.phase === "done").length, 0);

  // daemon 以新版本重连，补报 reconcile done：requestId 是客户端 operation id（服务端
  // 无对应在途请求），并携带 newVersion。此回执必须广播并结算 restarting 挂起请求，
  // Web 才能显示「已升级」。
  const reconnected = await connectDaemonSocket(app, apiKey);
  reconnected.send({ type: "ready", runtimes: ["codex"], runningAgents: [] });
  reconnected.send({
    type: "computer:upgrade:done",
    requestId: "client-operation-id",
    ok: true,
    newVersion: "9.9.9",
  });
  const reconciled = await eventually(() => events.find((item) => item.phase === "done" && item.ok === true));
  assert.equal(reconciled.machineId, computer.id);
  assert.equal(reconciled.newVersion, "9.9.9");
  assert.equal(reconciled.error, null);
  await reconnected.close();
});

test("disconnect after handing-over becomes restarting progress, reconcile settles before timeout", async (t) => {
  const releaseDir = makeReleaseDir(t, "9.9.9");
  const { app, base } = await setup(t, { releaseDir, upgradeTimeoutMs: 200 });
  const { computer, daemon, apiKey } = await readyDaemon(app, "upgrade-restart");
  const events = collectUpgradeEvents(app);
  await request(base, `/api/computers/${computer.id}/upgrade`, { method: "POST", body: {} });
  const frame = await eventually(() => daemon.frames.find((item) => item.type === "computer:upgrade"));
  daemon.send({ type: "computer:upgrade:progress", requestId: frame.requestId, stage: "handing-over", version: "9.9.9" });
  await eventually(() => events.find((item) => item.stage === "handing-over"));

  // resident 自重启断连：不得判失败，转 restarting 进度态。
  await daemon.close();
  const restarting = await eventually(() => events.find((item) => item.phase === "progress" && item.stage === "restarting"));
  assert.equal(restarting.machineId, computer.id);
  assert.equal(events.filter((item) => item.phase === "done").length, 0);

  // 新版本重连补报 reconcile：成功终态结算挂起请求，超时不得再覆盖成失败。
  const reconnected = await connectDaemonSocket(app, apiKey);
  reconnected.send({ type: "ready", runtimes: ["codex"], runningAgents: [] });
  reconnected.send({ type: "computer:upgrade:done", requestId: "client-op-restart", ok: true, newVersion: "9.9.9" });
  const done = await eventually(() => events.find((item) => item.phase === "done"));
  assert.equal(done.ok, true);
  assert.equal(done.newVersion, "9.9.9");
  await delay(260);
  assert.equal(events.filter((item) => item.phase === "done").length, 1);
  assert.equal(app.hub.getUpgradeStatus(computer.id).ok, true);
  await reconnected.close();
});

test("reconcile success settles a still-pending request without waiting for disconnect", async (t) => {
  const releaseDir = makeReleaseDir(t, "9.9.9");
  const { app, base } = await setup(t, { releaseDir, upgradeTimeoutMs: 120 });
  const { computer, daemon } = await readyDaemon(app, "upgrade-reconcile-pending");
  const events = collectUpgradeEvents(app);
  await request(base, `/api/computers/${computer.id}/upgrade`, { method: "POST", body: {} });
  await eventually(() => daemon.frames.find((item) => item.type === "computer:upgrade"));

  // 在途请求未断连即收到 reconcile 成功补报：立即结算，超时不再触发失败。
  daemon.send({ type: "computer:upgrade:done", requestId: "client-op-pending", ok: true, newVersion: "9.9.9" });
  const done = await eventually(() => events.find((item) => item.phase === "done"));
  assert.equal(done.ok, true);
  await delay(180);
  assert.equal(events.filter((item) => item.phase === "done").length, 1);
  assert.equal(events.some((item) => item.error === "upgrade_timeout"), false);
  await daemon.close();
});

test("computers API exposes upgrade lifecycle snapshot for cross-navigation hydration", async (t) => {
  const releaseDir = makeReleaseDir(t, "9.9.9");
  const { app, base } = await setup(t, { releaseDir, upgradeTimeoutMs: 400 });
  const { computer, daemon, apiKey } = await readyDaemon(app, "upgrade-status");
  const viewOf = async () => {
    const listed = await request(base, "/api/computers");
    return listed.body.computers.find((item) => item.id === computer.id);
  };
  assert.equal((await viewOf()).upgrade, null);

  await request(base, `/api/computers/${computer.id}/upgrade`, { method: "POST", body: {} });
  const frame = await eventually(() => daemon.frames.find((item) => item.type === "computer:upgrade"));
  const started = await eventually(async () => {
    const view = await viewOf();
    return view.upgrade?.phase === "progress" ? view : null;
  });
  assert.equal(started.upgrade.stage, "requested");
  assert.ok(started.upgrade.startedAt);

  daemon.send({ type: "computer:upgrade:progress", requestId: frame.requestId, stage: "downloading", downloaded: 10, total: 100 });
  const progressing = await eventually(async () => {
    const view = await viewOf();
    return view.upgrade?.stage === "downloading" ? view : null;
  });
  assert.equal(progressing.upgrade.downloaded, 10);

  // 断连先转 restarting 挂起；无 reconcile 补报时超时结算的终态必须留在快照里：
  // 跳页回来的 Web 靠它显示失败而非「可升级」。
  await daemon.close();
  const restarting = await eventually(async () => {
    const view = await viewOf();
    return view.upgrade?.stage === "restarting" ? view : null;
  });
  assert.equal(restarting.upgrade.phase, "progress");
  const failed = await eventually(async () => {
    const view = await viewOf();
    return view.upgrade?.phase === "done" ? view : null;
  });
  assert.equal(failed.upgrade.ok, false);
  assert.equal(failed.upgrade.error, "upgrade_timeout");

  // reconcile 补报成功终态同样落快照。
  const reconnected = await connectDaemonSocket(app, apiKey);
  reconnected.send({ type: "ready", runtimes: ["codex"], runningAgents: [] });
  reconnected.send({ type: "computer:upgrade:done", requestId: "client-op", ok: true, newVersion: "9.9.9" });
  const succeeded = await eventually(async () => {
    const view = await viewOf();
    return view.upgrade?.phase === "done" && view.upgrade.ok ? view : null;
  });
  assert.equal(succeeded.upgrade.newVersion, "9.9.9");
  await reconnected.close();
});
test("R7 reconnect ready version evidence settles restarting request without reconcile", async (t) => {
  const releaseDir = makeReleaseDir(t, "9.9.9");
  const { app, base } = await setup(t, { releaseDir });
  const { computer, daemon, apiKey } = await readyDaemon(app, "upgrade-r7-evidence");
  daemon.send({ type: "ready", runtimes: ["codex"], runningAgents: [], daemonVersion: "1.0.0" });
  await eventually(() => app.db.prepare("SELECT daemon_version FROM computer WHERE id=?").get(computer.id)?.daemon_version === "1.0.0");
  const viewOf = async () => {
    const listed = await request(base, "/api/computers");
    return listed.body.computers.find((item) => item.id === computer.id);
  };

  await request(base, `/api/computers/${computer.id}/upgrade`, { method: "POST", body: {} });
  await eventually(() => daemon.frames.find((item) => item.type === "computer:upgrade"));
  await daemon.close();
  await eventually(async () => (await viewOf()).upgrade?.stage === "restarting");

  // 重连但版本仍低于目标：无证据，保持 restarting 挂起。
  const low = await connectDaemonSocket(app, apiKey);
  low.send({ type: "ready", runtimes: ["codex"], runningAgents: [], daemonVersion: "1.0.0" });
  await delay(120);
  assert.equal((await viewOf()).upgrade?.stage, "restarting");
  await low.close();

  // 升级自重启后重连，ready 帧版本已达标：直接结算 ok，无需任何 done/reconcile 帧。
  const upgraded = await connectDaemonSocket(app, apiKey);
  upgraded.send({ type: "ready", runtimes: ["codex"], runningAgents: [], daemonVersion: "9.9.9" });
  const settled = await eventually(async () => {
    const view = await viewOf();
    return view.upgrade?.phase === "done" && view.upgrade.ok ? view : null;
  });
  assert.equal(settled.upgrade.newVersion, "9.9.9");
  await upgraded.close();
});

test("R7 dispatch-time version evidence settles up-to-date upgrade immediately", async (t) => {
  const releaseDir = makeReleaseDir(t, "9.9.9");
  const { app, base } = await setup(t, { releaseDir });
  const { computer, daemon } = await readyDaemon(app, "upgrade-r7-uptodate");
  daemon.send({ type: "ready", runtimes: ["codex"], runningAgents: [], daemonVersion: "9.9.9" });
  await eventually(() => app.db.prepare("SELECT daemon_version FROM computer WHERE id=?").get(computer.id)?.daemon_version === "9.9.9");
  const events = collectUpgradeEvents(app);

  const started = await request(base, `/api/computers/${computer.id}/upgrade`, { method: "POST", body: {} });
  assert.equal(started.status, 202);
  const settled = await eventually(async () => {
    const listed = await request(base, "/api/computers");
    const view = listed.body.computers.find((item) => item.id === computer.id);
    return view.upgrade?.phase === "done" && view.upgrade.ok ? view : null;
  });
  assert.equal(settled.upgrade.newVersion, "9.9.9");
  assert.ok(events.some((event) => event.phase === "done" && event.ok === true));
  await daemon.close();
});
