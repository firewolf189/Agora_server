const mentionBoundaryCharacter = /[\p{L}\p{N}_.-]/u
const mentionPrefixBoundaryCharacter = /[A-Za-z0-9_.-]/
const skippedMentionTags = new Set(['a', 'code', 'pre', 'kbd', 'samp', 'script', 'style'])

function normalizedMentionName(value) {
  return String(value || '').trim().normalize('NFKC').toLowerCase()
}

export function agentMentionTone(agentOrId) {
  const id = typeof agentOrId === 'object' ? agentOrId?.id : agentOrId
  let hash = 2166136261
  for (const character of String(id || 'unknown-agent')) {
    hash ^= character.codePointAt(0)
    hash = Math.imul(hash, 16777619)
  }
  return `mention-tone-${(hash >>> 0) % 8}`
}

function mentionCandidates(agents, humans, allowAll) {
  const candidates = new Map()
  function add(member, kind, value) {
    const raw = String(value || '').trim()
    const normalized = normalizedMentionName(raw)
    if (!raw || !normalized) return
    const id = member?.id || null
    const key = `${kind}:${id}:${normalized}`
    const existing = candidates.get(key)
    if (existing) {
      if (raw.length > existing.raw.length) existing.raw = raw
      return
    }
    candidates.set(key, {
      raw,
      normalized,
      id,
      kind,
      name: String(member?.displayName || member?.name || raw).trim(),
    })
  }

  for (const agent of agents || []) {
    add(agent, 'agent', agent?.displayName)
    add(agent, 'agent', agent?.name)
  }
  for (const human of humans || []) {
    add(human, 'human', human?.displayName)
    add(human, 'human', human?.name)
  }
  if (allowAll) {
    candidates.set('all:all', { raw: 'all', normalized: 'all', id: null, kind: 'all', name: 'all' })
  }
  return [...candidates.values()].sort((left, right) => right.raw.length - left.raw.length)
}

function canStartMention(text, index) {
  if (index === 0) return true
  const previous = text[index - 1]
  if (mentionPrefixBoundaryCharacter.test(previous) || previous === '/' || previous === '\\') return false
  return !/(?:https?:\/\/|ftp:\/\/|mailto:|www\.)[^\s]*$/i.test(text.slice(0, index))
}

function findMention(text, at, candidates, structuredIds) {
  if (!canStartMention(text, at)) return null
  const start = at + 1
  const matches = candidates.filter((candidate) => {
    const end = start + candidate.raw.length
    return normalizedMentionName(text.slice(start, end)) === candidate.normalized
      && !mentionBoundaryCharacter.test(text[end] || '')
  })
  if (!matches.length) return null

  const explicit = matches.filter((candidate) => candidate.kind === 'agent' && structuredIds.has(candidate.id))
  const selected = explicit[0] || (matches.length === 1 ? matches[0] : null)
  if (!selected) {
    const uniqueTargets = new Set(matches.map((candidate) => `${candidate.kind}:${candidate.id}`))
    if (uniqueTargets.size !== 1) return null
    return { ...matches[0], end: start + matches[0].raw.length }
  }
  return { ...selected, end: start + selected.raw.length }
}

function mentionElement(match, value) {
  const properties = {
    className: [
      'mention-chip',
      `mention-${match.kind}`,
      match.kind === 'agent' ? agentMentionTone(match.id) : '',
    ].filter(Boolean),
    'data-mention-kind': match.kind,
  }
  if (match.id) properties['data-mention-id'] = match.id
  return {
    type: 'element',
    tagName: 'span',
    properties,
    children: [{ type: 'text', value }],
  }
}

function splitMentions(value, candidates, structuredIds) {
  const output = []
  let cursor = 0
  let searchFrom = 0
  while (searchFrom < value.length) {
    const at = value.indexOf('@', searchFrom)
    if (at < 0) break
    searchFrom = at + 1
    const match = findMention(value, at, candidates, structuredIds)
    if (!match) continue
    if (at > cursor) output.push({ type: 'text', value: value.slice(cursor, at) })
    output.push(mentionElement(match, value.slice(at, match.end)))
    cursor = match.end
    searchFrom = match.end
  }
  if (!output.length) return [{ type: 'text', value }]
  if (cursor < value.length) output.push({ type: 'text', value: value.slice(cursor) })
  return output
}

export function rehypeMentions({ agents = [], humans = [], mentionIds = [], allowAll = true } = {}) {
  const candidates = mentionCandidates(agents, humans, allowAll)
  const structuredIds = new Set(Array.isArray(mentionIds) ? mentionIds : [])
  return (tree) => {
    function visit(parent) {
      if (!parent?.children) return
      const children = []
      for (const child of parent.children) {
        if (child.type === 'text' && !skippedMentionTags.has(parent.tagName)) {
          children.push(...splitMentions(child.value, candidates, structuredIds))
        } else {
          if (child.type === 'element' && !skippedMentionTags.has(child.tagName)) visit(child)
          children.push(child)
        }
      }
      parent.children = children
    }
    visit(tree)
  }
}
