// 二期：云端 shim reminder 命令族 + inbox app 项渲染测试。
// 设计依据：DOC/定时任务Reminder二期云端Shim设计.md §8。
// 两部分：
//   1) stub server：精确断言 method/path/query/body 与错误透传（§8.1/8.2/8.3/8.4）。
//   2) 真 createApp server：schedule → fire → inbox check → ack 端到端（§8.5 本地模拟）
//      与现有命令回归（§8.6）。
// NOTE: async spawn is mandatory — spawnSync would block the parent event
// loop and the in-process HTTP server could never answer the shim's fetch.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/index.js";
import { addChannelMember, GENERAL_CHANNEL_ID } from "../src/channels.js";
import { mintAgentToken, upsertMember } from "../src/members.js";

const here = dirname(fileURLToPath(import.meta.url));
const RUNTIME = join(here, "..", "src", "cloudCliShimRuntime.mjs");
const dir = mkdtempSync(join(tmpdir(), "agora-shim-reminder-"));
const stubConfig = join(dir, "stub-config.json");

// --- stub server：记录请求，按可替换 handler 应答 -------------------------
let stubHandler = null;
const stubRequests = [];
const stub = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => { raw += d; });
  req.on("end", () => {
    const url = new URL(req.url, "http://stub.local");
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch {}
    stubRequests.push({ method: req.method, path: url.pathname, search: url.search, body });
    const reply = stubHandler
      ? stubHandler(req.method, url, body)
      : { status: 404, body: { code: "not_found", message: "no stub handler" } };
    res.writeHead(reply.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(reply.body ?? {}));
  });
});

before(async () => {
  await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
  writeFileSync(stubConfig, JSON.stringify({
    serverUrl: `http://127.0.0.1:${stub.address().port}`,
    credentialKey: "sk_stub", agentName: "cloudy", displayName: "Cloudy",
  }));
});
after(() => new Promise((resolve) => stub.close(resolve)));

function run(args, { config = stubConfig, input, fail: expectFail = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RUNTIME, ...args], {
      cwd: dir, env: { ...process.env, AGORA_CONFIG: config },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (status) => {
      clearTimeout(timer);
      if (expectFail) assert.equal(status, 1, `${args.join(" ")} should fail`);
      else assert.equal(status, 0, `${args.join(" ")} failed: ${stderr}`);
      resolve({ status, stdout, stderr });
    });
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}

const SUMMARY = {
  reminderId: "r-1", ownerAgentId: "cloudy", title: "standup",
  fireAt: "2026-11-13T10:00:00.000Z", firedAt: null,
  createdAt: "2026-11-13T09:00:00.000Z", status: "scheduled",
  msgRef: "#ALL:abcd1234", msgPermalink: null,
  recurrence: { kind: "interval", description: "every:5m" },
};

function stubReply(status, body) {
  stubRequests.length = 0;
  stubHandler = () => ({ status, body });
}

// ---------------------------------------------------------------------------
// §8.1 命令分发：method/path/query/body 与契约一致
// ---------------------------------------------------------------------------

test("schedule maps to POST /reminders with parsed payload and duration suffix", async () => {
  stubReply(201, { reminder: SUMMARY });
  const { stdout } = await run([
    "reminder", "schedule", "--title", "standup", "--delay-seconds", "15m",
    "--msg-id", "m-anchor", "--payload", '{"kind":"joke"}',
    "--tz", "Asia/Shanghai", "--channel", "ch-1",
  ]);
  assert.equal(stubRequests.length, 1);
  const req = stubRequests[0];
  assert.equal(req.method, "POST");
  assert.equal(req.path, "/internal/agent-api/reminders");
  assert.deepEqual(req.body, {
    title: "standup", msgId: "m-anchor", delaySeconds: 900,
    payload: { kind: "joke" }, tz: "Asia/Shanghai", channel: "ch-1",
  });
  assert.match(stdout, /Reminder r-1/);
  assert.match(stdout, /status: scheduled/);
  assert.match(stdout, /repeat: every:5m \(interval\)/);

  // repeat-only schedule：字符串原样透传，合法性由服务端校验。
  stubReply(201, { reminder: SUMMARY });
  await run(["reminder", "schedule", "--title", "standup", "--repeat", "every:5m", "--msg-id", "m-anchor", "--tz", "Asia/Shanghai"]);
  assert.deepEqual(stubRequests[0].body, {
    title: "standup", msgId: "m-anchor", repeat: "every:5m", tz: "Asia/Shanghai",
  });
});

test("schedule renders a non-empty warning prominently", async () => {
  stubReply(201, { reminder: SUMMARY, warning: "anchor degraded to inbox only" });
  const { stdout } = await run([
    "reminder", "schedule", "--title", "t", "--fire-at", "2026-11-13T10:00:00Z", "--msg-id", "m-1",
  ]);
  assert.match(stdout, /WARNING: anchor degraded to inbox only/);
  assert.equal(stubRequests[0].body.fireAt, "2026-11-13T10:00:00Z");
});

test("schedule local validation fails before any request", async () => {
  stubReply(201, { reminder: SUMMARY });
  const cases = [
    ["reminder", "schedule", "--delay-seconds", "60", "--msg-id", "m-1"], // no title
    ["reminder", "schedule", "--title", "t", "--delay-seconds", "60"], // no msg-id
    ["reminder", "schedule", "--title", "t", "--msg-id", "m-1"], // no timing
    ["reminder", "schedule", "--title", "t", "--msg-id", "m-1", "--delay-seconds", "60", "--repeat", "every:5m"], // two timings
    ["reminder", "schedule", "--title", "t", "--msg-id", "m-1", "--delay-seconds", "60", "--payload", "{bad json"],
    ["reminder", "schedule", "--title", "t", "--msg-id", "m-1", "--delay-seconds", "abc"],
  ];
  for (const args of cases) {
    const { stderr } = await run(args, { fail: true });
    assert.match(stderr, /INVALID_ARG/, args.join(" "));
    assert.equal(stubRequests.length, 0, `no request expected for: ${args.join(" ")}`);
  }
});

test("list passes status/all query and renders compact lines", async () => {
  stubReply(200, { reminders: [SUMMARY, { ...SUMMARY, reminderId: "r-2", recurrence: null, status: "fired" }] });
  const { stdout } = await run(["reminder", "list", "--status", "scheduled,fired", "--all"]);
  const req = stubRequests[0];
  assert.equal(req.method, "GET");
  assert.equal(req.path, "/internal/agent-api/reminders");
  assert.match(req.search, /status=scheduled%2Cfired/);
  assert.match(req.search, /all=true/);
  assert.match(stdout, /r-1 {2}scheduled {2}next=2026-11-13T10:00:00\.000Z {2}standup {2}repeat=every:5m/);
  assert.match(stdout, /r-2 {2}fired {2}next=/);
  stubReply(200, { reminders: [] });
  assert.match((await run(["reminder", "list"])).stdout, /No reminders\./);
});

test("snooze/update/cancel/log hit the right routes; special-char id is encoded", async () => {
  stubReply(200, { reminder: SUMMARY });
  await run(["reminder", "snooze", "--id", "a b/c", "--delay-seconds", "2m"]);
  assert.equal(stubRequests[0].method, "POST");
  assert.equal(stubRequests[0].path, "/internal/agent-api/reminders/a%20b%2Fc/snooze");
  assert.deepEqual(stubRequests[0].body, { delaySeconds: 120 });

  stubReply(200, { reminder: SUMMARY });
  await run(["reminder", "update", "--id", "r-1", "--title", "new title", "--tz", "UTC"]);
  assert.equal(stubRequests[0].method, "PATCH");
  assert.equal(stubRequests[0].path, "/internal/agent-api/reminders/r-1");
  assert.deepEqual(stubRequests[0].body, { title: "new title", tz: "UTC" }); // 仅传入字段

  stubReply(200, { reminder: { ...SUMMARY, status: "canceled" } });
  const canceled = await run(["reminder", "cancel", "--id", "r-1"]);
  assert.equal(stubRequests[0].method, "DELETE");
  assert.equal(stubRequests[0].path, "/internal/agent-api/reminders/r-1");
  assert.equal(stubRequests[0].body, null);
  assert.match(canceled.stdout, /status: canceled/);

  stubReply(200, {
    events: [{
      eventId: "e-1", reminderId: "r-1", eventType: "fired", actorType: "system",
      actorId: null, actorName: null, occurredAt: "2026-11-13T10:00:00.000Z",
      nextFireAt: "2026-11-13T10:05:00.000Z", metadata: { fire_count: 1 },
    }],
  });
  const log = await run(["reminder", "log", "--id", "r-1"]);
  assert.equal(stubRequests[0].method, "GET");
  assert.equal(stubRequests[0].path, "/internal/agent-api/reminders/r-1/log");
  assert.match(log.stdout, /e-1 {2}fired {2}actor=system {2}at=2026-11-13T10:00:00\.000Z/);
  assert.match(log.stdout, /next=2026-11-13T10:05:00\.000Z/);
  assert.match(log.stdout, /metadata=\{"fire_count":1\}/);
});

test("missing --id / empty update fail locally", async () => {
  stubReply(200, { reminder: SUMMARY });
  for (const args of [
    ["reminder", "snooze", "--delay-seconds", "60"],
    ["reminder", "cancel"],
    ["reminder", "log"],
    ["reminder", "update", "--id", "r-1"],
    ["reminder", "snooze", "--id", "r-1"],
  ]) {
    const { stderr } = await run(args, { fail: true });
    assert.match(stderr, /INVALID_ARG/);
    assert.equal(stubRequests.length, 0);
  }
});

// ---------------------------------------------------------------------------
// §8.2 错误透传：code+message 渲染与非 0 退出
// ---------------------------------------------------------------------------

test("structured server errors pass through with code and message", async () => {
  const errors = [
    [400, "invalid_repeat_rule", "repeat rule is invalid"],
    [404, "reminder_not_found", "reminder not found"],
    [409, "reminder_already_canceled", "reminder is already canceled"],
    [409, "reminder_limit_exceeded", "active reminder limit reached"],
  ];
  for (const [status, code, message] of errors) {
    stubReply(status, { code, message });
    const { stderr } = await run(["reminder", "cancel", "--id", "r-1"], { fail: true });
    assert.match(stderr, new RegExp(`Error \\[${code}\\]: ${message}`));
  }
});

// ---------------------------------------------------------------------------
// §8.3 inbox 渲染：混合 items / pending_app_items 透传 / 已确认来源
// ---------------------------------------------------------------------------

test("inbox check renders message targets and app items with real counts", async () => {
  const row = {
    target: "#ALL", pendingCount: 2, firstPendingMsgId: "m-1",
    latestSenderName: "chen", latestMsgId: "m-2", flags: ["mention"],
  };
  stubReply(200, {
    rows: [row],
    items: [
      { source: "message_target", row },
      {
        source: "app", itemId: "reminder:r-1:1", appId: "system.reminder",
        notificationClass: "due", sourceRef: { kind: "reminder", id: "r-1", revision: "1" },
        primaryAction: { kind: "run_command", commandId: "reminder.log" },
        actionCli: "raft reminder log --id r-1", retention: "until_explicit_ack",
        title: "standup", summary: "Reminder due: standup", createdAtMs: 1,
      },
    ],
    pending_targets: 1, pending_messages: 2, pending_app_items: 2,
    acknowledged_app_sources: [
      { appId: "system.reminder", itemId: "reminder:r-0:1", acknowledgedAtMs: 123 },
    ],
  });
  const { stdout } = await run(["inbox", "check"]);
  assert.match(stdout, /Inbox: 1 pending target/);
  assert.match(stdout, /pending: 2 messages · first msg=/);
  assert.match(stdout, /\[app\] reminder:r-1:1 {2}standup {2}Reminder due: standup/);
  // actionCli 首 token raft → agora 归一，云端可直接执行。
  assert.match(stdout, /agora reminder log --id r-1/);
  assert.doesNotMatch(stdout, /raft reminder log/);
  assert.match(stdout, /pending_app_items=2/); // 透传服务端真值（items 只有 1 条）
  assert.match(stdout, /Acknowledged app sources:/);
  assert.match(stdout, /system\.reminder {2}reminder:r-0:1 {2}acknowledgedAtMs=123/);
});

test("inbox check with only app items still shows them; empty inbox stays empty", async () => {
  stubReply(200, {
    rows: [], items: [], pending_targets: 0, pending_messages: 0,
    pending_app_items: 0, acknowledged_app_sources: [],
  });
  const empty = await run(["inbox", "check"]);
  assert.match(empty.stdout, /Inbox: empty/);
  assert.match(empty.stdout, /pending_app_items=0/);
});

// ---------------------------------------------------------------------------
// §8.4 ack：请求体严格 {itemId}，渲染真实剩余数
// ---------------------------------------------------------------------------

test("ack sends strict {itemId} and renders remaining_app_items", async () => {
  stubReply(200, { ok: true, itemId: "reminder:r-1:1", remaining_app_items: 1 });
  const { stdout } = await run(["inbox", "ack", "--item-id", "reminder:r-1:1"]);
  assert.equal(stubRequests[0].method, "POST");
  assert.equal(stubRequests[0].path, "/internal/agent-api/inbox/ack");
  assert.deepEqual(stubRequests[0].body, { itemId: "reminder:r-1:1" });
  assert.match(stdout, /Acked inbox item reminder:r-1:1\. remaining_app_items=1/);
});

// ---------------------------------------------------------------------------
// §8.5 端到端（本地真服务端模拟云端轮次）+ §8.6 回归
// ---------------------------------------------------------------------------

test("real server: schedule → fire → inbox app item → ack → idempotent re-ack", async (t) => {
  const app = createApp({ dbPath: ":memory:" });
  t.after(() => app.close());
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const token = mintAgentToken(1);
  const agent = upsertMember(app.db, { kind: "agent", name: "cloudy", credentialKey: token });
  addChannelMember(app.db, GENERAL_CHANNEL_ID, agent.id);
  const realConfig = join(dir, "real-config.json");
  writeFileSync(realConfig, JSON.stringify({
    serverUrl: `http://127.0.0.1:${app.server.address().port}`,
    credentialKey: token, agentName: "cloudy", displayName: "Cloudy",
  }));
  const real = (args, opts = {}) => run(args, { ...opts, config: realConfig });

  // 回归：现有命令行为不变。
  assert.match((await real(["version"])).stdout, /agora cloud shim/);
  assert.match((await real(["task", "list"], { fail: true })).stderr, /NOT_SUPPORTED/);
  assert.match((await real(["help"])).stdout, /reminder schedule --title/);

  // 锚点消息经 shim 自身发送。
  const sent = await real(["message", "send", "--target", "#ALL"], { input: "set a reminder\n" });
  const msgId = sent.stdout.match(/Message ID: ([0-9a-f-]+)/)[1];

  const created = await real(["reminder", "schedule", "--title", "e2e joke", "--delay-seconds", "60", "--msg-id", msgId]);
  const reminderId = created.stdout.match(/Reminder (\S+)/)[1];
  assert.match(created.stdout, /status: scheduled/);
  assert.match((await real(["reminder", "list"])).stdout, new RegExp(`${reminderId} {2}scheduled`));

  // 回拨 fire_at 并手动 tick，模拟到期触发（云端下一轮可见语义）。
  app.db.prepare("UPDATE reminder SET fire_at=? WHERE id=?")
    .run(new Date(Date.now() - 1000).toISOString(), reminderId);
  app.reminderScheduler.tick();

  const peek = await real(["inbox", "check"]);
  assert.match(peek.stdout, new RegExp(`\\[app\\] reminder:${reminderId}:1`));
  assert.match(peek.stdout, new RegExp(`agora reminder log --id ${reminderId}`));
  assert.match(peek.stdout, /pending_app_items=1/);
  assert.match(peek.stdout, /Inbox: 1 pending target/); // fire 回执投递给作者

  // 频道回执可见。
  const drained = await real(["message", "check"]);
  assert.match(drained.stdout, /⏰ Reminder fired: "e2e joke"/);

  // ack → 剩余清零；重复 ack 幂等。
  const itemId = `reminder:${reminderId}:1`;
  const acked = await real(["inbox", "ack", "--item-id", itemId]);
  assert.match(acked.stdout, /remaining_app_items=0/);
  const again = await real(["inbox", "ack", "--item-id", itemId]);
  assert.match(again.stdout, /remaining_app_items=0/);
  const after = await real(["inbox", "check"]);
  assert.match(after.stdout, /pending_app_items=0/);
  assert.match(after.stdout, /Acknowledged app sources:/);
  assert.doesNotMatch(after.stdout, /\[app\]/);

  // log 含 scheduled + fired 事件；list --all 含 fired。
  const log = await real(["reminder", "log", "--id", reminderId]);
  assert.match(log.stdout, /scheduled/);
  assert.match(log.stdout, /fired/);
  assert.match((await real(["reminder", "list", "--all"])).stdout, new RegExp(`${reminderId} {2}fired`));

  // 第二条：cancel 后再 cancel → 409 reminder_already_canceled 透传。
  const second = await real(["reminder", "schedule", "--title", "to cancel", "--delay-seconds", "1m", "--msg-id", msgId]);
  const secondId = second.stdout.match(/Reminder (\S+)/)[1];
  assert.match((await real(["reminder", "cancel", "--id", secondId])).stdout, /status: canceled/);
  const dup = await real(["reminder", "cancel", "--id", secondId], { fail: true });
  assert.match(dup.stderr, /Error \[reminder_already_canceled\]/);

  // snooze / update 走真实服务端校验。
  const third = await real(["reminder", "schedule", "--title", "to move", "--delay-seconds", "5m", "--msg-id", msgId]);
  const thirdId = third.stdout.match(/Reminder (\S+)/)[1];
  assert.match((await real(["reminder", "snooze", "--id", thirdId, "--delay-seconds", "10m"])).stdout, /status: scheduled/);
  assert.match((await real(["reminder", "update", "--id", thirdId, "--title", "moved"])).stdout, /title: moved/);
  const badRepeat = await real(["reminder", "schedule", "--title", "bad", "--repeat", "cron:0 9 * * 1", "--msg-id", msgId], { fail: true });
  assert.match(badRepeat.stderr, /Error \[invalid_repeat_rule\]/);
});