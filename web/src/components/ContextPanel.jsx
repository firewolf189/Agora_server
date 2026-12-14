import { useRef, useState } from 'react'
import Conversation from './Conversation.jsx'
import ChannelFilesPanel from './ChannelFilesPanel.jsx'
import TaskBoardPanel from './TaskBoardPanel.jsx'
import AgentDetails from './AgentDetails.jsx'
import InviteDialog from './InviteDialog.jsx'
import Avatar from './Avatar.jsx'
import { api } from '../api.js'
import { useConversation } from '../hooks/useConversation.js'
import { useIsMobile } from '../hooks/useIsMobile.js'
import { agentDisplayName, agentPresence } from '../presence.js'
import { agentAvatarSrc } from '../avatars.js'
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
  onRead,
  onTaskLocateMessage,
  onOpenTask = null,
  onLocateFile,
  locate = null,
  onOpenAgent = null,
  onLeftChannel,
  onShare = null,
  taskPanelBack = false,
  onTaskPanelBack = null,
}) {
  const { t } = useI18n()
  const isMobile = useIsMobile()
  const mobileMembers = isMobile && panel.type === 'agents'
  // 手机端统一紧凑头（返回箭头）：files/thread/members/tasks 面板都吃。
  const compactHeader = isMobile && (panel.type === 'files' || panel.type === 'thread' || mobileMembers || panel.type === 'tasks')
  const [memberPage, setMemberPage] = useState(null)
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
  const conversation = useConversation(threadId, { onMessage, onAgentEvent, onRead, stickToBottom: threadStickToBottom })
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
    : panel.type === 'agents' ? t(mobileMembers ? (memberPage?.type === 'add' ? 'Add agent' : memberPage ? 'Member details' : 'Group members') : 'Channel agents')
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
      if (mobileMembers) setMemberPage(null)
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
      if (mobileMembers) setMemberPage(null)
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

  function humanKey(human) { return human.accountId || human.id || human.name }
  const memberAgent = memberPage?.type === 'agent' ? channelAgents.find((agent) => agent.id === memberPage.id) : null
  const memberHuman = memberPage?.type === 'human' ? channelHumans.find((human) => humanKey(human) === memberPage.id) : null
  const canRemoveAgent = Boolean(inviteVisible && memberAgent && currentUser
    && (isOwner || memberAgent.creatorId === currentUser.id))

  function openMemberPage(page) {
    setMemberPage(page)
    setCandidate('')
    setConfirmRemove(null)
    setConfirmLeave(false)
    setMembershipError('')
  }

  function renderHumanActions(human) {
    if (!inviteVisible || !isManager || !removableHumans.includes(human)) return null
    return <div className="human-actions mobile-member-actions">
      {isOwner && <button type="button" className="secondary-action" disabled={Boolean(membershipBusy)}
        onClick={() => muteHuman(human, !human.mutedAt)}>{t(human.mutedAt ? 'Unmute' : 'Mute')}</button>}
      {confirmRemove === human.accountId ? (
        <div className="human-remove-confirm">
          <span>{t('Remove {name} from this channel?', { name: human.displayName || human.name })}</span>
          <button type="button" className="danger-action" disabled={Boolean(membershipBusy)} onClick={() => removeHuman(human)}>
            {t(membershipBusy === human.accountId ? 'Removing…' : 'Confirm remove')}
          </button>
          <button type="button" className="secondary-action" onClick={() => setConfirmRemove(null)}>{t('Cancel')}</button>
        </div>
      ) : <button type="button" className="secondary-action" onClick={() => setConfirmRemove(human.accountId)}>{t('Remove')}</button>}
    </div>
  }

  return (
    <aside className="context-panel" aria-label={title}>
      <header className={`context-header${compactHeader ? ' context-header-compact' : ''}`}>
        {compactHeader && <button type="button" className="mobile-back"
          onClick={() => {
            if (mobileMembers && memberPage) { openMemberPage(null); return }
            // 从任务中心跳进频道任务面板时，返回直接回任务中心（不是留在频道里）。
            if (panel.type === 'tasks' && taskPanelBack && onTaskPanelBack) { onTaskPanelBack(); return }
            onClose()
          }}
          aria-label={t(mobileMembers && memberPage ? 'Back to group members'
            : panel.type === 'tasks' && taskPanelBack ? 'Back to task center' : 'Back to conversation')} autoFocus>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m15 5-7 7 7 7" /></svg>
        </button>}
        <div className={compactHeader ? 'chat-title' : undefined}>
          <h2 title={compactHeader ? title : undefined}>{title}</h2>
          {!compactHeader && <p>{subtitle}</p>}
        </div>
        {panel.type === 'thread' && thread && onShare && (
          <button type="button" className="header-button" aria-label={t('Share')} onClick={() => onShare(thread)}>
            {t('Share')}
          </button>
        )}
        {!compactHeader && <button type="button" className="close-panel" onClick={onClose} aria-label={t('Close context panel')} autoFocus>×</button>}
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
      {mobileMembers && <div className="context-scroll mobile-members-scroll" key={memberPage ? `${memberPage.type}:${memberPage.id || ''}` : 'members'}>
        {membershipError && <p className="form-error" role="alert">{membershipError}</p>}
        {!memberPage ? <>
          {managedChannel?.system && <p className="membership-system-note">{t('#ALL includes every active agent automatically. Membership cannot be edited.')}</p>}
          <section className="mobile-member-group">
            <header><h3>{t('Agents')} <span>{channelAgents.length}</span></h3>
              {inviteVisible && <button type="button" className="text-button" onClick={() => openMemberPage({ type: 'add' })}>＋ {t('Add agent')}</button>}
            </header>
            {channelAgents.map((agent) => {
              const presence = agentPresence(agent)
              return <button key={agent.id} type="button" className="mobile-flat-row" onClick={() => openMemberPage({ type: 'agent', id: agent.id })}>
                <Avatar as="span" className="avatar" src={agentAvatarSrc(agent)} name={agentDisplayName(agent)} />
                <span className="mobile-row-text"><strong>{agentDisplayName(agent)}</strong></span>
                <span className={`agent-state ${presence.tone}`}>{t(presence.label)}</span>
                <span className="mobile-row-chevron" aria-hidden="true" />
              </button>
            })}
            {!channelAgents.length && <p className="empty-nav">{t('No agents in this group.')}</p>}
          </section>
          <section className="mobile-member-group">
            <header><h3>{t('Human members')} <span>{channelHumans.length}</span></h3>
              {inviteVisible && isManager && <button type="button" className="text-button" onClick={() => setInviteOpen(true)}>＋ {t('Invite members')}</button>}
            </header>
            {channelHumans.map((human) => (
              <button key={humanKey(human)} type="button" className="mobile-flat-row" onClick={() => openMemberPage({ type: 'human', id: humanKey(human) })}>
                <Avatar as="span" className="avatar" src={human.avatarUrl} name={human.displayName || human.name} />
                <span className="mobile-row-text"><strong>{human.displayName || human.name}</strong></span>
                <span className={`member-role member-role-${human.role || 'member'}`}>{t(human.role === 'owner' ? 'Owner' : 'Channel member')}</span>
                <span className="mobile-row-chevron" aria-hidden="true" />
              </button>
            ))}
            {!channelHumans.length && <p className="empty-nav">{t('No humans in this channel yet.')}</p>}
          </section>
          {canLeave && <div className="mobile-member-actions">
            {confirmLeave ? <div className="human-remove-confirm">
              <span>{t('Leave #{name}? You will stop receiving its messages.', { name: managedChannel.name })}</span>
              <button type="button" className="danger-action" disabled={Boolean(membershipBusy)} onClick={leaveChannel}>
                {t(membershipBusy === 'leave' ? 'Leaving…' : 'Confirm leave')}
              </button>
              <button type="button" className="secondary-action" onClick={() => setConfirmLeave(false)}>{t('Cancel')}</button>
            </div> : <button type="button" className="text-button" onClick={() => setConfirmLeave(true)}>{t('Leave channel')}</button>}
          </div>}
        </> : memberPage.type === 'add' ? (inviteVisible && <section className="mobile-member-group">
          <p className="mobile-members-note">{t('Only agents you created can be added.')}</p>
          {availableAgents.map((agent) => <button key={agent.id} type="button" className="mobile-flat-row"
            aria-pressed={candidate === agent.id} disabled={Boolean(membershipBusy)} onClick={() => setCandidate(agent.id)}>
            <Avatar as="span" className="avatar" src={agentAvatarSrc(agent)} name={agentDisplayName(agent)} />
            <span className="mobile-row-text"><strong>{agentDisplayName(agent)}</strong><small>{runtimeLabel(agent.runtime)}</small></span>
            {candidate === agent.id && <span className="member-choice-mark" aria-hidden="true">✓</span>}
          </button>)}
          {availableAgents.length ? <div className="mobile-member-actions">
            <button type="button" className="primary-action" disabled={!availableAgents.some((agent) => agent.id === candidate) || Boolean(membershipBusy)}
              onClick={() => updateMembership(candidate, true)}>{t(membershipBusy && membershipBusy === candidate ? 'Adding…' : 'Add to channel')}</button>
          </div> : <p className="empty-nav">{t('No agents available to add.')}</p>}
        </section>) : memberAgent ? <>
          <AgentDetails agent={memberAgent} computers={computers} t={t} nowMs={boardNowMs}
            boardAgent={boardAgents.find((item) => item.id === memberAgent.id)} isDefault={managedChannel?.defaultAgentId === memberAgent.id}
            onOpenDm={onOpenDm} onMention={onMention && ((agent) => { onMention(agent); onClose() })} busy={Boolean(membershipBusy)}
            onRemove={canRemoveAgent ? () => setConfirmRemove(memberAgent.id) : undefined} />
          {canRemoveAgent && confirmRemove === memberAgent.id && <div className="human-remove-confirm mobile-member-actions">
            <span>{t('Remove @{name} from this channel?', { name: agentDisplayName(memberAgent) })}</span>
            <button type="button" className="danger-action" disabled={Boolean(membershipBusy)} onClick={() => updateMembership(memberAgent.id, false)}>{t('Confirm remove')}</button>
            <button type="button" className="secondary-action" onClick={() => setConfirmRemove(null)}>{t('Cancel')}</button>
          </div>}
        </> : memberHuman ? <section className="mobile-member-group">
          <div className="mobile-flat-row">
            <Avatar as="span" className="avatar" src={memberHuman.avatarUrl} name={memberHuman.displayName || memberHuman.name} />
            <span className="mobile-row-text"><strong>{memberHuman.displayName || memberHuman.name}</strong>
              <small>{t(memberHuman.role === 'owner' ? 'Owner' : 'Channel member')}</small></span>
            {memberHuman.mutedAt && <span className="member-role member-role-muted">{t('Muted')}</span>}
          </div>
          {renderHumanActions(memberHuman)}
        </section> : <p className="empty-nav">{t('Member no longer in this group.')}</p>}
      </div>}
      {panel.type === 'agents' && !mobileMembers && (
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
                    <Avatar as="span" className="avatar small" src={human.avatarUrl} name={human.displayName || human.name} />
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
