import crypto from "node:crypto";
import { humanAvatarValue } from "./avatars.js";
import { config } from "./config.js";
import { ensureGeneral, syncGeneralMembers } from "./channels.js";
import { now, withTransaction } from "./db.js";
import { json, parseJson } from "./http.js";
import { uuid } from "./ids.js";
import { getMemberById, getMemberByName, upsertMember } from "./members.js";
import { getClientIp } from "./requestIp.js";
import { lookupCountry } from "./geoip.js";
import { buildSignupFields } from "./attribution.js";
import { resetAccountPassword } from "./accountReset.js";

// ---- 密码与会话凭证 -------------------------------------------------------

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 天，活跃即续期
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password, stored) {
  const [scheme, salt, hash] = String(stored || "").split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const candidate = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(hash, "hex");
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

export function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

// ---- device login JWT（真 HMAC-SHA256，密钥 AUTH_SECRET） ------------------

export function signDeviceJwt(payload, ttlSeconds = 3600) {
  const timestamp = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ ...payload, iat: timestamp, exp: timestamp + ttlSeconds })).toString("base64url");
  const signature = crypto.createHmac("sha256", config.authSecret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${signature}`;
}

export function verifyDeviceJwt(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  const [header, body, signature] = parts;
  const expected = crypto.createHmac("sha256", config.authSecret).update(`${header}.${body}`).digest("base64url");
  const actual = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  if (actual.length !== wanted.length || !crypto.timingSafeEqual(actual, wanted)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (payload?.type !== "access" || !payload.sub) return null;
    if (typeof payload.exp === "number" && payload.exp * 1000 < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

// device accessToken → 与 resolveSession 同形状的请求上下文（批准者身份）。
export function resolveDeviceSession(db, token) {
  const payload = verifyDeviceJwt(token);
  if (!payload) return null;
  const member = getMemberById(db, payload.sub);
  if (!member || member.kind !== "human" || member.deleted_at) return null;
  const account = db.prepare("SELECT * FROM account WHERE member_id=?").get(member.id);
  if (!account || account.disabled_at) return null;
  return {
    accountId: account.id,
    username: account.username,
    role: account.role,
    humanId: member.id,
    member,
  };
}

function authError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

// ---- 账号 -----------------------------------------------------------------

export function getAccountByUsername(db, username) {
  return db.prepare("SELECT * FROM account WHERE lower(username)=lower(?)").get(String(username || "").trim());
}

export function getAccountById(db, id) {
  return db.prepare("SELECT * FROM account WHERE id=?").get(id);
}

export function createSession(db, accountId) {
  const token = crypto.randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  db.prepare("INSERT INTO session (token_hash,account_id,expires_at,created_at) VALUES (?,?,?,?)")
    .run(hashToken(token), accountId, expiresAt, now());
  return { token, expiresAt };
}

export function resolveSession(db, token) {
  if (!token) return null;
  const row = db.prepare(
    `SELECT s.account_id, s.expires_at, a.username, a.role, a.member_id, a.disabled_at
     FROM session s JOIN account a ON a.id = s.account_id WHERE s.token_hash=?`,
  ).get(hashToken(token));
  if (!row) return null;
  if (row.disabled_at) return null;
  if (Date.parse(row.expires_at) <= Date.now()) {
    db.prepare("DELETE FROM session WHERE token_hash=?").run(hashToken(token));
    return null;
  }
  const member = getMemberById(db, row.member_id);
  if (!member) return null;
  // 滑动续期：活跃会话始终保有一个完整的 7 天窗口。
  db.prepare("UPDATE session SET expires_at=? WHERE token_hash=?")
    .run(new Date(Date.now() + SESSION_TTL_MS).toISOString(), hashToken(token));
  return {
    accountId: row.account_id,
    username: row.username,
    role: row.role,
    humanId: member.id,
    member,
  };
}

export function destroySession(db, token) {
  if (!token) return;
  db.prepare("DELETE FROM session WHERE token_hash=?").run(hashToken(token));
}

export function login(db, username, password) {
  const account = getAccountByUsername(db, username);
  if (!account || !verifyPassword(password, account.password_hash)) {
    throw authError(401, "invalid_credentials", "用户名或密码错误");
  }
  if (account.disabled_at) throw authError(403, "account_disabled", "账号已被禁用");
  const member = getMemberById(db, account.member_id);
  if (!member) throw authError(403, "account_disabled", "账号身份缺失");
  const session = createSession(db, account.id);
  return {
    ...session,
    accountId: account.id,
    username: account.username,
    role: account.role,
    humanId: member.id,
    account,
    member,
  };
}

// 注册：邮箱即登录用户名（内网自助注册，不校验邮箱真实性，admin 可禁用）。
// signup 为归因列（buildSignupFields 产出）；admin 代建账号不传，落 seed 便于
// 报表与真实注册渠道区分。
export function registerUser(db, { email, password, displayName, signup = null }) {
  const normalizedEmail = String(email || "").trim().toLowerCase();
  if (!EMAIL_PATTERN.test(normalizedEmail)) {
    throw authError(400, "invalid_email", "请输入有效的邮箱地址");
  }
  if (typeof password !== "string" || password.length < 8) {
    throw authError(400, "weak_password", "密码至少 8 位");
  }
  if (getAccountByUsername(db, normalizedEmail)) {
    throw authError(409, "email_taken", "该邮箱已注册");
  }
  const attribution = signup || { source: "seed" };
  return withTransaction(db, () => {
    const member = upsertMember(db, {
      kind: "human",
      name: normalizedEmail,
      displayName: String(displayName || "").trim() || normalizedEmail.split("@")[0],
      email: normalizedEmail,
      role: "member",
    });
    const account = {
      id: uuid(),
      username: normalizedEmail,
      password_hash: hashPassword(password),
      role: "member",
      member_id: member.id,
      created_at: now(),
    };
    db.prepare(
      `INSERT INTO account (id,username,password_hash,role,member_id,created_at,
         utm_source,utm_medium,utm_campaign,utm_content,utm_term,source,referrer,
         landing_path,signup_ip_country,signup_ip_hash)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      account.id, account.username, account.password_hash, account.role, account.member_id, account.created_at,
      attribution.utm_source ?? null,
      attribution.utm_medium ?? null,
      attribution.utm_campaign ?? null,
      attribution.utm_content ?? null,
      attribution.utm_term ?? null,
      attribution.source ?? null,
      attribution.referrer ?? null,
      attribution.landing_path ?? null,
      attribution.signup_ip_country ?? null,
      attribution.signup_ip_hash ?? null,
    );
    // 每个新用户一个独立世界：本人 + 专属 #ALL。
    ensureGeneral(db, member.id);
    syncGeneralMembers(db, member.id);
    const session = createSession(db, account.id);
    return {
      ...session,
      accountId: account.id,
      username: account.username,
      role: account.role,
      humanId: member.id,
      account,
      member,
    };
  });
}

// 首个 admin：绑定真实存在的人类身份，缺省密码首启随机生成。
// 存量库人类 id 可能与 config.humanId 不一致（upsertMember 按 name 冲突复用旧行 id），
// 盲绑会导致 admin 指向不存在的成员（身份分裂），故以实际 seed 出的人类为准。
export function ensureAdminAccount(db) {
  const resolveHumanId = () => {
    if (getMemberById(db, config.humanId)) return config.humanId;
    return getMemberByName(db, config.humanName, null)?.id || config.humanId;
  };
  const existing = db.prepare("SELECT * FROM account WHERE role='admin' ORDER BY created_at LIMIT 1").get();
  if (existing) {
    // 存量脏绑定自愈：绑定的成员已不存在时重新指向真实人类身份。
    if (!getMemberById(db, existing.member_id)) {
      db.prepare("UPDATE account SET member_id=? WHERE id=?").run(resolveHumanId(), existing.id);
    }
    return { username: existing.username, password: null, created: false };
  }
  const password = config.adminPassword || crypto.randomBytes(9).toString("base64url");
  const username = config.adminUsername;
  if (getAccountByUsername(db, username)) {
    throw authError(500, "admin_username_conflict", `ADMIN_USERNAME "${username}" 已被占用`);
  }
  db.prepare(
    "INSERT INTO account (id,username,password_hash,role,member_id,created_at) VALUES (?,?,?,?,?,?)",
  ).run(uuid(), username, hashPassword(password), "admin", resolveHumanId(), now());
  return { username, password, created: true };
}

// ---- admin 用户管理 --------------------------------------------------------

function accountView(db, account) {
  const member = getMemberById(db, account.member_id);
  const agentCount = db.prepare(
    "SELECT COUNT(*) AS count FROM member WHERE kind='agent' AND creator_id=? AND deleted_at IS NULL",
  ).get(account.member_id).count;
  return {
    id: account.id,
    username: account.username,
    role: account.role,
    disabled: Boolean(account.disabled_at),
    createdAt: account.created_at,
    memberId: account.member_id,
    displayName: member?.display_name || member?.name || account.username,
    agentCount,
  };
}

export function listAccounts(db) {
  return db.prepare("SELECT * FROM account ORDER BY created_at").all()
    .map((account) => accountView(db, account));
}

function listAccountPage(db, params) {
  const pageSize = Math.max(1, Math.min(100, Math.floor(Number(params.get("pageSize")) || 20)));
  const total = Number(db.prepare("SELECT COUNT(*) AS count FROM account").get().count);
  const page = Math.max(1, Math.min(Math.ceil(total / pageSize), Math.floor(Number(params.get("page")) || 1)));
  const sort = params.get("sort") === "agents" ? "agent_count" : "a.created_at";
  const order = params.get("order") === "asc" ? "ASC" : "DESC";
  const rows = db.prepare(`
    SELECT a.*, m.name AS member_name, m.display_name, COUNT(ag.id) AS agent_count
    FROM account a
    LEFT JOIN member m ON m.id=a.member_id AND m.deleted_at IS NULL
    LEFT JOIN member ag ON ag.creator_id=a.member_id AND ag.kind='agent' AND ag.deleted_at IS NULL
    GROUP BY a.id
    ORDER BY ${sort} ${order}, a.id ASC LIMIT ? OFFSET ?
  `).all(pageSize, (page - 1) * pageSize);
  return { page, pageSize, total, users: rows.map((row) => ({
    id: row.id, username: row.username, role: row.role, disabled: Boolean(row.disabled_at),
    createdAt: row.created_at, memberId: row.member_id,
    displayName: row.display_name || row.member_name || row.username, agentCount: Number(row.agent_count),
  })) };
}

export function adminCreateUser(db, { email, password, displayName, role }) {
  const result = registerUser(db, { email, password, displayName });
  if (role === "admin") {
    db.prepare("UPDATE account SET role='admin' WHERE id=?").run(result.account.id);
    result.account.role = "admin";
  }
  return accountView(db, result.account);
}

export function adminUpdateUser(db, accountId, patch) {
  const account = getAccountById(db, accountId);
  if (!account) throw authError(404, "not_found", "账号不存在");
  if (patch.disabled !== undefined) {
    db.prepare("UPDATE account SET disabled_at=? WHERE id=?")
      .run(patch.disabled ? now() : null, accountId);
    if (patch.disabled) db.prepare("DELETE FROM session WHERE account_id=?").run(accountId);
  }
  if (patch.role !== undefined) {
    if (!["admin", "member"].includes(patch.role)) {
      throw authError(400, "invalid_role", "role 只能是 admin 或 member");
    }
    // 不允许把最后一个 admin 降级，避免管理入口丢失。
    if (account.role === "admin" && patch.role !== "admin") {
      const admins = db.prepare("SELECT COUNT(*) AS count FROM account WHERE role='admin' AND disabled_at IS NULL").get().count;
      if (admins <= 1) throw authError(400, "last_admin", "不能降级最后一个管理员");
    }
    db.prepare("UPDATE account SET role=? WHERE id=?").run(patch.role, accountId);
  }
  if (patch.password !== undefined) {
    if (typeof patch.password !== "string" || patch.password.length < 8) {
      throw authError(400, "weak_password", "密码至少 8 位");
    }
    db.prepare("UPDATE account SET password_hash=? WHERE id=?").run(hashPassword(patch.password), accountId);
    db.prepare("DELETE FROM session WHERE account_id=?").run(accountId);
  }
  if (patch.displayName !== undefined) {
    const name = String(patch.displayName || "").trim();
    if (name) db.prepare("UPDATE member SET display_name=? WHERE id=?").run(name, account.member_id);
  }
  return accountView(db, getAccountById(db, accountId));
}

// ---- HTTP 端点 -------------------------------------------------------------

// 轻量限速：登录按 IP 每分钟 30 次；注册用更严的独立阈值（公网防灌水）。
// key 用 getClientIp：反代下不能再按 127.0.0.1 计数，否则全站共用一个桶。
const rateBuckets = new Map();
function rateLimited(req, limit = 30) {
  const ip = getClientIp(req);
  const minute = Math.floor(Date.now() / 60_000);
  const key = `${ip}:${minute}`;
  const count = (rateBuckets.get(key) || 0) + 1;
  rateBuckets.set(key, count);
  if (rateBuckets.size > 10_000) rateBuckets.clear();
  return count > limit;
}

// 单 IP 滚动 24h 成功注册计数：内存态，重启清零；只记成功注册，拦截尝试不计入。
const DAILY_WINDOW_MS = 24 * 3600 * 1000;
const dailySignups = new Map();
function signupQuotaExceeded(ip, limit) {
  const cutoff = Date.now() - DAILY_WINDOW_MS;
  const stamps = (dailySignups.get(ip) || []).filter((stamp) => stamp > cutoff);
  dailySignups.set(ip, stamps);
  if (dailySignups.size > 10_000) dailySignups.clear();
  return stamps.length >= limit;
}
function recordSignup(ip) {
  const stamps = dailySignups.get(ip) || [];
  stamps.push(Date.now());
  dailySignups.set(ip, stamps);
}

function publicUser(session) {
  return {
    id: session.member.id,
    accountId: session.accountId,
    username: session.username,
    email: session.member.email || session.username,
    name: session.member.name,
    displayName: session.member.display_name || session.member.name,
    role: session.role,
    // 人类头像：预设 ∪ 已上传；未设置返回 null，由前端 Avatar 组件回落首字母。
    avatarUrl: session.member.avatar_url || null,
  };
}

export function createAuthApi({ db }) {
  return async function handleAuthApi(req, res, url, rawBody) {
    const path = url.pathname;

    if (path === "/api/auth/register" && req.method === "POST") {
      const clientIp = getClientIp(req);
      if (rateLimited(req, config.signupRatePerMinute)) {
        json(res, 429, { code: "rate_limited", message: "请求过于频繁，请稍后再试" });
        return true;
      }
      if (signupQuotaExceeded(clientIp, config.signupDailyLimit)) {
        json(res, 429, { code: "signup_limit_reached", message: "该网络今日注册次数已达上限，请明天再试" });
        return true;
      }
      const body = parseJson(rawBody) || {};
      if (body.acceptedTerms !== true) {
        json(res, 400, { code: "terms_required", message: "请先阅读并同意《服务条款》和《隐私政策》" });
        return true;
      }
      const signup = buildSignupFields(body.attribution, {
        ip: clientIp,
        country: await lookupCountry(clientIp),
        salt: config.signupIpSalt,
      });
      const result = registerUser(db, { ...body, signup });
      recordSignup(clientIp);
      json(res, 201, { token: result.token, expiresAt: result.expiresAt, user: publicUser(result) });
      return true;
    }

    if (path === "/api/auth/login" && req.method === "POST") {
      if (rateLimited(req)) {
        json(res, 429, { code: "rate_limited", message: "请求过于频繁，请稍后再试" });
        return true;
      }
      const body = parseJson(rawBody);
      const result = login(db, body?.username, body?.password);
      json(res, 200, { token: result.token, expiresAt: result.expiresAt, user: publicUser(result) });
      return true;
    }

    if (path === "/api/auth/logout" && req.method === "POST") {
      const token = bearerToken(req, url);
      destroySession(db, token);
      json(res, 200, { ok: true });
      return true;
    }

    if (path === "/api/auth/session" && req.method === "GET") {
      json(res, 200, { user: publicUser(req.ctx) });
      return true;
    }

    if (path === "/api/auth/password" && req.method === "POST") {
      const body = parseJson(rawBody);
      const account = getAccountById(db, req.ctx.accountId);
      if (!account || !verifyPassword(body?.currentPassword, account.password_hash)) {
        json(res, 401, { code: "invalid_credentials", message: "当前密码错误" });
        return true;
      }
      if (typeof body?.newPassword !== "string" || body.newPassword.length < 8) {
        json(res, 400, { code: "weak_password", message: "新密码至少 8 位" });
        return true;
      }
      db.prepare("UPDATE account SET password_hash=? WHERE id=?")
        .run(hashPassword(body.newPassword), account.id);
      // 改密后其他会话全部失效，当前会话保留。
      db.prepare("DELETE FROM session WHERE account_id=? AND token_hash<>?")
        .run(account.id, hashToken(bearerToken(req, url)));
      json(res, 200, { ok: true });
      return true;
    }

    // 人类头像自服务：只允许当前登录人改自己的 member.avatar_url；预设 ∪ 已上传 URL
    // 白名单校验在 humanAvatarValue 里，非法 400 invalid_avatar。空串/null = 清空，
    // 前端 Avatar 会回落首字母。字段缺省（undefined）视为请求有误，拒绝。
    if (path === "/api/auth/avatar" && req.method === "PATCH") {
      const body = parseJson(rawBody);
      if (!body || body.avatarUrl === undefined) {
        json(res, 400, { code: "invalid_avatar", message: "avatarUrl is required" });
        return true;
      }
      let next;
      try {
        next = humanAvatarValue(body.avatarUrl);
      } catch (err) {
        json(res, err.statusCode || 400, { code: err.code || "invalid_avatar", message: err.message });
        return true;
      }
      db.prepare("UPDATE member SET avatar_url=? WHERE id=?").run(next, req.ctx.member.id);
      // 同步刷新 session 里的 member 引用，让 publicUser 立即回显新头像（前端不用重取）。
      req.ctx.member.avatar_url = next;
      json(res, 200, { user: publicUser(req.ctx) });
      return true;
    }

    if (path === "/api/admin/users" && req.method === "GET") {
      if (req.ctx.role !== "admin") {
        json(res, 403, { code: "admin_required" });
        return true;
      }
      json(res, 200, url.searchParams.has("page") ? listAccountPage(db, url.searchParams) : { users: listAccounts(db) });
      return true;
    }

    if (path === "/api/admin/users" && req.method === "POST") {
      if (req.ctx.role !== "admin") {
        json(res, 403, { code: "admin_required" });
        return true;
      }
      const body = parseJson(rawBody);
      json(res, 201, { user: adminCreateUser(db, body || {}) });
      return true;
    }

    const userMatch = path.match(/^\/api\/admin\/users\/([^/]+)$/);
    if (userMatch && req.method === "PATCH") {
      if (req.ctx.role !== "admin") {
        json(res, 403, { code: "admin_required" });
        return true;
      }
      const body = parseJson(rawBody);
      json(res, 200, { user: adminUpdateUser(db, decodeURIComponent(userMatch[1]), body || {}) });
      return true;
    }

    const resetMatch = path.match(/^\/api\/admin\/accounts\/([^/]+)\/reset-password$/);
    if (resetMatch && req.method === "POST") {
      if (req.ctx.role !== "admin") {
        json(res, 403, { code: "admin_required" });
        return true;
      }
      const body = parseJson(rawBody);
      try {
        const reset = resetAccountPassword(db, {
          accountId: decodeURIComponent(resetMatch[1]),
          actor: req.ctx.username,
          reason: body?.reason,
        });
        json(res, 200, { ok: true, account: reset.account, temporaryPassword: reset.tempPassword });
      } catch (error) {
        json(res, error.statusCode || 400, { code: error.code || "reset_failed", message: error.message });
      }
      return true;
    }

    return false;
  };
}

export function bearerToken(req, url) {
  const header = req.headers?.authorization || "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (match) return match[1].trim();
  // EventSource 无法带自定义头，SSE 走 ?token=。
  return url?.searchParams?.get("token") || null;
}