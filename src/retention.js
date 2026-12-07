// 隐私政策承诺：访问日志与 IP 派生信息、来源页面明细保留 180 天，期满自动清除。
// 保留 utm_* 与 source（渠道归因必需）；只清账号上的个人明细，不删账号。

export const RETENTION_DAYS = 180;
const DAY_MS = 24 * 3600 * 1000;

export function purgeSignupAttribution(db, { now = Date.now(), days = RETENTION_DAYS } = {}) {
  const cutoff = new Date(now - days * DAY_MS).toISOString();
  const result = db.prepare(
    `UPDATE account
        SET signup_ip_hash = NULL,
            signup_ip_country = NULL,
            referrer = NULL,
            landing_path = NULL
      WHERE created_at < ?
        AND (signup_ip_hash IS NOT NULL
          OR signup_ip_country IS NOT NULL
          OR referrer IS NOT NULL
          OR landing_path IS NOT NULL)`,
  ).run(cutoff);
  return result.changes;
}

function nextRunAt(hour, now = Date.now()) {
  const next = new Date(now);
  next.setHours(hour, 0, 0, 0);
  if (next.getTime() <= now) next.setTime(next.getTime() + DAY_MS);
  return next.getTime();
}

export function scheduleRetentionSweep(db, { hour = 3, now = Date.now() } = {}) {
  let timer = null;
  const run = () => {
    try {
      const cleaned = purgeSignupAttribution(db);
      console.log(`[retention] 已清理 ${cleaned} 个账号的到期来源与 IP 明细`);
    } catch (error) {
      console.warn(`[retention] 清理失败：${error.message}`);
    }
    timer = setTimeout(run, DAY_MS);
    timer.unref?.();
  };
  timer = setTimeout(run, nextRunAt(hour, now) - now);
  timer.unref?.();
  return timer;
}
