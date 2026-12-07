// 公网注册频控：单 IP 滚动 24h 成功注册上限（分钟上限在此文件放宽）。
import test from "node:test";
import assert from "node:assert/strict";

process.env.SIGNUP_RATE_PER_MINUTE = "100";
process.env.SIGNUP_DAILY_LIMIT = "2";

const { createApp } = await import("../src/index.js");

async function setup(t) {
  const app = createApp({ dbPath: ":memory:" });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  return { base: `http://127.0.0.1:${app.server.address().port}` };
}

function register(base, email) {
  return fetch(`${base}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "password123", acceptedTerms: true }),
  }).then(async (response) => ({ status: response.status, body: await response.json() }));
}

test("registration enforces a rolling 24h cap per IP", async (t) => {
  const { base } = await setup(t);
  assert.equal((await register(base, "day1@example.com")).status, 201);
  assert.equal((await register(base, "day2@example.com")).status, 201);
  const blocked = await register(base, "day3@example.com");
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.code, "signup_limit_reached");
});
