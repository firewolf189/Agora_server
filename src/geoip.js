import { config } from "./config.js";

// 离线 GeoLite2-Country 解析。库文件不入 git，缺库时降级为 null，不阻塞注册。
let readerPromise = null;
let degradedWarned = false;

function loadReader() {
  if (!readerPromise) {
    readerPromise = (async () => {
      try {
        const maxmind = await import("maxmind");
        return await maxmind.open(config.geoDbPath);
      } catch (error) {
        if (!degradedWarned) {
          degradedWarned = true;
          console.warn(`[geoip] 地区库不可用（${config.geoDbPath}）：${error.message}；signup_ip_country 记录为空`);
        }
        return null;
      }
    })();
  }
  return readerPromise;
}

export async function lookupCountry(ip) {
  const value = String(ip || "").trim();
  if (!value || value === "unknown") return null;
  const reader = await loadReader();
  if (!reader) return null;
  try {
    const iso = reader.get(value)?.country?.iso_code;
    return /^[A-Za-z]{2}$/.test(iso || "") ? iso.toUpperCase() : null;
  } catch {
    return null;
  }
}
