// 反代链路取真实客户端 IP。
// 只有直连对端是可信代理（TRUSTED_PROXIES，缺省本机回环）时才采信
// X-Forwarded-For，并从右往左跳过可信跳：代理追加在右侧，最右侧的
// 非可信地址才是真正的对端（更左侧一律视为可伪造）。
const DEFAULT_TRUSTED = "127.0.0.1,::1";

export function normalizeIp(value) {
  const ip = String(value || "").trim();
  if (ip.startsWith("::ffff:")) return ip.slice(7); // IPv4-mapped IPv6
  return ip;
}

let trustedCache = { raw: null, set: new Set() };

function trustedProxies(env = process.env) {
  const raw = env.TRUSTED_PROXIES ?? DEFAULT_TRUSTED;
  if (trustedCache.raw !== raw) {
    trustedCache = {
      raw,
      set: new Set(raw.split(",").map(normalizeIp).filter(Boolean)),
    };
  }
  return trustedCache.set;
}

export function getClientIp(req, env = process.env) {
  const remote = normalizeIp(req?.socket?.remoteAddress) || "unknown";
  if (!trustedProxies(env).has(remote)) return remote;
  const header = req?.headers?.["x-forwarded-for"];
  if (!header) return remote;
  const hops = String(header).split(",").map(normalizeIp).filter(Boolean);
  for (let i = hops.length - 1; i >= 0; i -= 1) {
    if (!trustedProxies(env).has(hops[i])) return hops[i];
  }
  return remote;
}
