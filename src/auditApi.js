import { json } from "./http.js";

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

function csvCell(value) {
  const text = value == null ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function parseLimit(raw) {
  if (raw == null || raw === "") return DEFAULT_LIMIT;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) return null;
  return limit;
}

// 审计只读视图：TC N-06 要求「可查不可改」，这里只提供读取与导出，不提供任何写入口。
export function createAuditApi({ db }) {
  function query(url) {
    const action = url.searchParams.get("action")?.trim() || null;
    const channelId = url.searchParams.get("channelId")?.trim() || null;
    const limit = parseLimit(url.searchParams.get("limit"));
    if (limit == null) return { error: "invalid_limit" };
    const where = [];
    const params = [];
    if (action) {
      where.push("action = ?");
      params.push(action);
    }
    if (channelId) {
      where.push("(target_ref = ? OR target_ref LIKE ?)");
      params.push(channelId, `${channelId}:%`);
    }
    const rows = db.prepare(
      `SELECT id, actor, action, target, target_ref, reason, created_at
       FROM admin_audit
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
    ).all(...params, limit);
    return {
      rows: rows.map((row) => ({
        id: row.id,
        actor: row.actor,
        action: row.action,
        target: row.target,
        targetRef: row.target_ref,
        reason: row.reason,
        createdAt: row.created_at,
      })),
    };
  }

  return async function handleAuditApi(req, res, url) {
    const isJson = url.pathname === "/api/admin/audit";
    const isCsv = url.pathname === "/api/admin/audit/export.csv";
    if (!isJson && !isCsv) return false;
    if (req.method !== "GET") return false;
    if (req.ctx?.role !== "admin") {
      json(res, 403, { code: "forbidden" });
      return true;
    }
    const result = query(url);
    if (result.error) {
      json(res, 400, { code: result.error, message: `limit must be an integer between 1 and ${MAX_LIMIT}` });
      return true;
    }
    if (isJson) {
      json(res, 200, { audits: result.rows });
      return true;
    }
    const lines = ["id,createdAt,actor,action,target,targetRef,reason"];
    for (const row of result.rows) {
      lines.push([
        row.id, row.createdAt, row.actor, row.action, row.target, row.targetRef, row.reason,
      ].map(csvCell).join(","));
    }
    const body = `\uFEFF${lines.join("\n")}\n`;
    res.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="agora-audit.csv"',
      "Content-Length": Buffer.byteLength(body),
    });
    res.end(body);
    return true;
  };
}
