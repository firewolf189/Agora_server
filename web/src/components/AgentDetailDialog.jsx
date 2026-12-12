import AgentDetails from './AgentDetails.jsx'
import Avatar from './Avatar.jsx'
import { agentAvatarSrc } from '../avatars.js'
import { agentDisplayName } from '../presence.js'
import { useI18n } from '../i18n.jsx'

// 群聊中点击 Agent 头像/名字弹出的独立详情窗口，内容与右侧面板一致。
export default function AgentDetailDialog({
  agent,
  boardAgent = null,
  boardNowMs = null,
  computers,
  onClose,
  onOpenDm,
  onMention,
  onRemove,
  busy = false,
  isDefault = false,
}) {
  const { t } = useI18n()
  return (
    <div className="dialog-backdrop">
      <section className="resource-dialog agent-detail-dialog" role="dialog" aria-modal="true" aria-labelledby="agent-detail-dialog-title">
        <header className="dialog-header">
          <div>
            <h2 id="agent-detail-dialog-title">{t('Agent details')}</h2>
            <p>{agent ? <><Avatar as="span" className="avatar tiny" src={agentAvatarSrc(agent)} name={agentDisplayName(agent)} />{agentDisplayName(agent)}</> : t('Agent not found.')}</p>
          </div>
          <button type="button" className="close-panel" onClick={onClose} aria-label={t('Close agent details')} autoFocus>×</button>
        </header>
        <div className="agent-detail-body">
          <AgentDetails agent={agent} boardAgent={boardAgent} nowMs={boardNowMs} computers={computers} t={t} isDefault={isDefault}
            onOpenDm={onOpenDm} onMention={onMention} onRemove={onRemove} busy={busy} />
        </div>
      </section>
    </div>
  )
}