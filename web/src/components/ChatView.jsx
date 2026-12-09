import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api.js'
import { useConversation } from '../hooks/useConversation.js'
import { validUnicodeName } from '../nameRules.js'
import Conversation from './Conversation.jsx'
import ConversationList from './ConversationList.jsx'
import ContextPanel from './ContextPanel.jsx'
import AgentDetailDialog from './AgentDetailDialog.jsx'
import ConfirmDialog from './ConfirmDialog.jsx'
import MachineStatusList from './MachineStatusList.jsx'
import SidebarSection from './SidebarSection.jsx'
import ResizeHandle from './ResizeHandle.jsx'
import { agentDisplayName, agentPresence } from '../presence.js'
import { runtimeLabel } from '../runtimes.js'
import { useI18n } from '../i18n.jsx'
import { useIsMobile } from '../hooks/useIsMobile.js'

function AddChannelDialog({ agents, channel = null, channelAgents = [], onClose, onSaved }) {
  const { t } = useI18n()
  const [name, setName] = useState(channel?.name || '')
  const [description, setDescription] = useState(channel?.description || '')
  const [agentIds, setAgentIds] = useState(channel ? channelAgents.map((agent) => agent.id) : [])
  const [defaultAgentId, setDefaultAgentId] = useState(channel?.defaultAgentId || '')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [confirmRemove, setConfirmRemove] = useState(false)
  const editing = Boolean(channel)

  function toggleAgent(agentId) {
    setAgentIds((current) => current.includes(agentId)
      ? current.filter((id) => id !== agentId)
      : [...current, agentId])
    if (defaultAgentId === agentId && agentIds.includes(agentId)) setDefaultAgentId('')
  }

  async function submit(event) {
    event.preventDefault()
    const normalized = name.trim().replace(/^#+/, '')
    if (!validUnicodeName(normalized)) {
      setError(t('Use letters or numbers in any language, underscores, or hyphens without spaces.'))
      return
    }
    setPending(true)
    setError('')
    try {
      const result = await api(editing ? `/api/channels/${encodeURIComponent(channel.id)}` : '/api/channels', {
        method: editing ? 'PATCH' : 'POST',
        body: JSON.stringify({ name: normalized, description, agentIds, defaultAgentId: defaultAgentId || null }),
      })
      await onSaved(result, { deleted: false })
    } catch (reason) {
      setError(reason.message)
    } finally {
      setPending(false)
    }
  }

  async function remove() {
    if (!editing || pending) return
    setPending(true)
    setError('')
    try {
      const result = await api(`/api/channels/${encodeURIComponent(channel.id)}`, { method: 'DELETE' })
      await onSaved(result, { deleted: true })
    } catch (reason) {
      setError(reason.message)
    } finally {
      setPending(false)
    }
  }

  const title = editing ? t('Channel settings') : t('Create channel')
  return (
    <div className="dialog-backdrop">
      <section className="resource-dialog channel-dialog" role="dialog" aria-modal="true" aria-labelledby="add-channel-title">
        <header className="dialog-header">
          <div><h2 id="add-channel-title">{title}</h2><p>{t('Choose exactly which agents can work in this conversation.')}</p></div>
          <button type="button" className="close-panel" onClick={onClose} disabled={pending} aria-label={t('Close channel dialog')}>×</button>
        </header>
        <form className="resource-form" onSubmit={submit}>
          <label htmlFor="channel-name">{t('Channel name')}</label>
          <input id="channel-name" value={name} onChange={(event) => { setName(event.target.value); setError('') }}
            placeholder="research" maxLength={64} autoFocus required />
          <label htmlFor="channel-description">{t('Description')} <span>({t('optional')})</span></label>
          <textarea id="channel-description" value={description} maxLength={500} rows={4}
            onChange={(event) => { setDescription(event.target.value); setError('') }}
            placeholder={t('Describe the purpose and scope of this channel.')} />
          <fieldset className="channel-agent-picker">
            <legend>{t('Agents')} <span>{t('optional')}</span></legend>
            <p>{t('No agent is added automatically. You can also manage members later.')}</p>
            {agents.map((agent) => (
              <label key={agent.id}>
                <input type="checkbox" checked={agentIds.includes(agent.id)} onChange={() => toggleAgent(agent.id)}
                  aria-label={`@${agentDisplayName(agent)}`} />
                <span>@{agentDisplayName(agent)}</span><small>{runtimeLabel(agent.runtime)}</small>
              </label>
            ))}
            {!agents.length && <p>{t('Create an agent first, then add it to this channel.')}</p>}
          </fieldset>
          <label htmlFor="channel-default-agent">{t('Default agent')} <span>({t('optional')})</span></label>
          <select id="channel-default-agent" value={defaultAgentId} onChange={(event) => setDefaultAgentId(event.target.value)}>
            <option value="">{t('No default agent')}</option>
            {agents.filter((agent) => agentIds.includes(agent.id)).map((agent) => (
              <option key={agent.id} value={agent.id}>@{agentDisplayName(agent)}</option>
            ))}
          </select>
          {error && <div className="form-error" role="alert">{error}</div>}
          <div className="dialog-actions">
            {editing && <button type="button" className="remove-action dialog-danger" onClick={() => setConfirmRemove(true)} disabled={pending}>{t('Delete channel')}</button>}
            <button type="button" className="secondary-action" onClick={onClose} disabled={pending}>{t('Cancel')}</button>
            <button type="submit" className="primary-action" disabled={pending}>{pending ? t('Saving…') : editing ? t('Save changes') : t('Create channel')}</button>
          </div>
        </form>
      </section>
      {confirmRemove && <ConfirmDialog title={t('Delete channel')}
        message={t('Delete channel {name}? Its {count} messages will be retained but hidden from the sidebar.', { name: channel.name, count: channel.messageCount })}
        confirmLabel={t('Delete')} busy={pending} error={error}
        onCancel={() => setConfirmRemove(false)} onConfirm={remove} />}
    </div>
  )
}

// 左右栏可拖拽宽度：默认值/下限与持久化键。上限随视口变化，
// 窄屏媒体查询会隐藏手柄并接管宽度，拖拽记忆不影响响应式布局。
const LEFT_WIDTH_KEY = 'agora-left-width'
const CONTEXT_WIDTH_KEY = 'agora-context-width'
const LEFT_DEFAULT = 238
const LEFT_MIN = 180
const CONTEXT_DEFAULT = 400
const CONTEXT_MIN = 330

function leftMax() { return Math.min(480, Math.floor(window.innerWidth * 0.4)) }
function contextMax() { return Math.max(CONTEXT_MIN, Math.floor(window.innerWidth * 0.6)) }
function readPanelWidth(key, fallback, min, max) {
  const stored = Number.parseInt(localStorage.getItem(key) || '', 10)
  const value = Number.isFinite(stored) ? stored : fallback
  return Math.max(min, Math.min(max, value))
}

// 侧栏条目右键菜单：本期仅承载删除入口。
function SidebarMenu({ menu, onClose, onDelete, t }) {
  useEffect(() => {
    const close = () => onClose()
    const onKey = (event) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('click', close)
    window.addEventListener('blur', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('blur', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose])
  const left = Math.max(8, Math.min(menu.x, window.innerWidth - 190))
  const top = Math.max(8, Math.min(menu.y, window.innerHeight - 56))
  return (
    <div className="sidebar-menu" style={{ top, left }} role="menu" onClick={(event) => event.stopPropagation()}>
      <button type="button" role="menuitem" className="sidebar-menu-item danger" onClick={onDelete}>
        {menu.kind === 'dm' ? t('Delete direct message') : t('Delete channel')}
      </button>
    </div>
  )
}

export default function ChatView({
  channels,
  agents,
  boardAgents = [],
  boardNowMs = null,
  computers,
  currentUser,
  selectedChannelId,
  onSelectChannel,
  onOpenDm,
  onCreateAgent,
  onCreateMachine,
  loadChannels,
  onAgentEvent,
  focusKey,
  hiddenDms = {},
  onHideDm = () => {},
  mobileChatOpen = false,
  onMobileChatOpen = () => {},
}) {
  const { t } = useI18n()
  const isMobile = useIsMobile()
  const showList = isMobile && !mobileChatOpen
  const [panelState, setPanelState] = useState({ focusKey, panel: null })
  const contextPanel = panelState.focusKey === focusKey ? panelState.panel : null
  const [membersByChannel, setMembersByChannel] = useState({})
  const [humansByChannel, setHumansByChannel] = useState({})
  const [drafts, setDrafts] = useState({})
  const [mentionsByChannel, setMentionsByChannel] = useState({})
  const [actionError, setActionError] = useState('')
  const [actionNotice, setActionNotice] = useState('')
  const [channelDialog, setChannelDialog] = useState(null)
  const [agentDetailId, setAgentDetailId] = useState(null)
  const [detailBusy, setDetailBusy] = useState(false)
  const [sidebarMenu, setSidebarMenu] = useState(null)
  const [deleteTarget, setDeleteTarget] = useState(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [filesRevision, setFilesRevision] = useState(0)
  const [tasksRevision, setTasksRevision] = useState(0)
  const [taskFocus, setTaskFocus] = useState(null)
  const [locateRequest, setLocateRequest] = useState(null)
  const scrollPositions = useRef(new Map())
  // 与 Conversation 共享：useConversation 依据它决定是否裁剪消息窗口。
  const stickToBottom = useRef(true)
  const panelRequest = useRef(0)
  const [leftWidth, setLeftWidth] = useState(() => readPanelWidth(LEFT_WIDTH_KEY, LEFT_DEFAULT, LEFT_MIN, leftMax()))
  const [contextWidth, setContextWidth] = useState(() => readPanelWidth(CONTEXT_WIDTH_KEY, CONTEXT_DEFAULT, CONTEXT_MIN, contextMax()))
  const selected = channels.find((channel) => channel.id === selectedChannelId)
  const canManageChannel = Boolean(selected
    && (currentUser?.role === 'admin' || selected.ownerId === currentUser?.id))
  const threadId = contextPanel?.type === 'thread' ? contextPanel.channelId : null

  const handleMessage = useCallback(() => {
    loadChannels().catch(() => {})
  }, [loadChannels])
  const handleFilesChanged = useCallback(() => {
    setFilesRevision((current) => current + 1)
    loadChannels().catch(() => {})
  }, [loadChannels])
  const handleTaskChanged = useCallback(() => {
    setTasksRevision((current) => current + 1)
    loadChannels().catch(() => {})
  }, [loadChannels])
  // 被移出频道/主动退群：刷新频道列表；若正在看该频道，立即退出并提示。
  const handleMembership = useCallback((payload) => {
    loadChannels().catch(() => {})
    if (payload?.member === false && payload?.channelId && payload.channelId === selectedChannelId) {
      onSelectChannel(null)
      setActionNotice(t('You are no longer a member of this channel.'))
    }
  }, [loadChannels, onSelectChannel, selectedChannelId, t])
  // 主动退群成功后的本地清理（与 SSE channel.membership 同口径，幂等）。
  const handleLeftChannel = useCallback((channelId) => {
    loadChannels().catch(() => {})
    if (channelId === selectedChannelId) {
      onSelectChannel(null)
      setActionNotice(t('You left the channel.'))
    }
  }, [loadChannels, onSelectChannel, selectedChannelId, t])
  const refreshMembers = useCallback((channelId) => api(`/api/channels/${encodeURIComponent(channelId)}/members`)
    .then((data) => {
      setMembersByChannel((current) => ({ ...current, [channelId]: data.agents }))
      setHumansByChannel((current) => ({ ...current, [channelId]: data.humans || [] }))
    }), [])
  const handleMembersChanged = useCallback((payload) => {
    loadChannels().catch(() => {})
    // 禁言/加入/移出只广播失效信号：重取受影响频道的成员，
    // 否则被禁言者自己的「已禁言」徽章与输入框提示不会实时更新。
    const affected = new Set([payload?.channelId, payload?.parentChannelId].filter(Boolean))
    if (selectedChannelId && affected.has(selectedChannelId)) refreshMembers(selectedChannelId).catch(() => {})
    if (threadId && (affected.has(threadId) || affected.has(selectedChannelId))) refreshMembers(threadId).catch(() => {})
  }, [loadChannels, refreshMembers, selectedChannelId, threadId])
  const conversation = useConversation(selectedChannelId, {
    onMessage: handleMessage, onAgentEvent, onFilesChanged: handleFilesChanged,
    onTaskChanged: handleTaskChanged, onMembership: handleMembership,
    onMembersChanged: handleMembersChanged, stickToBottom,
  })

  useEffect(() => {
    panelRequest.current += 1
  }, [focusKey])

  useEffect(() => { localStorage.setItem(LEFT_WIDTH_KEY, String(leftWidth)) }, [leftWidth])
  useEffect(() => { localStorage.setItem(CONTEXT_WIDTH_KEY, String(contextWidth)) }, [contextWidth])
  useEffect(() => {
    // 视口变化时把已存宽度重新钳制到允许范围，避免小窗口下栏宽失控。
    function reclamp() {
      setLeftWidth((current) => Math.max(LEFT_MIN, Math.min(leftMax(), current)))
      setContextWidth((current) => Math.max(CONTEXT_MIN, Math.min(contextMax(), current)))
    }
    window.addEventListener('resize', reclamp)
    return () => window.removeEventListener('resize', reclamp)
  }, [])

  useEffect(() => {
    if (!selectedChannelId) return undefined
    let cancelled = false
    refreshMembers(selectedChannelId)
      .catch((reason) => { if (!cancelled) setActionError(reason.message) })
    return () => { cancelled = true }
  }, [selectedChannelId, refreshMembers])
  useEffect(() => {
    if (!threadId) return undefined
    let cancelled = false
    refreshMembers(threadId)
      .catch((reason) => { if (!cancelled) setActionError(reason.message) })
    return () => { cancelled = true }
  }, [threadId, refreshMembers])

  function setContextPanel(update) {
    setPanelState((current) => {
      const currentPanel = current.focusKey === focusKey ? current.panel : null
      return { focusKey, panel: typeof update === 'function' ? update(currentPanel) : update }
    })
  }

  const withRuntime = useCallback((members = []) => members.map((member) => ({
    ...member,
    ...agents.find((agent) => agent.id === member.id),
  })), [agents])
  const channelAgents = useMemo(() => withRuntime(membersByChannel[selectedChannelId]),
    [membersByChannel, selectedChannelId, withRuntime])
  const threadAgents = useMemo(() => withRuntime(membersByChannel[threadId]),
    [membersByChannel, threadId, withRuntime])
  const withCurrentHuman = useCallback((members = []) => {
    if (!currentUser?.id || members.some((member) => member.id === currentUser.id)) return members
    return [currentUser, ...members]
  }, [currentUser])
  const channelHumans = useMemo(() => withCurrentHuman(humansByChannel[selectedChannelId]),
    [humansByChannel, selectedChannelId, withCurrentHuman])
  const threadHumans = useMemo(() => withCurrentHuman(humansByChannel[threadId]),
    [humansByChannel, threadId, withCurrentHuman])
  const publicChannels = channels.filter((channel) => channel.kind === 'public' || channel.kind === 'private')
  const directChannels = channels.filter((channel) => channel.kind === 'dm')
  const directEntries = agents
    .map((agent) => ({
      agent,
      channel: directChannels.find((channel) => channel.peer?.id === agent.id) || null,
    }))
    .filter(({ agent }) => !hiddenDms[agent.id])
  const detailAgent = agents.find((agent) => agent.id === agentDetailId) || null
  const canManageSelected = Boolean(selected) && !selected.system
    && (selected.kind === 'public' || selected.kind === 'private')
  const detailIsMember = channelAgents.some((member) => member.id === agentDetailId)
  const peerAgent = selected?.kind === 'dm'
    ? agents.find((agent) => agent.id === selected.peer?.id)
    : null
  const peerPresence = peerAgent ? agentPresence(peerAgent) : null

  function changeContextPanel(update) {
    panelRequest.current += 1
    setContextPanel(update)
  }

  function selectChannel(channelId) {
    panelRequest.current += 1
    setContextPanel(null)
    setActionError('')
    setActionNotice('')
    setTaskFocus(null)
    onSelectChannel(channelId)
  }

  function openConversation(channelId) {
    selectChannel(channelId)
    onMobileChatOpen(true)
  }

  function backToList() {
    changeContextPanel(null)
    onMobileChatOpen(false)
  }

  function updateDraft(channelId, value) {
    setDrafts((current) => ({ ...current, [channelId]: value }))
  }

  async function channelSaved(result, { deleted }) {
    const nextChannels = await loadChannels()
    setChannelDialog(null)
    if (deleted) {
      selectChannel(nextChannels.find((item) => item.kind === 'public' || item.kind === 'private')?.id || null)
      return
    }
    if (result.agents) {
      setMembersByChannel((current) => ({ ...current, [result.channel.id]: result.agents }))
    }
    selectChannel(result.channel.id)
  }

  async function openThread(message) {
    const requestId = ++panelRequest.current
    setActionError('')
    try {
      const result = await api(`/api/messages/${encodeURIComponent(message.id)}/thread`, { method: 'POST' })
      if (requestId !== panelRequest.current) return
      conversation.upsertMessages([result.rootMessage])
      await loadChannels()
      if (requestId === panelRequest.current) {
        setContextPanel({ type: 'thread', channelId: result.thread.id })
      }
    } catch (reason) {
      if (requestId === panelRequest.current) setActionError(reason.message)
    }
  }

  async function handleSent(result) {
    const opensThread = result.thread && result.thread.id !== selectedChannelId
    const requestId = opensThread ? ++panelRequest.current : panelRequest.current
    try {
      await loadChannels()
      if (opensThread && requestId === panelRequest.current) {
        setContextPanel({ type: 'thread', channelId: result.thread.id })
      }
    } catch (reason) {
      setActionError(reason.message)
    }
  }

  // A file may have been shared inside a task thread, so the jump target is the
  // channel of the sharing message rather than the channel owning the upload.
  function locateFile(file) {
    const targetChannelId = file.messageChannelId || file.channelId
    if (!targetChannelId || !file.messageId) return
    const request = {
      channelId: targetChannelId,
      messageId: file.messageId,
      seq: file.messageSeq,
      nonce: `${file.id}-${Date.now()}`,
    }
    setActionError('')
    if (targetChannelId === selectedChannelId) {
      setLocateRequest(request)
      return
    }
    const target = channels.find((channel) => channel.id === targetChannelId)
    if (target && target.kind !== 'thread') {
      selectChannel(targetChannelId)
    } else {
      changeContextPanel({ type: 'thread', channelId: targetChannelId })
    }
    setLocateRequest(request)
  }

  function openTask(channelId, taskNumber) {
    if (!channelId || !taskNumber) return
    setActionError('')
    setActionNotice('')
    setTaskFocus({ channelId, taskNumber, nonce: Date.now() })
    setContextPanel({ type: 'tasks', channelId })
  }

  async function convertToTask(message) {
    const channelId = message.channelId || selectedChannelId
    if (!channelId) return
    setActionError('')
    setActionNotice('')
    try {
      const result = await api(`/api/channels/${encodeURIComponent(channelId)}/tasks/from-message`, {
        method: 'POST', body: JSON.stringify({ messageId: message.id }),
      })
      setTasksRevision((current) => current + 1)
      loadChannels().catch(() => {})
      openTask(channelId, result.task.taskNumber)
      if (result.existing) {
        setActionNotice(t('This message already has task #{number}. Opened its details.', {
          number: result.task.taskNumber,
        }))
      }
    } catch (reason) {
      setActionError(reason.message)
    }
  }

  function locateTaskMessage(messageId, seq) {
    const channelId = contextPanel?.channelId
    if (!channelId || !messageId) return
    const request = { channelId, messageId, seq, nonce: `${messageId}-${Date.now()}` }
    setActionError('')
    if (channelId === selectedChannelId) {
      setLocateRequest(request)
      return
    }
    const target = channels.find((channel) => channel.id === channelId)
    if (target?.kind === 'thread') changeContextPanel({ type: 'thread', channelId })
    else selectChannel(channelId)
    setLocateRequest(request)
  }

  function insertMention(agent) {
    if (!selectedChannelId) return
    const current = drafts[selectedChannelId] || ''
    const separator = current && !current.endsWith(' ') ? ' ' : ''
    const name = agentDisplayName(agent)
    conversation.resetIdempotencyKey()
    updateDraft(selectedChannelId, `${current}${separator}@${name} `)
    setMentionsByChannel((currentMentions) => {
      const existing = currentMentions[selectedChannelId] || []
      return {
        ...currentMentions,
        [selectedChannelId]: existing.some((mention) => mention.id === agent.id)
          ? existing
          : [...existing, { id: agent.id, name }],
      }
    })
  }

  function openSidebarMenu(event, target) {
    event.preventDefault()
    setDeleteError('')
    setSidebarMenu({ x: event.clientX, y: event.clientY, ...target })
  }

  async function confirmDelete() {
    if (!deleteTarget || deleteBusy) return
    setDeleteBusy(true)
    setDeleteError('')
    try {
      await api(`/api/channels/${encodeURIComponent(deleteTarget.channel.id)}`, { method: 'DELETE' })
      if (deleteTarget.kind === 'dm') {
        onHideDm(deleteTarget.agent.id, {
          channelId: deleteTarget.channel.id,
          messageCount: deleteTarget.channel.messageCount,
        })
      }
      setDeleteTarget(null)
      // loadChannels 会在当前选中频道消失时自动回落到首个频道。
      await loadChannels()
    } catch (reason) {
      setDeleteError(reason.message)
    } finally {
      setDeleteBusy(false)
    }
  }

  async function removeDetailAgent() {
    if (!detailAgent || !canManageSelected || detailBusy) return
    setDetailBusy(true)
    setActionError('')
    try {
      const result = await api(`/api/channels/${encodeURIComponent(selectedChannelId)}/members/${encodeURIComponent(detailAgent.id)}`, { method: 'DELETE' })
      setMembersByChannel((current) => ({ ...current, [selectedChannelId]: result.agents }))
      setAgentDetailId(null)
    } catch (reason) {
      setActionError(reason.message)
    } finally {
      setDetailBusy(false)
    }
  }

  const mainDraft = drafts[selectedChannelId] || ''
  const subtitle = selected?.kind === 'dm'
    ? `${runtimeLabel(peerAgent?.runtime) || 'Agent'} · ${peerAgent?.model || t('Default model')} · ${peerAgent?.computerName || t('Local computer')} · ${t(peerPresence?.label || 'Offline')}`
    : [selected?.description || t('Humans and agents, one conversation'),
      selected?.memberCount != null ? t('Members {count}', { count: selected.memberCount }) : null]
      .filter(Boolean).join(' · ')

  return (
    <div className={`chat-layout ${contextPanel ? 'with-context' : ''} ${showList ? 'mobile-list' : ''}`}
      style={{ '--left-w': `${leftWidth}px`, '--ctx-w': `${contextWidth}px` }}>
      {showList && <ConversationList groups={publicChannels} directEntries={directEntries}
        onSelect={openConversation} onOpenDm={onOpenDm}
        onCreateChannel={() => setChannelDialog({ channel: null })} onCreateAgent={onCreateAgent} />}
      {!showList && <>
      <aside className="channel-sidebar">
        <div className="sidebar-scroll">
        <SidebarSection className="channels-section" bodyId="sidebar-channels" storageKey="agora-sidebar-channels"
          title={t('Channels')} count={publicChannels.length}
          action={{ label: t('Add channel'), onClick: () => setChannelDialog({ channel: null }) }}>
          <nav className="channel-nav" aria-label={t('Channels')}>
            {publicChannels.map((channel) => (
              <button key={channel.id} className={`channel-item ${selectedChannelId === channel.id ? 'selected' : ''}`}
                onClick={() => selectChannel(channel.id)}
                onContextMenu={(event) => channel.deletable && openSidebarMenu(event, { kind: 'channel', channel })}>
                <span className="channel-symbol">#</span><span>{channel.name}</span>
                <span className="channel-count" title={t('Members {count}', { count: channel.memberCount ?? 0 })}>
                  {channel.memberCount ?? channel.messageCount}
                </span>
              </button>
            ))}
          </nav>
        </SidebarSection>
        <SidebarSection className="direct-section" bodyId="sidebar-direct" storageKey="agora-sidebar-direct"
          title={t('Direct messages')} count={directEntries.length}
          action={{ label: t('Add agent'), onClick: onCreateAgent }}>
          <nav className="channel-nav direct-nav" aria-label={t('Direct messages')}>
            {directEntries.map(({ agent, channel }) => {
              const presence = agentPresence(agent)
              return (
                <button key={agent.id} className={`channel-item ${selectedChannelId === channel?.id ? 'selected' : ''}`}
                  onClick={() => channel ? selectChannel(channel.id) : onOpenDm(agent.id)}
                  onContextMenu={(event) => channel?.deletable && openSidebarMenu(event, { kind: 'dm', channel, agent })}>
                  <span className={`status-dot ${presence.tone}`}></span><span>@{agentDisplayName(agent)}</span>
                  <span className="channel-count">{channel?.messageCount || 0}</span>
                </button>
              )
            })}
            {!directEntries.length && <p className="empty-nav">{t('Add an agent to start a direct message.')}</p>}
          </nav>
        </SidebarSection>
        <MachineStatusList agents={agents} computers={computers} onCreateMachine={onCreateMachine} />
        </div>
        <div className="sidebar-foot"><span className={`status-dot ${conversation.connection}`}></span>
          {conversation.connection === 'live' ? t('Realtime connected') : t('Connecting to server')}
        </div>
      </aside>

      <ResizeHandle label={t('Resize left sidebar')} width={leftWidth} min={LEFT_MIN} max={leftMax()}
        defaultWidth={LEFT_DEFAULT} onChange={setLeftWidth} />

      <main className="chat-main">
        <header className="chat-header">
          {isMobile && <button type="button" className="mobile-back" onClick={backToList}
            aria-label={t('Back to conversations')}>‹</button>}
          <div className="chat-title">
            <h1>{selected ? selected.kind === 'dm' ? `@${agentDisplayName(peerAgent) || selected.name}` : `#${selected.name}` : t('Agora chat')}</h1>
            <p title={subtitle}>{subtitle}</p>
          </div>
          <div className="chat-header-actions">
            {selected?.editable && canManageChannel && (
              <button type="button" className="header-button" onClick={() => setChannelDialog({ channel: selected })}>
                {t('Channel settings')}
              </button>
            )}
            {selected && selected.kind !== 'dm' && (
              <button type="button" className={`header-button ${contextPanel?.type === 'tasks' ? 'active' : ''}`}
                onClick={() => {
                  setTaskFocus(null)
                  changeContextPanel((current) => current?.type === 'tasks' ? null : { type: 'tasks', channelId: selectedChannelId })
                }}>
                {t('Tasks')} <span className={selected.taskStats?.inReview ? 'task-count-pending' : ''}>{selected.taskStats?.inReview || 0}</span>
              </button>
            )}
            {selected && (
              <button type="button" className={`header-button ${contextPanel?.type === 'files' ? 'active' : ''}`}
                onClick={() => changeContextPanel((current) => current?.type === 'files' ? null : { type: 'files', channelId: selectedChannelId })}
                aria-label={t('Files shared in this conversation')}>
                {t('Files')} <span>{selected.fileCount || 0}</span>
              </button>
            )}
            {selected && selected.kind !== 'dm' && (
              <button type="button" className={`header-button ${contextPanel?.type === 'agents' ? 'active' : ''}`}
                onClick={() => changeContextPanel((current) => current?.type === 'agents' ? null : { type: 'agents', channelId: selectedChannelId })}>
                {t('Agents')} <span>{channelAgents.length}</span>
              </button>
            )}
            {selected?.kind === 'dm' && peerAgent && (
              <button type="button" className={`header-button ${contextPanel?.type === 'agent' ? 'active' : ''}`}
                onClick={() => changeContextPanel((current) => current?.type === 'agent' ? null : { type: 'agent', agentId: peerAgent.id })}>
                {t('Agent details')}
              </button>
            )}
            <div className={`live-badge ${conversation.connection}`}><span className={`status-dot ${conversation.connection}`}></span>
              {conversation.connection === 'live' ? t('Live') : t('Reconnecting')}
            </div>
          </div>
        </header>
        {actionError && <div className="error-banner" role="alert">{actionError}<button onClick={() => setActionError('')} aria-label={t('Dismiss action error')}>×</button></div>}
        {actionNotice && <div className="notice-banner" role="status">{actionNotice}<button onClick={() => setActionNotice('')} aria-label={t('Dismiss notice')}>×</button></div>}
        <Conversation channel={selected} agents={channelAgents} humans={channelHumans} currentUser={currentUser}
          conversation={conversation} draft={mainDraft} onDraftChange={(value) => updateDraft(selectedChannelId, value)}
          mentions={mentionsByChannel[selectedChannelId] || []}
          onMentionsChange={(mentions) => setMentionsByChannel((current) => ({ ...current, [selectedChannelId]: mentions }))}
          onOpenThread={openThread} onSent={handleSent} scrollPositions={scrollPositions} locate={locateRequest}
          onOpenAgent={setAgentDetailId} onConvertTask={convertToTask} stickToBottom={stickToBottom}
          onOpenTask={(message) => openTask(message.channelId, message.task?.taskNumber)} />
      </main>

      {contextPanel && <ResizeHandle invert label={t('Resize context panel')} width={contextWidth}
        min={CONTEXT_MIN} max={contextMax()} defaultWidth={CONTEXT_DEFAULT} onChange={setContextWidth} />}
      {contextPanel && <ContextPanel panel={contextPanel} channels={channels} agents={agents} boardAgents={boardAgents} boardNowMs={boardNowMs}
        channelAgents={contextPanel.type === 'thread' ? threadAgents : channelAgents}
        channelHumans={contextPanel.type === 'thread' ? threadHumans : channelHumans}
        currentUser={currentUser} computers={computers} drafts={drafts} onDraftChange={updateDraft}
        mentionsByChannel={mentionsByChannel} onMentionsChange={setMentionsByChannel}
        onClose={() => { changeContextPanel(null); setTaskFocus(null) }} onOpenDm={onOpenDm} onMention={insertMention}
        onMessage={handleMessage} onAgentEvent={onAgentEvent} onSent={handleSent}
        onChannelAgentsChange={(channelId, members) => setMembersByChannel((current) => ({ ...current, [channelId]: members }))}
        onChannelHumansChange={(channelId, humans) => setHumansByChannel((current) => ({ ...current, [channelId]: humans }))}
        scrollPositions={scrollPositions} filesRevision={filesRevision} onLocateFile={locateFile} locate={locateRequest}
        onOpenAgent={setAgentDetailId} tasksRevision={tasksRevision} taskFocus={taskFocus}
        onTaskChanged={handleTaskChanged}
        onTaskLocateMessage={locateTaskMessage} onOpenTask={(message) => openTask(message.channelId, message.task?.taskNumber)}
        onLeftChannel={handleLeftChannel} />}
      </>}
      {channelDialog && <AddChannelDialog agents={agents} channel={channelDialog.channel}
        channelAgents={channelDialog.channel ? channelAgents : []} onClose={() => setChannelDialog(null)} onSaved={channelSaved} />}
      {sidebarMenu && <SidebarMenu menu={sidebarMenu} t={t}
        onClose={() => setSidebarMenu(null)}
        onDelete={() => { setDeleteTarget(sidebarMenu); setSidebarMenu(null); setDeleteError('') }} />}
      {deleteTarget && <ConfirmDialog
        title={deleteTarget.kind === 'dm' ? t('Delete direct message') : t('Delete channel')}
        message={deleteTarget.kind === 'dm'
          ? t('Delete the direct message with @{name}? History is kept; the entry returns when a new message arrives.', { name: agentDisplayName(deleteTarget.agent) })
          : t('Delete channel {name}? Its {count} messages will be retained but hidden from the sidebar.', { name: deleteTarget.channel.name, count: deleteTarget.channel.messageCount })}
        confirmLabel={t('Delete')} busy={deleteBusy} error={deleteError}
        onCancel={() => { setDeleteTarget(null); setDeleteError('') }} onConfirm={confirmDelete} />}
      {agentDetailId && <AgentDetailDialog agent={detailAgent} computers={computers}
              boardAgent={boardAgents.find((item) => item.id === agentDetailId)} boardNowMs={boardNowMs}
        isDefault={selected?.defaultAgentId === agentDetailId} busy={detailBusy}
        onClose={() => setAgentDetailId(null)}
        onOpenDm={(id) => { setAgentDetailId(null); onOpenDm(id) }}
        onMention={selected ? (agent) => { insertMention(agent); setAgentDetailId(null) } : null}
        onRemove={canManageSelected && detailIsMember ? removeDetailAgent : null} />}
    </div>
  )
}
