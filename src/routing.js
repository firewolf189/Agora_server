export function candidateFingerprint(candidates) {
  return candidates.map((candidate) => candidate.id).sort().join(",");
}

export function deterministicFallback({ candidates, owner = null, defaultAgentId = null }) {
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  if (owner && byId.has(owner.owner_agent_id)) {
    return {
      recipients: [byId.get(owner.owner_agent_id)],
      routeReason: "conversation_owner",
      routeDetail: "active_conversation_owner",
      state: "delivered",
    };
  }
  if (defaultAgentId && byId.has(defaultAgentId)) {
    return {
      recipients: [byId.get(defaultAgentId)],
      routeReason: "channel_default",
      routeDetail: "configured_channel_default",
      state: "delivered",
    };
  }
  if (candidates.length === 1) {
    return {
      recipients: [candidates[0]],
      routeReason: "sole_available",
      routeDetail: "only_available_channel_agent",
      state: "delivered",
    };
  }
  if (candidates.length === 0) {
    return {
      recipients: [],
      routeReason: null,
      routeDetail: "no_available_channel_agent",
      state: "no_recipient",
    };
  }
  return {
    recipients: [],
    routeReason: null,
    routeDetail: "multiple_candidates_require_human_selection",
    state: "awaiting_selection",
  };
}
