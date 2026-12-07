import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function numberEnv(name, fallback, env = process.env, { min = -Infinity, max = Infinity, integer = false } = {}) {
  const value = Number(env[name] ?? fallback);
  if (!Number.isFinite(value) || (integer && !Number.isInteger(value)) || value < min || value > max) {
    const range = `${min !== -Infinity ? ` >= ${min}` : ""}${max !== Infinity ? ` <= ${max}` : ""}`;
    throw new Error(`${name} must be ${integer ? "an integer" : "a number"}${range}`);
  }
  return value;
}

export function parseRouterConfig(env = process.env) {
  const routerMode = (env.ROUTER_MODE || "legacy").trim();
  if (!new Set(["legacy", "shadow", "jev"]).has(routerMode)) {
    throw new Error(`invalid ROUTER_MODE: ${routerMode}`);
  }
  const rawBaseUrl = (env.JEV_BASE_URL || "").trim();
  if (routerMode !== "legacy" && !rawBaseUrl) {
    throw new Error("JEV_BASE_URL is required when ROUTER_MODE is shadow or jev");
  }
  let jevBaseUrl = null;
  if (rawBaseUrl) {
    let parsed;
    try {
      parsed = new URL(rawBaseUrl);
    } catch {
      throw new Error("JEV_BASE_URL must be a valid HTTP URL");
    }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new Error("JEV_BASE_URL must be a valid HTTP URL without embedded credentials");
    }
    jevBaseUrl = rawBaseUrl.replace(/\/+$/, "");
  }
  const jevModel = (env.JEV_MODEL || "kev-latest").trim();
  if (!jevModel) throw new Error("JEV_MODEL must not be empty");
  return {
    routerMode,
    jev: {
      baseUrl: jevBaseUrl,
      model: jevModel,
      // 百炼 decision-model 等公网 System One 服务需 Bearer 鉴权；内网 kev 免鉴权，
      // 留空则客户端不发 Authorization 头（A 机行为逐字节不变）。
      apiKey: (env.JEV_API_KEY || "").trim(),
      timeoutMs: numberEnv("JEV_TIMEOUT_MS", 500, env, { min: 1, integer: true }),
      minProbability: numberEnv("JEV_MIN_PROBABILITY", 0.8, env, { min: 0, max: 1 }),
      minMargin: numberEnv("JEV_MIN_MARGIN", 0.4, env, { min: 0, max: 1 }),
      breakerFailures: numberEnv("JEV_BREAKER_FAILURES", 3, env, { min: 1, integer: true }),
      breakerOpenMs: numberEnv("JEV_BREAKER_OPEN_MS", 30_000, env, { min: 1, integer: true }),
    },
    ownerCandidateTtlMs: numberEnv("OWNER_CANDIDATE_TTL_MS", 120_000, env, { min: 1, integer: true }),
    ownerConfirmedTtlMs: numberEnv("OWNER_CONFIRMED_TTL_MS", 1_800_000, env, { min: 1, integer: true }),
  };
}

const fanoutMode = (process.env.FANOUT_MODE || "mention-or-one").trim();
if (!new Set(["mention", "mention-or-one", "mention-or-all", "broadcast"]).has(fanoutMode)) {
  throw new Error(`invalid FANOUT_MODE: ${fanoutMode}`);
}
const defaultAgentName = (process.env.DEFAULT_AGENT_NAME || "coder").trim() || "coder";

const router = parseRouterConfig(process.env);

// Devix 云沙箱（CloudAgent OpenAPI）。baseUrl+token 齐备才启用虚拟云机器与
// cloudagent runtime；内部 id 沿用 cloudagent，对外展示名 Devix。
const cloudAgentBaseUrl = (process.env.CLOUD_AGENT_BASE_URL || "").trim().replace(/\/+$/, "");
const cloudAgentToken = (process.env.CLOUD_AGENT_TOKEN || "").trim();

// FAM（Fin-Agent-Management）A2A 对话适配器（FAM-1）。baseUrl+jwt+userId 齐备
// 才启用虚拟 FAM 机器与 fam runtime。JWT 只存 env，不落库不入文档。
const famBaseUrl = (process.env.FAM_BASE_URL || "").trim().replace(/\/+$/, "");
const famJwt = (process.env.FAM_JWT || "").trim();
const famUserId = (process.env.FAM_USER_ID || "").trim();

export const config = {
  root: ROOT,
  ...router,
  host: process.env.HOST || "127.0.0.1",
  // 监听地址与下发地址解耦：HOST 决定 baseUrl（daemon/CLI 回连）。
  // bind 默认：显式 LISTEN_HOST 优先；否则只要设置了 HOST（对外暴露意图）就 bind 0.0.0.0
  // （保留回环，供同机 WebUI 代理/自检使用）；未设 HOST 时仅 bind 127.0.0.1（本地开发）。
  listenHost: process.env.LISTEN_HOST || (process.env.HOST ? "0.0.0.0" : "127.0.0.1"),
  port: numberEnv("PORT", 8787),
  // 监听端口与下发端口解耦：PORT 只负责 bind；PUBLIC_PORT 决定 baseUrl（daemon/CLI
  // 回连）里的端口。反代部署（如 nginx 80 转发到本机 8787）时设 PUBLIC_PORT=80，
  // 客户端即经域名:80 回连；未设置时回落 PORT，与旧行为逐字节一致。
  publicPort: numberEnv("PUBLIC_PORT", numberEnv("PORT", 8787)),
  // 反代启用 HTTPS 时下发地址必须直接是 https（安装脚本 curl|bash 的首跳不能明文）。
  publicScheme: (process.env.PUBLIC_SCHEME || "http").trim().toLowerCase() === "https" ? "https" : "http",
  // 整串覆盖（如 https://ai-town.cn），优先于 host/port/scheme 组合。
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || "").trim().replace(/\/+$/, ""),
  serverId: process.env.SERVER_ID || "11111111-1111-1111-1111-111111111111",
  serverSlug: process.env.SERVER_SLUG || "demo",
  serverMachineId: process.env.SERVER_MACHINE_ID || "22222222-2222-2222-2222-222222222222",
  machineId: process.env.MACHINE_ID || "33333333-3333-3333-3333-333333333333",
  humanId: process.env.HUMAN_ID || "44444444-4444-4444-4444-444444444444",
  humanName: process.env.HUMAN_NAME || "chencheng",
  // 首个 admin 账号（存量世界归属者）：缺省 admin + 首启随机密码打印日志。
  adminUsername: (process.env.ADMIN_USERNAME || "admin").trim() || "admin",
  adminPassword: process.env.ADMIN_PASSWORD || "",
  // device login JWT 的 HMAC 密钥；缺省随机生成（重启后旧 token 失效）并告警。
  authSecret: process.env.AUTH_SECRET || crypto.randomBytes(32).toString("hex"),
  authSecretGenerated: !process.env.AUTH_SECRET,
  // Web 控制台 origin（可选，部署时写入 WEB_URL）：/device 授权页「去控制台批准」跳转用；
  // 未设置时页面按同 hostname:5174 兜底猜测。
  webUrl: (process.env.WEB_URL || "").replace(/\/+$/, ""),
  computerApiKey: process.env.COMPUTER_API_KEY || `sk_computer_${"0".repeat(56)}`,
  dataDir: process.env.DATA_DIR || path.join(ROOT, "data"),
  dbPath: process.env.DB_PATH || path.join(process.env.DATA_DIR || path.join(ROOT, "data"), "agora.sqlite"),
  attachmentDir: process.env.ATTACHMENT_DIR
    || path.join(process.env.DATA_DIR || path.join(ROOT, "data"), "attachments"),
  maxAttachmentBytes: numberEnv("MAX_ATTACHMENT_BYTES", 50 * 1024 * 1024, process.env, { min: 1, integer: true }),
  // 注册来源归因：离线地区库 + 注册 IP HMAC 盐（盐只进环境，不入库）。
  // 盐缺失时 signup_ip_hash 记录为空；地区库缺失时 signup_ip_country 为空。
  geoDbPath: process.env.GEOIP_DB_PATH || path.join(process.env.DATA_DIR || path.join(ROOT, "data"), "geo", "GeoLite2-Country.mmdb"),
  signupIpSalt: (process.env.SIGNUP_IP_SALT || "").trim(),
  // 注册频控（公网防灌水）：每 IP 每分钟次数 + 每 IP 滚动 24h 成功注册上限。
  signupRatePerMinute: numberEnv("SIGNUP_RATE_PER_MINUTE", 10, process.env, { min: 1, integer: true }),
  signupDailyLimit: numberEnv("SIGNUP_DAILY_LIMIT", 100, process.env, { min: 1, integer: true }),
  releaseDir: process.env.RELEASE_DIR
    || path.join(process.env.DATA_DIR || path.join(ROOT, "data"), "releases", "computer"),
  // 产品文档运维：md 源 + manifest 落 DATA_DIR/docs；发布态重建到 docsPublicDir
  // （B 机 nginx /docs/ 指向 /var/www/agora-docs，部署时设 DOCS_PUBLIC_DIR）。
  docsSourceDir: process.env.DOCS_SOURCE_DIR
    || path.join(process.env.DATA_DIR || path.join(ROOT, "data"), "docs"),
  docsPublicDir: process.env.DOCS_PUBLIC_DIR || path.join(ROOT, "docs-dist"),
  // Web 一键升级的服务端等待预算：安装包约 144MB，跨网下载+安装+handover+自重启
  // 重连在慢链路下远超旧默认 120s（表现为 upgrade_timeout 但客户端后台仍在继续）。
  upgradeTimeoutMs: numberEnv("UPGRADE_TIMEOUT_MS", 600_000, process.env, { min: 1000, integer: true }),
  fanoutMode,
  defaultAgentName,
  maxAgentHops: numberEnv("MAX_AGENT_HOPS", 2),
  // 虚拟云机器固定 id（7777…，避免与 #ALL 频道的 6666… 混淆）。
  cloudComputerId: process.env.CLOUD_COMPUTER_ID || "77777777-7777-7777-7777-777777777777",
  cloudAgent: {
    baseUrl: cloudAgentBaseUrl,
    token: cloudAgentToken,
    workspace: (process.env.CLOUD_AGENT_WORKSPACE || "workspace").trim() || "workspace",
    provider: (process.env.CLOUD_AGENT_PROVIDER || "claude").trim() || "claude",
    model: (process.env.CLOUD_AGENT_MODEL || "").trim(),
    pollMs: numberEnv("CLOUD_AGENT_POLL_MS", 2000, process.env, { min: 200, integer: true }),
    turnTimeoutMs: numberEnv("CLOUD_AGENT_TURN_TIMEOUT_MS", 1_800_000, process.env, { min: 1000, integer: true }),
    requestTimeoutMs: numberEnv("CLOUD_AGENT_REQUEST_TIMEOUT_MS", 30_000, process.env, { min: 1000, integer: true }),
  },
  // FAM 虚拟机器固定 id（8888…，与 devix 7777… / #ALL 6666… 区分）。
  famComputerId: process.env.FAM_COMPUTER_ID || "88888888-8888-8888-8888-888888888888",
  fam: {
    baseUrl: famBaseUrl,
    jwt: famJwt,
    userId: famUserId,
    // 默认 agent_code；单个 agent 可用 model 字段覆盖（model 即 FAM agent_code）。
    agentCode: (process.env.FAM_AGENT_CODE || "").trim(),
    // 无事件读超时（ping 会续命）；线上 SSE 绕开 60s 网关同步超时。
    sseReadTimeoutMs: numberEnv("FAM_SSE_READ_TIMEOUT_MS", 120_000, process.env, { min: 1000, integer: true }),
    requestTimeoutMs: numberEnv("FAM_REQUEST_TIMEOUT_MS", 15_000, process.env, { min: 1000, integer: true }),
    // 忙时硬拒绝（-32602）→ 指数退避重试参数。
    backoffBaseMs: numberEnv("FAM_BACKOFF_BASE_MS", 2000, process.env, { min: 100, integer: true }),
    backoffMaxMs: numberEnv("FAM_BACKOFF_MAX_MS", 60_000, process.env, { min: 1000, integer: true }),
    maxBusyRetries: numberEnv("FAM_MAX_BUSY_RETRIES", 60, process.env, { min: 1, integer: true }),
    maxSendRetries: numberEnv("FAM_MAX_SEND_RETRIES", 3, process.env, { min: 1, integer: true }),
  },
  logPath: process.env.LOG_PATH || path.join(process.env.DATA_DIR || path.join(ROOT, "data"), "server.log"),
};

export function cloudAgentEnabled() {
  return Boolean(config.cloudAgent.baseUrl && config.cloudAgent.token);
}

export function famEnabled() {
  return Boolean(config.fam.baseUrl && config.fam.jwt && config.fam.userId);
}

export function baseUrl() {
  // HTTP 默认端口（80）/HTTPS 默认端口（443）省略不写：下发给用户的 URL（install/attach
  // 命令、shim serverUrl）更干净；客户端 new URL() 会自动补默认端口。
  if (config.publicBaseUrl) return config.publicBaseUrl;
  const defaultPort = config.publicScheme === "https" ? 443 : 80;
  const port = config.publicPort === defaultPort ? "" : `:${config.publicPort}`;
  return `${config.publicScheme}://${config.host}${port}`;
}
