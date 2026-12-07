export function mentionIdsFromMessage(message) {
  if (!message || message.mentions_json == null) return undefined;
  try {
    const parsed = JSON.parse(message.mentions_json);
    return Array.isArray(parsed) && parsed.every((id) => typeof id === "string") ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function normalizedHandle(value) {
  return String(value || "").trim().normalize("NFKC").toLowerCase();
}

function isHandleCharacter(value) {
  return value != null && /[\p{L}\p{N}_.-]/u.test(value);
}

// 简称兜底：unknown token 恰为一个成员账号名/显示名的子串时（如 @念念 →
// fam念念）按该成员解析，normalizeMentions 会随之改写为规范显示名；
// 多个成员同时命中保持 unknown 避免误投。单字符不参与防噪。
function uniqueSubstringMember(normalized, matchable) {
  if (normalized.length < 2) return undefined;
  let hit;
  for (const member of matchable) {
    const matched = [member.name, member.display_name].some((value) => {
      const handle = normalizedHandle(value);
      return handle && handle.includes(normalized);
    });
    if (!matched) continue;
    if (hit && hit.id !== member.id) return undefined;
    hit = member;
  }
  return hit;
}

export function parseMentions(content, channelMembers, structuredIds) {
  const text = String(content ?? "");
  const names = [];
  const ids = [];
  const humanNames = [];
  const humanIds = [];
  const unknown = [];
  const textUnknown = [];
  const references = [];
  let all = false;
  const seenIds = new Set();
  const seenHumanIds = new Set();
  const seenUnknown = new Set();
  const hasStructuredIds = Array.isArray(structuredIds);
  const agents = channelMembers.filter((member) => member.kind === "agent");
  const humans = channelMembers.filter((member) => member.kind === "human");
  // Humans join handle matching so @human is recognised instead of falling
  // into unknown. Agents are registered last and win name collisions, and
  // structured ids stay agent-only, so agent routing semantics are unchanged.
  const matchable = [...humans, ...agents];
  const byName = new Map(matchable.map((member) => [normalizedHandle(member.name), member]));
  const byDisplayName = new Map();
  for (const member of matchable) {
    const handle = normalizedHandle(member.display_name);
    if (!handle) continue;
    const existing = byDisplayName.get(handle);
    if (existing === undefined) byDisplayName.set(handle, member);
    else if (existing?.id !== member.id) byDisplayName.set(handle, null);
  }
  const handles = new Map();
  for (const member of matchable) {
    for (const [value, aliasMember] of [[member.name, byName.get(normalizedHandle(member.name))], [member.display_name, byDisplayName.get(normalizedHandle(member.display_name))]]) {
      const raw = String(value || "").trim();
      const normalized = normalizedHandle(raw);
      if (!raw || !normalized) continue;
      const handleMember = byName.has(normalized) ? byName.get(normalized) : aliasMember;
      const existing = handles.get(normalized);
      if (!existing || raw.length > existing.raw.length) handles.set(normalized, { raw, normalized, member: handleMember });
    }
  }
  const candidates = [...handles.values()].sort((a, b) => b.raw.length - a.raw.length);
  const byId = new Map(agents.map((member) => [member.id, member]));
  const pattern = /@/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const start = match.index + 1;
    const candidate = candidates.find(({ raw, normalized }) => {
      const end = start + raw.length;
      return normalizedHandle(text.slice(start, end)) === normalized && !isHandleCharacter(text[end]);
    });
    if (candidate) {
      const end = start + candidate.raw.length;
      if (candidate.normalized === "all") {
        all = true;
      } else if (candidate.member) {
        references.push({ start: match.index, end, member: candidate.member });
        if (candidate.member.kind === "human") {
          if (!seenHumanIds.has(candidate.member.id)) {
            seenHumanIds.add(candidate.member.id);
            humanNames.push(candidate.member.name);
            humanIds.push(candidate.member.id);
          }
        } else if (!hasStructuredIds && !seenIds.has(candidate.member.id)) {
          seenIds.add(candidate.member.id);
          names.push(candidate.member.name);
          ids.push(candidate.member.id);
        }
      } else if (!seenUnknown.has(candidate.normalized)) {
        seenUnknown.add(candidate.normalized);
        textUnknown.push(text.slice(start, end));
        if (!hasStructuredIds) unknown.push(text.slice(start, end));
      }
      pattern.lastIndex = end;
    } else {
      const token = text.slice(start).match(/^[\p{L}\p{N}_.-]+/u)?.[0].replace(/[.\-]+$/, "");
      if (token) {
        const normalized = normalizedHandle(token);
        const member = (byName.has(normalized) ? byName.get(normalized) : byDisplayName.get(normalized))
          || uniqueSubstringMember(normalized, matchable);
        if (normalized === "all") all = true;
        else if (member) {
          references.push({ start: match.index, end: start + token.length, member });
          if (member.kind === "human") {
            if (!seenHumanIds.has(member.id)) {
              seenHumanIds.add(member.id);
              humanNames.push(member.name);
              humanIds.push(member.id);
            }
          } else if (!hasStructuredIds && !seenIds.has(member.id)) {
            seenIds.add(member.id);
            names.push(member.name);
            ids.push(member.id);
          }
        } else if (!seenUnknown.has(normalized)) {
          seenUnknown.add(normalized);
          textUnknown.push(token);
          if (!hasStructuredIds) unknown.push(token);
        }
      }
    }
  }
  if (hasStructuredIds) {
    for (const id of structuredIds) {
      const member = byId.get(id);
      if (!member || seenIds.has(member.id)) continue;
      seenIds.add(member.id);
      names.push(member.name);
      ids.push(member.id);
    }
  }
  // A human mention still counts as a token: an agent message that only
  // @human keeps taking the explicit-mention branch (no agent recipients),
  // exactly like before humans were recognised — the chain must not start
  // auto-routing just because the unknown bucket got smaller.
  return {
    all,
    names,
    ids,
    humanNames,
    humanIds,
    unknown,
    nonMemberMentions: textUnknown,
    references,
    hasTokens: all || (hasStructuredIds
      ? names.length + humanIds.length > 0
      : names.length + humanIds.length + unknown.length > 0),
  };
}

export function normalizeMentions(content, channelMembers, structuredIds) {
  const mention = parseMentions(content, channelMembers, structuredIds);
  let normalizedContent = String(content ?? "");
  for (const reference of [...mention.references].reverse()) {
    const displayName = String(reference.member.display_name || reference.member.name).trim();
    normalizedContent = `${normalizedContent.slice(0, reference.start)}@${displayName}${normalizedContent.slice(reference.end)}`;
  }
  return { content: normalizedContent, mentionIds: mention.ids, mention };
}
