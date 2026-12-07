// One-shot recovery: the IDE file overlay desynced from disk for src/config.js
// (delete persisted, re-create did not). Writes the intended config.js directly.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const target = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "config.js");
const content = `import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function numberEnv(name, fallback, env = process.env, { min = -Infinity, max = Infinity, integer = false } = {}) {
  const value = Number(env[name] ?? fallback);
  if (!Number.isFinite(value) || (integer && !Number.isInteger(value)) || value < min || value > max) {
    const range = \`\${min !== -Infinity ? \` >= \${min}\` : ""}\${max !== Infinity ? \` <= \${max}\` : ""}\`;
    throw new Error(\`\${name} must be \${integer ? "an integer" : "a number"}\${range}\`);
  }
  return value;
}

export function parseRouterConfig(env = process.env) {
  const routerMode = (env.ROUTER_MODE || "legacy").trim();
  if (!new Set(["legacy", "shadow", "jev"]).has(routerMode)) {
    throw new Error(\`invalid ROUTER_MODE: \${routerMode}\`);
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
    jevBaseUrl = rawBaseUrl.replace(/\\/+$/, "");
  }
  const jevModel = (env.JEV_MODEL || "kev-latest").trim();
  if (!jevModel) throw new Error("JEV_MODEL must not be empty");
  return {
    routerMode,
    jev: {
      baseUrl: jevBaseUrl,
      model: jevModel,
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
  throw new Error(\`invalid FANOUT_MODE: \${fanoutMode}\`);
}
const defaultAgentName = (process.env.DEFAULT_AGENT_NAME || "coder").trim() || "coder";

const router = parseRouterConfig(process.env);

// Devix 云沙箱（CloudAgent OpenAPI）。baseUrl+token 齐备才启用虚拟云机器与
// cloudagent runtime；内部 id 沿用 cloudagent，对外展示名 Devix。
const cloudAgentBaseUrl = (process.env.CLOUD_AGENT_BASE_URL || "").trim().replace(/\\/+$/, "");
const cloudAgentToken = (process.env.CLOUD_AGENT_TOKEN || "").trim();

export const config = {
  root: ROOT,
  ...router,
  host: process.env.HOST || "127.0.0.1",
  // 监听地址与下发地址解耦：HOST 决定 baseUrl（daemon/CLI 回连）。
  // bind 默认：显式 LISTEN_HOST 优先；否则只要设置了 HOST（对外暴露意图）就 bind 0.0.0.0
  // （保留回环，供同机 WebUI 代理/自检使用）；未设 HOST 时仅 bind 127.0.0.1（本地开发）。
  listenHost: process.env.LISTEN_HOST || (process.env.HOST ? "0.0.0.0" : "127.0.0.1"),
  port: numberEnv("PORT", 8787),
  serverId: process.env.SERVER_ID || "11111111-1111-1111-1111-111111111111",
  serverSlug: process.env.SERVER_SLUG || "demo",
  serverMachineId: process.env.SERVER_MACHINE_ID || "22222222-2222-2222-2222-222222222222",
  machineId: process.env.MACHINE_ID || "33333333-3333-3333-3333-333333333333",
  humanId: process.env.HUMAN_ID || "44444444-4444-4444-4444-444444444444",
  humanName: process.env.HUMAN_NAME || "chencheng",
  computerApiKey: process.env.COMPUTER_API_KEY || \`sk_computer_\${"0".repeat(56)}\`,
  dataDir: process.env.DATA_DIR || path.join(ROOT, "data"),
  dbPath: process.env.DB_PATH || path.join(process.env.DATA_DIR || path.join(ROOT, "data"), "agora.sqlite"),
  attachmentDir: process.env.ATTACHMENT_DIR
    || path.join(process.env.DATA_DIR || path.join(ROOT, "data"), "attachments"),
  maxAttachmentBytes: numberEnv("MAX_ATTACHMENT_BYTES", 50 * 1024 * 1024, process.env, { min: 1, integer: true }),
  releaseDir: process.env.RELEASE_DIR
    || path.join(process.env.DATA_DIR || path.join(ROOT, "data"), "releases", "computer"),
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
  logPath: process.env.LOG_PATH || path.join(process.env.DATA_DIR || path.join(ROOT, "data"), "server.log"),
};

export function cloudAgentEnabled() {
  return Boolean(config.cloudAgent.baseUrl && config.cloudAgent.token);
}

export function baseUrl() {
  return \`http://\${config.host}:\${config.port}\`;
}
`;
writeFileSync(target, content);
console.log("restored", target, content.length, "chars");