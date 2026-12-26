// Presentation helpers for the run-state board. Everything here derives from
// server-observed evidence: there is deliberately no percentage, no ETA and no
// interpretation of how good an agent's work is. A heartbeat is liveness, never
// progress, so it is labelled as such instead of being counted as an action.

export const MINUTE_MS = 60_000
export const HOUR_MS = 60 * MINUTE_MS

export function ageOf(since, nowMs) {
  const parsed = Date.parse(since || '')
  if (!Number.isFinite(parsed)) return null
  return Math.max(0, nowMs - parsed)
}

export function formatDuration(value, t) {
  const ms = Math.max(0, Number(value) || 0)
  if (ms < MINUTE_MS) return t('{count} seconds', { count: Math.floor(ms / 1000) })
  const minutes = Math.floor(ms / MINUTE_MS)
  if (minutes < 60) return t('{count} minutes', { count: minutes })
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest
    ? t('{hours} h {minutes} min', { hours, minutes: rest })
    : t('{hours} h', { hours })
}

// Chips have room for a handful of characters, so they use a language-neutral
// compact form. The full wording lives in the accessible label.
export function compactDuration(value) {
  const ms = Math.max(0, Number(value) || 0)
  if (ms < MINUTE_MS) return `${Math.floor(ms / 1000)}s`
  const minutes = Math.floor(ms / MINUTE_MS)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest ? `${hours}h${rest}m` : `${hours}h`
}

export function shortTarget(target) {
  const text = String(target ?? '').trim()
  if (!text) return ''
  if (text.includes('/') && !/\s/.test(text)) {
    const parts = text.split('/').filter(Boolean)
    const last = parts.at(-1)
    if (last) return last
  }
  return text.length > 44 ? `${text.slice(0, 44)}…` : text
}

export function actionLabel(action) {
  if (!action) return ''
  const tool = action.toolName || action.label || action.detailKind || ''
  const target = shortTarget(action.target)
  return [tool, target].filter(Boolean).join(' · ')
}

export function severityOf(agent) {
  const attention = agent?.attention || []
  if (attention.some((signal) => signal.severity === 'critical')) return 'critical'
  if (attention.length) return 'warning'
  return 'ok'
}

export function signalTitle(kind, t) {
  const titles = {
    silent: 'No reply in the channel',
    backlog: 'Mentions waiting unanswered',
    spinning: 'Repeating the same action',
    stalled: 'Runtime reports a fault',
    unobserved: 'No activity frames received',
    unwoken: 'Delivered work never woke the agent',
  }
  return t(titles[kind] || 'Attention signal')
}

export function modelErrorHint(category, t) {
  const hints = {
    model_rejected: 'The model refused this input (content safety). Adjust your wording and send it again.',
    model_auth: 'The model call was rejected for an authentication issue. Check the model credential.',
    model_quota: 'The model call hit a quota or rate limit. Try again later.',
    model_transient: 'The model service had a temporary fault. It may recover on its own.',
  }
  return t(hints[category] || 'The model API reported an error.')
}

export function signalEvidence(signal, t) {
  const metrics = signal?.metrics || {}
  switch (signal?.kind) {
    case 'silent':
      return t('Last channel message was {duration} ago while {count} deliveries stay unconsumed; the alert threshold is {threshold}.', {
        duration: formatDuration(metrics.silenceMs, t),
        count: metrics.pending ?? 0,
        threshold: formatDuration(metrics.thresholdMs, t),
      })
    case 'backlog':
      return t('{count} mentions have waited at least {duration}. Channels: {channels}.', {
        count: metrics.mentioned ?? 0,
        duration: formatDuration(metrics.oldestAgeMs, t),
        channels: (metrics.channels || []).join('、') || t('unknown'),
      })
    case 'spinning':
      return t('{tool} on {target} ran {count} times within {duration} without a channel reply.', {
        tool: metrics.toolName || t('unknown tool'),
        target: shortTarget(metrics.target) || t('no target'),
        count: metrics.repeatCount ?? 0,
        duration: formatDuration(metrics.spanMs, t),
      })
    case 'stalled':
      if (metrics.errorCategory) {
        // 模型报错时优先展示可读提示，原始 detail 仍附在后（title 悬停可看全文）。
        return `${modelErrorHint(metrics.errorCategory, t)}（${t('Raw detail')}: ${metrics.detail || metrics.detailKind || ''}）`
      }
      return metrics.detail || metrics.detailKind || t('The runtime reported an abnormal state.')
    case 'unobserved':
      return metrics.neverObserved
        ? t('This session has never produced a single activity frame, although work is waiting. Threshold: {threshold}.', {
          threshold: formatDuration(metrics.thresholdMs, t),
        })
        : t('No activity frame for {duration}; the liveness threshold is {threshold}.', {
          duration: formatDuration(metrics.gapMs, t),
          threshold: formatDuration(metrics.thresholdMs, t),
        })
    case 'unwoken':
      return t('{count} deliveries have waited {duration} with no action and no reply since. Channels: {channels}. This points at the delivery wake-up chain, not at slowness.', {
        count: metrics.pending ?? 0,
        duration: formatDuration(metrics.waitedMs, t),
        channels: (metrics.channels || []).join('、') || t('unknown'),
      })
    default:
      return ''
  }
}

export function lifecycleLabel(agent, t) {
  const state = agent?.lifecycleState
  const labels = {
    running: 'Running',
    starting: 'Starting',
    stopping: 'Stopping',
    stopped: 'Stopped',
    machine_offline: 'Machine offline',
    start_failed: 'Start failed',
    stop_failed: 'Stop failed',
  }
  return t(labels[state] || 'Unknown state')
}

// One subtitle shared by the strip chip and the drawer action tile. It answers
// "what is this session doing right now" with honest states only: a concrete
// action, a control-plane hold, or nothing (idle / awaiting a receipt). Attention
// signals are deliberately not part of it: an alert is not evidence of work.
export function activitySubtitle(agent, t) {
  const action = agent?.currentAction
  if (action) return actionLabel(action)
  if (agent?.holding) return t('Holding · waiting to retry')
  // A parked decision is a neutral wait, never an anomaly: the human's silence
  // is not the agent's fault, and the chip must say so instead of guessing.
  if ((agent?.waitingHuman?.count ?? 0) > 0) return t('Waiting for a human decision')
  const queued = agent?.backlog?.total ?? 0
  const owesReceipt = agent?.owesReceipt ?? queued > 0
  const working = agent?.working ?? Boolean(action)
  const idle = agent?.idle ?? (!owesReceipt && !working && !agent?.holding)
  if (idle) return t('Idle · nothing pending')
  if (owesReceipt) return t('{count} deliveries awaiting receipt', { count: agent?.backlog?.owed ?? queued })
  return agent?.activity?.isHeartbeat ? t('Heartbeat only') : t('No action observed')
}

// Why a decision is parked. waiting_human is the agent's own explicit request
// for a human decision; gate_active means an earlier question in the same
// conversation is still open, so this message queues behind it.
export function heldReasonLabel(reason, t) {
  if (reason === 'gate_active') return t('Paused behind an open question')
  return t('Waiting for a human decision')
}

export function timelineLabel(row, t) {
  if (row.toolName) {
    const target = shortTarget(row.target)
    return [row.toolName, target].filter(Boolean).join(' · ')
  }
  if (row.text) return row.text
  return row.detail || row.detailKind || t('Activity')
}

// 抽屉时间线专用全量口径：不继承 shortTarget 的 44 字符硬切，
// 长命令靠换行完整展示；顶部 chip 空间小仍用 timelineLabel。
export function timelineFullLabel(row, t) {
  if (row.toolName) {
    const target = String(row.target ?? '').trim()
    return [row.toolName, target].filter(Boolean).join(' · ')
  }
  if (row.text) return row.text
  return row.detail || row.detailKind || t('Activity')
}

// The daemon stream is mostly transport envelope. Reporting how much of it was
// folded away is what keeps a single direct question from looking like sixty
// separate actions, while still proving the session is alive.
export function timelineSummary(agent, t) {
  const stats = agent?.timelineStats
  const frames = stats?.frames ?? agent?.activity?.frames ?? 0
  if (!frames) return t('No activity frame has been received yet.')
  const actions = stats?.actionFrames ?? 0
  const envelope = stats?.envelopeFrames ?? 0
  const beats = stats?.heartbeatFrames ?? 0
  if (!actions) {
    return t('{frames} frames received, all transport or heartbeat: no concrete action yet.', { frames })
  }
  return t('{actions} real actions out of {frames} frames; {envelope} transport frames and {beats} heartbeats folded away.', {
    actions, frames, envelope, beats,
  })
}

export function clockTime(value, language) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}