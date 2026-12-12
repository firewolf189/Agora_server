import { agentDisplayName, agentPresence } from '../presence.js'
import { runtimeLabel } from '../runtimes.js'
import { activitySubtitle, ageOf, compactDuration } from '../activityFormat.js'
import Avatar from './Avatar.jsx'
import { agentAvatarSrc } from '../avatars.js'

// 右侧面板与群聊头像弹窗共用的 Agent 详情卡。
// 徽章只展示连接态（presence）；活动块读与顶部条同一份账本（board agent），
// 复用 activitySubtitle，保证详情卡/顶部条 chip/抽屉三个出口口径一致。
export default function AgentDetails({ agent, boardAgent = null, nowMs = null, computers = [], onOpenDm, onMention, onRemove, busy, isDefault = false, t }) {
  if (!agent) return <div className="empty-state">{t('Agent not found.')}</div>
  const presence = agentPresence(agent)
  const computer = computers.find((item) => item.id === agent.computerId)
  const online = presence.tone === 'active'
  const activityTone = !online ? presence.tone
    : boardAgent?.working ? 'thinking'
      : (boardAgent?.holding || boardAgent?.owesReceipt) ? 'held'
        : 'active'
  const activityText = !online ? t(presence.label)
    : boardAgent ? activitySubtitle(boardAgent, t) : t('No current activity')
  const activityAge = !online || nowMs == null ? null
    : (boardAgent?.working || boardAgent?.holding)
      ? ageOf(boardAgent.currentAction?.lastAt || boardAgent.activity?.lastAt, nowMs)
      : boardAgent?.owesReceipt ? ageOf(boardAgent.backlog?.oldestMentionedAt, nowMs) : null
  return (
    <div className="context-agent-details">
      <div className="agent-profile">
        <Avatar className="avatar agent-avatar" src={agentAvatarSrc(agent)} name={agentDisplayName(agent)} />
        <div><strong>{agentDisplayName(agent)}{isDefault ? ` · ${t('Default agent')}` : ''}</strong><span className={`agent-state ${presence.tone}`}>{t(presence.label)}</span></div>
      </div>
      <section className={`agent-activity ${activityTone}`} aria-label={t('Activity')}>
        <div className="agent-activity-label"><span className={`status-dot ${activityTone}`}></span>{t('Activity')}</div>
        <p>{activityText}{activityAge != null && <span className="agent-activity-age">{compactDuration(activityAge)}</span>}</p>
      </section>
      <dl className="agent-facts">
        <div><dt>{t('Runtime')}</dt><dd>{runtimeLabel(agent.runtime) || t('Unknown')}</dd></div>
        <div><dt>{t('Model')}</dt><dd>{agent.model || t('Default model')}</dd></div>
        <div><dt>{t('Machine')}</dt><dd>{computer?.displayName || agent.computerName || computer?.name || t('Local computer')}</dd></div>
      </dl>
      <div className="context-actions">
        {onMention && <button type="button" onClick={() => onMention(agent)}>{t('Insert @mention')}</button>}
        <button type="button" className="primary-action" onClick={() => onOpenDm(agent.id)}>{t('Direct message')}</button>
        {onRemove && <button type="button" className="remove-action" onClick={onRemove} disabled={busy}
          aria-label={t('Remove @{name} from channel', { name: agentDisplayName(agent) })}>{t('Remove from channel')}</button>}
      </div>
      {agent.description && (
        <details className="agent-description-disclosure">
          <summary>{t('Role description / initial prompt')}</summary>
          <p className="agent-description">{agent.description}</p>
        </details>
      )}
    </div>
  )
}