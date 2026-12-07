import { now } from "./db.js";
import { uuid } from "./ids.js";

export function getConversationOwner(db, scopeType, scopeId, at = now()) {
  const owner = db.prepare(
    `SELECT * FROM conversation_ownership
     WHERE scope_type=? AND scope_id=? AND expires_at>?`,
  ).get(scopeType, scopeId, at);
  return owner || null;
}

function ownershipEvent(db, owner, previous, eventType, source, messageId, timestamp) {
  db.prepare(
    `INSERT INTO conversation_ownership_event
      (id,scope_type,scope_id,from_agent_id,to_agent_id,event_type,source,message_id,created_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  ).run(
    uuid(), owner.scopeType, owner.scopeId, previous?.owner_agent_id || null,
    owner.agentId || null, eventType, source, messageId || null, timestamp,
  );
}

export function assignConversationOwner(db, {
  scopeType,
  scopeId,
  agentId,
  state = "candidate",
  source,
  humanMessageId = null,
  ttlMs,
  expectedVersion = undefined,
  timestamp = now(),
}) {
  if (!["channel", "thread"].includes(scopeType)) throw new Error("invalid ownership scope");
  if (!["candidate", "confirmed"].includes(state)) throw new Error("invalid ownership state");
  if (!Number.isInteger(ttlMs) || ttlMs <= 0) throw new Error("invalid ownership ttl");
  const previous = db.prepare(
    "SELECT * FROM conversation_ownership WHERE scope_type=? AND scope_id=?",
  ).get(scopeType, scopeId);
  const activePrevious = previous?.expires_at > timestamp ? previous : null;
  if (expectedVersion !== undefined && Number(activePrevious?.version || 0) !== expectedVersion) return null;
  const expiresAt = new Date(Date.parse(timestamp) + ttlMs).toISOString();
  const version = Number(previous?.version || 0) + 1;
  const id = previous?.id || uuid();
  db.prepare(
    `INSERT INTO conversation_ownership
      (id,scope_type,scope_id,owner_agent_id,state,source,last_human_message_id,
       last_confirmed_message_id,created_at,updated_at,expires_at,version)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(scope_type,scope_id) DO UPDATE SET
       owner_agent_id=excluded.owner_agent_id,state=excluded.state,source=excluded.source,
       last_human_message_id=excluded.last_human_message_id,
       last_confirmed_message_id=CASE
         WHEN excluded.state='candidate' THEN NULL
         ELSE conversation_ownership.last_confirmed_message_id END,
       updated_at=excluded.updated_at,expires_at=excluded.expires_at,version=excluded.version`,
  ).run(
    id, scopeType, scopeId, agentId, state, source, humanMessageId,
    state === "confirmed" ? humanMessageId : null,
    previous?.created_at || timestamp, timestamp, expiresAt, version,
  );
  const eventType = !previous
    ? "assigned"
    : previous.owner_agent_id !== agentId ? "handoff" : "refreshed";
  ownershipEvent(db, { scopeType, scopeId, agentId }, previous, eventType, source, humanMessageId, timestamp);
  return getConversationOwner(db, scopeType, scopeId, timestamp);
}

export function confirmConversationOwner(db, {
  scopeType,
  scopeId,
  agentId,
  messageId,
  ttlMs,
  timestamp = now(),
}) {
  const owner = getConversationOwner(db, scopeType, scopeId, timestamp);
  if (!owner || owner.owner_agent_id !== agentId) return owner;
  const wasConfirmed = owner.state === "confirmed";
  db.prepare(
    `UPDATE conversation_ownership SET state='confirmed',last_confirmed_message_id=?,
       updated_at=?,expires_at=?,version=version+1 WHERE id=? AND version=?`,
  ).run(
    messageId, timestamp, new Date(Date.parse(timestamp) + ttlMs).toISOString(),
    owner.id, owner.version,
  );
  ownershipEvent(
    db,
    { scopeType, scopeId, agentId },
    owner,
    wasConfirmed ? "refreshed" : "confirmed",
    "agent_reply",
    messageId,
    timestamp,
  );
  return getConversationOwner(db, scopeType, scopeId, timestamp);
}

export function clearConversationOwner(db, scopeType, scopeId, source, messageId = null) {
  const previous = db.prepare(
    "SELECT * FROM conversation_ownership WHERE scope_type=? AND scope_id=?",
  ).get(scopeType, scopeId);
  if (!previous) return;
  db.prepare("DELETE FROM conversation_ownership WHERE id=?").run(previous.id);
  ownershipEvent(
    db,
    { scopeType, scopeId, agentId: null },
    previous,
    "cleared",
    source,
    messageId,
    now(),
  );
}
