import { config } from "./config.js";
import { normalizeMentionKey, now, withTransaction } from "./db.js";
import { uuid } from "./ids.js";

const DEFAULT_AGENT_IDS = [
  "55555555-5555-5555-5555-555555555555",
  "77777777-7777-7777-7777-777777777777",
  "88888888-8888-8888-8888-888888888888",
  "99999999-9999-9999-9999-999999999999",
];

export function mintAgentToken(index) {
  return `sk_agent_${String((index % 9) + 1).repeat(56)}`;
}

function agentSpecs() {
  if (process.env.AGENTS) {
    const parsed = JSON.parse(process.env.AGENTS);
    if (!Array.isArray(parsed) || parsed.length === 0) throw new Error("AGENTS must be a non-empty array");
    return parsed.map((agent, index) => ({
      id: agent.id || uuid(),
      name: agent.name || `agent-${index + 1}`,
      runtime: agent.runtime || "codex",
      model: agent.model || "default",
      credentialKey: agent.token || mintAgentToken(index),
    }));
  }
  return [{
    id: process.env.AGENT_ID || DEFAULT_AGENT_IDS[0],
    name: process.env.AGENT_NAME || "coder",
    runtime: process.env.AGENT_RUNTIME || "codex",
    model: process.env.AGENT_MODEL || "default",
    credentialKey: process.env.AGENT_TOKEN || mintAgentToken(0),
  }];
}

function duplicateDisplayNameError() {
  const error = new Error("display name is already in use or conflicts with another agent name");
  error.statusCode = 409;
  error.code = "duplicate_display_name";
  return error;
}

export function assertAgentDisplayNameAvailable(db, {
  serverId = config.serverId,
  name,
  displayName,
  excludeId = null,
  creatorId,
}) {
  const nameKey = normalizeMentionKey(name || displayName);
  const displayKey = normalizeMentionKey(displayName);
  // creatorId 传入时只在同一 creator 域内判重（不同用户可同名）；
  // 未传入保持旧的全局判重（兼容存量调用方）。
  const scoped = creatorId !== undefined;
  const conflict = db.prepare(
    `SELECT id,name,display_name FROM member
     WHERE server_id=? AND kind='agent' AND deleted_at IS NULL AND id<>?
       ${scoped ? "AND COALESCE(creator_id,'')=COALESCE(?,'')" : ""}`,
  ).all(...(scoped ? [serverId, excludeId || "", creatorId] : [serverId, excludeId || ""])).find((member) => {
    const otherNameKey = normalizeMentionKey(member.name);
    const otherDisplayKey = normalizeMentionKey(member.display_name || member.name);
    return otherDisplayKey === displayKey
      || otherNameKey === displayKey
      || otherDisplayKey === nameKey;
  });
  if (conflict) throw duplicateDisplayNameError();
}

export function withAgentDisplayNameValidation(db, spec, operation) {
  try {
    return withTransaction(db, () => {
      assertAgentDisplayNameAvailable(db, spec);
      return operation();
    });
  } catch (error) {
    // 表达式唯一索引（creator 域）的冲突消息仍含 member.mention_key。
    if (String(error?.message || "").includes("member.mention_key")) throw duplicateDisplayNameError();
    throw error;
  }
}

export function upsertMember(db, spec) {
  const timestamp = now();
  const id = spec.id || uuid();
  const row = db.prepare(
    `INSERT INTO member
      (id,server_id,kind,name,display_name,mention_key,description,role,email,status,runtime,model,computer_id,
       creator_id,credential_key,workspace_path,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(server_id, COALESCE(creator_id,''), name) DO UPDATE SET
       display_name=COALESCE(member.display_name,excluded.display_name),
       mention_key=COALESCE(member.mention_key,excluded.mention_key),
       description=COALESCE(member.description,excluded.description),
       role=excluded.role, email=excluded.email,
       runtime=COALESCE(member.runtime,excluded.runtime), model=COALESCE(member.model,excluded.model),
       computer_id=COALESCE(member.computer_id,excluded.computer_id),
       creator_id=COALESCE(member.creator_id,excluded.creator_id),
       credential_key=COALESCE(member.credential_key,excluded.credential_key),
       workspace_path=COALESCE(member.workspace_path,excluded.workspace_path),
       deleted_at=NULL
     RETURNING id`,
  ).get(
    id,
    spec.serverId || config.serverId,
    spec.kind,
    spec.name,
    spec.displayName || spec.name,
    spec.kind === "agent" ? normalizeMentionKey(spec.displayName || spec.name) : null,
    spec.description || null,
    spec.role || (spec.kind === "human" ? "owner" : "member"),
    spec.email || null,
    spec.status || (spec.kind === "agent" ? "inactive" : null),
    spec.runtime || null,
    spec.model || null,
    spec.computerId || null,
    // 未显式指定 creator 的 agent 默认归属 admin（与 v16 迁移回填语义一致）；
    // human 的 creator 永远为 NULL（邮箱全局唯一域）。
    spec.creatorId !== undefined ? spec.creatorId : (spec.kind === "agent" ? config.humanId : null),
    spec.credentialKey || null,
    spec.workspacePath || (spec.kind === "agent"
      ? `${process.env.AGENT_WORKSPACE_ROOT || "/tmp/s0home/agents"}/${id}` : null),
    timestamp,
  );
  return getMemberById(db, row.id);
}

export function seedMembers(db) {
  upsertMember(db, {
    id: config.humanId,
    kind: "human",
    name: config.humanName,
    displayName: config.humanName,
    email: "s0@localhost",
  });
  // 方案 A：种子 Agent 仅在全新库（member 表无任何 agent 行）时 bootstrap 一次。
  // 软删除行也算「已有」，故用户删掉的种子 Agent 重启不会复活（upsertMember 的
  // ON CONFLICT 会清 deleted_at，存量库再 upsert 即复活）；与 ensureDefaultComputer
  // 的空表守卫同构。存量库的 Agent 完全由用户自行创建管理。
  const agentCount = Number(db.prepare("SELECT COUNT(*) AS count FROM member WHERE kind='agent'").get().count);
  if (agentCount > 0) return;
  // 种子 Agent 归属首个 admin（存量世界回填同口径）。
  for (const spec of agentSpecs()) upsertMember(db, { ...spec, kind: "agent", creatorId: config.humanId });
}

export function getMemberById(db, id) {
  return db.prepare("SELECT * FROM member WHERE id = ? AND deleted_at IS NULL").get(id);
}

export function getMemberByName(db, name, creatorId) {
  // creatorId 传入时按命名空间查（human 传 null → '' 域，agent 传 owner id）。
  if (creatorId !== undefined) {
    return db.prepare(
      "SELECT * FROM member WHERE server_id = ? AND name = ? AND COALESCE(creator_id,'')=COALESCE(?,'') AND deleted_at IS NULL",
    ).get(config.serverId, name, creatorId);
  }
  return db.prepare("SELECT * FROM member WHERE server_id = ? AND name = ? AND deleted_at IS NULL")
    .get(config.serverId, name);
}

export function getMemberByHandle(db, handle, creatorId) {
  const exact = getMemberByName(db, handle, creatorId);
  if (exact) return exact;
  if (creatorId !== undefined) {
    return db.prepare(
      "SELECT * FROM member WHERE server_id = ? AND lower(name) = lower(?) AND COALESCE(creator_id,'')=COALESCE(?,'') AND deleted_at IS NULL",
    ).get(config.serverId, handle, creatorId);
  }
  return db.prepare(
    "SELECT * FROM member WHERE server_id = ? AND lower(name) = lower(?) AND deleted_at IS NULL",
  ).get(config.serverId, handle);
}

export function listMembers(db, kind = null, ownerId) {
  // ownerId 传入时只返回该用户的世界：本人 + 其创建的 Agent。
  const clauses = ["server_id = ?", "deleted_at IS NULL"];
  const params = [config.serverId];
  if (kind) {
    clauses.push("kind = ?");
    params.push(kind);
  }
  if (ownerId !== undefined) {
    clauses.push("(creator_id = ? OR (kind='human' AND id = ?))");
    params.push(ownerId, ownerId);
  }
  return db.prepare(
    `SELECT * FROM member WHERE ${clauses.join(" AND ")} ORDER BY created_at,name`,
  ).all(...params);
}

export function resolveMembers(db, ref, ownerId) {
  if (!ref || ref === "all") return listMembers(db, "agent", ownerId);
  return listMembers(db, "agent", ownerId).filter((member) => member.id === ref || member.name === ref);
}

export function bearer(req) {
  const header = req.headers.authorization || "";
  return header.startsWith("Bearer ") ? header.slice(7) : null;
}

export function callerAgent(req, db) {
  const headerId = req.headers["x-agent-id"];
  if (typeof headerId === "string") {
    const member = getMemberById(db, headerId);
    if (member?.kind === "agent") return member;
  }
  const token = bearer(req);
  if (token) {
    const member = db.prepare(
      "SELECT * FROM member WHERE credential_key = ? AND kind = 'agent' AND deleted_at IS NULL",
    ).get(token);
    if (member) return member;
  }
  return null;
}

export function setAgentStatus(db, agentId, status) {
  db.prepare("UPDATE member SET status = ? WHERE id = ? AND kind = 'agent'").run(status, agentId);
}

export function publicMember(member) {
  return {
    id: member.id,
    kind: member.kind,
    name: member.name,
    displayName: member.display_name,
    description: member.description || null,
    role: member.role,
    status: member.status,
    runtime: member.runtime,
    model: member.model,
    avatarUrl: member.avatar_url || null,
  };
}
