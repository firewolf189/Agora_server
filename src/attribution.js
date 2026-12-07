import crypto from "node:crypto";

// 注册来源归因（《埋点方案 v1.0.0》§2）。
// 前端原始值一律不可信：只做字符集过滤 + 截断 + 枚举推导，归一化只在这里做。
const UTM_MAX = 200;
const REFERRER_MAX = 512;
const LANDING_MAX = 256;
const SOURCE_SLUG_MAX = 64;

// referrer 白名单：命中子域时归一到白名单域名（如 zhuanlan.zhihu.com → zhihu.com）。
const REFERRER_DOMAINS = [
  "zhihu.com",
  "v2ex.com",
  "x.com",
  "twitter.com",
  "producthunt.com",
  "news.ycombinator.com",
  "reddit.com",
  "weibo.com",
  "bilibili.com",
  "juejin.cn",
  "csdn.net",
  "github.com",
  "douyin.com",
  "xiaohongshu.com",
  "sspai.com",
  "36kr.com",
];

function cleanText(value, max) {
  if (value === undefined || value === null) return null;
  // 剔除控制字符后再判空：\n\t 等不应原样入库。
  const text = String(value).replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!text) return null;
  return text.slice(0, max);
}

export function sanitizeUtm(value) {
  return cleanText(value, UTM_MAX);
}

function hostOf(value) {
  if (!value) return null;
  const text = String(value).trim();
  const candidate = /^https?:\/\//i.test(text) ? text : `https://${text}`;
  try {
    return new URL(candidate).hostname.toLowerCase().replace(/\.$/, "") || null;
  } catch {
    return null;
  }
}

export function normalizeReferrer(value) {
  const host = hostOf(value);
  if (!host) return null;
  let pathname = "";
  try {
    pathname = new URL(/^https?:\/\//i.test(String(value).trim()) ? String(value).trim() : `https://${String(value).trim()}`).pathname;
  } catch {
    pathname = "";
  }
  if (pathname === "/") pathname = "";
  return cleanText(`${host}${pathname}`, REFERRER_MAX);
}

export function normalizeLandingPath(value) {
  const text = cleanText(value, LANDING_MAX);
  if (!text) return null;
  let pathname = text;
  if (/^https?:\/\//i.test(text)) {
    try {
      pathname = new URL(text).pathname || "/";
    } catch {
      return null;
    }
  }
  if (!pathname.startsWith("/")) return null;
  return cleanText(pathname, LANDING_MAX);
}

export function matchReferrerDomain(value, domains = REFERRER_DOMAINS) {
  const host = hostOf(value);
  if (!host) return null;
  return domains.find((domain) => host === domain || host.endsWith(`.${domain}`)) || null;
}

export function normalizeSource({ utmSource, inviteCode, referrer } = {}) {
  const utm = sanitizeUtm(utmSource);
  if (utm) {
    const slug = utm
      .toLowerCase()
      .replace(/\s+/g, "-")
      .replace(/[^a-z0-9._-]/g, "")
      .slice(0, SOURCE_SLUG_MAX);
    return `utm:${slug || "unknown"}`;
  }
  if (cleanText(inviteCode, 64)) return "referral";
  const domain = matchReferrerDomain(referrer);
  if (domain) return `ref:${domain}`;
  return "direct";
}

export function hashSignupIp(ip, salt) {
  const value = String(ip || "").trim();
  const secret = String(salt || "").trim();
  // 无盐则不落哈希（盐由部署注入），避免代码内置固定盐可被反推。
  if (!value || !secret) return null;
  return crypto.createHmac("sha256", secret).update(value).digest("hex");
}

export function normalizeCountry(value) {
  const country = String(value || "").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(country) ? country : null;
}

// 输入前端 attribution 对象与请求上下文，输出 account 表的归因列。
export function buildSignupFields(input = {}, { ip, country, salt } = {}) {
  const attribution = input && typeof input === "object" ? input : {};
  return {
    utm_source: sanitizeUtm(attribution.utmSource),
    utm_medium: sanitizeUtm(attribution.utmMedium),
    utm_campaign: sanitizeUtm(attribution.utmCampaign),
    utm_content: sanitizeUtm(attribution.utmContent),
    utm_term: sanitizeUtm(attribution.utmTerm),
    source: normalizeSource({
      utmSource: attribution.utmSource,
      inviteCode: attribution.inviteCode,
      referrer: attribution.referrer,
    }),
    referrer: normalizeReferrer(attribution.referrer),
    landing_path: normalizeLandingPath(attribution.landingPath),
    signup_ip_country: normalizeCountry(country),
    signup_ip_hash: hashSignupIp(ip, salt),
  };
}
