// 注册来源归因（P0-1）：字段归一化、XFF 取真实 IP、注册落库、存量回填。
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

// config 在首次 import 时读环境：盐必须在加载 src 之前就位。
process.env.SIGNUP_IP_SALT = "test-signup-salt";

const { createApp } = await import("../src/index.js");
const { getClientIp, normalizeIp } = await import("../src/requestIp.js");
const { openDatabase, migrate } = await import("../src/db.js");
const {
  buildSignupFields,
  hashSignupIp,
  matchReferrerDomain,
  normalizeLandingPath,
  normalizeReferrer,
  normalizeSource,
  sanitizeUtm,
} = await import("../src/attribution.js");

async function setup(t) {
  const app = createApp({ dbPath: ":memory:" });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}

async function register(base, email, attribution, headers = {}) {
  const response = await fetch(`${base}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ email, password: "password123", displayName: "U", acceptedTerms: true, attribution }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

function accountRow(app, email) {
  return app.db.prepare("SELECT * FROM account WHERE username=?").get(email);
}

test("UTM 归一化：小写、空白转 -, 非法字符剔除、200 截断", () => {
  assert.equal(sanitizeUtm(" Zhihu "), "Zhihu");
  assert.equal(sanitizeUtm("a".repeat(300)).length, 200);
  // 只剔除控制字符；可打印字符保留原值，归一化由 source 的 slug 规则兜底
  assert.equal(sanitizeUtm("<>\"'"), "<>\"'");
  assert.equal(sanitizeUtm("\n\t "), null);
  assert.equal(sanitizeUtm(null), null);

  assert.equal(normalizeSource({ utmSource: "Zhihu" }), "utm:zhihu");
  assert.equal(normalizeSource({ utmSource: "Hacker News" }), "utm:hacker-news");
  assert.equal(normalizeSource({ utmSource: "知乎<>" }), "utm:unknown");
  assert.equal(normalizeSource({ utmSource: "a".repeat(300) }).length, "utm:".length + 64);
});

test("source 优先级：utm > 邀请码(referral) > referrer 白名单 > direct", () => {
  assert.equal(normalizeSource({ utmSource: "zhihu", inviteCode: "abc", referrer: "https://x.com/a" }), "utm:zhihu");
  assert.equal(normalizeSource({ inviteCode: "abc", referrer: "https://x.com/a" }), "referral");
  assert.equal(normalizeSource({ inviteCode: "  " }), "direct");
  assert.equal(normalizeSource({ referrer: "https://zhuanlan.zhihu.com/p/1" }), "ref:zhihu.com");
  assert.equal(normalizeSource({ referrer: "https://www.x.com/someone" }), "ref:x.com");
  assert.equal(normalizeSource({ referrer: "https://unknown.example.com/a" }), "direct");
  assert.equal(normalizeSource({}), "direct");
});

test("referrer 只存域名+路径（去 query/hash），landing_path 只收路径", () => {
  assert.equal(normalizeReferrer("https://zhihu.com/question/1?x=1#frag"), "zhihu.com/question/1");
  assert.equal(normalizeReferrer("zhihu.com"), "zhihu.com");
  assert.equal(normalizeReferrer("https://zhihu.com/"), "zhihu.com");
  assert.equal(normalizeReferrer("not a url"), null);
  assert.ok(normalizeReferrer(`https://x.com/${"a".repeat(600)}`).length <= 512);

  assert.equal(normalizeLandingPath("/"), "/");
  assert.equal(normalizeLandingPath("/en"), "/en");
  assert.equal(normalizeLandingPath("https://ai-town.cn/en?utm_source=x"), "/en");
  assert.equal(normalizeLandingPath("en"), null);
  assert.equal(matchReferrerDomain("https://news.ycombinator.com/item?id=1"), "news.ycombinator.com");
});

test("IP 哈希：HMAC-SHA256 加盐，无盐不落值", () => {
  const expected = crypto.createHmac("sha256", "s1").update("203.0.113.9").digest("hex");
  assert.equal(hashSignupIp("203.0.113.9", "s1"), expected);
  assert.equal(hashSignupIp("203.0.113.9", "s2").length, 64);
  assert.notEqual(hashSignupIp("203.0.113.9", "s1"), hashSignupIp("203.0.113.9", "s2"));
  assert.equal(hashSignupIp("203.0.113.9", ""), null);
  assert.equal(hashSignupIp("", "s1"), null);
});

test("buildSignupFields 组装 account 归因列", () => {
  const fields = buildSignupFields(
    { utmSource: "zhihu", referrer: "https://v2ex.com/t/1", landingPath: "/en" },
    { ip: "203.0.113.9", country: "us", salt: "s1" },
  );
  assert.deepEqual(fields, {
    utm_source: "zhihu",
    utm_medium: null,
    utm_campaign: null,
    utm_content: null,
    utm_term: null,
    source: "utm:zhihu",
    referrer: "v2ex.com/t/1",
    landing_path: "/en",
    signup_ip_country: "US",
    signup_ip_hash: crypto.createHmac("sha256", "s1").update("203.0.113.9").digest("hex"),
  });
  assert.equal(buildSignupFields({}, { ip: "127.0.0.1", country: "not-a-country", salt: "" }).source, "direct");
});

test("getClientIp：仅可信代理采信 XFF，伪造值被真实对端覆盖", () => {
  const env = { TRUSTED_PROXIES: "127.0.0.1,::1" };
  assert.equal(normalizeIp("::ffff:127.0.0.1"), "127.0.0.1");
  // 直连且对端不可信：忽略 XFF
  assert.equal(
    getClientIp({ socket: { remoteAddress: "203.0.113.9" }, headers: { "x-forwarded-for": "1.2.3.4" } }, env),
    "203.0.113.9",
  );
  // 可信代理：取最右侧非可信跳
  assert.equal(
    getClientIp({ socket: { remoteAddress: "127.0.0.1" }, headers: { "x-forwarded-for": "1.2.3.4, 203.0.113.9" } }, env),
    "203.0.113.9",
  );
  assert.equal(
    getClientIp({ socket: { remoteAddress: "127.0.0.1" }, headers: { "x-forwarded-for": "203.0.113.9, 127.0.0.1" } }, env),
    "203.0.113.9",
  );
  assert.equal(getClientIp({ socket: { remoteAddress: "127.0.0.1" }, headers: {} }, env), "127.0.0.1");
  // 显式无可信代理
  assert.equal(
    getClientIp(
      { socket: { remoteAddress: "127.0.0.1" }, headers: { "x-forwarded-for": "1.2.3.4" } },
      { TRUSTED_PROXIES: "" },
    ),
    "127.0.0.1",
  );
});

test("注册带 UTM：原值 + source + referrer + landing_path + IP 哈希落库，不存明文 IP", async (t) => {
  const { app, base } = await setup(t);
  const result = await register(base, "utm@example.com", {
    utmSource: "zhihu",
    utmMedium: "cpc",
    utmCampaign: "launch",
    referrer: "https://zhuanlan.zhihu.com/p/1?from=feed",
    landingPath: "/",
  });
  assert.equal(result.status, 201);

  const row = accountRow(app, "utm@example.com");
  assert.equal(row.utm_source, "zhihu");
  assert.equal(row.utm_medium, "cpc");
  assert.equal(row.utm_campaign, "launch");
  assert.equal(row.source, "utm:zhihu");
  assert.equal(row.referrer, "zhuanlan.zhihu.com/p/1");
  assert.equal(row.landing_path, "/");
  assert.equal(row.signup_ip_country, null); // 无地区库时降级为空
  assert.equal(row.signup_ip_hash, crypto.createHmac("sha256", "test-signup-salt").update("127.0.0.1").digest("hex"));

  // 明文 IP 不落任何列
  assert.ok(!Object.values(row).includes("127.0.0.1"));
});

test("注册归因：XFF 取真实 IP、邀请码、referrer 白名单、direct、伪造顶层 utm", async (t) => {
  const { app, base } = await setup(t);

  await register(base, "xff@example.com", { utmSource: "v2ex" }, { "X-Forwarded-For": "203.0.113.9" });
  const xff = accountRow(app, "xff@example.com");
  assert.equal(
    xff.signup_ip_hash,
    crypto.createHmac("sha256", "test-signup-salt").update("203.0.113.9").digest("hex"),
  );

  await register(base, "invite@example.com", { inviteCode: "friend" });
  assert.equal(accountRow(app, "invite@example.com").source, "referral");

  await register(base, "ref@example.com", { referrer: "https://www.zhihu.com/question/9" });
  const ref = accountRow(app, "ref@example.com");
  assert.equal(ref.source, "ref:zhihu.com");
  assert.equal(ref.referrer, "www.zhihu.com/question/9");

  await register(base, "direct@example.com", undefined);
  assert.equal(accountRow(app, "direct@example.com").source, "direct");

  // 顶层 utm_source（非 attribution 结构）不采信
  const forged = await fetch(`${base}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "forged@example.com", password: "password123", acceptedTerms: true, utm_source: "evil" }),
  });
  assert.equal(forged.status, 201);
  const forgedRow = accountRow(app, "forged@example.com");
  assert.equal(forgedRow.source, "direct");
  assert.equal(forgedRow.utm_source, null);

  // 非法 attribution 类型不报错
  const weird = await register(base, "weird@example.com", "utm_source=evil");
  assert.equal(weird.status, 201);
  assert.equal(accountRow(app, "weird@example.com").source, "direct");
});

test("迁移：存量成员账号回填 seed，已有来源与 admin 不动，可重复执行", () => {
  const db = openDatabase({ path: ":memory:" });
  try {
    const insert = db.prepare(
      "INSERT INTO account (id,username,password_hash,role,member_id,created_at,source) VALUES (?,?,?,?,?,?,?)",
    );
    insert.run("legacy-member", "legacy@example.com", "h", "member", "m1", "2026-01-01T00:00:00.000Z", null);
    insert.run("legacy-attributed", "attr@example.com", "h", "member", "m2", "2026-01-02T00:00:00.000Z", "utm:zhihu");
    insert.run("legacy-admin", "admin@example.com", "h", "admin", "m3", "2026-01-03T00:00:00.000Z", null);

    db.exec("PRAGMA user_version = 17");
    migrate(db);

    assert.equal(db.prepare("SELECT source FROM account WHERE id=?").get("legacy-member").source, "seed");
    assert.equal(db.prepare("SELECT source FROM account WHERE id=?").get("legacy-attributed").source, "utm:zhihu");
    assert.equal(db.prepare("SELECT source FROM account WHERE id=?").get("legacy-admin").source, null);

    // 重复执行不覆盖
    db.exec("PRAGMA user_version = 17");
    migrate(db);
    assert.equal(db.prepare("SELECT source FROM account WHERE id=?").get("legacy-member").source, "seed");
  } finally {
    db.close();
  }
});
