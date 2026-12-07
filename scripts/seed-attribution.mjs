#!/usr/bin/env node
// 运营看板造数：模拟一批带 UTM/来源的注册，覆盖 CN/US 两国与三个渠道。
// 同时造「有效（已绑定机器）」与「激活（已发消息）」样本，便于看板/CSV 与手写 SQL 对账。
//
// 用法：
//   DATA_DIR=/tmp/agora-p057-e2e/data node scripts/seed-attribution.mjs
//   DATA_DIR=/tmp/agora-p057-e2e/data node scripts/seed-attribution.mjs --cleanup
//
// 造的账号统一以 seed-attribution+ 开头，--cleanup 只删这些账号及其成员/机器/消息，不动真实数据。
import crypto from "node:crypto";

import { hashPassword } from "../src/auth.js";
import { GENERAL_CHANNEL_ID } from "../src/channels.js";
import { config } from "../src/config.js";
import { openDatabase } from "../src/db.js";

const MARKER = "seed-attribution+";
const SEED_PASSWORD = "Seed-Pass-2026";

// 6 个样本：3 个渠道 × 2 个国家，其中 4 个绑定机器（effective）、3 个发过言（activated）。
const SAMPLES = [
  {
    name: "zhihu-cn-1", country: "CN", utm: { source: "zhihu", medium: "cpc", campaign: "p0-launch", content: "answer" },
    referrer: "https://zhuanlan.zhihu.com/p/123456", landing: "/", computer: true, activate: true,
  },
  {
    name: "zhihu-cn-2", country: "CN", utm: { source: "zhihu", medium: "organic", campaign: "p0-launch" },
    referrer: "https://www.zhihu.com/question/1", landing: "/en", computer: false, activate: false,
  },
  {
    name: "weibo-cn-1", country: "CN", utm: { source: "weibo", medium: "cpc", campaign: "p0-launch" },
    referrer: "https://weibo.com/1/abc", landing: "/", computer: true, activate: true,
  },
  {
    name: "weibo-us-1", country: "US", utm: { source: "weibo", medium: "social", campaign: "p0-launch" },
    referrer: "https://m.weibo.cn/status/1", landing: "/", computer: false, activate: false,
  },
  {
    name: "x-us-1", country: "US", utm: { source: "x", medium: "social", campaign: "p0-launch" },
    referrer: "https://x.com/agora/status/1", landing: "/en", computer: true, activate: true,
  },
  {
    name: "x-cn-1", country: "CN", utm: { source: "x", medium: "social", campaign: "p0-launch" },
    referrer: "https://twitter.com/agora/status/2", landing: "/", computer: true, activate: false,
  },
];

const db = openDatabase();
const cleanup = process.argv.includes("--cleanup");

function seedMemberIds() {
  return db.prepare(
    "SELECT id FROM member WHERE id IN (SELECT member_id FROM account WHERE username LIKE ?)",
  ).all(`${MARKER}%`).map((row) => row.id);
}

function remove() {
  const memberIds = seedMemberIds();
  const placeholders = memberIds.map(() => "?").join(",");
  db.exec("BEGIN IMMEDIATE");
  try {
    if (memberIds.length) {
      db.prepare(`DELETE FROM message WHERE sender_id IN (${placeholders})`).run(...memberIds);
      db.prepare(`DELETE FROM channel_member WHERE member_id IN (${placeholders})`).run(...memberIds);
      db.prepare(`DELETE FROM computer WHERE owner_id IN (${placeholders})`).run(...memberIds);
    }
    const accounts = db.prepare("DELETE FROM account WHERE username LIKE ?").run(`${MARKER}%`).changes;
    if (memberIds.length) db.prepare(`DELETE FROM member WHERE id IN (${placeholders})`).run(...memberIds);
    db.exec("COMMIT");
    console.log(`[seed] 已清理 ${accounts} 个造数账号、${memberIds.length} 个成员`);
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function ensureSeedMember(id, name, createdAt, email) {
  db.prepare(
    `INSERT INTO member (id, server_id, kind, name, display_name, role, email, status, created_at)
     VALUES (?, ?, 'human', ?, ?, 'member', ?, 'active', ?)
     ON CONFLICT(id) DO UPDATE SET
       name=excluded.name, display_name=excluded.display_name,
       email=excluded.email, status=excluded.status, created_at=excluded.created_at`,
  ).run(id, config.serverId, name, name, email, createdAt);
}

function ensureSeedAccount(id, username, memberId, createdAt, sample) {
  db.prepare(
    `INSERT INTO account
       (id, username, password_hash, role, member_id, created_at, source,
        utm_source, utm_medium, utm_campaign, utm_content, utm_term,
        referrer, landing_path, signup_ip_country, signup_ip_hash)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       created_at=excluded.created_at, source=excluded.source,
       utm_source=excluded.utm_source, utm_medium=excluded.utm_medium,
       utm_campaign=excluded.utm_campaign, utm_content=excluded.utm_content,
       utm_term=excluded.utm_term, referrer=excluded.referrer,
       landing_path=excluded.landing_path, signup_ip_country=excluded.signup_ip_country,
       signup_ip_hash=excluded.signup_ip_hash`,
  ).run(
    id, username, hashPassword(SEED_PASSWORD), "member", memberId, createdAt,
    `utm:${sample.utm.source}`,
    sample.utm.source, sample.utm.medium ?? null, sample.utm.campaign ?? null,
    sample.utm.content ?? null, sample.utm.term ?? null,
    sample.referrer, sample.landing, sample.country,
    crypto.createHash("sha256").update(`${MARKER}${sample.name}`).digest("hex"),
  );
}

function ensureComputer(memberId, name, createdAt) {
  const existing = db.prepare("SELECT id FROM computer WHERE owner_id=?").get(memberId);
  if (existing) {
    db.prepare("UPDATE computer SET api_key_hash=COALESCE(api_key_hash, ?) WHERE id=?")
      .run(`seed-${existing.id}`, existing.id);
    return;
  }
  const id = crypto.randomUUID();
  db.prepare(
    `INSERT INTO computer (id, server_id, owner_id, name, display_name, api_key_hash, ready_at, created_at, last_seen_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  ).run(id, config.serverId, memberId, name, name, `seed-${id}`, createdAt, createdAt, createdAt);
}

function ensureActivationMessage(memberId) {
  const channel = db.prepare("SELECT id FROM channel WHERE id=?").get(GENERAL_CHANNEL_ID);
  if (!channel) return false;
  const exists = db.prepare(
    "SELECT 1 FROM message WHERE channel_id=? AND sender_id=? AND sender_type='human' LIMIT 1",
  ).get(channel.id, memberId);
  if (exists) return true;
  db.prepare(
    "INSERT OR IGNORE INTO channel_member (channel_id, member_id, role, joined_at) VALUES (?,?,'member',?)",
  ).run(channel.id, memberId, new Date().toISOString());
  const seq = db.prepare(
    "UPDATE channel SET seq_counter = seq_counter + 1 WHERE id=? RETURNING seq_counter",
  ).get(channel.id).seq_counter;
  db.prepare(
    `INSERT INTO message (id, channel_id, seq, sender_id, sender_type, content, created_at)
     VALUES (?,?,?,?,'human',?,?)`,
  ).run(crypto.randomUUID(), channel.id, seq, memberId, "seed-attribution: 造数消息", new Date().toISOString());
  return true;
}

if (cleanup) {
  remove();
  db.close();
  process.exit(0);
}

const now = Date.now();
db.exec("BEGIN IMMEDIATE");
try {
  SAMPLES.forEach((sample, index) => {
    const memberId = `seed-member-${sample.name}`;
    const accountId = `seed-${sample.name}`;
    const createdAt = new Date(now - (index + 1) * 5 * 60_000).toISOString();
    ensureSeedMember(memberId, `seed-${sample.name}`, createdAt, `${MARKER}${sample.name}@example.test`);
    ensureSeedAccount(accountId, `${MARKER}${sample.name}@example.test`, memberId, createdAt, sample);
    if (sample.computer) ensureComputer(memberId, `seed-${sample.name}-mac`, createdAt);
    if (sample.activate && !ensureActivationMessage(memberId)) {
      console.warn(`[seed] 未找到 #ALL 频道，跳过激活消息：${sample.name}`);
    }
  });
  db.exec("COMMIT");
  console.log(`[seed] 已写入 ${SAMPLES.length} 个造数注册（${new Set(SAMPLES.map((s) => s.utm.source)).size} 个渠道，CN/US 两国）`);
  console.log(`[seed] 账号密码统一为 ${SEED_PASSWORD}，邮箱前缀 ${MARKER}，清理：node scripts/seed-attribution.mjs --cleanup`);
} catch (error) {
  db.exec("ROLLBACK");
  throw error;
} finally {
  db.close();
}
