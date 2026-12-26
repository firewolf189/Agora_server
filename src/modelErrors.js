// 模型 API 报错分类：把运行时/runner 上报的原始错误文本解析成可读类别，
// 供自动恢复监督器（runSupervisor）与看板信号使用。分类只从文本证据推导：
// 不猜网络层之外的原因，也不为拿不到的事实编造解释。
//
// 类别：
//   model_rejected  —— 输入被模型侧拒绝（内容安全等），重发同内容必然再失败；
//                      对人可行动：调整表述后重发。
//   model_auth      —— 鉴权/凭证问题，重发同内容也会失败；人对模型凭证负责。
//   model_quota     —— 配额/限流，属资源问题，稍后重试可能成功。
//   model_transient —— 平台侧瞬时故障（5xx/超时/断流），自动重试即可。
//   model_unknown   —— 无法可靠分类，不臆断。

export const MODEL_ERROR_CATEGORIES = [
  "model_rejected",
  "model_auth",
  "model_quota",
  "model_transient",
  "model_unknown",
];

// 内容安全/审核类命中的特征串（模型供应商各异，按子串匹配）。
const REJECTED_PATTERNS = [
  "data_inspection_failed",
  "inappropriate content",
  "content_filter",
  "content_filter_result",
  "sensitive word",
  "sensitive_word",
  "risk control",
  "risk_control",
  "moderation",
  "violates",
  "policy",
  "安全",
  "敏感",
  "违规",
  "包含不",
  "不当",
  "不合规",
  "被拦截",
  "审核",
];

const AUTH_PATTERNS = [
  "invalid_api_key",
  "unauthorized",
  "authentication",
  "permission denied",
  "forbidden",
  "access denied",
  "no permission",
  "凭证",
  "鉴权",
  "密钥",
  "apikey",
  "api key",
  "401",
  "403",
];

const QUOTA_PATTERNS = [
  "rate limit",
  "rate_limit",
  "quota",
  "insufficient",
  "exceeded",
  "throttl",
  "too many requests",
  "429",
  "限流",
  "配额",
  "额度",
  "超限",
  "耗尽",
];

const TRANSIENT_PATTERNS = [
  "timeout",
  "timed out",
  "5",
  "502",
  "503",
  "504",
  "gateway",
  "unavailable",
  "overloaded",
  "throughput",
  "暂时",
  "繁忙",
  "超时",
  "不可用",
  "internal error",
  "server error",
];

function matchesAny(text, patterns) {
  const lower = text.toLowerCase();
  return patterns.some((pattern) => lower.includes(pattern.toLowerCase()));
}

// 优先级：rejected（内容安全）> auth > quota > transient。
export function classifyModelError(detail) {
  const text = String(detail ?? "");
  if (!text.trim()) return { category: "model_unknown", code: null };
  if (matchesAny(text, REJECTED_PATTERNS)) return { category: "model_rejected", code: "content_moderation" };
  if (matchesAny(text, AUTH_PATTERNS)) return { category: "model_auth", code: "authentication" };
  if (matchesAny(text, QUOTA_PATTERNS)) return { category: "model_quota", code: "rate_or_quota" };
  if (matchesAny(text, TRANSIENT_PATTERNS)) return { category: "model_transient", code: "transient" };
  return { category: "model_unknown", code: null };
}

// 该类别是否值得自动恢复介入（重发同内容无望的类别不自动重试）。
export function modelErrorRetryable(category) {
  return category === "model_quota" || category === "model_transient";
}

// 合并两条证据（活动帧 detail 与 delivery last_error），优先非 unknown 分类。
export function classifyModelEvidence(...details) {
  let best = { category: "model_unknown", code: null };
  for (const detail of details) {
    const result = classifyModelError(detail);
    if (result.category !== "model_unknown") return result;
  }
  return best;
}