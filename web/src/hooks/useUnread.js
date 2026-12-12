import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api.js'

const EMPTY = { mentions: [], counts: {}, mentionCounts: {}, firstUnreadSeqs: {}, total: 0 }

// 未读与「@我」汇总：轮询而非 SSE，避免每台客户端再开一条长连接；
// 页面不可见时跳过轮询，回到前台（focus/visibilitychange）立即补拉一次。
export function useUnread({ enabled = true, intervalMs = 15_000 } = {}) {
  const [summary, setSummary] = useState(EMPTY)
  // 首次汇总到达前不触发「进入会话跳首条未读」：否则进入瞬间可能拿到
  // 空快照，晚到的首轮数据会把用户从会话中部突然拽走。
  const [loaded, setLoaded] = useState(false)
  const requestSeq = useRef(0)

  const refresh = useCallback(async () => {
    const seq = ++requestSeq.current
    try {
      const data = await api('/api/unread')
      if (seq === requestSeq.current) {
        setSummary(data && typeof data === 'object' ? { ...EMPTY, ...data } : EMPTY)
        setLoaded(true)
      }
    } catch {
      // 轮询失败保留上一次结果，避免铃铛数字闪没。
    }
  }, [])

  useEffect(() => {
    if (!enabled) return undefined
    void refresh()
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void refresh()
    }, intervalMs)
    const onWake = () => {
      if (document.visibilityState === 'visible') void refresh()
    }
    window.addEventListener('focus', onWake)
    document.addEventListener('visibilitychange', onWake)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', onWake)
      document.removeEventListener('visibilitychange', onWake)
    }
  }, [enabled, intervalMs, refresh])

  return { ...summary, loaded, refresh }
}
