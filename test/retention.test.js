// 隐私保留期：注册满 180 天清除 IP 派生与来源页面明细，保留 utm/source 与账号。
import test from "node:test";
import assert from "node:assert/strict";

import { openDatabase, migrate } from "../src/db.js";
import { purgeSignupAttribution, RETENTION_DAYS } from "../src/retention.js";

function setup() {
  const db = openDatabase({ path: ":memory:" });
  migrate(db);
  const insert = db.prepare(
    `INSERT INTO account
      (id, username, password_hash, role, member_id, created_at, source,
       utm_source, utm_medium, utm_campaign, utm_content, utm_term,
       referrer, landing_path, signup_ip_hash, signup_ip_country)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  return { db, insert };
}

const NOW = Date.parse("2026-12-07T00:00:00.000Z");
const OLD = new Date(NOW - (RETENTION_DAYS + 1) * 86400e3).toISOString();
const FRESH = new Date(NOW - 10 * 86400e3).toISOString();

function row(db, id) {
  return db.prepare("SELECT * FROM account WHERE id=?").get(id);
}

test("满 180 天清除 IP 派生与来源明细，utm/source 保留", () => {
  const { db, insert } = setup();
  try {
    insert.run("old", "old@example.com", "h", "member", "m1", OLD, "utm:zhihu",
      "zhihu", "cpc", "launch", "c1", "t1", "zhuanlan.zhihu.com/p/1", "/en", "abc123", "CN");
    assert.equal(purgeSignupAttribution(db, { now: NOW }), 1);

    const kept = row(db, "old");
    assert.equal(kept.signup_ip_hash, null);
    assert.equal(kept.signup_ip_country, null);
    assert.equal(kept.referrer, null);
    assert.equal(kept.landing_path, null);
    assert.equal(kept.utm_source, "zhihu");
    assert.equal(kept.utm_medium, "cpc");
    assert.equal(kept.utm_campaign, "launch");
    assert.equal(kept.source, "utm:zhihu");

    // 幂等：再跑不重复计数
    assert.equal(purgeSignupAttribution(db, { now: NOW }), 0);
  } finally {
    db.close();
  }
});

test("未满 180 天的账号不动；没有明细的账号不计数", () => {
  const { db, insert } = setup();
  try {
    insert.run("fresh", "fresh@example.com", "h", "member", "m2", FRESH, "direct",
      null, null, null, null, null, "zhihu.com/q/1", "/", "def456", "US");
    insert.run("bare", "bare@example.com", "h", "member", "m3", OLD, "direct",
      null, null, null, null, null, null, null, null, null);

    assert.equal(purgeSignupAttribution(db, { now: NOW }), 0);
    const fresh = row(db, "fresh");
    assert.equal(fresh.signup_ip_hash, "def456");
    assert.equal(fresh.referrer, "zhihu.com/q/1");
    assert.equal(fresh.landing_path, "/");
  } finally {
    db.close();
  }
});
