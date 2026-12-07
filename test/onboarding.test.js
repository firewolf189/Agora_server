// P0-2/3：Onboarding 五步闭环 + 模板一键创建 + 设备码安全整改（R-01~R-04）。
import test from "node:test";
import assert from "node:assert/strict";

const { createApp } = await import("../src/index.js");
const { config } = await import("../src/config.js");
const { onboardingState } = await import("../src/onboarding.js");
const { normalizeUserCode } = await import("../src/computerApi.js");

async function setup(t) {
  const app = createApp({ dbPath: ":memory:" });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}

let accountSeq = 0;
async function newUser(base, ip = "127.0.0.1") {
  accountSeq += 1;
  const email = `onb-${accountSeq}-${Date.now()}@example.com`;
  const response = await fetch(`${base}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": ip },
    body: JSON.stringify({ email, password: "password123", displayName: `用户${accountSeq}`, acceptedTerms: true }),
  });
  const body = await response.json();
  assert.equal(response.status, 201, JSON.stringify(body));
  return { token: body.token, userId: body.user.id, email };
}

function call(base, path, { token, ip = "127.0.0.1", method = "GET", body } = {}) {
  return fetch(`${base}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Forwarded-For": ip,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).then(async (response) => ({ status: response.status, body: await response.json() }));
}

function markMachineReady(app, computerId) {
  app.db.prepare("UPDATE computer SET ready_at=?, runtimes_json=? WHERE id=?")
    .run(new Date().toISOString(), JSON.stringify(["codex"]), computerId);
}

test("N1 初始状态：四步均未完成，含三套模板摘要", async (t) => {
  const { app, base } = await setup(t);
  const user = await newUser(base);
  const state = await call(base, "/api/onboarding/state", { token: user.token });
  assert.equal(state.status, 200);
  assert.equal(state.body.activated, false);
  for (const step of ["computer_created", "computer_bound", "sample_created", "first_topic"]) {
    assert.equal(state.body.steps[step].done, false, step);
    assert.equal(state.body.steps[step].at, null, step);
  }
  assert.deepEqual(state.body.templates.map((item) => item.key), ["T1", "T2", "T3"]);
  assert.equal(state.body.sampleChannelId, null);
});

test("N2 建机幂等：重复调用复用同一台未绑定机，绑定后新建", async (t) => {
  const { app, base } = await setup(t);
  const user = await newUser(base);
  const first = await call(base, "/api/onboarding/computer", { token: user.token, method: "POST", body: {} });
  assert.equal(first.status, 201);
  assert.equal(first.body.reused, false);
  assert.match(first.body.installCommand, /curl -fsSL .*\/api\/computers\/.*\/install\.sh \| bash$/);
  const second = await call(base, "/api/onboarding/computer", { token: user.token, method: "POST", body: {} });
  assert.equal(second.status, 200);
  assert.equal(second.body.reused, true);
  assert.equal(second.body.computer.id, first.body.computer.id);

  // 步骤①完成、步骤②仍未完成（owner_id 在建机即写入，不能当绑定信号）。
  const state = await call(base, "/api/onboarding/state", { token: user.token });
  assert.equal(state.body.steps.computer_created.done, true);
  assert.equal(state.body.steps.computer_bound.done, false);

  // 模拟 CLI attach + daemon 就绪。
  const attach = await call(base, "/api/computer/attach", {
    token: user.token,
    method: "POST",
    body: { serverSlug: config.serverSlug, name: first.body.computer.name },
  });
  assert.equal(attach.status, 201);
  markMachineReady(app, first.body.computer.id);

  const bound = await call(base, "/api/onboarding/state", { token: user.token });
  assert.equal(bound.body.steps.computer_bound.done, true);
  assert.ok(bound.body.steps.computer_bound.at);
});

test("N3 模板一键创建：频道 + 角色 Agent + 种子话题，重复调用幂等", async (t) => {
  const { app, base } = await setup(t);
  const user = await newUser(base);
  const machine = await call(base, "/api/onboarding/computer", { token: user.token, method: "POST", body: {} });
  const computer = machine.body.computer;

  // 未就绪/未绑定前拒绝。
  const early = await call(base, "/api/onboarding/template", {
    token: user.token, method: "POST", body: { templateKey: "T1", computerId: computer.id },
  });
  assert.equal(early.status, 409);
  assert.equal(early.body.code, "computer_not_attached");

  await call(base, "/api/computer/attach", {
    token: user.token, method: "POST",
    body: { serverSlug: config.serverSlug, name: computer.name },
  });
  const notReady = await call(base, "/api/onboarding/template", {
    token: user.token, method: "POST", body: { templateKey: "T1", computerId: computer.id },
  });
  assert.equal(notReady.status, 409);
  assert.equal(notReady.body.code, "computer_not_ready");

  markMachineReady(app, computer.id);
  const created = await call(base, "/api/onboarding/template", {
    token: user.token, method: "POST", body: { templateKey: "T1", computerId: computer.id },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.channel.name, "示例协作");
  assert.deepEqual(
    created.body.agents.map((item) => item.displayName).sort((a, b) => a.localeCompare(b)),
    ["测试员", "工程师", "设计师"].sort((a, b) => a.localeCompare(b)),
  );
  assert.equal(created.body.agents[0].model, "default");
  assert.equal(created.body.agents[0].runtime, "codex");
  assert.equal(created.body.agents.every((item) => item.computerId === computer.id), true);

  const seeds = app.db.prepare("SELECT sender_type FROM message WHERE channel_id=?").all(created.body.channel.id);
  assert.equal(seeds.length, 4);
  assert.equal(seeds.every((row) => row.sender_type === "agent"), true);

  // 种子都是 Agent 发言，步骤⑤不应提前完成。
  const beforeTopic = await call(base, "/api/onboarding/state", { token: user.token });
  assert.equal(beforeTopic.body.steps.sample_created.done, true);
  assert.equal(beforeTopic.body.sampleChannelId, created.body.channel.id);
  assert.equal(beforeTopic.body.steps.first_topic.done, false);
  assert.equal(beforeTopic.body.activated, false);

  const again = await call(base, "/api/onboarding/template", {
    token: user.token, method: "POST", body: { templateKey: "T2", computerId: computer.id },
  });
  assert.equal(again.status, 200);
  assert.equal(again.body.reused, true);
  assert.equal(again.body.channel.id, created.body.channel.id);

  // 本人发首条消息 → 激活。
  const sent = await call(base, `/api/channels/${created.body.channel.id}/messages`, {
    token: user.token, method: "POST", body: { content: "开工吧" },
  });
  assert.ok([200, 201].includes(sent.status), JSON.stringify(sent.body));
  const activated = await call(base, "/api/onboarding/state", { token: user.token });
  assert.equal(activated.body.steps.first_topic.done, true);
  assert.equal(activated.body.activated, true);
});

test("N3 只允许使用本人的已就绪机器", async (t) => {
  const { app, base } = await setup(t);
  const owner = await newUser(base, "10.10.0.1");
  const other = await newUser(base, "10.10.0.2");
  const machine = await call(base, "/api/onboarding/computer", { token: owner.token, method: "POST", body: {} });
  await call(base, "/api/computer/attach", {
    token: owner.token, method: "POST",
    body: { serverSlug: config.serverSlug, name: machine.body.computer.name },
  });
  markMachineReady(app, machine.body.computer.id);
  const denied = await call(base, "/api/onboarding/template", {
    token: other.token, method: "POST",
    body: { templateKey: "T1", computerId: machine.body.computer.id },
  });
  assert.equal(denied.status, 404);
  assert.equal(denied.body.code, "computer_not_found");
});

test("设备码 authorize：8 位无歧义码落库，格式 XXXX-XXXX", async (t) => {
  const { app, base } = await setup(t);
  assert.equal(normalizeUserCode(" abcd 2345 "), "ABCD-2345");
  const issued = await call(base, "/api/auth/device/authorize", {
    ip: "10.20.0.1", method: "POST", body: {},
  });
  assert.equal(issued.status, 201);
  assert.match(issued.body.userCode, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  const row = app.db.prepare("SELECT * FROM device_grant WHERE device_code=?").get(issued.body.deviceCode);
  assert.equal(row.status, "pending");
  assert.equal(row.user_code, issued.body.userCode);
  assert.equal(row.initiator_ip, "10.20.0.1");
});

test("设备码 R-01：requests 只列同 IP（admin 全部），跨 IP 批准需 manual", async (t) => {
  const { app, base } = await setup(t);
  const victim = await newUser(base, "10.21.0.1");
  const attacker = await newUser(base, "10.21.0.2");
  const grant = await call(base, "/api/auth/device/authorize", { ip: "10.21.0.1", method: "POST", body: {} });

  const visibleToOwner = await call(base, "/api/auth/device/requests", { token: victim.token, ip: "10.21.0.1" });
  assert.equal(visibleToOwner.body.requests.some((item) => item.userCode === grant.body.userCode), true);

  const visibleToAttacker = await call(base, "/api/auth/device/requests", { token: attacker.token, ip: "10.21.0.2" });
  assert.equal(visibleToAttacker.body.requests.some((item) => item.userCode === grant.body.userCode), false);

  // 越权批准：不同 IP 且无 manual → 403；带码 manual → 允许（码即凭证）。
  const denied = await call(base, "/api/auth/device/approve", {
    token: attacker.token, ip: "10.21.0.2", method: "POST", body: { userCode: grant.body.userCode },
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, "device_scope_mismatch");

  const manual = await call(base, "/api/auth/device/approve", {
    token: attacker.token, ip: "10.21.0.2", method: "POST",
    body: { userCode: grant.body.userCode, manual: true },
  });
  assert.equal(manual.status, 200);
  const row = app.db.prepare("SELECT * FROM device_grant WHERE device_code=?").get(grant.body.deviceCode);
  assert.equal(row.status, "approved");
  assert.equal(row.approved_by, attacker.userId);
});

test("设备码 token：pending → approved → consumed，过期报 expired_token", async (t) => {
  const { app, base } = await setup(t);
  const user = await newUser(base, "10.22.0.1");
  const grant = await call(base, "/api/auth/device/authorize", { ip: "10.22.0.1", method: "POST", body: {} });

  const pending = await call(base, "/api/auth/device/token", {
    ip: "10.22.0.1", method: "POST", body: { deviceCode: grant.body.deviceCode },
  });
  assert.equal(pending.status, 400);
  assert.equal(pending.body.code, "authorization_pending");

  await call(base, "/api/auth/device/approve", {
    token: user.token, ip: "10.22.0.1", method: "POST", body: { userCode: grant.body.userCode },
  });
  const issued = await call(base, "/api/auth/device/token", {
    ip: "10.22.0.1", method: "POST", body: { deviceCode: grant.body.deviceCode },
  });
  assert.equal(issued.status, 200);
  assert.equal(issued.body.userId, user.userId);
  assert.ok(issued.body.accessToken);

  const consumed = await call(base, "/api/auth/device/token", {
    ip: "10.22.0.1", method: "POST", body: { deviceCode: grant.body.deviceCode },
  });
  assert.equal(consumed.status, 400);
  assert.equal(consumed.body.code, "invalid_grant");

  const expired = await call(base, "/api/auth/device/authorize", { ip: "10.22.0.1", method: "POST", body: {} });
  app.db.prepare("UPDATE device_grant SET expires_at=? WHERE device_code=?")
    .run(new Date(Date.now() - 1000).toISOString(), expired.body.deviceCode);
  const stale = await call(base, "/api/auth/device/token", {
    ip: "10.22.0.1", method: "POST", body: { deviceCode: expired.body.deviceCode },
  });
  assert.equal(stale.status, 400);
  assert.equal(stale.body.code, "expired_token");
});

test("设备码 R-04：approve 每 IP 10 次/分，错误 5 次/10 分锁定账号", async (t) => {
  const { app, base } = await setup(t);
  const user = await newUser(base, "10.23.0.1");
  // 5 次不存在的码 → 第 6 次进入锁定。
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const miss = await call(base, "/api/auth/device/approve", {
      token: user.token, ip: "10.23.0.1", method: "POST", body: { userCode: "ZZZZ-ZZZZ" },
    });
    assert.equal(miss.status, 404);
  }
  const blocked = await call(base, "/api/auth/device/approve", {
    token: user.token, ip: "10.23.0.1", method: "POST", body: { userCode: "ZZZZ-ZZZZ" },
  });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.code, "too_many_failed_attempts");

  // 独立 IP 验证每分钟 10 次上限（每码只批准一次，不触发账号失败锁定）。
  const other = await newUser(base, "10.23.0.3");
  let last = null;
  for (let attempt = 0; attempt < 11; attempt += 1) {
    const grant = await call(base, "/api/auth/device/authorize", {
      ip: "10.23.0.2", method: "POST", body: {},
    });
    last = await call(base, "/api/auth/device/approve", {
      token: other.token, ip: "10.23.0.2", method: "POST", body: { userCode: grant.body.userCode },
    });
  }
  assert.equal(last.status, 429);
  assert.equal(last.body.code, "rate_limited");
});
