import crypto from "node:crypto";
import { resolveDeviceSession, resolveSession, signDeviceJwt } from "./auth.js";
import { config } from "./config.js";
import {
  attachComputer,
  canAttachComputer,
  computerByCredential,
  getComputerByName,
  isVirtualComputer,
} from "./computers.js";
import { now } from "./db.js";
import { getMemberById, listMembers } from "./members.js";
import { json, parseJson } from "./http.js";
import { getClientIp } from "./requestIp.js";
import { bearer } from "./members.js";

const DEVICE_CODE_TTL_MS = 600_000;
// 去掉易混淆字符（I/O/0/1）的 32 字符表，8 位空间 32^8，配 pending 去重（R-02）。
const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function randomUserCode() {
  let raw = "";
  for (let index = 0; index < 8; index += 1) {
    raw += USER_CODE_ALPHABET[crypto.randomInt(USER_CODE_ALPHABET.length)];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

export function normalizeUserCode(value) {
  const raw = String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return raw.length === 8 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : String(value || "").trim().toUpperCase();
}

export function createComputerApi({ db, hub, publicUrl }) {
  // 限速与失败计数是短生命周期的可重建状态，内存即可；grant 本身落库（R-03）。
  const rateBuckets = new Map();
  const approveFailures = new Map();

  function rateLimited(scope, key, limit, windowMs) {
    const bucket = Math.floor(Date.now() / windowMs);
    const bucketKey = `${scope}:${key}:${bucket}`;
    const count = (rateBuckets.get(bucketKey) || 0) + 1;
    rateBuckets.set(bucketKey, count);
    if (rateBuckets.size > 20_000) rateBuckets.clear();
    return count > limit;
  }

  function approveBlocked(accountId) {
    const entry = approveFailures.get(accountId);
    if (!entry) return false;
    if (entry.until < Date.now()) {
      approveFailures.delete(accountId);
      return false;
    }
    return entry.count >= 5;
  }

  function registerApproveFailure(accountId) {
    const entry = approveFailures.get(accountId);
    if (!entry || entry.until < Date.now()) {
      approveFailures.set(accountId, { count: 1, until: Date.now() + 600_000 });
    } else {
      entry.count += 1;
    }
  }

  function uniqueUserCode() {
    const timestamp = now();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const candidate = randomUserCode();
      const clash = db.prepare(
        "SELECT 1 FROM device_grant WHERE user_code=? AND status='pending' AND expires_at>?",
      ).get(candidate, timestamp);
      if (!clash) return candidate;
    }
    return randomUserCode();
  }

  return async function handleComputerApi(req, res, url, rawBody) {
    const path = url.pathname;

    if (path === "/api/auth/device/authorize" && req.method === "POST") {
      const deviceCode = crypto.randomUUID();
      const userCode = uniqueUserCode();
      const createdAt = now();
      const expiresAt = new Date(Date.now() + DEVICE_CODE_TTL_MS).toISOString();
      // 惰性清理过期超过一天的旧 grant，避免表无限增长。
      db.prepare("DELETE FROM device_grant WHERE expires_at < ?")
        .run(new Date(Date.now() - 86_400_000).toISOString());
      // 真授权流：pending 起步，必须由已登录用户在 Web 批准，不再秒批。
      db.prepare(
        `INSERT INTO device_grant (device_code,user_code,initiator_ip,status,created_at,expires_at)
         VALUES (?,?,?,?,?,?)`,
      ).run(deviceCode, userCode, getClientIp(req), "pending", createdAt, expiresAt);
      json(res, 201, {
        deviceCode,
        userCode,
        verificationUri: `${publicUrl}/device`,
        verificationUriComplete: `${publicUrl}/device?code=${encodeURIComponent(userCode)}`,
        expiresIn: 600,
        interval: 1,
      });
      return true;
    }

    // 已登录用户批准设备码（Web 批准入口）；grant 绑定批准者身份。
    // R-01：默认只允许批准「与当前 IP 相同来源」的请求或 admin；跨设备场景
    // 由持码人显式 manual 提交（设备码本身即凭证），见设计 §5。
    if (path === "/api/auth/device/approve" && req.method === "POST") {
      const clientIp = getClientIp(req);
      if (rateLimited("device-approve", clientIp, 10, 60_000)) {
        json(res, 429, { code: "rate_limited", message: "尝试过于频繁，请稍后再试" });
        return true;
      }
      if (approveBlocked(req.ctx.accountId)) {
        json(res, 429, { code: "too_many_failed_attempts", message: "错误次数过多，请 10 分钟后再试" });
        return true;
      }
      const body = parseJson(rawBody);
      const userCode = normalizeUserCode(body?.userCode);
      const grant = db.prepare(
        "SELECT * FROM device_grant WHERE user_code=? AND status='pending' AND expires_at>? ORDER BY created_at LIMIT 1",
      ).get(userCode, now());
      if (!grant) {
        registerApproveFailure(req.ctx.accountId);
        json(res, 404, { code: "invalid_user_code", message: "no pending device request matches this code" });
        return true;
      }
      const sameOrigin = grant.initiator_ip === clientIp;
      if (!sameOrigin && req.ctx.role !== "admin" && body?.manual !== true) {
        json(res, 403, {
          code: "device_scope_mismatch",
          message: "this device request was started elsewhere; enter the code manually to approve it",
        });
        return true;
      }
      db.prepare("UPDATE device_grant SET status='approved', approved_by=?, approved_at=? WHERE device_code=?")
        .run(req.ctx.humanId, now(), grant.device_code);
      approveFailures.delete(req.ctx.accountId);
      json(res, 200, { ok: true, userCode });
      return true;
    }

    // 待批准列表（Web 弹窗/页面用）：R-01 只返回与调用者同 IP 的 pending（admin 全部）。
    if (path === "/api/auth/device/requests" && req.method === "GET") {
      const timestamp = now();
      const scopeAll = req.ctx?.role === "admin";
      const rows = db.prepare(
        `SELECT user_code,initiator_ip,created_at,expires_at FROM device_grant
         WHERE status='pending' AND expires_at>? ORDER BY created_at`,
      ).all(timestamp);
      const clientIp = getClientIp(req);
      const requests = rows
        .filter((row) => scopeAll || row.initiator_ip === clientIp)
        .map((row) => ({
          userCode: row.user_code,
          createdAt: row.created_at,
          expiresIn: Math.max(0, Math.round((Date.parse(row.expires_at) - Date.now()) / 1000)),
        }));
      json(res, 200, { requests });
      return true;
    }

    if (path === "/api/auth/device/token" && req.method === "POST") {
      // CLI 按 1s 轮询（interval=1），30s 就会耗尽旧 30/min 配额导致 LOGIN_FAILED；
      // 90/min 覆盖 60s 窗口的轮询余量，仍限制随机 deviceCode 探测。
      if (rateLimited("device-token", getClientIp(req), 90, 60_000)) {
        json(res, 429, { code: "rate_limited", message: "请求过于频繁，请稍后再试" });
        return true;
      }
      const { deviceCode } = parseJson(rawBody);
      const grant = db.prepare("SELECT * FROM device_grant WHERE device_code=?").get(String(deviceCode || ""));
      if (!grant) {
        json(res, 400, { code: "invalid_grant" });
        return true;
      }
      if (grant.expires_at <= now()) {
        db.prepare("DELETE FROM device_grant WHERE device_code=?").run(grant.device_code);
        json(res, 400, { code: "expired_token" });
        return true;
      }
      if (grant.status === "pending") {
        json(res, 400, { code: "authorization_pending" });
        return true;
      }
      if (grant.status !== "approved") {
        json(res, 400, { code: "invalid_grant" });
        return true;
      }
      db.prepare("UPDATE device_grant SET status='consumed' WHERE device_code=?").run(grant.device_code);
      json(res, 200, {
        accessToken: signDeviceJwt({ sub: grant.approved_by, type: "access", familyId: "family-s2" }),
        refreshToken: `refresh-${crypto.randomUUID()}`,
        userId: grant.approved_by,
      });
      return true;
    }

    if (path === "/api/auth/me" && req.method === "GET") {
      // 会话鉴权后返回当前登录用户（未登录时中间件已 401）。
      const human = req.ctx?.member || getMemberById(db, config.humanId);
      json(res, 200, {
        id: human.id,
        email: human.email || "s0@localhost",
        name: human.name,
        displayName: human.display_name || human.name,
        role: req.ctx?.role || "member",
        username: req.ctx?.username || human.name,
        // 人类头像：与 publicUser 同口径，未设置返回 null，前端 Avatar 回落首字母。
        avatarUrl: human.avatar_url || null,
      });
      return true;
    }

    if (path === "/device" && req.method === "GET") {
      // 自足授权页：打开链接即可登录并一键批准（同源调用 login/requests/approve），
      // 不再要求用户另找 Web 控制台「设备授权」入口。code 经 textContent 注入，无 XSS 面。
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Agora 设备授权</title>
<style>
body{font-family:system-ui;margin:0;padding:40px 16px;background:#f6f7f9;color:#111}
.box{max-width:460px;margin:0 auto;background:#fff;border:1px solid #e2e4e9;border-radius:12px;padding:24px}
h1{font-size:20px;margin:0 0 8px}
code{font-size:18px;font-weight:700;letter-spacing:1px;background:#f2f3f5;padding:2px 8px;border-radius:6px}
label{display:block;font-size:13px;margin:12px 0 4px;color:#444}
input{width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid #cfd4dc;border-radius:8px;font-size:14px}
button{margin-top:14px;padding:9px 16px;border:0;border-radius:8px;background:#4f46e5;color:#fff;font-size:14px;cursor:pointer}
button:disabled{opacity:.5;cursor:not-allowed}
ul{list-style:none;padding:0;margin:16px 0 0}
li{display:flex;justify-content:space-between;align-items:center;border:1px solid #e2e4e9;border-radius:8px;padding:8px 12px;margin-top:8px}
li.match{border-color:#4f46e5;box-shadow:0 0 0 1px #4f46e5}
li button{margin:0}
.msg{font-size:13px;margin:12px 0 0;color:#444}
.err{color:#c62828}
.ok{color:#1b7f3b}
small{color:#6b7280;display:block}
</style>
<div class="box">
<h1>Agora 设备授权</h1>
<p>设备码：<code id="code"></code></p>
<form id="login" hidden>
<label>用户名<input id="username" autocomplete="username"></label>
<label>密码<input id="password" type="password" autocomplete="current-password"></label>
<button type="submit">登录并继续</button>
</form>
<p class="msg" id="console-tip" hidden>已登录 Web 控制台？<a id="console-link" href="#">去控制台批准此设备（免登录）</a></p>
<div id="panel" hidden>
<p class="msg" id="status"></p>
<button id="approve" type="button">批准此设备</button>
<ul id="list"></ul>
</div>
<p class="msg err" id="error" hidden></p>
</div>
<script>
(function () {
  var code = (new URLSearchParams(location.search).get('code') || '').trim().toUpperCase();
  document.getElementById('code').textContent = code || '?';
  // 复用 Web 控制台登录态：经 serve.mjs 代理访问时本页与控制台同源，
  // 优先读控制台会话（localStorage agora-token），其次读本页历史会话，均无才要求登录。
  var webBase = ${JSON.stringify(config.webUrl || "")};
  function readToken() {
    try { var web = localStorage.getItem('agora-token'); if (web) return web; } catch (e) {}
    try { return sessionStorage.getItem('agora-device-token') || ''; } catch (e) { return ''; }
  }
  function clearToken() {
    try { localStorage.removeItem('agora-token'); } catch (e) {}
    try { sessionStorage.removeItem('agora-device-token'); } catch (e) {}
  }
  var token = readToken();
  var approved = '';
  function el(id) { return document.getElementById(id); }
  function fail(message) { el('error').textContent = message; el('error').hidden = false; }
  function clearFail() { el('error').hidden = true; }
  function call(path, options) {
    options = options || {};
    options.headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
    if (token) options.headers.Authorization = 'Bearer ' + token;
    return fetch(path, options).then(function (res) {
      return res.json().then(function (body) { return { status: res.status, body: body }; });
    });
  }
  function showLogin() {
    el('login').hidden = false; el('panel').hidden = true;
    var base = webBase || (location.protocol + '//' + location.hostname + ':5174');
    el('console-link').href = base + '/device?code=' + encodeURIComponent(code);
    el('console-tip').hidden = !code;
  }
  function render(requests) {
    el('login').hidden = true; el('panel').hidden = false;
    var match = null;
    var list = el('list'); list.textContent = '';
    requests.forEach(function (request) {
      if (request.userCode === code) match = request;
      var li = document.createElement('li');
      if (request.userCode === code) li.className = 'match';
      var info = document.createElement('div');
      var c = document.createElement('code'); c.textContent = request.userCode;
      var s = document.createElement('small'); s.textContent = request.expiresIn + ' 秒后过期';
      info.appendChild(c); info.appendChild(s);
      var btn = document.createElement('button'); btn.type = 'button'; btn.textContent = '批准';
      btn.onclick = function () { approve(request.userCode); };
      li.appendChild(info); li.appendChild(btn); list.appendChild(li);
    });
    if (approved && approved === code) {
      el('approve').disabled = true;
      el('status').textContent = '已批准 ' + code + '。CLI 会自动完成登录，此页面可以关闭。';
      el('status').className = 'msg ok';
      return;
    }
    // 跨设备（不同出口 IP）不会出现在待批准列表里，凭设备码本身即可批准。
    el('approve').disabled = !code;
    el('status').textContent = match
      ? '找到该设备码的待授权请求，点击「批准此设备」即可，CLI 会自动完成登录。'
      : (code ? '凭设备码可直接批准（跨设备场景）。若提示已过期，请重新执行安装命令。' : '当前没有待授权请求。');
    el('status').className = 'msg' + (match || code ? '' : ' err');
  }
  function refresh() {
    if (!token) { showLogin(); return Promise.resolve(); }
    return call('/api/auth/device/requests').then(function (r) {
      if (r.status === 401) { token = ''; clearToken(); showLogin(); return; }
      clearFail(); render(r.body.requests || []);
    }).catch(function () { fail('网络错误，请稍后重试。'); });
  }
  function approve(userCode) {
    clearFail();
    call('/api/auth/device/approve', { method: 'POST', body: JSON.stringify({ userCode: userCode, manual: true }) }).then(function (r) {
      if (r.status === 200) { approved = userCode; refresh(); }
      else { fail(r.body.message || '批准失败：' + r.status); refresh(); }
    }).catch(function () { fail('网络错误，请稍后重试。'); });
  }
  el('approve').onclick = function () { if (code) approve(code); };
  el('login').onsubmit = function (event) {
    event.preventDefault(); clearFail();
    call('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: el('username').value, password: el('password').value }) }).then(function (r) {
      if (r.status === 200 && r.body.token) { token = r.body.token; sessionStorage.setItem('agora-device-token', token); refresh(); }
      else fail(r.body.message || '登录失败');
    }).catch(function () { fail('网络错误，请稍后重试。'); });
  };
  refresh();
  setInterval(refresh, 5000);
})();
</script>`);
      return true;
    }

    if (path === "/api/servers/" && req.method === "GET") {
      json(res, 200, [{
        id: config.serverId,
        slug: `/${config.serverSlug}`,
        name: config.serverSlug,
        role: "owner",
      }]);
      return true;
    }

    if (path === "/api/computer/attach" && req.method === "POST") {
      // 鉴权：会话 / device JWT / 机器凭证三者其一；机器归属批准者/登录者。
      const token = bearer(req);
      const identity = req.ctx || resolveSession(db, token) || resolveDeviceSession(db, token);
      const credentialMachine = token ? computerByCredential(db, token) : null;
      if (!identity && !credentialMachine) {
        json(res, 401, { code: "unauthenticated", message: "login, device token or machine credential required" });
        return true;
      }
      const ownerId = identity ? identity.humanId : (credentialMachine.owner_id || null);
      const body = parseJson(rawBody);
      const serverSlug = String(body?.serverSlug || "").replace(/^\//, "");
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      if (serverSlug !== config.serverSlug || !canAttachComputer(db, name)) {
        json(res, 400, { code: "invalid_attach_request", message: "valid serverSlug and machine name are required" });
        return true;
      }
      const existing = getComputerByName(db, name);
      if (existing && isVirtualComputer(existing)) {
        json(res, 400, { code: "cloud_computer_protected", message: "server-managed virtual machines cannot be attached" });
        return true;
      }
      if (existing && existing.owner_id && ownerId && existing.owner_id !== ownerId) {
        json(res, 403, { code: "computer_owner_required", message: "this machine belongs to another user" });
        return true;
      }
      const { computer, apiKey, resumed } = attachComputer(db, name, { ownerId });
      json(res, 201, {
        apiKey,
        serverId: config.serverId,
        serverSlug: config.serverSlug,
        serverMachineId: computer.server_machine_id,
        machineId: computer.id,
        resumed,
      });
      return true;
    }

    if (path.startsWith("/internal/computer/")) {
      const computer = computerByCredential(db, bearer(req));
      if (!computer) {
        json(res, 401, { code: "unauthenticated" });
        return true;
      }
      req.computer = computer;
    }

    if (path === "/internal/computer/preflight" && req.method === "POST") {
      db.prepare("UPDATE computer SET last_seen_at=? WHERE id=?").run(now(), req.computer.id);
      json(res, 200, { ok: true, serverId: config.serverId, serverSlug: config.serverSlug });
      return true;
    }

    if (path === "/internal/computer/runners" && req.method === "GET") {
      json(res, 200, {
        whitelist: [],
        runners: listMembers(db, "agent").filter((member) =>
          member.computer_id === req.computer.id
          || (!member.computer_id && req.computer.id === config.machineId)).map((member) => ({
          id: member.id,
          agentId: member.id,
          name: member.name,
          runtime: member.runtime,
          status: hub.isStarted(member.id) ? "active" : "inactive",
        })),
      });
      return true;
    }

    // A managed runner cannot spawn without a credential mint. The daemon
    // refuses to fall back to the machine key, so a missing route here fails
    // every start with `runner_credential_mint_failed: HTTP 404`.
    const mintMatch = path.match(/^\/internal\/computer\/runners\/([^/]+)\/credentials$/);
    if (mintMatch && req.method === "POST") {
      const agentId = decodeURIComponent(mintMatch[1]);
      const member = getMemberById(db, agentId);
      if (member?.kind !== "agent") {
        json(res, 404, { code: "not_found" });
        return true;
      }
      if (member.computer_id !== req.computer.id
        && !(!member.computer_id && req.computer.id === config.machineId)) {
        json(res, 403, { code: "forbidden" });
        return true;
      }
      const body = parseJson(rawBody);
      const scopes = Array.isArray(body?.scopes)
        ? body.scopes.filter((scope) => typeof scope === "string")
        : [];
      const name = typeof body?.name === "string" && body.name
        ? body.name
        : `runner:${member.runtime || "unknown"}:${member.id.slice(0, 8)}`;
      // The runner authenticates as the agent itself, so the mint hands back the
      // agent's own credential rather than inventing a parallel identity that
      // every other agent-facing endpoint would fail to resolve.
      const existing = typeof member.credential_key === "string" && member.credential_key.startsWith("sk_agent_")
        ? member.credential_key
        : null;
      const apiKey = existing || `sk_agent_${crypto.randomBytes(28).toString("hex")}`;
      if (!existing) {
        db.prepare("UPDATE member SET credential_key=? WHERE id=?").run(apiKey, member.id);
      }
      json(res, 201, {
        apiKey,
        credentialId: `runner:${member.id}`,
        agentId: member.id,
        name,
        scopes,
        reused: Boolean(existing),
      });
      return true;
    }

    const revokeMatch = path.match(/^\/internal\/computer\/runners\/([^/]+)\/credentials\/([^/]+)$/);
    if (revokeMatch && req.method === "DELETE") {
      const agentId = decodeURIComponent(revokeMatch[1]);
      const member = getMemberById(db, agentId);
      if (member?.kind !== "agent") {
        json(res, 404, { code: "not_found" });
        return true;
      }
      if (member.computer_id !== req.computer.id
        && !(!member.computer_id && req.computer.id === config.machineId)) {
        json(res, 403, { code: "forbidden" });
        return true;
      }
      // This credential is the agent's long-lived identity, not a per-launch
      // secret. Deleting it on stop would lock the agent out of every other
      // surface, so the revoke is acknowledged without destroying the key.
      json(res, 200, { ok: true, revoked: false, reason: "agent_identity_credential_retained" });
      return true;
    }

    const stopMatch = path.match(/^\/internal\/computer\/runners\/([^/]+)\/stop$/);
    if (stopMatch && req.method === "POST") {
      const agentId = decodeURIComponent(stopMatch[1]);
      const member = getMemberById(db, agentId);
      if (member?.kind !== "agent") {
        json(res, 404, { code: "not_found" });
        return true;
      }
      if (member.computer_id !== req.computer.id
        && !(!member.computer_id && req.computer.id === config.machineId)) {
        json(res, 403, { code: "forbidden" });
        return true;
      }
      const result = hub.stopAgents([member], { strict: true });
      json(res, 200, { ok: true, sent: result.sent === 1 });
      return true;
    }

    return false;
  };
}
