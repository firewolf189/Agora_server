import test from "node:test";
import assert from "node:assert/strict";
import { openDatabase } from "../src/db.js";
import {
  assignConversationOwner,
  clearConversationOwner,
  confirmConversationOwner,
  getConversationOwner,
} from "../src/ownership.js";

function setup(t) {
  const db = openDatabase({ path: ":memory:" });
  t.after(() => db.close());
  const timestamp = "2026-01-01T00:00:00.000Z";
  db.prepare("INSERT INTO member (id,server_id,kind,name,created_at) VALUES ('a','s','agent','a',?)").run(timestamp);
  db.prepare("INSERT INTO member (id,server_id,kind,name,created_at) VALUES ('b','s','agent','b',?)").run(timestamp);
  db.prepare("INSERT INTO channel (id,server_id,kind,name,created_at) VALUES ('c','s','public','c',?)").run(timestamp);
  db.prepare("INSERT INTO channel (id,server_id,kind,name,parent_channel_id,created_at) VALUES ('t','s','thread','t','c',?)").run(timestamp);
  return { db, timestamp };
}

test("single-agent ownership is candid, confirmed by its reply, refreshed, and expired", (t) => {
  const { db, timestamp } = setup(t);
  const candidate = assignConversationOwner(db, {
    scopeType: "channel", scopeId: "c", agentId: "a", source: "channel_default",
    humanMessageId: "m1", ttlMs: 1000, timestamp,
  });
  assert.equal(candidate.state, "candidate");
  assert.equal(candidate.version, 1);

  const confirmed = confirmConversationOwner(db, {
    scopeType: "channel", scopeId: "c", agentId: "a", messageId: "reply1",
    ttlMs: 5000, timestamp: "2026-01-01T00:00:00.500Z",
  });
  assert.equal(confirmed.state, "confirmed");
  assert.equal(confirmed.last_confirmed_message_id, "reply1");
  assert.equal(getConversationOwner(db, "channel", "c", "2026-01-01T00:00:05.400Z").owner_agent_id, "a");
  assert.equal(getConversationOwner(db, "channel", "c", "2026-01-01T00:00:05.501Z"), null);

  const reassigned = assignConversationOwner(db, {
    scopeType: "channel", scopeId: "c", agentId: "b", source: "channel_default",
    humanMessageId: "m2", ttlMs: 1000, timestamp: "2026-01-01T00:00:05.501Z", expectedVersion: 0,
  });
  assert.equal(reassigned.owner_agent_id, "b");
  assert.equal(reassigned.version, 3);
});

test("expert handoff is version checked and threads are isolated", (t) => {
  const { db, timestamp } = setup(t);
  const owner = assignConversationOwner(db, {
    scopeType: "channel", scopeId: "c", agentId: "a", source: "channel_default",
    ttlMs: 10000, timestamp,
  });
  assert.equal(assignConversationOwner(db, {
    scopeType: "channel", scopeId: "c", agentId: "b", source: "jev_expert",
    ttlMs: 10000, timestamp, expectedVersion: owner.version + 1,
  }), null);
  const handoff = assignConversationOwner(db, {
    scopeType: "channel", scopeId: "c", agentId: "b", source: "jev_expert",
    ttlMs: 10000, timestamp, expectedVersion: owner.version,
  });
  assert.equal(handoff.owner_agent_id, "b");
  assert.equal(handoff.version, 2);

  assignConversationOwner(db, {
    scopeType: "thread", scopeId: "t", agentId: "a", source: "direct",
    ttlMs: 10000, timestamp,
  });
  assert.equal(getConversationOwner(db, "channel", "c", timestamp).owner_agent_id, "b");
  assert.equal(getConversationOwner(db, "thread", "t", timestamp).owner_agent_id, "a");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM conversation_ownership_event").get().count, 3);
});

test("collective routing clears ownership without erasing its audit event", (t) => {
  const { db, timestamp } = setup(t);
  assignConversationOwner(db, {
    scopeType: "channel", scopeId: "c", agentId: "a", source: "direct",
    ttlMs: 10000, timestamp,
  });
  clearConversationOwner(db, "channel", "c", "collective", "m2");
  assert.equal(getConversationOwner(db, "channel", "c"), null);
  assert.equal(db.prepare(
    "SELECT event_type FROM conversation_ownership_event ORDER BY created_at DESC LIMIT 1",
  ).get().event_type, "cleared");
});
