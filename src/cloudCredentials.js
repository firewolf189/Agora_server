// per-agent 云凭证（Devix / FAM）：存储、解析、脱敏视图与草稿探测。
// 决策见 DOC/云端Agent凭证per-agent配置设计.md：
// - D1 明文落库 + API 严格脱敏（secret 只进不出，视图只回尾 4 位）；
// - D2 env 保留为默认回退（无行/空字段逐字段合并）；
// - D4 创建前 probe 探测 + 启动时最终校验双保险。
import crypto from "node:crypto";
import { config } from "./config.js";
import { now } from "./db.js";
import { createCloudAgentClient } from "./cloudAgentClient.js";
import { createFamClient, credentialIdFromJwt, envFromBaseUrl, FAM_ENV_BASE_URLS } from "./famAgent.js";

export function isCloudRuntime(runtime) {
  return runtime === "cloudagent" || runtime === "fam";
}

function credentialError(code, message) {
  const error = new Error(message);
  error.statusCode = 400;
  error.code = code;
  return error;
}

export function getCloudCredential(db, agentId) {
  return db.prepare("SELECT * FROM agent_cloud_credential WHERE agent_id=?").get(agentId) || null;
}

export function deleteCloudCredential(db, agentId) {
  db.prepare("DELETE FROM agent_cloud_credential WHERE agent_id=?").run(agentId);
}

export function safeEnvFromBaseUrl(baseUrl) {
  try { return envFromBaseUrl(baseUrl); } catch { return null; }
}

export function saveCloudCredential(db, agentId, runtime, { baseUrl = null, secret = null, userId = null, useSandbox = false }) {
  const timestamp = now();
  const previous = getCloudCredential(db, agentId);
  const env = runtime === "fam" && baseUrl ? safeEnvFromBaseUrl(baseUrl) : null;
  // 容器开关仅 FAM 有意义；其他 runtime 恒 0。
  const sandbox = runtime === "fam" && useSandbox ? 1 : 0;
  db.prepare(
    `INSERT INTO agent_cloud_credential (agent_id,runtime,base_url,secret,user_id,env,use_sandbox,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?)
     ON CONFLICT(agent_id) DO UPDATE SET
       runtime=excluded.runtime,
       base_url=excluded.base_url,
       secret=excluded.secret,
       user_id=excluded.user_id,
       env=excluded.env,
       use_sandbox=excluded.use_sandbox,
       updated_at=excluded.updated_at`,
  ).run(agentId, runtime, baseUrl, secret, userId, env, sandbox, previous?.created_at || timestamp, timestamp);
  return getCloudCredential(db, agentId);
}

// 输入归一化 + 校验。creating=true（POST）：提供对象即要求核心字段齐备；
// creating=false（PATCH）：与既有行逐字段合并（空值保留旧值），合并后按
// env 回退做完整性校验。返回 {baseUrl, secret, userId}（null = 回退 env）。
export function normalizeCredentialInput(runtime, input, { existing = null, creating = false } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw credentialError("invalid_cloud_credential", "cloudCredential must be an object");
  }
  const field = (value, name, maxLength) => {
    if (value === undefined || value === null) return "";
    if (typeof value !== "string") {
      throw credentialError("invalid_cloud_credential", `cloudCredential.${name} must be a string`);
    }
    const trimmed = value.trim();
    if (trimmed.length > maxLength) {
      throw credentialError("invalid_cloud_credential", `cloudCredential.${name} is too long`);
    }
    return trimmed;
  };
  let baseUrl = field(input.baseUrl, "baseUrl", 512).replace(/\/+$/, "");
  // FAM 环境选择（daily/prod）→ 服务端写死地址；显式 baseUrl 优先（API 兼容）。
  const envChoice = field(input.env, "env", 16);
  if (runtime === "fam" && envChoice) {
    if (!FAM_ENV_BASE_URLS[envChoice]) {
      throw credentialError("invalid_cloud_credential", "cloudCredential.env must be daily or prod");
    }
    if (!baseUrl) baseUrl = FAM_ENV_BASE_URLS[envChoice];
  }
  if (baseUrl) {
    let parsed;
    try { parsed = new URL(baseUrl); } catch { parsed = null; }
    if (!parsed || !["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw credentialError("invalid_cloud_credential", "cloudCredential.baseUrl must be a valid HTTP URL without embedded credentials");
    }
  }
  const secret = field(input.secret, "secret", 4096);
  const userId = field(input.userId, "userId", 64);
  // 容器开关（仅 FAM）：布尔；PATCH 未传保留旧值，显式 false 可关回纯对话。
  let useSandbox = false;
  if (input.useSandbox !== undefined && input.useSandbox !== null) {
    if (typeof input.useSandbox !== "boolean") {
      throw credentialError("invalid_cloud_credential", "cloudCredential.useSandbox must be a boolean");
    }
    useSandbox = input.useSandbox;
  } else if (!creating) {
    useSandbox = Boolean(existing?.use_sandbox);
  }
  if (runtime !== "fam") useSandbox = false;
  if (creating) {
    if (runtime === "fam" && !secret) {
      throw credentialError("cloud_credential_required", "FAM JWT (cloudCredential.secret) is required");
    }
    if (runtime === "cloudagent" && (!baseUrl || !secret)) {
      throw credentialError("cloud_credential_required", "Devix sandbox baseUrl and token are both required");
    }
    return { baseUrl: baseUrl || null, secret: secret || null, userId: userId || null, useSandbox };
  }
  const merged = {
    baseUrl: baseUrl || existing?.base_url || null,
    secret: secret || existing?.secret || null,
    userId: userId || existing?.user_id || null,
    useSandbox,
  };
  if (runtime === "fam" && !(merged.secret || config.fam.jwt)) {
    throw credentialError("cloud_credential_required", "FAM JWT is required (set the agent credential or FAM_JWT)");
  }
  if (runtime === "cloudagent") {
    if (!(merged.baseUrl || config.cloudAgent.baseUrl)) {
      throw credentialError("cloud_credential_required", "Devix sandbox baseUrl is required");
    }
    if (!(merged.secret || config.cloudAgent.token)) {
      throw credentialError("cloud_credential_required", "Devix token is required (set the agent credential or CLOUD_AGENT_TOKEN)");
    }
  }
  return merged;
}

// ---- 运行时解析（runner 与 API 共用；defaults 由调用方注入） ----

export function resolveFamConfig(db, member, defaults = config.fam) {
  const stored = getCloudCredential(db, member.id);
  const row = stored?.runtime === "fam" ? stored : null;
  // 地址回退链：凭证行 → env FAM_BASE_URL → 内置日常地址（无 env 也能用）。
  const baseUrl = row?.base_url || defaults.baseUrl || FAM_ENV_BASE_URLS.daily;
  const jwt = row?.secret || defaults.jwt || "";
  const userId = String(row?.user_id || defaults.userId || "");
  return { baseUrl, jwt, userId, useSandbox: Boolean(row?.use_sandbox), complete: Boolean(baseUrl && jwt && userId), hasRow: Boolean(row) };
}

export function resolveDevixConfig(db, member, defaults = config.cloudAgent) {
  const stored = getCloudCredential(db, member.id);
  const row = stored?.runtime === "cloudagent" ? stored : null;
  const baseUrl = row?.base_url || defaults.baseUrl || "";
  const token = row?.secret || defaults.token || "";
  return { baseUrl, token, complete: Boolean(baseUrl && token), hasRow: Boolean(row) };
}

export function credentialFingerprint(baseUrl, secret) {
  return crypto.createHash("sha256").update(`${baseUrl}\n${secret}`).digest("hex");
}

// ---- 脱敏视图（API 永不回显 secret 本体） ----

export function cloudCredentialView(db, member) {
  if (!isCloudRuntime(member.runtime)) return null;
  if (member.runtime === "fam") {
    const resolved = resolveFamConfig(db, member);
    return {
      configured: Boolean(resolved.jwt),
      source: resolved.hasRow ? "agent" : resolved.complete ? "env" : "none",
      baseUrl: resolved.baseUrl || null,
      userId: resolved.userId || null,
      credentialId: resolved.jwt ? credentialIdFromJwt(resolved.jwt) : null,
      env: resolved.baseUrl ? safeEnvFromBaseUrl(resolved.baseUrl) : null,
      useSandbox: resolved.useSandbox,
      secretTail: resolved.jwt ? resolved.jwt.slice(-4) : null,
    };
  }
  const resolved = resolveDevixConfig(db, member);
  return {
    configured: resolved.complete,
    source: resolved.hasRow ? "agent" : resolved.complete ? "env" : "none",
    baseUrl: resolved.baseUrl || null,
    userId: null,
    credentialId: null,
    env: null,
    secretTail: resolved.token ? resolved.token.slice(-4) : null,
  };
}

// ---- 草稿探测（D4：创建前填完即验证；只读，不落库） ----

export async function probeCloudCredential({
  runtime,
  baseUrl,
  secret,
  userId = "",
  agentCode = "",
  requestTimeoutMs = 10_000,
  fetchImpl = globalThis.fetch,
}) {
  if (!isCloudRuntime(runtime)) {
    return { ok: false, code: "invalid_runtime", message: "runtime must be cloudagent or fam" };
  }
  if (!baseUrl || !secret) {
    return { ok: false, code: "cloud_credential_required", message: "baseUrl and secret are required for probing" };
  }
  try {
    if (runtime === "fam") {
      if (!agentCode) {
        return { ok: false, code: "agent_code_required", message: "FAM agent_code (model) is required for probing" };
      }
      const client = createFamClient({
        baseUrl, jwt: secret, userId, requestTimeoutMs, sseReadTimeoutMs: requestTimeoutMs, fetchImpl,
      });
      const card = await client.agentCard(agentCode);
      return {
        ok: true,
        agentName: card?.name || agentCode,
        streaming: Boolean(card?.capabilities?.streaming),
        credentialId: credentialIdFromJwt(secret),
        env: safeEnvFromBaseUrl(baseUrl),
      };
    }
    const client = createCloudAgentClient({ baseUrl, token: secret, requestTimeoutMs, fetchImpl });
    await client.listWorkspaces();
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      code: error.code || "probe_failed",
      status: error.status || 0,
      message: String(error.message || "probe failed").slice(0, 300),
    };
  }
}