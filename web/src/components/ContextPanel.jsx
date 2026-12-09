import { useRef, useState } from 'react'
import Conversation from './Conversation.jsx'
import ChannelFilesPanel from './ChannelFilesPanel.jsx'
import TaskBoardPanel from './TaskBoardPanel.jsx'
import AgentDetails from './AgentDetails.jsx'
import InviteDialog from './InviteDialog.jsx'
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
  onChannelHumansChange,
  scrollPositions,
  filesRevision = 0,
  tasksRevision = 0,
  taskFocus = null,
  onTaskChanged,
  onTaskLocateMessage,
  onOpenTask = null,
  onLocateFile,
  locate = null,
  onOpenAgent = null,
  onLeftChannel,
}) {
  const { t } = useI18n()
  const [candidate, setCandidate] = useState('')
  const [membershipBusy, setMembershipBusy] = useState('')
  const [membershipError, setMembershipError] = useState('')
  const [inviteOpen, setInviteOpen] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(null)
  const [confirmLeave, setConfirmLeave] = useState(false)
  const threadId = panel.type === 'thread' ? panel.channelId : null
  const thread = channels.find((channel) => channel.id === threadId)
  const parent = channels.find((channel) => channel.id === thread?.parentChannelId)
  // 与线程 Conversation 共享：消息窗口截断依据它判断用户是否跟随底部。
  const threadStickToBottom = useRef(true)
  const conversation = useConversation(threadId, { onMessage, onAgentEvent, stickToBottom: threadStickToBottom })
  const selectedAgent = panel.type === 'agent'
    ? agents.find((agent) => agent.id === panel.agentId)
    : null
  const managedChannel = panel.type === 'agents'
    ? channels.find((channel) => channel.id === panel.channelId)
    : null
  const filesChannel = panel.type === 'files'
    ? channels.find((channel) => channel.id === panel.channelId)
    : null
  const tasksChannel = panel.type === 'tasks'
    ? channels.find((channel) => channel.id === panel.channelId)
    : null
  const title = panel.type === 'thread'
    ? `${t('Thread')} ${thread?.shortId || ''}`
    : panel.type === 'agents' ? t('Channel agents')
      : panel.type === 'files' ? t('Files')
        : panel.type === 'tasks' ? t('Tasks') : t('Agent details')
  const subtitle = panel.type === 'thread'
    ? `#${parent?.name || 'channel'}`
    : panel.type === 'agents'
      ? `#${managedChannel?.name || 'channel'} · ${t('only members receive messages')}`
      : panel.type === 'files'
        ? `${filesChannel?.kind === 'dm' ? '@' : '#'}${filesChannel?.name || 'channel'} · ${t('Includes files shared in task threads')}`
        : panel.type === 'tasks'
          ? `#${tasksChannel?.name || 'channel'} · ${t('{count} waiting for acceptance', { count: tasksChannel?.taskStats?.inReview || 0 })}`
          : t('Runtime and connection')
  const availableAgents = agents.filter((agent) => !channelAgents.some((member) => member.id === agent.id))
  const inviteVisible = Boolean(managedChannel && !managedChannel.system
    && ['public', 'private'].includes(managedChannel.kind))
  const isManager = Boolean(currentUser && (currentUser.role === 'admin'
    || (managedChannel?.ownerId && managedChannel.ownerId === currentUser.id)))
  // 禁言是群主专属治理动作：admin 也不显示入口（与服务端口径一致）。
  const isOwner = Boolean(currentUser && managedChannel?.ownerId === currentUser.id)
  // 被邀请成员可主动退群；群主不可退（服务端 owner_cannot_leave 同口径）。
  const canLeave = Boolean(managedChannel && !managedChannel.system
    && ['public', 'private'].includes(managedChannel.kind)
    && currentUser && managedChannel.ownerId && managedChannel.ownerId !== currentUser.id)
  const removableHumans = channelHumans.filter((human) => human.accountId
    && human.id !== currentUser?.id && human.role !== 'owner')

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

  async function leaveChannel() {
    if (!managedChannel || membershipBusy) return
    setMembershipBusy('leave')
    setMembershipError('')
    try {
      await api(`/api/channels/${encodeURIComponent(managedChannel.id)}/leave`, { method: 'POST', body: '{}' })
      setConfirmLeave(false)
      // SSE channel.membership 也会触发同样的清理；这里本地先行，
      // 断线时退群也不会卡在已退出的频道视图里。
      onLeftChannel?.(managedChannel.id)
    } catch (reason) {
      setMembershipError(reason.message)
    } finally {
      setMembershipBusy('')
    }
  }

  async function removeHuman(human) {
    if (!managedChannel || membershipBusy) return
    setMembershipBusy(human.accountId)
    setMembershipError('')
    try {
      const result = await api(
        `/api/channels/${encodeURIComponent(managedChannel.id)}/members/${encodeURIComponent(human.accountId)}`,
        { method: 'DELETE', body: JSON.stringify({ reason: `removed by ${currentUser?.displayName || currentUser?.name || 'owner'}` }) },
      )
      onChannelHumansChange?.(managedChannel.id, result.humans || [])
      setConfirmRemove(null)
    } catch (reason) {
      setMembershipError(reason.message)
    } finally {
      setMembershipBusy('')
    }
  }

  async function muteHuman(human, muted) {
    if (!managedChannel || membershipBusy) return
    setMembershipBusy(human.accountId)
    setMembershipError('')
    try {
      const result = await api(
        `/api/channels/${encodeURIComponent(managedChannel.id)}/members/${encodeURIComponent(human.accountId)}/mute`,
        { method: 'POST', body: JSON.stringify({ muted }) },
      )
      onChannelHumansChange?.(managedChannel.id, result.humans || [])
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
            onSent={onSent} scrollPositions={scrollPositions} locate={locate} onOpenAgent={onOpenAgent}
            onOpenTask={onOpenTask} stickToBottom={threadStickToBottom} />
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
      {panel.type === 'tasks' && (
        <div className="context-scroll">
          {tasksChannel
            ? <TaskBoardPanel key={`${tasksChannel.id}|${taskFocus?.nonce || 0}`} channel={tasksChannel} currentUser={currentUser}
              revision={tasksRevision} focusTaskNumber={taskFocus?.channelId === tasksChannel.id ? taskFocus.taskNumber : null}
              onChanged={onTaskChanged} onLocateMessage={onTaskLocateMessage} />
            : <div className="empty-state">{t('Loading tasks…')}</div>}
        </div>
      )}
      {panel.type === 'agents' && (
        <div className="context-scroll">
          {managedChannel?.system && <p className="membership-system-note">{t('#ALL includes every active agent automatically. Membership cannot be edited.')}</p>}
          {inviteVisible && isManager && (
            <section className="invite-section" aria-label={t('Invite people')}>
              <button type="button" className="primary-action" onClick={() => setInviteOpen(true)}>{t('Invite people')}</button>
              <p>{t('Invitees will see all messages posted before they join.')}</p>
            </section>
          )}
          {canLeave && (
            <section className="invite-section" aria-label={t('Leave channel')}>
              {confirmLeave ? (
                <div className="human-remove-confirm">
                  <span>{t('Leave #{name}? You will stop receiving its messages.', { name: managedChannel.name })}</span>
                  <button type="button" className="danger-action" disabled={membershipBusy === 'leave'}
                    onClick={leaveChannel}>
                    {membershipBusy === 'leave' ? t('Leaving…') : t('Confirm leave')}
                  </button>
                  <button type="button" className="secondary-action" onClick={() => setConfirmLeave(false)}>{t('Cancel')}</button>
                </div>
              ) : (
                <button type="button" className="secondary-action" onClick={() => setConfirmLeave(true)}>{t('Leave channel')}</button>
              )}
              {membershipError && <div className="form-error" role="alert">{membershipError}</div>}
            </section>
          )}
          <section className="human-group" aria-label={t('Humans')}>
            <h3>{t('Humans ({count})', { count: channelHumans.length })}</h3>
            <ul className="human-list">
              {channelHumans.map((human) => (
                <li key={human.accountId || human.id || human.name} className="human-row">
                  <div className="human-row-main">
                    <strong>{human.displayName || human.name}</strong>
                    <span className={`member-role member-role-${human.role || 'member'}`}>
                      {human.role === 'owner' ? t('Owner') : t('Channel member')}
                    </span>
                    {human.mutedAt && <span className="member-role member-role-muted">{t('Muted')}</span>}
                  </div>
                  {human.joinedAt && <small>{t('Joined {date}', { date: new Date(human.joinedAt).toLocaleDateString('zh-CN') })}</small>}
                  {(isManager || isOwner) && removableHumans.some((removable) => removable === human) && (
                    <div className="human-actions">
                      {isOwner && (
                        <button type="button" className="secondary-action" disabled={membershipBusy === human.accountId}
                          onClick={() => muteHuman(human, !human.mutedAt)}>
                          {membershipBusy === human.accountId
                            ? (human.mutedAt ? t('Unmuting…') : t('Muting…'))
                            : (human.mutedAt ? t('Unmute') : t('Mute'))}
                        </button>
                      )}
                      {isManager && (confirmRemove === human.accountId ? (
                        <div className="human-remove-confirm">
                          <span>{t('Remove {name} from this channel?', { name: human.displayName || human.name })}</span>
                          <button type="button" className="danger-action" disabled={membershipBusy === human.accountId}
                            onClick={() => removeHuman(human)}>
                            {membershipBusy === human.accountId ? t('Removing…') : t('Confirm remove')}
                          </button>
                          <button type="button" className="secondary-action" onClick={() => setConfirmRemove(null)}>{t('Cancel')}</button>
                        </div>
                      ) : (
                        <button type="button" className="secondary-action" onClick={() => setConfirmRemove(human.accountId)}>{t('Remove')}</button>
                      ))}
                    </div>
                  )}
                </li>
              ))}
              {!channelHumans.length && <li className="empty-state">{t('No humans in this channel yet.')}</li>}
            </ul>
          </section>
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
            <p>{t('Only agents you created can be added.')}</p>
            <p>{t('Membership is scoped to this channel. Other channels are not changed.')}</p>
            {membershipError && <div className="form-error" role="alert">{membershipError}</div>}
          </section>}
          <div className="agent-list">
            {/* 移除门控：创建者可移出自己的 Agent；群主可治理群内任何 Agent（服务端同口径）。 */}
            {channelAgents.map((agent) => <AgentDetails key={agent.id} agent={agent} computers={computers} t={t}
              boardAgent={boardAgents.find((item) => item.id === agent.id)} nowMs={boardNowMs}
              isDefault={managedChannel?.defaultAgentId === agent.id}
              onOpenDm={onOpenDm} onMention={onMention} busy={Boolean(membershipBusy)}
              onRemove={managedChannel?.system || (agent.creatorId !== currentUser?.id && !isOwner) ? undefined : () => updateMembership(agent.id, false)} />)}
            {!channelAgents.length && <div className="empty-state">{t('No agents in this channel. Add one above to enable agent work.')}</div>}
          </div>
        </div>
      )}
      {panel.type === 'agent' && <div className="context-scroll">
        <AgentDetails agent={selectedAgent} computers={computers} onOpenDm={onOpenDm} t={t}
          boardAgent={boardAgents.find((item) => item.id === selectedAgent?.id)} nowMs={boardNowMs} />
        <div className="protocol-note"><strong>{t('Delivery states')}</strong><p>{t('Queued means the daemon is offline. Accepted is a daemon ACK, not proof that the agent has read the message.')}</p></div>
      </div>}
      {inviteOpen && managedChannel && (
        <InviteDialog channel={managedChannel} onClose={() => setInviteOpen(false)} />
      )}
    </aside>
  )
}
