import { useState } from 'react'
import Conversation from './Conversation.jsx'
import ChannelFilesPanel from './ChannelFilesPanel.jsx'
import AgentDetails from './AgentDetails.jsx'
import { api } from '../api.js'
import { useConversation } from '../hooks/useConversation.js'
import { agentDisplayName } from '../presence.js'
import { runtimeLabel } from '../runtimes.js'
import { useI18n } from '../i18n.jsx'

export default function ContextPanel({
  panel,
  channels,
  agents,
  boardAgents = [],
  boardNowMs = null,
  channelAgents,
  channelHumans = [],
  currentUser,
  computers,
  drafts,
  onDraftChange,
  mentionsByChannel,
  onMentionsChange,
  onClose,
  onOpenDm,
  onMention,
  onMessage,
  onAgentEvent,
  onSent,
  onChannelAgentsChange,
  scrollPositions,
  filesRevision = 0,
  onLocateFile,
  locate = null,
  onOpenAgent = null,
}) {
  const { t } = useI18n()
  const [candidate, setCandidate] = useState('')
  const [membershipBusy, setMembershipBusy] = useState('')
  const [membershipError, setMembershipError] = useState('')
  const threadId = panel.type === 'thread' ? panel.channelId : null
  const thread = channels.find((channel) => channel.id === threadId)
  const parent = channels.find((channel) => channel.id === thread?.parentChannelId)
  const conversation = useConversation(threadId, { onMessage, onAgentEvent })
  const selectedAgent = panel.type === 'agent'
    ? agents.find((agent) => agent.id === panel.agentId)
    : null
  const managedChannel = panel.type === 'agents'
    ? channels.find((channel) => channel.id === panel.channelId)
    : null
  const filesChannel = panel.type === 'files'
    ? channels.find((channel) => channel.id === panel.channelId)
    : null
  const title = panel.type === 'thread'
    ? `${t('Thread')} ${thread?.shortId || ''}`
    : panel.type === 'agents' ? t('Channel agents')
      : panel.type === 'files' ? t('Files') : t('Agent details')
  const subtitle = panel.type === 'thread'
    ? `#${parent?.name || 'channel'}`
    : panel.type === 'agents'
      ? `#${managedChannel?.name || 'channel'} · ${t('only members receive messages')}`
      : panel.type === 'files'
        ? `${filesChannel?.kind === 'dm' ? '@' : '#'}${filesChannel?.name || 'channel'} · ${t('Includes files shared in task threads')}`
        : t('Runtime and connection')
  const availableAgents = agents.filter((agent) => !channelAgents.some((member) => member.id === agent.id))

  async function updateMembership(agentId, included) {
    if (!managedChannel || managedChannel.system || membershipBusy) return
    setMembershipBusy(agentId)
    setMembershipError('')
    try {
      const path = `/api/channels/${encodeURIComponent(managedChannel.id)}/members${included ? '' : `/${encodeURIComponent(agentId)}`}`
      const result = await api(path, included
        ? { method: 'POST', body: JSON.stringify({ agentId }) }
        : { method: 'DELETE' })
      onChannelAgentsChange(managedChannel.id, result.agents)
      if (included) setCandidate('')
    } catch (reason) {
      setMembershipError(reason.message)
    } finally {
      setMembershipBusy('')
    }
  }

  return (
    <aside className="context-panel" aria-label={title}>
      <header className="context-header">
        <div><h2>{title}</h2><p>{subtitle}</p></div>
        <button type="button" className="close-panel" onClick={onClose} aria-label={t('Close context panel')} autoFocus>×</button>
      </header>
      {panel.type === 'thread' && thread && (
        <div className="context-conversation">
          <Conversation channel={thread} agents={channelAgents} humans={channelHumans} currentUser={currentUser}
            conversation={conversation} draft={drafts[thread.id] || ''} onDraftChange={(value) => onDraftChange(thread.id, value)}
            mentions={mentionsByChannel[thread.id] || []}
            onMentionsChange={(mentions) => onMentionsChange((current) => ({ ...current, [thread.id]: mentions }))}
            onSent={onSent} scrollPositions={scrollPositions} locate={locate} onOpenAgent={onOpenAgent} />
        </div>
      )}
      {panel.type === 'thread' && !thread && <div className="empty-state">{t('Loading thread…')}</div>}
      {panel.type === 'files' && (
        <div className="context-scroll">
          {filesChannel
            ? <ChannelFilesPanel key={filesChannel.id} channel={filesChannel} revision={filesRevision} onLocate={onLocateFile} />
            : <div className="empty-state">{t('Loading files…')}</div>}
        </div>
      )}
      {panel.type === 'agents' && (
        <div className="context-scroll">
          {managedChannel?.system && <p className="membership-system-note">{t('#ALL includes every active agent automatically. Membership cannot be edited.')}</p>}
          {!managedChannel?.system && <section className="membership-manager" aria-label={t('Manage channel agents')}>
            <label htmlFor="channel-agent-candidate">{t('Agent to add')}</label>
            <div className="membership-add-row">
              <select id="channel-agent-candidate" value={candidate} onChange={(event) => setCandidate(event.target.value)}
                disabled={Boolean(membershipBusy) || !availableAgents.length}>
                <option value="">{availableAgents.length ? t('Select an agent') : t('All agents are members')}</option>
                {availableAgents.map((agent) => <option key={agent.id} value={agent.id}>@{agentDisplayName(agent)} · {runtimeLabel(agent.runtime)}</option>)}
              </select>
              <button type="button" className="primary-action" onClick={() => updateMembership(candidate, true)}
                disabled={!candidate || Boolean(membershipBusy)}>{membershipBusy === candidate ? t('Adding…') : t('Add to channel')}</button>
            </div>
            <p>{t('Membership is scoped to this channel. Other channels are not changed.')}</p>
            {membershipError && <div className="form-error" role="alert">{membershipError}</div>}
          </section>}
          <div className="agent-list">
            {channelAgents.map((agent) => <AgentDetails key={agent.id} agent={agent} computers={computers} t={t}
              boardAgent={boardAgents.find((item) => item.id === agent.id)} nowMs={boardNowMs}
              isDefault={managedChannel?.defaultAgentId === agent.id}
              onOpenDm={onOpenDm} onMention={onMention} busy={Boolean(membershipBusy)}
              onRemove={managedChannel?.system ? undefined : () => updateMembership(agent.id, false)} />)}
            {!channelAgents.length && <div className="empty-state">{t('No agents in this channel. Add one above to enable agent work.')}</div>}
          </div>
        </div>
      )}
      {panel.type === 'agent' && <div className="context-scroll">
        <AgentDetails agent={selectedAgent} computers={computers} onOpenDm={onOpenDm} t={t}
          boardAgent={boardAgents.find((item) => item.id === selectedAgent?.id)} nowMs={boardNowMs} />
        <div className="protocol-note"><strong>{t('Delivery states')}</strong><p>{t('Queued means the daemon is offline. Accepted is a daemon ACK, not proof that the agent has read the message.')}</p></div>
      </div>}
    </aside>
  )
}
