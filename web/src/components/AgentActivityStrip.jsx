import { useI18n } from '../i18n.jsx'
import { activitySubtitle, ageOf, compactDuration, formatDuration, severityOf } from '../activityFormat.js'

// A permanently visible, deliberately quiet band under the top bar. It lists
// every session the daemon reports as alive, but "online" is never sold as
// "working": the lead carries two separate counts, and each chip's subtitle
// only claims a concrete action while fresh evidence supports it.
export default function AgentActivityStrip({
  agents = [],
  counts = { running: 0, working: 0, holding: 0, awaitingReceipt: 0, attention: 0, critical: 0, waitingHuman: 0 },
  thresholds = null,
  nowMs,
  collapsed = false,
  connection = 'connecting',
  onToggleCollapsed,
  onOpenAgent,
  onOpenAttention,
  onOpenWaiting,
}) {
  const { t } = useI18n()
  const silenceLimit = thresholds?.silenceMs ?? 15 * 60 * 1000
  const backlogLimit = thresholds?.backlogMs ?? 10 * 60 * 1000
  const running = counts.running ?? agents.length
  const working = counts.working
    ?? agents.filter((agent) => agent.working ?? Boolean(agent.currentAction)).length
  // The lead must account for every visible chip: a parked or receipt-owing
  // session is shown, so it also gets a count. The buckets are disjoint.
  const holding = counts.holding ?? agents.filter((agent) => agent.holding).length
  const awaitingReceipt = counts.awaitingReceipt
    ?? agents.filter((agent) => (agent.owesReceipt ?? (agent.backlog?.total ?? 0) > 0) && !agent.working && !agent.holding).length
  // The band shows only sessions that are working, holding, owe a receipt, wait
  // on a human, or carry an attention signal. A healthy idle session is noise:
  // listing it invited "neither working nor broken" confusion.
  const visible = agents.filter((agent) => agent.idle !== true || (agent.attention || []).length > 0)

  if (!running) {
    return (
      <div className="activity-strip activity-strip-idle">
        <span className="activity-dot" data-severity="idle" aria-hidden="true" />
        <span className="activity-idle-text">{t('No agent session is online')}</span>
        {connection === 'reconnecting' && <span className="activity-connection">{t('Reconnecting')}</span>}
      </div>
    )
  }

  return (
    <div className="activity-strip" data-collapsed={collapsed ? 'true' : 'false'}>
      <div className="activity-strip-lead">
        <span className="activity-dot" data-severity={counts.critical ? 'critical' : counts.attention ? 'warning' : 'ok'}
          aria-hidden="true" />
        <span className="activity-strip-count"
          title={t('Sessions the daemon reports as alive; being online is not working')}>
          {t('Online')} · {running}
        </span>
        <span className="activity-strip-work" data-active={working > 0 ? 'true' : 'false'}
          title={t('Sessions with a concrete action observed inside the freshness window')}>
          {t('Working')} · {working}
        </span>
        {holding > 0 && (
          <span className="activity-strip-work" data-active="false"
            title={t('Parked by a control-plane hold, waiting to retry; not counted as working')}>
            {t('Holding')} · {holding}
          </span>
        )}
        {awaitingReceipt > 0 && (
          <span className="activity-strip-work" data-active="false"
            title={t('Finished a turn but still owes a channel reply')}>
            {t('Awaiting receipt')} · {awaitingReceipt}
          </span>
        )}
      </div>

      {!collapsed && visible.length === 0 && (
        <p className="activity-empty">{t('All sessions idle · nothing needs attention')}</p>
      )}
      {!collapsed && visible.length > 0 && (
        <ul className="activity-chips" aria-label={t('Online agent sessions')}>
          {visible.map((agent) => {
            const severity = severityOf(agent)
            const action = agent.currentAction
            const silence = ageOf(agent.output?.silenceSince, nowMs) ?? agent.output?.silenceMs ?? null
            const backlogAge = ageOf(agent.backlog?.oldestMentionedAt, nowMs) ?? agent.backlog?.oldestMentionedAgeMs ?? 0
            const mentioned = agent.backlog?.mentioned ?? 0
            const queued = agent.backlog?.total ?? 0
            const owed = agent.backlog?.owed ?? queued
            const waiting = agent.waitingHuman?.count ?? 0
            // Silence is only worth flagging when the agent actually owes a
            // receipt. An empty inbox means idle, which is a normal state.
            const owesReceipt = agent.owesReceipt ?? owed > 0
            const actionText = activitySubtitle(agent, t)
            const repeat = action?.repeatCount ?? 0
            return (
              <li key={agent.id} className="activity-chip-item">
                <button type="button" className="activity-chip" data-severity={severity}
                  aria-label={t('Open run details of {name}', { name: agent.displayName })}
                  onClick={() => onOpenAgent?.(agent.id)}>
                  <span className="activity-dot" data-severity={severity} aria-hidden="true" />
                  <span className="activity-chip-name">{agent.displayName}</span>
                  <span className="activity-chip-action" title={action?.target || actionText}>{actionText}</span>
                  {repeat > 1 && <span className="activity-chip-repeat">×{repeat}</span>}
                  {silence != null && (
                    <span className="activity-chip-badge"
                      data-level={owesReceipt && silence >= silenceLimit ? 'warn' : 'calm'}
                      title={owesReceipt
                        ? t('Silent in channel for {duration}', { duration: formatDuration(silence, t) })
                        : t('Silent for {duration}, with nothing delivered to answer', { duration: formatDuration(silence, t) })}>
                      {compactDuration(silence)}
                    </span>
                  )}
                  {waiting > 0 && (
                    <span className="activity-chip-badge" data-level="calm"
                      title={t('Waiting for a human decision')}>
                      {t('awaiting human')}{waiting > 1 ? ` ×${waiting}` : ''}
                    </span>
                  )}
                  {(mentioned > 0 || queued > 0) && (
                    <span className="activity-chip-badge" data-level={mentioned > 0 && backlogAge >= backlogLimit ? 'warn' : 'calm'}
                      title={mentioned > 0
                        ? t('{count} mentions waiting, oldest {duration}', { count: mentioned, duration: formatDuration(backlogAge, t) })
                        : owed > 0
                          ? t('{count} queued deliveries', { count: queued })
                          : t('CC to a human — their silence is not an agent obligation.')}>
                      {mentioned > 0 ? `@${mentioned}` : queued}
                    </span>
                  )}
                </button>
              </li>
            )
          })}
        </ul>
      )}

      <div className="activity-strip-tail">
        {(counts.waitingHuman ?? 0) > 0 && (
          <button type="button" className="activity-attention" data-critical="false"
            title={t('Waiting for a human decision')} onClick={onOpenWaiting}>
            {t('{count} waiting on a human', { count: counts.waitingHuman })}
          </button>
        )}
        {counts.attention > 0 && (
          <button type="button" className="activity-attention" data-critical={counts.critical ? 'true' : 'false'}
            onClick={onOpenAttention}>
            {t('{count} need attention', { count: counts.attention })}
          </button>
        )}
        {connection === 'reconnecting' && <span className="activity-connection">{t('Reconnecting')}</span>}
        <button type="button" className="activity-collapse" aria-expanded={!collapsed}
          aria-label={collapsed ? t('Expand agent activity') : t('Collapse agent activity')}
          onClick={() => onToggleCollapsed?.(!collapsed)}>
          <span aria-hidden="true">{collapsed ? '▾' : '▴'}</span>
        </button>
      </div>
    </div>
  )
}