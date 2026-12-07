import { getChannelById, listChannelMembers, listThreads } from "./channels.js";
import { detectCollectiveIntent } from "./collectiveIntent.js";
import { createCircuitBreaker } from "./circuitBreaker.js";
import { config } from "./config.js";
import { now } from "./db.js";
import { uuid } from "./ids.js";
import { createJevClient } from "./jevClient.js";
import { mentionIdsFromMessage, parseMentions } from "./mentions.js";
import { getMessageById } from "./messages.js";
import {
  assignConversationOwner,
  clearConversationOwner,
  confirmConversationOwner,
  getConversationOwner,
} from "./ownership.js";
import { candidateFingerprint, deterministicFallback } from "./routing.js";

const FANOUT_MODES = new Set(["mention", "mention-or-one", "mention-or-all", "broadcast"]);

function latestHumanOrder(db, channelId) {
  return Number(db.prepare(
    "SELECT COALESCE(MAX(rowid),0) AS event_order FROM message WHERE channel_id=? AND sender_type='human'",
  ).get(channelId).event_order);
}

function explicitTaskThread(db, message) {
  if (message.thread_id && message.thread_id !== message.channel_id) {
    return db.prepare(
      "SELECT id FROM channel WHERE id=? AND kind='thread' AND parent_channel_id=?",
    ).get(message.thread_id, message.channel_id) || null;
  }
  if (message.root_message_id) {
    return db.prepare(
      "SELECT id FROM channel WHERE root_message_id=? AND kind='thread' AND parent_channel_id=?",
    ).get(message.root_message_id, message.channel_id) || null;
  }
  return null;
}

function inferredTaskThread(db, message, parentHumanOrder, currentOrder) {
  const previousAgentOrder = Number(db.prepare(
    `SELECT COALESCE(MAX(rowid),0) AS event_order FROM message
     WHERE channel_id=? AND sender_id=? AND sender_type='agent' AND rowid<?`,
  ).get(message.channel_id, message.sender_id, currentOrder).event_order);
  const candidates = db.prepare(
    `SELECT c.id,
       (SELECT MAX(h.rowid) FROM message h
        WHERE h.channel_id=c.id AND h.sender_type='human') AS human_order
     FROM channel c
     WHERE c.parent_channel_id=? AND c.kind='thread'
       AND (
         EXISTS (SELECT 1 FROM message root WHERE root.id=c.root_message_id AND root.sender_id=?)
         OR EXISTS (SELECT 1 FROM message own
                    WHERE own.channel_id=c.id AND own.sender_id=? AND own.sender_type='agent')
         OR EXISTS (SELECT 1 FROM delivery d JOIN message delivered ON delivered.id=d.message_id
                    WHERE delivered.channel_id=c.id AND d.agent_id=?)
       )`,
  ).all(message.channel_id, message.sender_id, message.sender_id, message.sender_id).filter((thread) => {
    const humanOrder = Number(thread.human_order) || 0;
    return humanOrder > parentHumanOrder
      && humanOrder > previousAgentOrder
      && humanOrder < currentOrder;
  });
  return candidates.length === 1 ? candidates[0] : null;
}

function agentHop(db, message) {
  if (message.sender_type !== "agent") return 0;
  const currentOrder = Number(db.prepare(
    "SELECT rowid AS event_order FROM message WHERE id=?",
  ).get(message.id).event_order);
  const scopeIds = [message.channel_id];
  let humanOrder = latestHumanOrder(db, message.channel_id);

  if (message.channel_kind !== "thread") {
    const thread = explicitTaskThread(db, message)
      || inferredTaskThread(db, message, humanOrder, currentOrder);
    if (thread) {
      humanOrder = Math.max(humanOrder, latestHumanOrder(db, thread.id));
      scopeIds.push(thread.id);
    }
  }

  const placeholders = scopeIds.map(() => "?").join(",");
  return Number(db.prepare(
    `SELECT COUNT(*) AS count FROM message
     WHERE channel_id IN (${placeholders})
       AND sender_type='agent' AND sender_id=? AND rowid>?`,
  ).get(...scopeIds, message.sender_id, humanOrder).count);
}

function threadParticipantIds(db, channelId) {
  return new Set(db.prepare(
    `SELECT d.agent_id AS id
     FROM delivery d JOIN message m ON m.id=d.message_id
     WHERE m.channel_id=?
     UNION
     SELECT sender_id AS id FROM message
     WHERE channel_id=? AND sender_type='agent'
     UNION
     SELECT m.sender_id AS id
     FROM channel c JOIN message m ON m.id=c.root_message_id
     WHERE c.id=? AND m.sender_type='agent'`,
  ).all(channelId, channelId, channelId).map((row) => row.id));
}

function automaticRecipient({ db, message, recipients, hub, defaultAgentName }) {
  const byId = new Map(recipients.map((recipient) => [recipient.id, recipient]));
  const recentParticipants = db.prepare(
    `SELECT sender_id AS id,MAX(seq) AS last_seq
     FROM message
     WHERE channel_id=? AND sender_type='agent'
     GROUP BY sender_id ORDER BY last_seq DESC`,
  ).all(message.channel_id);
  for (const participant of recentParticipants) {
    const recipient = byId.get(participant.id);
    if (recipient && hub.isStarted(recipient.id)) return recipient;
  }
  const defaultRecipient = recipients.find((recipient) => recipient.name === defaultAgentName);
  if (defaultRecipient && hub.isStarted(defaultRecipient.id)) return defaultRecipient;
  return recipients.find((recipient) => hub.isStarted(recipient.id))
    || defaultRecipient
    || recipients[0]
    || null;
}

function attachDecision(deliveries, decision) {
  Object.defineProperty(deliveries, "decision", { value: decision, enumerable: false, writable: true });
  return deliveries;
}

export function createFanout({
  db,
  hub,
  mode = config.fanoutMode,
  defaultAgentName = config.defaultAgentName,
  maxAgentHops = config.maxAgentHops,
  routerMode = config.routerMode,
  routerConfig = config,
  jevClient = null,
  breaker = null,
}) {
  if (!FANOUT_MODES.has(mode)) throw new Error(`invalid FANOUT_MODE: ${mode}`);
  const inFlight = new Map();
  const client = jevClient || (routerMode !== "legacy" ? createJevClient(routerConfig.jev) : null);
  const circuit = breaker || createCircuitBreaker({
    failures: routerConfig.jev.breakerFailures,
    openMs: routerConfig.jev.breakerOpenMs,
  });

  function legacyFanout(message, recipients = listChannelMembers(db, message.channel_id)) {
    hub.noteMessage(message);
    const mention = parseMentions(message.content, recipients, mentionIdsFromMessage(message));
    const mentionedIds = new Set(mention.ids);
    const directedMode = mode === "mention" || mode === "mention-or-one";
    const continueThread = message.channel_kind === "thread"
      && message.sender_type === "human" && directedMode && !mention.hasTokens;
    const participantIds = continueThread ? threadParticipantIds(db, message.channel_id) : null;
    const hop = agentHop(db, message);
    const wake = message.sender_type !== "agent" || maxAgentHops === 0 || hop <= maxAgentHops;
    if (!wake) return [];
    const agents = recipients.filter((recipient) => recipient.kind === "agent" && recipient.id !== message.sender_id);
    const broadcastAll = mention.all && message.channel_kind !== "dm";
    const automatic = mode === "mention-or-one" && message.sender_type === "human"
      && ["public", "private", "dm"].includes(message.channel_kind) && !mention.hasTokens
      ? automaticRecipient({ db, message, recipients: agents, hub, defaultAgentName })
      : null;
    const selected = agents.filter((recipient) => {
      if (mode === "broadcast" || broadcastAll) return true;
      if (mention.hasTokens) return mentionedIds.has(recipient.id);
      if (continueThread) return participantIds.has(recipient.id);
      if (automatic) return recipient.id === automatic.id;
      return mode === "mention-or-all";
    });
    return hub.deliver(message, selected, { mention, routeReason: automatic ? "auto" : "direct" });
  }

  if (routerMode === "legacy") {
    // Legacy routing has no decision rows, so there is nothing to hold or
    // release; the gate API stays callable but inert.
    legacyFanout.releaseHeld = () => [];
    legacyFanout.releaseGates = () => [];
    return legacyFanout;
  }

  async function classifySafely(input) {
    try {
      return await client.classify(input);
    } catch {
      return { technicalFailure: true, reason: "client_failure" };
    }
  }

  function scope(message) {
    return message.channel_kind === "thread" ? "thread" : "channel";
  }

  function activeOwner(message) {
    if (message.channel_kind === "dm") return null;
    return getConversationOwner(db, scope(message), message.channel_id);
  }

  function ownerMember(owner, candidates) {
    return owner ? candidates.find((candidate) => candidate.id === owner.owner_agent_id) || null : null;
  }

  function routingContext(message) {
    return db.prepare(
      "SELECT content FROM message WHERE channel_id=? AND seq<? ORDER BY seq DESC LIMIT 3",
    ).all(message.channel_id, message.seq).reverse().map((item) => item.content);
  }

  function createDecision(message, candidates, owner) {
    const id = uuid();
    const timestamp = now();
    db.prepare(
      `INSERT INTO route_decision
        (id,message_id,channel_id,mode,state,candidate_ids_json,candidate_fingerprint,
         owner_agent_id,owner_version,created_at,updated_at)
       VALUES (?,?,?,?,'routing',?,?,?,?,?,?)`,
    ).run(
      id, message.id, message.channel_id, routerMode,
      JSON.stringify(candidates.map((candidate) => candidate.id)),
      candidateFingerprint(candidates), owner?.owner_agent_id || null,
      owner?.version || null, timestamp, timestamp,
    );
    return id;
  }

  function finishDecision(id, {
    state,
    recipients = [],
    routeReason = null,
    routeDetail = null,
    suggestion = null,
    latencyMs = null,
    heldReason = null,
  }) {
    const timestamp = now();
    db.prepare(
      `UPDATE route_decision SET state=?,suggestion_json=COALESCE(?,suggestion_json),final_agent_ids_json=?,route_reason=?,
         route_detail=?,held_reason=COALESCE(?,held_reason),top1=COALESCE(?,top1),top2=COALESCE(?,top2),margin=COALESCE(?,margin),
         latency_ms=COALESCE(?,latency_ms),breaker_state=?,updated_at=?,completed_at=?
       WHERE id=?`,
    ).run(
      state, suggestion ? JSON.stringify(suggestion) : null,
      JSON.stringify(recipients.map((recipient) => recipient.id)), routeReason, routeDetail,
      heldReason,
      suggestion?.top1 ?? null, suggestion?.top2 ?? null, suggestion?.margin ?? null,
      latencyMs, circuit.state(), timestamp, state === "routing" ? null : timestamp, id,
    );
    return { id, state, routeReason, routeDetail, suggestion };
  }

  function updateOwnership(message, recipients, reason, owner, direct = false) {
    if (message.sender_type !== "human" || message.channel_kind === "dm") return true;
    const scopeType = scope(message);
    if (recipients.length !== 1) {
      if (recipients.length > 1) clearConversationOwner(db, scopeType, message.channel_id, reason, message.id);
      return true;
    }
    const remainsConfirmed = owner?.owner_agent_id === recipients[0].id && owner.state === "confirmed";
    const assigned = assignConversationOwner(db, {
      scopeType,
      scopeId: message.channel_id,
      agentId: recipients[0].id,
      state: remainsConfirmed ? "confirmed" : "candidate",
      source: reason,
      humanMessageId: message.id,
      ttlMs: remainsConfirmed ? routerConfig.ownerConfirmedTtlMs : routerConfig.ownerCandidateTtlMs,
      expectedVersion: direct ? undefined : (owner?.version ?? 0),
    });
    return assigned !== null;
  }

  function deliverRoute(
    message, recipients, mention, routeReason, routeDetail, decisionId, owner, direct = false, observation = {},
  ) {
    if (!updateOwnership(message, recipients, routeReason || routeDetail, owner, direct)) {
      const currentOwner = activeOwner(message);
      const current = listChannelMembers(db, message.channel_id)
        .filter((recipient) => recipient.kind === "agent" && recipient.id !== message.sender_id);
      const fallback = deterministicFallback({
        candidates: current,
        owner: currentOwner,
        defaultAgentId: getChannelById(db, message.channel_id)?.default_agent_id,
      });
      recipients = fallback.recipients;
      routeReason = fallback.routeReason;
      routeDetail = `ownership_changed:${fallback.routeDetail}`;
      if (!updateOwnership(message, recipients, routeReason || routeDetail, currentOwner)) {
        recipients = [];
      }
    }
    const deliveries = hub.deliver(message, recipients, {
      mention, routeReason: routeReason || "direct", routeDetail, routeDecisionId: decisionId,
    });
    const state = recipients.length ? "delivered" : routeDetail?.includes("require_human_selection")
      ? "awaiting_selection" : "no_recipient";
    const decision = finishDecision(decisionId, {
      state, recipients, routeReason, routeDetail,
      suggestion: observation.suggestion, latencyMs: observation.latencyMs,
    });
    return attachDecision(deliveries, decision);
  }

  async function routedFanout(message, recipients) {
    hub.noteMessage(message);
    const mention = parseMentions(message.content, recipients, mentionIdsFromMessage(message));
    const mentionedIds = new Set(mention.ids);
    const hop = agentHop(db, message);
    let candidates = recipients.filter((recipient) => recipient.kind === "agent" && recipient.id !== message.sender_id);
    let owner = activeOwner(message);
    const decisionId = createDecision(message, candidates, owner);
    // A pause is a hold, never a drop: the decision row keeps its frozen
    // recipients so a human reply can release it without re-routing. Only an
    // explicit awaitHuman declaration opens a gate (a plain @human is FYI);
    // while a scope is gated, agent messages routed into it park as well, so
    // no agent is woken and the held queue stays bounded. Humans are never
    // gated — their reply is what clears the gate.
    const gate = db.prepare("SELECT * FROM conversation_gate WHERE channel_id=?").get(message.channel_id);
    const awaitsHuman = message.sender_type === "agent" && Boolean(message.await_human);
    const gated = message.sender_type === "agent" && (awaitsHuman || Boolean(gate));
    function dispatch(selected, routeReason, routeDetail, routeOwner, direct = false, observation = {}) {
      if (!gated) {
        return deliverRoute(message, selected, mention, routeReason, routeDetail, decisionId, routeOwner, direct, observation);
      }
      const heldReason = awaitsHuman ? "waiting_human" : "gate_active";
      const detail = awaitsHuman
        ? `waiting_human;${routeDetail}`
        : `conversation_gated;gate_message=${gate.gate_message_id};${routeDetail}`;
      if (awaitsHuman) {
        db.prepare(
          `INSERT INTO conversation_gate (channel_id,gate_message_id,created_at) VALUES (?,?,?)
           ON CONFLICT(channel_id) DO NOTHING`,
        ).run(message.channel_id, message.id, now());
      }
      const decision = finishDecision(decisionId, {
        state: "held", recipients: selected, routeReason, routeDetail: detail, heldReason,
        suggestion: observation.suggestion, latencyMs: observation.latencyMs,
      });
      return attachDecision([], decision);
    }
    if (message.sender_type === "agent" && maxAgentHops !== 0 && hop > maxAgentHops) {
      return attachDecision([], finishDecision(decisionId, {
        state: "skipped",
        routeDetail: `max_agent_hops_exceeded;hop=${hop};max=${maxAgentHops}`,
      }));
    }
    if (message.sender_type === "agent") {
      confirmConversationOwner(db, {
        scopeType: scope(message), scopeId: message.channel_id, agentId: message.sender_id,
        messageId: message.id, ttlMs: routerConfig.ownerConfirmedTtlMs,
      });
    }

    if (mention.all && message.channel_kind !== "dm") {
      return dispatch(candidates, "broadcast_all", "explicit_all", owner, true);
    }
    if (mention.hasTokens) {
      const selected = candidates.filter((candidate) => mentionedIds.has(candidate.id));
      return dispatch(selected, "direct", "explicit_mention", owner, true);
    }
    if (message.sender_type !== "human") {
      return attachDecision([], finishDecision(decisionId, { state: "skipped", routeDetail: "agent_message_without_mention" }));
    }

    const collective = detectCollectiveIntent(message.content).collective;
    if (collective && message.channel_kind !== "dm") {
      const participantIds = message.channel_kind === "thread" ? threadParticipantIds(db, message.channel_id) : null;
      const selected = participantIds ? candidates.filter((candidate) => participantIds.has(candidate.id)) : candidates;
      return dispatch(selected, "collective", "natural_language_collective", owner, true);
    }
    if (message.channel_kind === "dm") {
      return dispatch(candidates.slice(0, 1), "direct", "direct_message", owner, true);
    }
    if (message.channel_kind === "thread") {
      const selectedOwner = ownerMember(owner, candidates);
      if (selectedOwner) {
        return dispatch([selectedOwner], "conversation_owner", "thread_owner", owner, true);
      }
      const participantIds = threadParticipantIds(db, message.channel_id);
      const participants = candidates.filter((candidate) => participantIds.has(candidate.id));
      return dispatch(participants, "thread_participants", "existing_thread_participants", owner, true);
    }

    if (candidates.length < 2) {
      const fallback = deterministicFallback({ candidates, owner, defaultAgentId: null });
      if (fallback.state === "delivered") {
        return dispatch(fallback.recipients, fallback.routeReason, fallback.routeDetail, owner);
      }
      const decision = finishDecision(decisionId, fallback);
      return attachDecision([], decision);
    }

    const startedAt = Date.now();
    let suggestion = null;
    if (circuit.beforeRequest()) {
      suggestion = await classifySafely({
        message: message.content,
        candidates: [...candidates].sort((a, b) => a.id.localeCompare(b.id)),
        owner: ownerMember(owner, candidates),
        context: routingContext(message),
      });
      if (suggestion.technicalFailure) circuit.failure();
      else circuit.success();
    }
    const latencyMs = Date.now() - startedAt;
    candidates = listChannelMembers(db, message.channel_id)
      .filter((recipient) => recipient.kind === "agent" && recipient.id !== message.sender_id);
    const currentOwner = activeOwner(message);
    const unchanged = candidateFingerprint(candidates) === candidateFingerprint(recipients.filter(
      (recipient) => recipient.kind === "agent" && recipient.id !== message.sender_id,
    )) && (currentOwner?.version || null) === (owner?.version || null);
    if (routerMode === "jev" && suggestion?.accepted && unchanged) {
      const selected = candidates.find((candidate) => candidate.id === suggestion.agentId);
      if (selected) {
        const selectedReason = currentOwner && currentOwner.owner_agent_id !== selected.id
          ? "handoff"
          : suggestion.reason;
        const handoffDetail = selectedReason === "handoff" ? "professional_handoff;" : "";
        return dispatch(
          [selected], selectedReason,
          `${handoffDetail}confidence:${suggestion.top1.toFixed(3)};margin:${suggestion.margin.toFixed(3)}`,
          currentOwner, false, { suggestion, latencyMs },
        );
      }
    }
    const fallback = deterministicFallback({
      candidates,
      owner: currentOwner,
      defaultAgentId: getChannelById(db, message.channel_id)?.default_agent_id,
    });
    const staleDetail = suggestion?.accepted && !unchanged ? "jev_stale_decision" : null;
    const shadowDetail = routerMode === "shadow" ? "shadow_local_delivery" : null;
    const suggestionDetail = staleDetail || shadowDetail || suggestion?.reason
      || (circuit.state() === "OPEN" ? "breaker_open" : "jev_skipped");
    fallback.routeDetail = `${suggestionDetail}:${fallback.routeDetail}`;
    if (fallback.state !== "delivered") {
      const decision = finishDecision(decisionId, { ...fallback, suggestion, latencyMs });
      return attachDecision([], decision);
    }
    return dispatch(
      fallback.recipients, fallback.routeReason, fallback.routeDetail, currentOwner,
      false, { suggestion, latencyMs },
    );
  }

  const fanout = function fanout(message, recipients = listChannelMembers(db, message.channel_id)) {
    if (inFlight.has(message.id)) return inFlight.get(message.id);
    const existing = db.prepare("SELECT id FROM route_decision WHERE message_id=?").get(message.id);
    if (existing) return [];
    const pending = routedFanout(message, recipients).finally(() => inFlight.delete(message.id));
    inFlight.set(message.id, pending);
    return pending;
  };

  fanout.selectRecipient = async function selectRecipient(message, agentId) {
    if (routerMode === "legacy") {
      const error = new Error("manual selection requires jev router mode");
      error.statusCode = 409;
      error.code = "route_selection_unavailable";
      throw error;
    }
    const decision = db.prepare("SELECT * FROM route_decision WHERE message_id=?").get(message.id);
    if (!decision || decision.state !== "awaiting_selection") return [];
    const recipients = listChannelMembers(db, message.channel_id);
    const selected = recipients.find((recipient) => recipient.id === agentId && recipient.kind === "agent");
    if (!selected) {
      const error = new Error("selected agent is not an active channel member");
      error.statusCode = 400;
      error.code = "invalid_route_recipient";
      throw error;
    }
    const claimed = db.prepare(
      "UPDATE route_decision SET state='routing',updated_at=? WHERE id=? AND state='awaiting_selection'",
    ).run(now(), decision.id);
    if (claimed.changes !== 1) return [];
    const mention = parseMentions(message.content, recipients, mentionIdsFromMessage(message));
    return deliverRoute(message, [selected], mention, "manual_selection", "human_selected_recipient", decision.id, activeOwner(message), true);
  };

  // Releases every held decision in one scope, oldest message first. This must
  // NOT go through fanout(): the message-id dedup there would swallow the
  // parked messages forever. Instead the original decision row is claimed
  // (held→routing) and reused, keeping the frozen recipient intent; only
  // membership and the hop budget are re-checked because the world may have
  // moved while the gate was closed.
  fanout.releaseHeld = function releaseHeld(channelId) {
    db.prepare("DELETE FROM conversation_gate WHERE channel_id=?").run(channelId);
    const held = db.prepare(
      `SELECT rd.* FROM route_decision rd JOIN message m ON m.id=rd.message_id
       WHERE rd.channel_id=? AND rd.state='held' ORDER BY m.seq ASC`,
    ).all(channelId);
    const released = [];
    for (const decision of held) {
      const claimed = db.prepare(
        "UPDATE route_decision SET state='routing',updated_at=? WHERE id=? AND state='held'",
      ).run(now(), decision.id);
      if (claimed.changes !== 1) continue;
      const message = getMessageById(db, decision.message_id);
      if (!message) {
        released.push(attachDecision([], finishDecision(decision.id, {
          state: "no_recipient", routeDetail: "release_message_missing",
        })));
        continue;
      }
      const hop = agentHop(db, message);
      if (message.sender_type === "agent" && maxAgentHops !== 0 && hop > maxAgentHops) {
        released.push(attachDecision([], finishDecision(decision.id, {
          state: "skipped",
          routeDetail: `max_agent_hops_exceeded;hop=${hop};max=${maxAgentHops}`,
        })));
        continue;
      }
      const members = listChannelMembers(db, message.channel_id);
      const frozen = new Set(JSON.parse(decision.final_agent_ids_json || "[]"));
      const recipients = members.filter((member) => member.kind === "agent"
        && member.id !== message.sender_id && frozen.has(member.id));
      const mention = parseMentions(message.content, members, mentionIdsFromMessage(message));
      db.prepare("UPDATE route_decision SET released_at=? WHERE id=?").run(now(), decision.id);
      const detail = `released:${decision.held_reason || "held"};${decision.route_detail || ""}`;
      released.push(deliverRoute(
        message, recipients, mention, decision.route_reason || "direct", detail,
        decision.id, activeOwner(message), true,
      ));
    }
    return released;
  };

  // Down-family release: a human speaking in a channel clears that channel's
  // gate and, for a non-thread scope, every child thread's gate as well. A
  // reply inside a thread only clears that thread — it must not mask a
  // different question still waiting in the parent channel.
  fanout.releaseGates = function releaseGates(channelId) {
    const channel = getChannelById(db, channelId);
    if (!channel) return [];
    const scopes = [channelId];
    if (channel.kind !== "thread") {
      for (const thread of listThreads(db, channelId)) scopes.push(thread.id);
    }
    return scopes.flatMap((scopeId) => fanout.releaseHeld(scopeId));
  };

  return fanout;
}
