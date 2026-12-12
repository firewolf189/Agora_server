import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api.js'
import { useI18n } from '../i18n.jsx'
import ResizeHandle from './ResizeHandle.jsx'
import Avatar from './Avatar.jsx'
import { agentAvatarSrc } from '../avatars.js'
import {
  activitySubtitle, ageOf, clockTime, compactDuration, formatDuration,
  heldReasonLabel, lifecycleLabel, severityOf, signalEvidence, signalTitle, timelineFullLabel, timelineSummary,
} from '../activityFormat.js'

const MUTE_MINUTES = 30

// 抽屉可拖拽宽度：与左右侧栏同款持久化模式；上限随视口变化，
// 窄屏媒体查询隐藏手柄并接管 100vw，拖拽记忆不影响响应式布局。
const DRAWER_WIDTH_KEY = 'agora-activity-drawer-width'
const DRAWER_DEFAULT = 440
const DRAWER_MIN = 360
function drawerMax() { return Math.max(DRAWER_MIN, Math.floor(window.innerWidth * 0.7)) }
function readDrawerWidth() {
  const stored = Number.parseInt(localStorage.getItem(DRAWER_WIDTH_KEY) || '', 10)
  const value = Number.isFinite(stored) ? stored : DRAWER_DEFAULT
  return Math.max(DRAWER_MIN, Math.min(drawerMax(), value))
}

function suppressionLabel(signal, t) {
  if (signal.acked) return t('Acknowledged')
  if (signal.muted) return t('Muted')
  if (signal.cooling) return t('In cooldown')
  return ''
}

// The drawer answers three questions with server-observed evidence only: what
// the agent is concretely doing, how long it has been silent, and which
// addressed messages it has not consumed. There is no percentage and no ETA
// anywhere, because neither can be derived honestly from these signals.
export default function AgentActivityDrawer({
  agentId,
  summary = null,
  nowMs,
  thresholds = null,
  currentUser = null,
  onClose,
  onOpenChannel,
  onOpenDm,
  onAck,
  onMute,
  onChanged,
}) {
  const { t, language } = useI18n()
  const [detail, setDetail] = useState({ key: null, agent: null, error: '' })
  const [revision, setRevision] = useState(0)
  const [actionError, setActionError] = useState('')
  const [busyKey, setBusyKey] = useState('')
  const [nudge, setNudge] = useState({ open: false, target: '', text: '', loading: false, sending: false, sent: '' })
  const [restart, setRestart] = useState({ phase: 'idle', message: '' })
  const [releaseNote, setReleaseNote] = useState('')
  const [width, setWidth] = useState(readDrawerWidth)
  const requestId = useRef(0)
  const closeRef = useRef(null)

  useEffect(() => { localStorage.setItem(DRAWER_WIDTH_KEY, String(width)) }, [width])
  useEffect(() => {
    // 视口变化时把已存宽度重新钳制到允许范围，避免小窗口下抽屉宽失控。
    function reclamp() { setWidth((current) => Math.max(DRAWER_MIN, Math.min(drawerMax(), current))) }
    window.addEventListener('resize', reclamp)
    return () => window.removeEventListener('resize', reclamp)
  }, [])

  const pulse = summary?.activity?.lastAt || ''
  const requestKey = `${agentId}|${revision}|${pulse}`
  const agent = detail.key === requestKey && detail.agent ? detail.agent : summary
  const loading = Boolean(agentId) && detail.key !== requestKey

  useEffect(() => {
    if (!agentId) return undefined
    const id = ++requestId.current
    let cancelled = false
    api(`/api/activity-board/agents/${encodeURIComponent(agentId)}`)
      .then((data) => {
        if (cancelled || id !== requestId.current) return
        setDetail({ key: requestKey, agent: data.agent, error: '' })
      })
      .catch((reason) => {
        if (cancelled || id !== requestId.current) return
        setDetail({ key: requestKey, agent: null, error: reason.message })
      })
    return () => { cancelled = true }
  }, [agentId, requestKey])

  // The drawer is keyed by agent id upstream, so switching agents remounts it
  // and every transient form state starts clean without an effect.
  useEffect(() => {
    closeRef.current?.focus()
  }, [agentId])

  useEffect(() => {
    function onKey(event) {
      if (event.key === 'Escape') onClose?.()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const reload = useCallback(() => {
    setRevision((value) => value + 1)
    onChanged?.()
  }, [onChanged])

  async function run(key, task) {
    setBusyKey(key)
    setActionError('')
    try {
      await task()
    } catch (reason) {
      setActionError(reason.message)
    } finally {
      setBusyKey('')
    }
  }

  async function openNudge() {
    setNudge({ open: true, target: '', text: '', loading: true, sending: false, sent: '' })
    try {
      const data = await api(`/api/agents/${encodeURIComponent(agentId)}/nudge-draft`)
      setNudge((current) => current.open
        ? { ...current, loading: false, text: data.draft || '' }
        : current)
    } catch (reason) {
      setNudge((current) => ({ ...current, loading: false }))
      setActionError(reason.message)
    }
  }

  async function sendNudge(event) {
    event.preventDefault()
    if (!nudge.text.trim() || nudge.sending) return
    setNudge((current) => ({ ...current, sending: true }))
    setActionError('')
    try {
      const result = await api(`/api/agents/${encodeURIComponent(agentId)}/nudge`, {
        method: 'POST',
        body: JSON.stringify({
          content: nudge.text,
          ...(nudge.target ? { channelId: nudge.target } : {}),
        }),
      })
      const where = nudge.target
        ? agent?.backlog?.byChannel?.find((bucket) => bucket.channelId === nudge.target)?.channelLabel || t('the selected channel')
        : t('the private conversation')
      setNudge({ open: false, target: '', text: '', loading: false, sending: false, sent: t('Nudge sent to {target}.', { target: where }) })
      reload()
      return result
    } catch (reason) {
      setNudge((current) => ({ ...current, sending: false }))
      setActionError(reason.message)
      return null
    }
  }

  async function confirmRestart() {
    setRestart({ phase: 'running', message: t('Stopping the agent, then starting it again…') })
    setActionError('')
    try {
      const result = await api(`/api/agents/${encodeURIComponent(agentId)}/restart`, { method: 'POST', body: '{}' })
      setRestart({
        phase: 'done',
        message: t('{name} is running again after the daemon acknowledged its launch.', { name: agent?.displayName || '' }),
      })
      reload()
      return result
    } catch (reason) {
      // A sent control frame proves nothing: the daemon receipt decides, and a
      // failed launch has to stay visible instead of looking like a success.
      setRestart({ phase: 'failed', message: reason.message })
      reload()
      return null
    }
  }

  if (!agentId) return null

  const silence = ageOf(agent?.output?.silenceSince, nowMs) ?? agent?.output?.silenceMs ?? null
  const elapsed = ageOf(agent?.session?.startedAt, nowMs) ?? agent?.session?.elapsedMs ?? null
  const mentioned = agent?.backlog?.mentioned ?? 0
  const queued = agent?.backlog?.total ?? 0
  const action = agent?.currentAction || null
  const signals = agent?.signals || []
  const items = agent?.backlog?.items || []
  const timeline = agent?.timeline || []
  const stats = agent?.timelineStats || null
  const severity = severityOf(agent)
  const silenceLimit = thresholds?.silenceMs ?? 15 * 60 * 1000
  const spinLimit = thresholds?.spinCount ?? 5
  // An agent with an empty inbox and no running action is idle. Silence alone is
  // not an incident, so the tile must not turn amber for it.
  const owesReceipt = agent?.owesReceipt ?? queued > 0
  const nudgeTargets = (agent?.backlog?.byChannel || []).filter((bucket) => bucket.mentioned > 0)
  const waiting = agent?.waitingHuman || { count: 0, items: [] }
  const humanDirected = agent?.backlog?.humanDirected ?? 0
  // 同群共享的他人 Agent 只读：治理动作（ack/mute/nudge/restart/DM）仅创建者可用，
  // 与服务端 ownAgent 门控同口径，避免显示点了就 404 的按钮。
  const canManage = Boolean(currentUser && agent?.creatorId && agent.creatorId === currentUser.id)

  // The override is a human decision, not an agent action: it releases every
  // parked decision in the conversation so the relay can continue even if the
  // human never answers the original question.
  function releaseGate(channelId) {
    return run(`release:${channelId}`, async () => {
      const result = await api(`/api/channels/${encodeURIComponent(channelId)}/gate/release`, {
        method: 'POST', body: '{}',
      })
      setReleaseNote(t('{count} held deliveries released.', { count: result.gateReleased ?? 0 }))
      reload()
    })
  }

  return (
    <>
      <div className="activity-scrim" onClick={onClose} aria-hidden="true" />
      <aside className="activity-drawer" style={{ '--drawer-width': `${width}px` }}
        role="dialog" aria-modal="true" aria-label={t('Agent run details')}>
        <ResizeHandle invert label={t('Resize run details')} width={width} min={DRAWER_MIN} max={drawerMax()}
          defaultWidth={DRAWER_DEFAULT} onChange={setWidth} />
        <header className="activity-drawer-head" data-severity={severity}>
          <div className="activity-drawer-identity">
            <strong>{agent?.displayName || t('Loading…')}</strong>
            <span className="activity-drawer-handle">{agent && <Avatar as="span" className="avatar tiny" src={agentAvatarSrc(agent)} name={agent.name} />}{agent?.name || agentId}</span>
          </div>
          <span className="activity-lifecycle" data-state={agent?.lifecycleState || 'unknown'}>
            {lifecycleLabel(agent, t)}
          </span>
          <button type="button" className="activity-drawer-close" ref={closeRef} onClick={onClose}
            aria-label={t('Close run details')}>×</button>
        </header>

        <div className="activity-drawer-body">
          <p className="activity-drawer-meta">
            {[agent?.runtime, agent?.model, agent?.computerName].filter(Boolean).join(' · ')}
          </p>
          {agent && !canManage && (
            <p className="activity-timeline-note" role="note">{t('Shared by another member · read-only')}</p>
          )}
          {agent?.lifecycleError && <div className="form-error" role="alert">{agent.lifecycleError}</div>}
          {detail.key === requestKey && detail.error && <div className="form-error" role="alert">{detail.error}</div>}
          {actionError && <div className="form-error" role="alert">{actionError}</div>}

          <div className="activity-tiles">
            <div className="activity-tile"
              data-level={owesReceipt && silence != null && silence >= silenceLimit ? 'warn' : 'calm'}>
              <span className="activity-tile-label">{t('Silent in channel')}</span>
              <strong className="activity-tile-value">{silence == null ? t('Unknown') : formatDuration(silence, t)}</strong>
              <span className="activity-tile-note">
                {!owesReceipt
                  ? t('Nothing delivered to answer · idle')
                  : agent?.output?.lastMessageAt
                    ? t('Last message at {time}', { time: clockTime(agent.output.lastMessageAt, language) })
                    : t('No channel message since launch')}
              </span>
            </div>
            <div className="activity-tile" data-level={mentioned > 0 ? 'warn' : 'calm'}>
              <span className="activity-tile-label">{t('Mentions waiting')}</span>
              <strong className="activity-tile-value">{mentioned}</strong>
              <span className="activity-tile-note">{t('{count} queued deliveries in total', { count: queued })}</span>
            </div>
            <div className="activity-tile" data-level={(action?.repeatCount ?? 0) >= spinLimit ? 'warn' : 'calm'}>
              <span className="activity-tile-label">{t('Current action repeats')}</span>
              <strong className="activity-tile-value">{action ? `×${action.repeatCount}` : '—'}</strong>
              <span className="activity-tile-note" title={action?.target || ''}>
                {activitySubtitle(agent, t)}
              </span>
            </div>
            <div className="activity-tile">
              <span className="activity-tile-label">{t('Session length')}</span>
              <strong className="activity-tile-value">{elapsed == null ? t('Unknown') : formatDuration(elapsed, t)}</strong>
              <span className="activity-tile-note">
                {t('{count} messages sent this session', { count: agent?.output?.sessionMessageCount ?? 0 })}
              </span>
            </div>
          </div>

          {waiting.count > 0 && (
            <section className="activity-section" aria-label={t('Waiting on a human')}>
              <div className="activity-section-head">
                <h3>{t('Waiting on a human')}</h3>
                <span className="activity-section-count">{t('{count} items', { count: waiting.count })}</span>
              </div>
              <p className="activity-timeline-note">
                {t('Paused until a human replies in the channel. Nothing is dropped; replying releases the oldest first.')}
              </p>
              {waiting.items.map((item) => (
                <article key={item.decisionId} className="activity-backlog" data-mentioned="false">
                  <div className="activity-backlog-head">
                    <span className="activity-backlog-channel">{item.channelLabel}</span>
                    <span className="activity-backlog-flag" data-kind="human">{heldReasonLabel(item.heldReason, t)}</span>
                    <span className="activity-backlog-age">{compactDuration(ageOf(item.createdAt, nowMs))}</span>
                  </div>
                  <p className="activity-backlog-preview">{item.preview}</p>
                  <div className="activity-backlog-foot">
                    <span>{item.senderName || t('Unknown')} · {clockTime(item.createdAt, language)}</span>
                    <button type="button" onClick={() => onOpenChannel?.(item.channelId)}>
                      {t('Open channel')}
                    </button>
                    <button type="button" disabled={busyKey === `release:${item.channelId}`}
                      onClick={() => releaseGate(item.channelId)}>
                      {busyKey === `release:${item.channelId}` ? t('Resuming…') : t('Resume delivery')}
                    </button>
                  </div>
                </article>
              ))}
            </section>
          )}
          {/* The confirmation outlives the section: once the last held item is
              released the block unmounts, but the human still deserves proof. */}
          {releaseNote && <p className="activity-foot-note" role="status">{releaseNote}</p>}

          <section className="activity-section" aria-label={t('Attention signals')}>
            <div className="activity-section-head">
              <h3>{t('Attention signals')}</h3>
              {canManage && (agent?.mutedUntil
                ? (
                  <button type="button" className="activity-quiet-button" disabled={busyKey === 'unmute'}
                    onClick={() => run('unmute', async () => { await onMute?.(agentId, 0); reload() })}>
                    {t('Muted until {time} · unmute', { time: clockTime(agent.mutedUntil, language) })}
                  </button>
                )
                : (
                  <button type="button" className="activity-quiet-button" disabled={busyKey === 'mute'}
                    onClick={() => run('mute', async () => { await onMute?.(agentId, MUTE_MINUTES); reload() })}>
                    {t('Mute this agent for {count} minutes', { count: MUTE_MINUTES })}
                  </button>
                ))}
            </div>
            {!signals.length && (
              <p className="activity-empty">{t('No abnormal signal observed. Being busy is not a fault.')}</p>
            )}
            {signals.map((signal) => (
              <article key={signal.kind} className="activity-signal" data-severity={signal.severity}
                data-suppressed={signal.suppressed ? 'true' : 'false'}>
                <div className="activity-signal-head">
                  <strong>{signalTitle(signal.kind, t)}</strong>
                  <span className="activity-signal-age">
                    {compactDuration(ageOf(signal.since, nowMs) ?? signal.ageMs)}
                  </span>
                </div>
                <p className="activity-signal-evidence">{signalEvidence(signal, t)}</p>
                {signal.suppressed
                  ? <span className="activity-signal-state">{suppressionLabel(signal, t)}</span>
                  : (
                    <div className="activity-signal-actions">
                      {canManage && (
                        <button type="button" disabled={busyKey === `ack:${signal.kind}`}
                          onClick={() => run(`ack:${signal.kind}`, async () => { await onAck?.(agentId, signal.kind); reload() })}>
                          {t('Got it')}
                        </button>
                      )}
                      <span className="activity-signal-hint">
                        {canManage
                          ? t('Alerts again only when the evidence gets worse.')
                          : t('Only the creator can acknowledge this signal.')}
                      </span>
                    </div>
                  )}
              </article>
            ))}
          </section>

          <section className="activity-section" aria-label={t('Unconsumed inbox')}>
            <div className="activity-section-head">
              <h3>{t('Unconsumed inbox')}</h3>
              <span className="activity-section-count">
                {t('{count} items', { count: queued })}
                {humanDirected > 0 && ` · ${t('{count} human-directed cc not owed', { count: humanDirected })}`}
              </span>
            </div>
            {!items.length && <p className="activity-empty">{t('The agent has consumed every delivered message.')}</p>}
            {items.map((item) => (
              <article key={item.deliveryId} className="activity-backlog" data-mentioned={item.mentioned && !item.humanDirected ? 'true' : 'false'}>
                <div className="activity-backlog-head">
                  <span className="activity-backlog-channel">{item.channelLabel}</span>
                  {item.mentioned && !item.humanDirected && <span className="activity-backlog-flag">{t('mentions you')}</span>}
                  {item.humanDirected && (
                    <span className="activity-backlog-flag" data-kind="human"
                      title={t('CC to a human — their silence is not an agent obligation.')}>
                      {t('human-directed cc')}
                    </span>
                  )}
                  {item.awaitHuman && <span className="activity-backlog-flag" data-kind="human">{t('awaiting human')}</span>}
                  <span className="activity-backlog-age">{compactDuration(ageOf(item.createdAt, nowMs) ?? item.ageMs)}</span>
                </div>
                <p className="activity-backlog-preview">{item.preview}</p>
                <div className="activity-backlog-foot">
                  <span>{item.senderName || t('Unknown')} · {clockTime(item.createdAt, language)}</span>
                  <button type="button" onClick={() => onOpenChannel?.(item.parentChannelId || item.channelId)}>
                    {t('Open channel')}
                  </button>
                </div>
              </article>
            ))}
          </section>

          <section className="activity-section" aria-label={t('Action timeline')}>
            <div className="activity-section-head">
              <h3>{t('Action timeline')}</h3>
              <span className="activity-section-count">
                {t('{count} actions · newest first', { count: stats?.actionFrames ?? timeline.length })}
              </span>
            </div>
            <p className="activity-timeline-note">{timelineSummary(agent, t)}</p>
            {!timeline.length && (
              <p className="activity-empty">
                {(stats?.frames ?? 0) > 0
                  ? t('Frames are arriving, but none of them is a concrete action yet.')
                  : t('No activity frame has been received yet.')}
              </p>
            )}
            <ol className="activity-timeline">
              {timeline.map((row) => (
                <li key={`${row.at}|${row.detailKind}|${row.toolName || ''}|${row.target || ''}`}
                  className="activity-timeline-row" data-heartbeat={row.isHeartbeat ? 'true' : 'false'}>
                  <span className="activity-timeline-time">
                    {clockTime(row.at, language)}
                    {row.count > 1 && row.lastAt && row.lastAt !== row.at
                      ? `–${clockTime(row.lastAt, language)}`
                      : ''}
                  </span>
                  <span className="activity-timeline-label" title={row.target || row.detail || ''}>
                    {timelineFullLabel(row, t)}
                  </span>
                  {row.count > 1 && <span className="activity-timeline-count">×{row.count}</span>}
                  {row.isHeartbeat && <span className="activity-timeline-tag">{t('heartbeat')}</span>}
                </li>
              ))}
            </ol>
            {stats?.lastActionAt && (
              <p className="activity-timeline-foot">
                {t('Last concrete action at {time}', { time: clockTime(stats.lastActionAt, language) })}
              </p>
            )}
          </section>
        </div>

        <footer className="activity-drawer-foot">
          {nudge.sent && <p className="activity-foot-note" role="status">{nudge.sent}</p>}
          {restart.phase !== 'idle' && (
            <p className="activity-foot-note" data-phase={restart.phase}
              role={restart.phase === 'failed' ? 'alert' : 'status'}>{restart.message}</p>
          )}

          {nudge.open && (
            <form className="activity-nudge" onSubmit={sendNudge}>
              <label className="activity-nudge-target" htmlFor="activity-nudge-target">
                <span>{t('Send to')}</span>
                <select id="activity-nudge-target" value={nudge.target}
                  onChange={(event) => setNudge((current) => ({ ...current, target: event.target.value }))}>
                  <option value="">{t('Private conversation (default)')}</option>
                  {nudgeTargets.map((bucket) => (
                    <option key={bucket.channelId} value={bucket.channelId}>
                      {bucket.channelLabel} · {t('{count} mentions', { count: bucket.mentioned })}
                    </option>
                  ))}
                </select>
              </label>
              <label className="visually-hidden" htmlFor="activity-nudge-text">{t('Nudge message')}</label>
              <textarea id="activity-nudge-text" rows={7} value={nudge.text}
                placeholder={nudge.loading ? t('Loading…') : t('Write the status request')}
                onChange={(event) => setNudge((current) => ({ ...current, text: event.target.value }))} />
              <div className="activity-nudge-actions">
                <button type="submit" className="primary" disabled={nudge.sending || nudge.loading || !nudge.text.trim()}>
                  {nudge.sending ? t('Sending…') : t('Send nudge')}
                </button>
                <button type="button" onClick={() => setNudge((current) => ({ ...current, open: false }))}>
                  {t('Cancel')}
                </button>
              </div>
            </form>
          )}

          {restart.phase === 'confirm' && (
            <div className="activity-restart-confirm">
              <p>{t('Restarting stops the current session. Unsaved reasoning in this run is lost.')}</p>
              <div className="activity-nudge-actions">
                <button type="button" className="danger" onClick={confirmRestart}>{t('Restart now')}</button>
                <button type="button" onClick={() => setRestart({ phase: 'idle', message: '' })}>{t('Cancel')}</button>
              </div>
            </div>
          )}

          {canManage && !nudge.open && restart.phase !== 'confirm' && (
            <div className="activity-foot-actions">
              <button type="button" className="primary" onClick={openNudge}>{t('Nudge for a status reply')}</button>
              <button type="button" onClick={() => onOpenDm?.(agentId)}>{t('Direct message')}</button>
              <button type="button" className="danger" disabled={restart.phase === 'running'}
                onClick={() => setRestart({ phase: 'confirm', message: '' })}>
                {restart.phase === 'running' ? t('Restarting…') : t('Restart agent')}
              </button>
            </div>
          )}
          {loading && <p className="activity-foot-note">{t('Loading…')}</p>}
        </footer>
      </aside>
    </>
  )
}