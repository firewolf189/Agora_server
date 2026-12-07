// 运营看板 v0（P0-5）：按《埋点方案》§3 口径实时聚合。
// 库内 UTC 存储，窗口与分天按北京时间（UTC+8）自然周（周一 00:00 起）。
import { json } from "./http.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const TZ_OFFSET_MS = 8 * 60 * 60 * 1000;
const WEEK_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseWeek(weekParam) {
  const fallback = new Date(Date.now() + TZ_OFFSET_MS);
  const text = weekParam && WEEK_RE.test(weekParam)
    ? weekParam
    : fallback.toISOString().slice(0, 10);
  const [y, m, d] = text.split("-").map(Number);
  const beijingDay = Date.UTC(y, m - 1, d);
  if (Number.isNaN(beijingDay) || new Date(beijingDay).toISOString().slice(0, 10) !== text) return null;
  const weekday = new Date(beijingDay).getUTCDay(); // 0=周日
  const mondayOffset = (weekday + 6) % 7;
  const startUtc = beijingDay - mondayOffset * DAY_MS - TZ_OFFSET_MS;
  return { startUtc, endUtc: startUtc + 7 * DAY_MS };
}

function beijingDate(ms) {
  return new Date(ms + TZ_OFFSET_MS).toISOString().slice(0, 10);
}

function chunked(db, ids, sqlTemplate) {
  const found = new Set();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const placeholders = chunk.map(() => "?").join(",");
    for (const row of db.prepare(sqlTemplate.replace("%IDS%", placeholders)).all(...chunk)) {
      found.add(row.id);
    }
  }
  return found;
}

export function computeMetrics(db, weekParam) {
  const window = parseWeek(weekParam);
  if (!window) return null;
  const startIso = new Date(window.startUtc).toISOString();
  const endIso = new Date(window.endUtc).toISOString();

  const registrations = db.prepare(
    "SELECT id, member_id, created_at, source, signup_ip_country FROM account " +
      "WHERE role='member' AND created_at>=? AND created_at<? ORDER BY created_at",
  ).all(startIso, endIso);
  const ids = registrations.map((row) => row.id);
  // 有效注册 = 绑定过至少 1 台计算机：pending（仅建机未安装）不算，以 api_key_hash 为绑定凭据。
  const effective = chunked(
    db, ids,
    "SELECT DISTINCT a.id AS id FROM account a JOIN computer c ON c.owner_id=a.member_id " +
      "AND c.api_key_hash IS NOT NULL WHERE a.id IN (%IDS%)",
  );
  const activated = chunked(
    db, ids,
    "SELECT DISTINCT a.id AS id FROM account a JOIN message x ON x.sender_id=a.member_id " +
      "AND x.sender_type='human' WHERE a.id IN (%IDS%)",
  );

  const daily = [];
  for (let i = 0; i < 7; i += 1) {
    const day = beijingDate(window.startUtc + i * DAY_MS + 1);
    daily.push({ date: day, registrations: 0, effective: 0, activated: 0 });
  }
  const channels = new Map();
  const countries = new Map();
  const nowMs = Date.now();
  let retained = 0;
  let pending = 0;

  for (const reg of registrations) {
    const day = beijingDate(Date.parse(reg.created_at));
    const bucket = daily.find((entry) => entry.date === day);
    const isEffective = effective.has(reg.id);
    const isActivated = activated.has(reg.id);
    if (bucket) {
      bucket.registrations += 1;
      if (isEffective) bucket.effective += 1;
      if (isActivated) bucket.activated += 1;
    }
    const source = reg.source || "unknown";
    const channel = channels.get(source) || { source, registrations: 0, effective: 0, activated: 0 };
    channel.registrations += 1;
    if (isEffective) channel.effective += 1;
    if (isActivated) channel.activated += 1;
    channels.set(source, channel);
    const country = reg.signup_ip_country || "unknown";
    const countryRow = countries.get(country) || { country, registrations: 0 };
    countryRow.registrations += 1;
    countries.set(country, countryRow);

    // W4：注册满 28 天后，D22–D28 窗口（即 +21d 至 +28d 之间）有消息即留存。
    const registeredMs = Date.parse(reg.created_at);
    const eligibleAt = registeredMs + 28 * DAY_MS;
    if (eligibleAt > nowMs) {
      pending += 1;
      continue;
    }
    const hasActivity = db.prepare(
      "SELECT 1 FROM message WHERE sender_type='human' AND sender_id=? AND created_at>=? AND created_at<? LIMIT 1",
    ).get(reg.member_id, new Date(eligibleAt - 7 * DAY_MS).toISOString(), new Date(eligibleAt).toISOString());
    if (hasActivity) retained += 1;
  }

  const activeUsers = Number(db.prepare(
    "SELECT COUNT(DISTINCT m.sender_id) AS n FROM message m JOIN member mb ON mb.id=m.sender_id " +
      "WHERE m.sender_type='human' AND mb.kind='human' AND mb.deleted_at IS NULL AND m.created_at>=? AND m.created_at<?",
  ).get(startIso, endIso).n);

  // 任务板口径（与需求/TC 一致）：按任务去重；验收通过只算首次 accepted
  // 落在窗口内且当前仍为 done，重复验收与 admin 纠正后再验收不重复计数。
  const tasksCreated = Number(db.prepare(
    "SELECT COUNT(*) AS n FROM task WHERE created_at>=? AND created_at<?",
  ).get(startIso, endIso).n);
  const tasksAccepted = Number(db.prepare(
    `SELECT COUNT(*) AS n FROM task t WHERE t.status='done' AND EXISTS (
       SELECT 1 FROM task_event e WHERE e.task_id=t.id AND e.event_type='accepted'
         AND e.created_at>=? AND e.created_at<?
         AND NOT EXISTS (
           SELECT 1 FROM task_event e2 WHERE e2.task_id=t.id AND e2.event_type='accepted'
             AND e2.created_at<e.created_at
         )
     )`,
  ).get(startIso, endIso).n);

  return {
    week: { start: beijingDate(window.startUtc + 1), end: beijingDate(window.endUtc - 1), timezone: "Asia/Shanghai" },
    totals: {
      registrations: registrations.length,
      effective: registrations.filter((row) => effective.has(row.id)).length,
      activated: registrations.filter((row) => activated.has(row.id)).length,
    },
    daily,
    activeUsers,
    tasks: { created: tasksCreated, accepted: tasksAccepted },
    retentionW4: {
      eligible: registrations.length - pending,
      retained,
      pending,
    },
    channels: [...channels.values()].sort((a, b) => b.registrations - a.registrations),
    countries: [...countries.values()].sort((a, b) => b.registrations - a.registrations),
  };
}

function csvCell(value) {
  const text = String(value ?? "");
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function metricsCsv(metrics) {
  const lines = [];
  lines.push(`# week,${metrics.week.start},${metrics.week.end},${metrics.week.timezone}`);
  lines.push("# totals");
  lines.push("registrations,effective,activated,active_users,w4_eligible,w4_retained,w4_pending");
  lines.push([
    metrics.totals.registrations, metrics.totals.effective, metrics.totals.activated,
    metrics.activeUsers, metrics.retentionW4.eligible, metrics.retentionW4.retained,
    metrics.retentionW4.pending,
  ].join(","));
  lines.push("# tasks");
  lines.push("task_created,task_accepted");
  lines.push([metrics.tasks.created, metrics.tasks.accepted].join(","));
  lines.push("# daily");
  lines.push("date,registrations,effective,activated");
  for (const row of metrics.daily) lines.push([row.date, row.registrations, row.effective, row.activated].join(","));
  lines.push("# channels");
  lines.push("source,registrations,effective,activated");
  for (const row of metrics.channels) {
    lines.push([csvCell(row.source), row.registrations, row.effective, row.activated].join(","));
  }
  lines.push("# countries");
  lines.push("country,registrations");
  for (const row of metrics.countries) lines.push([csvCell(row.country), row.registrations].join(","));
  return lines.join("\n") + "\n";
}

export function createMetricsApi({ db }) {
  return async function handleMetricsApi(req, res, url) {
    const isJson = url.pathname === "/api/admin/metrics";
    const isCsv = url.pathname === "/api/admin/metrics/export.csv";
    if (!isJson && !isCsv) return false;
    if (req.method !== "GET") return false;
    if (req.ctx?.role !== "admin") {
      json(res, 403, { code: "forbidden" });
      return true;
    }
    const metrics = computeMetrics(db, url.searchParams.get("week"));
    if (!metrics) {
      json(res, 400, { code: "invalid_week", message: "week 须为 YYYY-MM-DD" });
      return true;
    }
    if (isJson) {
      json(res, 200, metrics);
      return true;
    }
    const body = `${"\uFEFF"}${metricsCsv(metrics)}`;
    res.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="agora-metrics-${metrics.week.start}.csv"`,
      "Content-Length": Buffer.byteLength(body),
    });
    res.end(body);
    return true;
  };
}
