import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api.js'
import { withToken } from '../authToken.js'
import { watchSSE, createReconnectBackoff } from '../sse.js'
import { mergeMessages } from './useConversation.js'

// 只读分享页的会话数据：与 useConversation 同形状的核心字段，但没有发送、
// 已读回执、路由选择等写能力 —— 唯一的数据源是 /api/shares/:token。
export function useSharedConversation(shareToken) {
  const [meta, setMeta] = useState(null)
  const [messages, setMessages] = useState([])
  const [rootMessage, setRootMessage] = useState(null)
  const [hasOlder, setHasOlder] = useState(false)
  const [loading, setLoading] = useState(Boolean(shareToken))
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [errorState, setErrorState] = useState({ message: '', code: null })
  const [connection, setConnection] = useState('connecting')
  const [sseKey, setSseKey] = useState(0)
  const reconnect = useRef(createReconnectBackoff())

  useEffect(() => {
    if (!shareToken) return undefined
    let cancelled = false
    let source
    let stopWatch = null
    let reconnectTimer = null
    api(`/api/shares/${encodeURIComponent(shareToken)}`)
      .then((data) => {
        if (cancelled) return
        setMeta(data)
        setMessages(data.messages || [])
        setRootMessage(data.rootMessage || null)
        setHasOlder(Boolean(data.has_older))
        setLoading(false)
        setErrorState({ message: '', code: null })
        const since = data.messages?.at(-1)?.seq || 0
        source = new EventSource(withToken(
          `/api/shares/${encodeURIComponent(shareToken)}/events?since=${since}`,
        ))
        stopWatch = watchSSE(source, () => {
          if (cancelled) return
          // 僵尸连接重建会重拉整页，沿用主会话的退避节奏。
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
        })
      })
      .catch((reason) => {
        if (cancelled) return
        setLoading(false)
        setConnection('idle')
        setErrorState({ message: reason.message || '', code: reason.code || 'share_error' })
      })
    return () => {
      cancelled = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      stopWatch?.()
      source?.close()
    }
  }, [shareToken, sseKey])

  const loadOlder = useCallback(async () => {
    const first = messages[0]
    if (!shareToken || !first || loadingOlder) return
    setLoadingOlder(true)
    try {
      const page = await api(
        `/api/shares/${encodeURIComponent(shareToken)}/messages?before=${first.seq}&limit=50`,
      )
      setMessages((current) => mergeMessages(current, page.messages))
      setHasOlder(Boolean(page.has_older))
    } catch (reason) {
      setErrorState({ message: reason.message || '', code: reason.code || null })
      throw reason
    } finally {
      setLoadingOlder(false)
    }
  }, [shareToken, messages, loadingOlder])

  return {
    meta,
    messages,
    rootMessage,
    hasOlder,
    loading,
    loadingOlder,
    connection,
    error: errorState.message,
    errorCode: errorState.code,
    loadOlder,
  }
}
