import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api.js'
import { withToken } from '../authToken.js'
import { watchSSE, createReconnectBackoff } from '../sse.js'
import { useI18n } from '../i18n.jsx'

// crypto.randomUUID 仅在安全上下文（HTTPS / localhost）可用；
// 内网明文 http://IP 部署时回落 getRandomValues 生成 UUID v4，
// 否则点击发送会在 try 之外抛 TypeError，表现为按钮无反应。
function newIdempotencyKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  const bytes = new Uint8Array(16)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function mergeMessages(current, incoming) {
  const byId = new Map(current.map((message) => [message.id, message]))
  for (const message of incoming) {
    const previous = byId.get(message.id)
    const merged = { ...previous, ...message }
    if (previous?.route && !message.route) merged.route = previous.route
    if (previous?.fanout?.length && !message.fanout?.length) merged.fanout = previous.fanout
    byId.set(message.id, merged)
  }
  return [...byId.values()].sort((left, right) => left.seq - right.seq)
}

// 久挂同一频道时 SSE 持续 append，消息数组与 DOM 只增不减。超过窗口上限就裁掉
// 最旧的，历史靠 loadOlder 拉回；仅在用户跟随底部时裁，上滑读历史时不裁防跳变。
export const MAX_WINDOW_MESSAGES = 500
// 手机端单条消息含头像+markdown，DOM 成本更高，窗口收紧到 200 防长会话滚动掉帧。
export const MOBILE_WINDOW_MESSAGES = 200

export function useConversation(channelId, { onMessage, onAgentEvent, onFilesChanged, onTaskChanged, onMembership, onMembersChanged, stickToBottom = null, onRead, maxWindow = MAX_WINDOW_MESSAGES } = {}) {
  const { t } = useI18n()
  const [loadedChannelId, setLoadedChannelId] = useState(null)
  const [messages, setMessages] = useState([])
  const [rootMessage, setRootMessage] = useState(null)
  const [hasOlder, setHasOlder] = useState(false)
  const [loadingRequest, setLoadingRequest] = useState(Boolean(channelId))
  const [loadingOlderId, setLoadingOlderId] = useState(null)
  const [sendingId, setSendingId] = useState(null)
  const [connection, setConnection] = useState('connecting')
  // watchdog 判定 SSE 僵尸后递增以重建连接。
  const [sseKey, setSseKey] = useState(0)
  // 重建退避状态：每次重建都会重拉消息窗口，连打会放大服务端读负载。
  const reconnect = useRef(createReconnectBackoff())
  const [errorState, setErrorState] = useState({ channelId: null, message: '', code: null })
  const [fanoutByMessage, setFanoutByMessage] = useState({})
  const idempotencyKeys = useRef(new Map())
  const readReceipts = useRef(new Map())
  const channelRef = useRef(channelId)
  const callbacks = useRef({ onMessage, onAgentEvent, onFilesChanged, onTaskChanged, onMembership, onMembersChanged, onRead })

  useEffect(() => {
    channelRef.current = channelId
    callbacks.current = { onMessage, onAgentEvent, onFilesChanged, onTaskChanged, onMembership, onMembersChanged, onRead }
  })

  useEffect(() => {
    const receipts = readReceipts.current
    return () => {
      for (const entry of receipts.values()) clearTimeout(entry.timer)
      receipts.clear()
    }
  }, [])

  useEffect(() => {
    if (!channelId) return undefined
    let cancelled = false
    let source
    let stopWatch = null
    let reconnectTimer = null
    api(`/api/channels/${encodeURIComponent(channelId)}/messages?limit=50`)
      .then((page) => {
        if (cancelled) return
        setMessages(page.messages)
        setRootMessage(page.rootMessage || null)
        setHasOlder(page.has_older)
        setFanoutByMessage({})
        setErrorState({ channelId: null, message: '' })
        setLoadedChannelId(channelId)
        setLoadingRequest(false)
        const since = page.messages.at(-1)?.seq || 0
        source = new EventSource(withToken(`/api/events?channel=${encodeURIComponent(channelId)}&since=${since}`))
        stopWatch = watchSSE(source, () => {
          if (cancelled) return
          // 僵尸连接退避重建：重连会重拉 50 条消息，服务端吃紧时不能连打。
          reconnectTimer = setTimeout(() => setSseKey((key) => key + 1), reconnect.current.next())
        })
        source.onopen = () => {
          if (cancelled) return
          reconnect.current.reset()
          setConnection('live')
        }
        source.onerror = () => !cancelled && setConnection('reconnecting')
        source.addEventListener('message.created', (event) => {
          if (cancelled) return
          const { message } = JSON.parse(event.data)
          setMessages((current) => mergeMessages(current, [message]))
          callbacks.current.onMessage?.(message)
        })
        for (const type of ['agent.status', 'agent.activity', 'machine.status']) {
          source.addEventListener(type, (event) => {
            if (!cancelled) callbacks.current.onAgentEvent?.(type, JSON.parse(event.data))
          })
        }
        // Thread uploads never appear in this channel's message stream, so the
        // file panel relies on this separate invalidation signal.
        source.addEventListener('files.changed', (event) => {
          if (!cancelled) callbacks.current.onFilesChanged?.(JSON.parse(event.data))
        })
        // Task mutations carry no payload the client can merge safely, so the
        // board treats this as an invalidation signal and refetches.
        source.addEventListener('task.changed', (event) => {
          if (!cancelled) callbacks.current.onTaskChanged?.(JSON.parse(event.data))
        })
        // Thread replies never appear here either: the server pushes the
        // authoritative reply count so the root message badge stays live.
        source.addEventListener('thread.replies.changed', (event) => {
          if (cancelled) return
          const payload = JSON.parse(event.data)
          setMessages((current) => current.map((message) => (
            message.id === payload.rootMessageId || message.rootMessageId === payload.rootMessageId
              ? { ...message, replyCount: payload.replyCount, threadId: message.threadId || payload.threadId }
              : message
          )))
        })
        // 自己被移出频道/主动退群：立即清空当前频道视图。
        source.addEventListener('channel.membership', (event) => {
          if (!cancelled) callbacks.current.onMembership?.(JSON.parse(event.data))
        })
        // 成员增减：所有订阅者刷新频道列表，成员数（人 + Agent）保持实时。
        source.addEventListener('channel.members.changed', (event) => {
          if (!cancelled) callbacks.current.onMembersChanged?.(JSON.parse(event.data))
        })
      })
      .catch((reason) => {
        if (cancelled) return
        setLoadedChannelId(channelId)
        setLoadingRequest(false)
        setConnection('reconnecting')
        setErrorState({ channelId, message: reason.message })
      })

    return () => {
      cancelled = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      stopWatch?.()
      source?.close()
    }
  }, [channelId, sseKey])

  const current = loadedChannelId === channelId
  const visibleMessages = current ? messages : []
  const visibleError = errorState.channelId === channelId ? errorState.message : ''

  // 窗口截断：只在跟随底部时裁最旧消息（此时视口在底部，裁剪无跳变），
  // 并置 hasOlder 让「加载更早消息」按钮出现，裁掉的历史可随时拉回。
  useEffect(() => {
    if (messages.length <= maxWindow) return
    if (stickToBottom?.current === false) return
    setMessages((currentMessages) => (currentMessages.length > maxWindow
      ? currentMessages.slice(-maxWindow)
      : currentMessages))
    setHasOlder(true)
  }, [messages.length, stickToBottom, maxWindow])

  const upsertMessages = useCallback((incoming) => {
    setMessages((currentMessages) => mergeMessages(currentMessages, incoming))
  }, [])

  const updateRoute = useCallback((message, fanout = []) => {
    setMessages((currentMessages) => mergeMessages(currentMessages, [message]))
    setFanoutByMessage((currentFanout) => ({ ...currentFanout, [message.id]: fanout }))
  }, [])

  const loadOlder = useCallback(async () => {
    const first = current ? messages[0] : null
    if (!first || !channelId || loadingOlderId) return
    const targetId = channelId
    setLoadingOlderId(targetId)
    try {
      const page = await api(`/api/channels/${encodeURIComponent(targetId)}/messages?before=${first.seq}&limit=50`)
      if (channelRef.current === targetId) {
        setMessages((currentMessages) => mergeMessages(currentMessages, page.messages))
        setHasOlder(page.has_older)
      }
    } catch (reason) {
      if (channelRef.current === targetId) setErrorState({ channelId: targetId, message: reason.message })
      throw reason
    } finally {
      setLoadingOlderId((currentId) => currentId === targetId ? null : currentId)
    }
  }, [channelId, current, loadingOlderId, messages])

  const resetIdempotencyKey = useCallback(() => {
    if (channelId) idempotencyKeys.current.delete(channelId)
  }, [channelId])

  // Loads a window centred on an older message so a file can be traced back to
  // the conversation turn that shared it.
  const locateMessage = useCallback(async (messageId, seq) => {
    if (!channelId || !messageId) return false
    const targetId = channelId
    const page = await api(
      `/api/channels/${encodeURIComponent(targetId)}/messages?around=${encodeURIComponent(seq)}&limit=50`,
    )
    if (channelRef.current !== targetId) return false
    setMessages((currentMessages) => mergeMessages(currentMessages, page.messages))
    setHasOlder(page.has_older)
    return page.messages.some((message) => message.id === messageId)
  }, [channelId])

  // Loads a window around a seq when no message id is known yet (首条未读定位)，
  // 返回窗口内第一条 seq >= 目标的消息 id 供高亮/滚动。
  const locateSeq = useCallback(async (seq) => {
    const targetId = channelId
    const target = Math.floor(Number(seq) || 0)
    if (!targetId || target <= 0) return null
    const page = await api(
      `/api/channels/${encodeURIComponent(targetId)}/messages?around=${encodeURIComponent(target)}&limit=50`,
    )
    if (channelRef.current !== targetId) return null
    setMessages((currentMessages) => mergeMessages(currentMessages, page.messages))
    setHasOlder(page.has_older)
    return page.messages.find((message) => Number(message.seq) >= target)?.id || null
  }, [channelId])

  // 已读到某条消息：游标单调递增，请求合并到每频道 1.5s 一次。
  const markRead = useCallback((seq) => {
    const targetId = channelRef.current
    const value = Math.floor(Number(seq) || 0)
    if (!targetId || value <= 0) return
    let entry = readReceipts.current.get(targetId)
    if (!entry) {
      entry = { sentSeq: 0, pendingSeq: 0, sentAt: 0, timer: null }
      readReceipts.current.set(targetId, entry)
    }
    if (value <= entry.pendingSeq) return
    entry.pendingSeq = value
    const flush = () => {
      entry.timer = null
      const channel = targetId
      const seqToSend = entry.pendingSeq
      entry.sentAt = Date.now()
      api(`/api/channels/${encodeURIComponent(channel)}/read`, {
        method: 'POST',
        body: JSON.stringify({ seq: seqToSend }),
      }).then(() => {
        if (channelRef.current === channel) callbacks.current.onRead?.()
      }).catch(() => {})
    }
    const wait = 1_500 - (Date.now() - entry.sentAt)
    if (wait <= 0) flush()
    else if (!entry.timer) entry.timer = setTimeout(flush, wait)
  }, [])

  const sendMessage = useCallback(async (content, mentionIds = [], attachmentIds = []) => {
    if (!channelId || (!content.trim() && !attachmentIds.length) || sendingId === channelId) return null
    const targetId = channelId
    const key = idempotencyKeys.current.get(targetId) || newIdempotencyKey()
    idempotencyKeys.current.set(targetId, key)
    setSendingId(targetId)
    setErrorState({ channelId: null, message: '' })
    try {
      const result = await api(`/api/channels/${encodeURIComponent(targetId)}/messages`, {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        body: JSON.stringify({ content, mentionIds, attachmentIds }),
      })
      idempotencyKeys.current.delete(targetId)
      if (channelRef.current === targetId) {
        const fanout = result.fanout || []
        setFanoutByMessage((currentFanout) => ({
          ...currentFanout,
          [result.message.id]: fanout,
          ...result.summary ? { [result.summary.id]: fanout } : {},
        }))
        const localMessages = [result.message, result.summary].filter((message) =>
          message && message.channelId === targetId)
        if (localMessages.length) setMessages((currentMessages) => mergeMessages(currentMessages, localMessages))
      }
      return result
    } catch (reason) {
      // 禁言是持久状态而非瞬时故障：重试不会成功，不追加「安全重试」后缀；
      // 展示层按 code 渲染友好文案（含群主名）。
      const muted = reason?.code === 'member_muted'
      setErrorState({
        channelId: targetId,
        code: reason?.code || null,
        message: muted
          ? reason.message
          : `${reason.message}. ${t('Your draft and idempotency key were retained; send again to retry safely.')}`,
      })
      throw reason
    } finally {
      setSendingId((currentId) => currentId === targetId ? null : currentId)
    }
  }, [channelId, sendingId, t])

  return {
    messages: visibleMessages,
    rootMessage: current ? rootMessage : null,
    hasOlder: current ? hasOlder : false,
    loading: Boolean(channelId) && (!current || loadingRequest),
    loadingOlder: loadingOlderId === channelId,
    sending: sendingId === channelId,
    connection: !channelId ? 'idle' : current ? connection : 'connecting',
    error: visibleError,
    errorCode: errorState.channelId === channelId ? errorState.code : null,
    fanoutByMessage: current ? fanoutByMessage : {},
    clearError: () => setErrorState({ channelId: null, message: '', code: null }),
    loadOlder,
    locateMessage,
    locateSeq,
    markRead,
    sendMessage,
    resetIdempotencyKey,
    upsertMessages,
    updateRoute,
  }
}
