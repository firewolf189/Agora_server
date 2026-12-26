import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { agentDisplayName, agentPresence } from '../presence.js'
import { runtimeLabel } from '../runtimes.js'
import { useI18n } from '../i18n.jsx'
import { api } from '../api.js'
import MarkdownContent from './LazyMarkdownContent.jsx'
import AttachmentList from './AttachmentList.jsx'
import Avatar from './Avatar.jsx'
import { agentAvatarSrc, DEFAULT_AGENT_AVATAR_URL } from '../avatars.js'
import TaskBadge from './TaskBadge.jsx'
import { agentMentionTone } from '../mentions.js'
import { copyText as copyToClipboard } from '../clipboard.js'
import { useIsMobile } from '../hooks/useIsMobile.js'

const COMPOSER_HISTORY_KEY = 'agora-composer-history'
const MAX_COMPOSER_HISTORY = 50

// 输入历史按频道持久化：上下键翻阅已发送消息，形如 shell 历史。
function readComposerHistory(channelId) {
  try {
    const all = JSON.parse(localStorage.getItem(COMPOSER_HISTORY_KEY) || '{}')
    return Array.isArray(all[channelId]) ? all[channelId] : []
  } catch { return [] }
}

function pushComposerHistory(channelId, text) {
  const entry = text.trim()
  if (!entry) return
  try {
    const all = JSON.parse(localStorage.getItem(COMPOSER_HISTORY_KEY) || '{}')
    const list = Array.isArray(all[channelId]) ? all[channelId] : []
    if (list[list.length - 1] === entry) return
    all[channelId] = [...list, entry].slice(-MAX_COMPOSER_HISTORY)
    localStorage.setItem(COMPOSER_HISTORY_KEY, JSON.stringify(all))
  } catch { /* 存储不可用时静默降级，不影响发送 */ }
}

const mentionPattern = /@([\p{L}\p{N}_.-]*(?: [\p{L}\p{N}_.-]*)*)$/u

const MAX_PENDING_ATTACHMENTS = 5
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024

function attachmentSize(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / (1024 * 1024)).toFixed(1)} MB`
}

function reconcileMentions(mentions, content) {
  const used = new Map()
  return mentions.filter((mention) => {
    const count = content.split(`@${mention.name}`).length - 1
    const seen = used.get(mention.name) || 0
    used.set(mention.name, seen + 1)
    return seen < count
  })
}

function timeLabel(value, language) {
  const date = new Date(value)
  // 消息元信息同时展示日期与时间，避免跨天消息无法区分。
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(language, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

const routeLabels = {
  jev_expert: 'EXPERT',
  jev_owner: 'OWNER',
  conversation_owner: 'OWNER',
  channel_default: 'DEFAULT',
  sole_available: 'ONLY AGENT',
  collective: 'GROUP',
  broadcast_all: 'ALL',
  manual_selection: 'SELECTED',
  thread_participants: 'THREAD',
  handoff: 'HANDOFF',
}

function DeliveryList({ deliveries, t }) {
  if (!deliveries?.length) return null
  return (
    <div className="delivery-list" aria-label={t('Agent wake deliveries')}>
      <span className="delivery-title">{t('Wake')}</span>
      {deliveries.map((delivery) => {
        const state = delivery.state || (delivery.sent ? 'delivered' : 'pending')
        return (
          <span className={`delivery-chip ${state}`} key={delivery.deliveryId || delivery.agentId}
            title={t('Delivery ACK confirms daemon acceptance, not agent read state')}>
            {state === 'pending' ? t('Queued') : state === 'acked' ? t('Accepted') : t('Sent')}
            {delivery.routeReason === 'auto' ? ' AUTO → ' : routeLabels[delivery.routeReason] ? ` ${t(routeLabels[delivery.routeReason])} → ` : ' '}@{delivery.agentName}
          </span>
        )
      })}
    </div>
  )
}

function Message({ message, fanout, agents = [], humans = [], currentUser, onOpenThread, onRouteUpdate, onOpenAgent = null, onConvertTask = null, onOpenTask = null, root = false, located = false, readOnly = false, shareToken = null, threadUnreadCount = 0, t, language }) {
  const [selectionBusy, setSelectionBusy] = useState(false)
  const [selectionError, setSelectionError] = useState('')
  const [copied, setCopied] = useState(false)
  const isMobile = useIsMobile()
  // 手机端消息下的唤醒回执 / 选择接收 Agent 两块默认折叠成一行，点按展开。
  const [deliveryOpen, setDeliveryOpen] = useState(false)
  const [selectionOpen, setSelectionOpen] = useState(false)
  const deliveries = fanout || message.fanout
  const canReply = !readOnly && message.channelKind !== 'thread' && !root
  const canConvertTask = canReply && message.channelKind !== 'dm' && Boolean(onConvertTask)
  const route = message.route
  const candidates = agents.filter((agent) => route?.candidateIds?.includes(agent.id))
  const isHuman = message.senderType === 'human'
  // 发送者（agent）的实时连接态：掉线/故障时头像灰显 + 名字旁红字提示。
  // 数据来自 agents 列表（SSE 实时更新），老消息也显示发送者当前状态。
  const senderAgent = message.senderType === 'agent' ? agents.find((agent) => agent.id === message.senderId) : null
  const senderPresence = senderAgent ? agentPresence(senderAgent) : null
  const isCurrentUser = isHuman && Boolean(currentUser?.id) && message.senderId === currentUser.id

  useEffect(() => {
    if (!copied) return undefined
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])

  async function copyMessage() {
    setSelectionError('')
    // 复制原始文本（含 @mention 原文），HTTP 非安全上下文自动降级 execCommand。
    if (await copyToClipboard(message.content)) {
      setCopied(true)
      return
    }
    setSelectionError(`${t('Clipboard access is unavailable')}. ${t('Select and copy the text manually.')}`)
  }

  async function selectRecipient(agentId) {
    setSelectionBusy(true)
    setSelectionError('')
    try {
      const result = await api(`/api/messages/${encodeURIComponent(message.id)}/recipients`, {
        method: 'POST', body: JSON.stringify({ agentId }),
      })
      onRouteUpdate?.(result.message, result.fanout)
      setSelectionOpen(false)
    } catch (reason) {
      setSelectionError(reason.message)
    } finally {
      setSelectionBusy(false)
    }
  }

  return (
    <article className={`message ${message.senderType} ${isCurrentUser ? 'current-user' : ''} ${root ? 'root-message' : ''} ${located ? 'located' : ''}`}
      data-message-id={message.id}>
      {message.senderType === 'agent' && onOpenAgent ? (
        <Avatar as="button" type="button" className={`avatar avatar-link${senderPresence?.offline ? ' avatar-offline' : ''}`} onClick={() => onOpenAgent(message.senderId)}
          src={message.senderAvatarUrl || DEFAULT_AGENT_AVATAR_URL} name={message.senderName}
          title={t('View agent details')} aria-label={t('View agent details')} />
      ) : (
        <Avatar className={`avatar${senderPresence?.offline ? ' avatar-offline' : ''}`} name={message.senderName} src={message.senderAvatarUrl
          || (isCurrentUser ? currentUser?.avatarUrl : null)
          || (message.senderType === 'agent' ? DEFAULT_AGENT_AVATAR_URL : null)} />
      )}
      <div className="message-body">
        <div className="message-meta">
          {message.senderType === 'agent' && onOpenAgent ? (
            <button type="button" className="sender-link" onClick={() => onOpenAgent(message.senderId)}>
              <strong>{message.senderName}</strong>
              {senderPresence?.offline && <span className="sender-presence-offline" title={senderPresence.label}>{senderPresence.label}</span>}
            </button>
          ) : <strong>{message.senderName}</strong>}
          {message.senderType === 'agent' && !onOpenAgent && senderPresence?.offline && (
            <span className="sender-presence-offline" title={senderPresence.label}>{senderPresence.label}</span>
          )}
          <span className="sender-type">{root ? t('Thread root') : t(message.senderType)}</span>
          {message.senderType === 'agent' && (
            <span className="ai-badge" title={t('This content is generated by an AI agent.')}>{t('AI generated')}</span>
          )}
          <time>{timeLabel(message.createdAt, language)}</time>
          <span className="sequence">#{message.seq}</span>
        </div>
        {isHuman ? (
          // 只发附件没发文字时不渲染空气泡（微信/钉钉式纯图消息）。
          message.content?.trim() ? (
            <div className="message-bubble">
              <MarkdownContent content={message.content} agents={agents} humans={humans}
                mentionIds={message.mentionIds} allowAll={message.channelKind !== 'dm'} />
            </div>
          ) : null
        ) : (
          <MarkdownContent content={message.content} agents={agents} humans={humans}
            mentionIds={message.mentionIds} allowAll={message.channelKind !== 'dm'} />
        )}
        <AttachmentList attachments={message.attachments} inlineImages={!readOnly} shareToken={shareToken} />
        {message.task && (
          <div className="message-task">
            <TaskBadge taskNumber={message.task.taskNumber} status={message.task.status}
              onClick={onOpenTask ? () => onOpenTask(message) : null} />
            <span className="message-task-title">{message.task.title}</span>
          </div>
        )}
        {deliveries?.length > 0 && (isMobile && !deliveryOpen ? (
          <button type="button" className="delivery-toggle" onClick={() => setDeliveryOpen(true)}>
            {t('Wake')} · {deliveries.length} ▾
          </button>
        ) : (
          <div className="delivery-row">
            <DeliveryList deliveries={deliveries} t={t} />
            {isMobile && <button type="button" className="delivery-toggle" onClick={() => setDeliveryOpen(false)}
              aria-label={t('Collapse wake deliveries')}>▴</button>}
          </div>
        ))}
        {!readOnly && route?.state === 'awaiting_selection' && (isMobile && !selectionOpen ? (
          <button type="button" className="route-selection-toggle" onClick={() => setSelectionOpen(true)}>
            ⚠ {t('Select an agent to answer')}（{candidates.length}）▾
          </button>
        ) : (
          <div className="route-selection" role="group" aria-label={t('Select an agent to answer')}>
            <span>{t('No confident single recipient. Choose an agent:')}</span>
            {candidates.map((agent) => <button type="button" key={agent.id} disabled={selectionBusy}
              className={`mention-chip mention-agent ${agentMentionTone(agent)}`}
              onClick={() => selectRecipient(agent.id)}><Avatar as="span" className="avatar tiny" src={agentAvatarSrc(agent)} name={agentDisplayName(agent)} />{agentDisplayName(agent)}</button>)}
            {isMobile && <button type="button" className="route-selection-toggle" onClick={() => setSelectionOpen(false)}
              aria-label={t('Collapse agent selection')}>▴</button>}
          </div>
        ))}
        {!readOnly && route?.state === 'no_recipient' && <div className="route-selection">{t('No agent is available to receive this message.')}</div>}
        {selectionError && <div className="form-error" role="alert">{selectionError}</div>}
        {/* 人类消息已支持直接拖选复制（选中高亮可见），不再提供复制按钮；Agent 消息保留。 */}
        {(!isHuman || canReply) && (
          <div className="message-actions">
            {!isHuman && (
              <button type="button" className="reply-button" onClick={copyMessage} title={t('Copy message')}>
                {copied ? t('Copied') : t('Copy')}
              </button>
            )}
            {canReply && (
              <button type="button" className="reply-button" onClick={() => onOpenThread(message)}>
                {t('Reply')}
              </button>
            )}
            {canConvertTask && (
              <button type="button" className="reply-button task-convert" onClick={() => onConvertTask(message)}>
                {t('Convert to task')}
              </button>
            )}
            {canReply && message.threadId && (
              <button className="thread-link" type="button" onClick={() => onOpenThread(message)}>
                <span>{t('Thread')}</span>
                <span>{message.replyCount || 0} {t(message.replyCount === 1 ? 'reply' : 'replies')}</span>
                <span aria-hidden="true">→</span>
              </button>
            )}
          </div>
        )}
      </div>
    </article>
  )
}

export default function Conversation({
  channel,
  agents,
  humans = [],
  currentUser,
  conversation,
  draft,
  onDraftChange,
  onOpenThread,
  onSent,
  scrollPositions,
  mentions = [],
  onMentionsChange,
  locate = null,
  onOpenAgent = null,
  onConvertTask = null,
  onOpenTask = null,
  stickToBottom: stickToBottomRef = null,
  readOnly = false,
  shareToken = null,
}) {
  const { language, t } = useI18n()
  const isMobile = useIsMobile()
  const composerRef = useRef(null)
  const channelId = channel?.id
  useLayoutEffect(() => {
    const input = composerRef.current
    if (!isMobile || !input || globalThis.CSS?.supports?.('field-sizing: content')) return
    // 旧版浏览器用实际折行高度兜底；在测量前清掉上次的高度，删字时也能收回。
    function fit() {
      input.style.setProperty('--composer-text-height', '0px')
      input.style.setProperty('--composer-text-height', `${input.scrollHeight}px`)
    }
    fit()
    let width = input.clientWidth
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
      if (width === input.clientWidth) return
      width = input.clientWidth
      fit()
    }) : null
    observer?.observe(input)
    if (!observer) window.addEventListener('resize', fit)
    return () => {
      observer?.disconnect()
      if (!observer) window.removeEventListener('resize', fit)
      input.style.removeProperty('--composer-text-height')
    }
  }, [isMobile, channelId, draft])
  const scrollRef = useRef(null)
  // 外部传入时与 useConversation 共享同一 ref：窗口截断要知道用户是否在底部。
  const localStickToBottom = useRef(true)
  const stickToBottom = stickToBottomRef || localStickToBottom
  const previousChannel = useRef(null)
  const previousHeight = useRef(null)
  const [mentionState, setMentionState] = useState({ channelId: null, query: null })
  const [locatedId, setLocatedId] = useState(null)
  // 进入会话时由未读跳转设置：在首条未读前渲染「以下为新消息」分界线。
  const [unreadMarkerSeq, setUnreadMarkerSeq] = useState(null)
  const fileInputRef = useRef(null)
  const composingRef = useRef(false)
  const localIdSeq = useRef(0)
  const [pendingByChannel, setPendingByChannel] = useState({})
  const [attachmentError, setAttachmentError] = useState('')
  const pending = channel ? pendingByChannel[channel.id] || [] : []
  const readyAttachments = pending.filter((item) => item.status === 'ready')
  const uploadingCount = pending.filter((item) => item.status === 'uploading').length
  const locateNonce = useRef(null)
  const mentionQuery = mentionState.channelId === channel?.id ? mentionState.query : null
  const {
    messages, rootMessage, hasOlder, loading, loadingOlder, sending, error, errorCode,
    fanoutByMessage, clearError, loadOlder, locateMessage, locateSeq, markRead, sendMessage, resetIdempotencyKey, updateRoute,
  } = conversation
  const canBroadcast = channel?.kind !== 'dm'
  // 自己被群主禁言：可读不可发言，输入框上方常驻提示并禁用发送（服务端同样拦截）。
  const selfMuted = humans.some((human) => human?.id === currentUser?.id && human.mutedAt)
  // 禁言报错渲染为友好文案：带上群主名，引导联系群主解除，而非暴露服务端英文原文。
  const channelOwner = humans.find((human) => human?.role === 'owner')
  const displayError = errorCode === 'member_muted'
    ? (channelOwner
      ? t('You have been muted in this channel by the owner. Please contact {name}.', { name: channelOwner.displayName || channelOwner.name })
      : t('You have been muted in this channel by the owner. Please contact the owner.'))
    : error
  // 被邀请的人类也是频道成员：@ 补全要能选到他们（排除自己）。
  const mentionableHumans = useMemo(() => humans.filter((human) => human?.id && human.id !== currentUser?.id),
    [humans, currentUser])
  const mentionSuggestions = useMemo(() => {
    if (mentionQuery === null) return []
    const query = mentionQuery.toLowerCase()
    // 显示名与账号名都参与前缀匹配，和服务端按 name/display_name 解析提及的口径一致。
    const matches = (member) => [member?.displayName, member?.name]
      .some((value) => String(value || '').toLowerCase().startsWith(query))
    return [
      ...agents.filter(matches).map((agent) => ({ kind: 'agent', member: agent })),
      ...mentionableHumans.filter(matches).map((human) => ({ kind: 'human', member: human })),
    ]
  }, [agents, mentionableHumans, mentionQuery])
  const showAllSuggestion = mentionQuery !== null && canBroadcast
    && 'all'.startsWith(mentionQuery.toLowerCase())
  const hasMentionSuggestions = showAllSuggestion || mentionSuggestions.length > 0
  // 键盘导航候选列表：@all（若匹配）恒在首位，其后是 agent/人类候选。
  const mentionOptions = useMemo(() => [
    ...(showAllSuggestion ? ['all'] : []),
    ...mentionSuggestions,
  ], [showAllSuggestion, mentionSuggestions])
  const [mentionIndex, setMentionIndex] = useState(0)
  const mentionMenuRef = useRef(null)
  // 历史翻阅：index 为 null 表示未在翻阅；savedDraft 保留进入翻阅前的在途草稿，翻回最新之后恢复。
  const [historyState, setHistoryState] = useState({ channelId: null, index: null })
  const historySavedDraft = useRef('')
  const historyIndex = historyState.channelId === channel?.id ? historyState.index : null
  const activeMentionIndex = mentionOptions.length ? Math.min(mentionIndex, mentionOptions.length - 1) : 0
  // 只滚候选菜单，不让 scrollIntoView 推动 iOS 的整页可视区。
  useEffect(() => {
    if (mentionQuery === null) return
    const menu = mentionMenuRef.current
    const option = menu?.querySelector('button.active')
    if (!option) return
    const row = option.getBoundingClientRect()
    const top = menu.getBoundingClientRect().top + menu.clientTop
    const bottom = top + menu.clientHeight
    if (row.top < top) menu.scrollTop += row.top - top
    else if (row.bottom > bottom) menu.scrollTop += row.bottom - bottom
  }, [activeMentionIndex, mentionQuery])
  const humanDirectory = useMemo(() => {
    const directory = []
    const ids = new Set()
    for (const human of [currentUser, ...humans]) {
      if (!human?.id || ids.has(human.id)) continue
      ids.add(human.id)
      directory.push(human)
    }
    for (const message of [rootMessage, ...messages]) {
      if (message?.senderType !== 'human' || !message.senderId || ids.has(message.senderId)) continue
      ids.add(message.senderId)
      directory.push({ id: message.senderId, name: message.senderName, displayName: message.senderName })
    }
    return directory
  }, [currentUser, humans, rootMessage, messages])

  // 只有真正停留在底部时才推进已读游标：向上翻阅历史不应吞掉新消息。
  function markReadAtBottom(element = scrollRef.current) {
    if (!element || loading || !stickToBottom.current || document.visibilityState === 'hidden') return
    if (element.scrollHeight - element.scrollTop - element.clientHeight >= 48) return
    const lastSeq = messages.at(-1)?.seq
    if (lastSeq) markRead?.(lastSeq)
  }

  useEffect(() => {
    const element = scrollRef.current
    if (!element || loading || !channel) return
    const frame = requestAnimationFrame(() => {
      if (previousHeight.current !== null) {
        element.scrollTop += element.scrollHeight - previousHeight.current
        previousHeight.current = null
      } else if (previousChannel.current !== channel.id) {
        const saved = scrollPositions.current.get(channel.id)
        element.scrollTop = saved ?? element.scrollHeight
        previousChannel.current = channel.id
      } else if (stickToBottom.current) {
        element.scrollTop = element.scrollHeight
      }
      scrollPositions.current.set(channel.id, element.scrollTop)
      markReadAtBottom(element)
    })
    return () => cancelAnimationFrame(frame)
  }, [channel, loading, messages.length, scrollPositions])

  // 键盘和输入框高度变化只压缩消息区；原本贴底才跟随，翻看历史时不搬动位置。
  useLayoutEffect(() => {
    const element = scrollRef.current
    if (!isMobile || !channelId || !element || loading || typeof ResizeObserver !== 'function') return undefined
    let height = element.clientHeight
    const observer = new ResizeObserver(() => {
      const nextHeight = element.clientHeight
      if (nextHeight === height) return
      height = nextHeight
      if (height > 0 && stickToBottom.current && previousChannel.current === channelId && previousHeight.current === null) {
        element.scrollTop = element.scrollHeight
      }
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [isMobile, channelId, loading, stickToBottom])

  // 切换会话后旧会话的未读分界线不再适用。
  useEffect(() => {
    setUnreadMarkerSeq(null)
  }, [channel?.id])

  // Jumping to a file's original message must win over the stick-to-bottom
  // behaviour, so the flag is cleared before any window is loaded.
  // locate 带 messageId 时定位该消息；只有 seq 时（进入会话跳首条未读）
  // 定位窗口内第一条 seq >= 目标的消息，并保留「以下为新消息」分界线。
  useEffect(() => {
    if (!locate || locate.channelId !== channel?.id) return
    // Wait for the initial history load, which replaces the message list and
    // would otherwise discard the window fetched for the jump.
    if (loading) return
    if (locateNonce.current === locate.nonce) return
    locateNonce.current = locate.nonce
    stickToBottom.current = false
    const targetSeq = Number(locate.seq) || 0
    if (!locate.messageId) setUnreadMarkerSeq(targetSeq || null)
    const rendered = locate.messageId
      ? messages.find((message) => message.id === locate.messageId)
      : messages.find((message) => Number(message.seq) === targetSeq)
    if (rendered) {
      setLocatedId(rendered.id)
      return
    }
    if (locate.messageId) {
      setLocatedId(locate.messageId)
      locateMessage(locate.messageId, locate.seq).catch(() => {})
      return
    }
    locateSeq(locate.seq)
      .then((id) => {
        if (id && locateNonce.current === locate.nonce) setLocatedId(id)
      })
      .catch(() => {})
  }, [locate, channel?.id, messages, locateMessage, locateSeq, loading])

  useEffect(() => {
    if (!locatedId) return undefined
    const timer = setTimeout(() => setLocatedId(null), 2600)
    return () => clearTimeout(timer)
  }, [locatedId])

  // Runs after the located message is actually rendered. scrollTop is computed
  // from bounding rects so no ancestor scroll container is moved.
  useEffect(() => {
    if (!locatedId || !channel) return undefined
    const element = scrollRef.current
    const selector = `[data-message-id="${CSS.escape(locatedId)}"]`
    const target = element?.querySelector(selector)
    if (!element || !target) return undefined
    const frame = requestAnimationFrame(() => {
      const offset = target.getBoundingClientRect().top - element.getBoundingClientRect().top
      element.scrollTop += offset - 24
      scrollPositions.current.set(channel.id, element.scrollTop)
    })
    return () => cancelAnimationFrame(frame)
  }, [locatedId, messages, channel, scrollPositions])

  function setMentionQuery(query) {
    // 仅查询词真正变化时高亮回到第一项；点击输入框重算出的相同查询不复位键盘选择。
    if (query !== mentionQuery) setMentionIndex(0)
    setMentionState({ channelId: channel?.id || null, query })
  }

  function updateDraft(value, caret, resetKey = true) {
    if (resetKey && value !== draft) {
      resetIdempotencyKey()
      // 手动编辑打断历史翻阅链：下次上键重新从最新一条开始。
      setHistoryState({ channelId: null, index: null })
    }
    onDraftChange(value)
    onMentionsChange?.(reconcileMentions(mentions, value))
    const match = value.slice(0, caret).match(mentionPattern)
    setMentionQuery(match ? match[1] : null)
  }

  // 翻阅历史：index 传 null 表示退出翻阅并恢复在途草稿。光标落到末尾，
  // 与 insertMention 同款守卫：rAF 前用户已继续输入则不再搬移光标。
  function recallHistory(text, index) {
    updateDraft(text, text.length)
    setHistoryState(index === null ? { channelId: null, index: null } : { channelId: channel?.id || null, index })
    const input = composerRef.current
    requestAnimationFrame(() => {
      if (input && input.value === text) input.setSelectionRange(text.length, text.length)
    })
  }

  function insertMention(target) {
    const input = composerRef.current
    const caret = input?.selectionStart || draft.length
    const before = draft.slice(0, caret)
    const after = draft.slice(caret)
    const name = target === 'all' ? 'all' : agentDisplayName(target)
    const replaced = before.replace(mentionPattern, `@${name} `)
    const nextBefore = replaced === before
      ? `${before}${before.endsWith(' ') || !before ? '' : ' '}@${name} `
      : replaced
    const nextContent = nextBefore + after
    resetIdempotencyKey()
    onDraftChange(nextContent)
    const retained = reconcileMentions(mentions, nextContent)
    // 人类提及只插文本：服务端按名字解析人类，structured ids 约定只装 agent，
    // 写入人类 id 会被忽略还会把纯文本 agent 推导抑制掉。
    const isHuman = target !== 'all' && mentionableHumans.some((human) => human.id === target.id)
    onMentionsChange?.(target === 'all' || isHuman || retained.some((mention) => mention.id === target.id)
      ? retained
      : [...retained, { id: target.id, name }])
    setMentionQuery(null)
    requestAnimationFrame(() => {
      if (!input || input !== composerRef.current) return
      input.focus({ preventScroll: true })
      // 落光标前用户已继续输入时不再搬移光标，防快速打字被回拉插错位置。
      if (input.value === nextContent) input.setSelectionRange(nextBefore.length, nextBefore.length)
    })
  }

  function updatePending(channelId, updater) {
    setPendingByChannel((current) => ({ ...current, [channelId]: updater(current[channelId] || []) }))
  }

  async function uploadItem(channelId, item) {
    const form = new FormData()
    form.append('file', item.file, item.file.name)
    form.append('channelId', channelId)
    try {
      const attachment = await api('/api/attachments', { method: 'POST', body: form, timeoutMs: 120_000 })
      updatePending(channelId, (items) => items.map((it) =>
        it.localId === item.localId ? { ...it, status: 'ready', attachment, error: '' } : it))
    } catch (reason) {
      updatePending(channelId, (items) => items.map((it) =>
        it.localId === item.localId ? { ...it, status: 'error', error: reason.message } : it))
    }
  }

  function addFiles(fileList) {
    if (!channel) return
    const channelId = channel.id
    const slots = MAX_PENDING_ATTACHMENTS - (pendingByChannel[channelId] || []).length
    const accepted = []
    let rejected = ''
    for (const file of [...fileList]) {
      if (accepted.length >= slots) {
        rejected = t('At most {count} attachments per message', { count: MAX_PENDING_ATTACHMENTS })
        break
      }
      if (!file.size) {
        rejected = t('Empty files cannot be uploaded')
        continue
      }
      if (file.size > MAX_ATTACHMENT_BYTES) {
        rejected = t('Files must be {size} MB or smaller', { size: MAX_ATTACHMENT_BYTES / (1024 * 1024) })
        continue
      }
      localIdSeq.current += 1
      accepted.push({ localId: `pending-${localIdSeq.current}`, file, status: 'uploading', attachment: null, error: '' })
    }
    setAttachmentError(rejected)
    if (!accepted.length) return
    updatePending(channelId, (items) => [...items, ...accepted])
    for (const item of accepted) void uploadItem(channelId, item)
  }

  // 截图粘贴：只接管带图片的粘贴，其余（文本/HTML/普通文件）保持浏览器默认行为。
  function handleComposerPaste(event) {
    const clipboard = event.clipboardData
    if (!clipboard) return
    const fromFiles = [...(clipboard.files || [])].filter((file) => file.type.startsWith('image/'))
    const images = fromFiles.length
      ? fromFiles
      : [...(clipboard.items || [])]
          .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
          .map((item) => item.getAsFile())
          .filter(Boolean)
    if (!images.length) return
    event.preventDefault()
    const stamp = Date.now()
    addFiles(images.map((file, index) => {
      if (file.name) return file
      const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg')
      return new File([file], `screenshot-${stamp}-${index + 1}.${ext}`, { type: file.type })
    }))
  }

  function retryUpload(item) {
    if (!channel) return
    const channelId = channel.id
    updatePending(channelId, (items) => items.map((it) =>
      it.localId === item.localId ? { ...it, status: 'uploading', error: '' } : it))
    void uploadItem(channelId, { ...item, status: 'uploading' })
  }

  function removePending(localId) {
    if (!channel) return
    updatePending(channel.id, (items) => items.filter((item) => item.localId !== localId))
  }

  async function submit() {
    if (!channel || sending || uploadingCount > 0 || selfMuted) return
    const ready = pending.filter((item) => item.status === 'ready')
    if (!draft.trim() && !ready.length) return
    const channelId = channel.id
    try {
      const result = await sendMessage(draft, mentions.map((mention) => mention.id), ready.map((item) => item.attachment.id))
      if (!result) return
      // 发送成功才入历史：上下键可翻阅复用；连续重复去重在 push 内处理。
      pushComposerHistory(channelId, draft)
      setHistoryState({ channelId: null, index: null })
      const sentIds = new Set(ready.map((item) => item.localId))
      updatePending(channelId, (items) => items.filter((item) => !sentIds.has(item.localId)))
      setAttachmentError('')
      onDraftChange('')
      onMentionsChange?.([])
      setMentionQuery(null)
      stickToBottom.current = true
      onSent?.(result)
      composerRef.current?.focus({ preventScroll: true })
    } catch (reason) {
      // The hook retains the draft's idempotency key and displays the error.
      if (reason?.code === 'attachment_not_available') {
        updatePending(channelId, (items) => items.map((item) => item.status === 'ready'
          ? { ...item, status: 'error', error: t('Attachment expired; upload again') }
          : item))
      }
    }
  }

  function onComposerKeyDown(event) {
    // 输入法组词时回车用于选词：Safari 会在 compositionend 之后才派发 keydown，
    // 此时 isComposing 已是 false，只能靠 keyCode 229 识别。
    if (composingRef.current || event.nativeEvent?.isComposing || event.nativeEvent?.keyCode === 229) return
    const menuOpen = mentionQuery !== null && hasMentionSuggestions
    // @ 候选菜单打开时上下键循环选择；菜单关闭时方向键保持光标默认行为。
    if (menuOpen && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      const delta = event.key === 'ArrowDown' ? 1 : -1
      setMentionIndex((activeMentionIndex + delta + mentionOptions.length) % mentionOptions.length)
      return
    }
    // 菜单关闭时上下键翻阅发送历史：仅光标在首行/末行时接管，
    // 多行文本中间的方向键仍是正常移动光标。
    const caret = event.currentTarget.selectionStart ?? draft.length
    if (event.key === 'ArrowUp' && !draft.slice(0, caret).includes('\n')) {
      const history = readComposerHistory(channel.id)
      if (!history.length) return
      event.preventDefault()
      if (historyIndex === null) historySavedDraft.current = draft
      const next = historyIndex === null ? history.length - 1 : Math.max(0, historyIndex - 1)
      recallHistory(history[next], next)
      return
    }
    if (event.key === 'ArrowDown' && historyIndex !== null && !draft.slice(caret).includes('\n')) {
      event.preventDefault()
      const history = readComposerHistory(channel.id)
      const next = historyIndex + 1
      // 翻过最新一条：恢复进入翻阅前的在途草稿并退出翻阅。
      if (next >= history.length) recallHistory(historySavedDraft.current, null)
      else recallHistory(history[next], next)
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      if (isMobile && !menuOpen) return
      event.preventDefault()
      if (menuOpen) {
        const option = mentionOptions[activeMentionIndex]
        insertMention(option === 'all' ? 'all' : option.member)
      } else void submit()
    }
    if (event.key === 'Escape') setMentionQuery(null)
  }

  async function handleLoadOlder() {
    const element = scrollRef.current
    previousHeight.current = element?.scrollHeight ?? null
    try {
      await loadOlder()
    } catch {
      previousHeight.current = null
    }
  }

  if (!channel) return <div className="empty-state"><strong>{t('Select a conversation')}</strong></div>
  const conversationName = channel.kind === 'dm'
    ? agentDisplayName(agents.find((agent) => agent.id === channel.peer?.id)) || agentDisplayName(channel.peer) || channel.name
    : channel.name

  return (
    <>
      {displayError && <div className="error-banner" role="alert">{displayError}<button onClick={clearError} aria-label={t('Dismiss error')}>×</button></div>}
      <section className="message-scroll" aria-label={t('{name} messages', { name: conversationName })} ref={scrollRef}
        onScroll={(event) => {
          if (loading) return
          // loading 期间消息列表被占位符替换、内容高度骤降，浏览器会把 scrollTop
          // 夹回 0 并触发 scroll 事件。若此时写缓存，新频道的恢复位置会被污染成 0，
          // 导致每次打开都停在顶部。位置缓存只记录真实渲染后的滚动。
          const element = event.currentTarget
          scrollPositions.current.set(channel.id, element.scrollTop)
          stickToBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48
          markReadAtBottom(element)
        }}>
        {hasOlder && <button className="load-older" onClick={handleLoadOlder} disabled={loadingOlder}>
          {loadingOlder ? t('Loading…') : t('Load older messages')}
        </button>}
        {rootMessage && <Message message={rootMessage} agents={agents} humans={humanDirectory}
          currentUser={currentUser} root readOnly={readOnly} shareToken={shareToken}
          t={t} language={language} located={locatedId === rootMessage.id} onOpenAgent={onOpenAgent} />}
        {loading && <div className="empty-state">{t('Loading conversation…')}</div>}
        {!loading && !messages.length && !rootMessage && (
          <div className="empty-state"><strong>{t('No messages yet')}</strong><span>{t('Start the conversation below.')}</span></div>
        )}
        {messages.map((message) => (
          <Fragment key={message.id}>
            {Number(message.seq) === unreadMarkerSeq && <div className="unread-divider">{t('New messages below')}</div>}
            <Message message={message} fanout={fanoutByMessage[message.id]} agents={agents}
              humans={humanDirectory} currentUser={currentUser} onOpenThread={onOpenThread}
              onConvertTask={onConvertTask} onOpenTask={onOpenTask}
              onRouteUpdate={updateRoute} readOnly={readOnly} shareToken={shareToken}
              t={t} language={language} located={locatedId === message.id} onOpenAgent={onOpenAgent} />
          </Fragment>
        ))}
      </section>

      {!readOnly && <footer className="composer-area">
        {!isMobile && <div className="quick-mentions">
          <span>{t('Wake agents')}</span>
          {canBroadcast && <button type="button" className="mention-chip mention-all" title={t('Wake every agent in this channel')} onClick={() => insertMention('all')}>@all</button>}
          {agents.map((agent) => <button type="button" key={agent.id} className={`mention-chip mention-agent ${agentMentionTone(agent)}`}
            onClick={() => insertMention(agent)}><Avatar as="span" className="avatar tiny" src={agentAvatarSrc(agent)} name={agentDisplayName(agent)} />{agentDisplayName(agent)}</button>)}
        </div>}
        <form className="composer" onSubmit={(event) => { event.preventDefault(); void submit() }}>
          {selfMuted && (
            <div className="composer-muted-note" role="status">
              {t('You are muted in this channel. You can read messages but cannot send.')}
            </div>
          )}
          {mentionQuery !== null && hasMentionSuggestions && (
            <div className="mention-menu" ref={mentionMenuRef}>
              {mentionOptions.map((option, index) => {
                const isAll = option === 'all'
                const member = isAll ? null : option.member
                const active = index === activeMentionIndex
                return (
                  <button type="button" key={isAll ? 'all' : `${option.kind}:${member.id}`}
                    id={`mention-option-${index}`} className={active ? 'active' : ''}
                    onMouseEnter={() => setMentionIndex(index)}
                    onClick={() => insertMention(isAll ? 'all' : member)}>
                    {isAll ? <span className="avatar small">A</span>
                      : <Avatar as="span" className="avatar small" name={agentDisplayName(member)}
                        src={member.avatarUrl || (option.kind === 'human' ? null : DEFAULT_AGENT_AVATAR_URL)} />}
                    {isAll ? (
                      <span><strong>@all</strong><small>{t('All agents in this channel')}</small></span>
                    ) : (
                      <span><strong>@{agentDisplayName(member)}</strong><small>{option.kind === 'human'
                        ? t('Human member')
                        : `${runtimeLabel(member.runtime)} · ${t(agentPresence(member).label)}`}</small></span>
                    )}
                  </button>
                )
              })}
            </div>
          )}
          {attachmentError && <div className="attachment-error" role="alert">{attachmentError}</div>}
          {pending.length > 0 && (
            <div className="attachment-chips" aria-label={t('Pending attachments')}>
              {pending.map((item) => (
                <div key={item.localId} className={`attachment-chip ${item.status}`}>
                  <span className="attachment-chip-name" title={item.file.name}>{item.file.name}</span>
                  <span className="attachment-chip-meta">
                    {attachmentSize(item.file.size)}
                    {item.status === 'uploading' && ` · ${t('Uploading…')}`}
                    {item.status === 'error' && ` · ${item.error || t('Upload failed')}`}
                  </span>
                  {item.status === 'error' && (
                    <button type="button" onClick={() => retryUpload(item)}
                      aria-label={t('Retry upload')}>{t('Retry')}</button>
                  )}
                  <button type="button" onClick={() => removePending(item.localId)}
                    aria-label={t('Remove attachment')}>×</button>
                </div>
              ))}
            </div>
          )}
          <div className="composer-editor">
            <textarea ref={composerRef} value={draft} rows={isMobile ? 1 : 3}
              aria-label={t('Message {name}', { name: conversationName })}
              aria-autocomplete="list"
              aria-activedescendant={mentionQuery !== null && hasMentionSuggestions ? `mention-option-${activeMentionIndex}` : undefined}
              placeholder={isMobile ? t('Type a message…') : channel.kind === 'dm'
                ? t('Message @{name}…', { name: conversationName }) : t('Message the channel. Use @ to wake agents…')}
              onChange={(event) => updateDraft(event.target.value, event.target.selectionStart)}
              onKeyDown={onComposerKeyDown}
              onCompositionStart={() => { composingRef.current = true }}
              onCompositionEnd={() => { composingRef.current = false }}
              onPaste={handleComposerPaste}
              onClick={(event) => updateDraft(event.target.value, event.target.selectionStart, false)} />
            <div className="composer-bottom">
              {!isMobile && <span>{mentionQuery !== null && hasMentionSuggestions
                ? t('↑↓ to select · Enter to insert · Esc to close')
                : t('Enter to send · Shift + Enter for a new line')}</span>}
              <input ref={fileInputRef} type="file" multiple hidden data-testid="attachment-input"
                onChange={(event) => {
                  addFiles(event.target.files)
                  event.target.value = ''
                }} />
              <button className="attach-button" type="button" onClick={() => fileInputRef.current?.click()}
                disabled={pending.length >= MAX_PENDING_ATTACHMENTS}
                aria-label={t('Attach files')}>
                {isMobile ? (
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                    <path d="M12 5v14M5 12h14" />
                  </svg>
                ) : <>📎 {t('Attach files')}</>}
              </button>
              <button className="send-button" type="submit" aria-label={sending ? t('Sending…') : t('Send message')}
                disabled={selfMuted || (!draft.trim() && !readyAttachments.length) || sending || uploadingCount > 0}>
                {isMobile ? (
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 19V5m-6 6 6-6 6 6" />
                  </svg>
                ) : (sending ? t('Sending…') : t('Send message'))}
              </button>
            </div>
          </div>
        </form>
      </footer>}
    </>
  )
}
