import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api.js'
import { withToken } from '../authToken.js'
import { watchSSE, createReconnectBackoff } from '../sse.js'

const COLLAPSE_KEY = 'agora-activity-strip-collapsed'
const LEGACY_COLLAPSE_KEY = 'raft-activity-strip-collapsed'
const CLOCK_MS = 10_000

export const EMPTY_BOARD = {
  generatedAt: null,
  thresholds: null,
  agents: [],
  attention: [],
  waitingHuman: { gates: [], heldCount: 0, held: [] },
  counts: { running: 0, attention: 0, agentsWithAttention: 0, critical: 0, waitingHuman: 0 },
}

function readCollapsed() {
  try {
    let value = localStorage.getItem(COLLAPSE_KEY)
    if (value === null) {
      // One-time migration from the pre-rebrand key so the strip keeps its state.
      value = localStorage.getItem(LEGACY_COLLAPSE_KEY)
      if (value !== null) {
        localStorage.setItem(COLLAPSE_KEY, value)
        localStorage.removeItem(LEGACY_COLLAPSE_KEY)
      }
    }
    if (value === null) {
      // 手机首屏寸土寸金：未手动设置过时窄屏默认收起芯片行，只留摘要。
      return typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 700px)').matches
    }
    return value === '1'
  } catch {
    return false
  }
}

function normalize(payload) {
  if (!payload || !Array.isArray(payload.agents)) return EMPTY_BOARD
  return {
    generatedAt: payload.generatedAt || null,
    thresholds: payload.thresholds || null,
    agents: payload.agents,
    attention: payload.attention || [],
    waitingHuman: payload.waitingHuman || EMPTY_BOARD.waitingHuman,
    counts: { ...EMPTY_BOARD.counts, ...(payload.counts || {}) },
  }
}

// One global subscription for the whole workspace. The server only pushes when
// the observed evidence changes, so ages are derived locally from `since` on a
// slow clock instead of asking the server to repaint eleven agents every 5s.
export function useActivityBoard() {
  const [board, setBoard] = useState(EMPTY_BOARD)
  const [available, setAvailable] = useState(false)
  const [connection, setConnection] = useState('connecting')
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [collapsed, setCollapsedState] = useState(readCollapsed)
  // watchdog 判定 SSE 僵尸后递增以重建连接。
  const [sseKey, setSseKey] = useState(0)
  // 重建退避状态：每次重连都会重拉快照，连打会放大服务端读负载。
  const reconnect = useRef(createReconnectBackoff())
  const aliveRef = useRef(true)

  const apply = useCallback((payload) => {
    if (!aliveRef.current) return
    setBoard(normalize(payload))
    setAvailable(true)
    setNowMs(Date.now())
  }, [])

  const refresh = useCallback(async () => {
    try {
      const payload = await api('/api/activity-board')
      apply(payload)
      return payload
    } catch {
      if (aliveRef.current) setAvailable(false)
      return null
    }
  }, [apply])

  useEffect(() => {
    aliveRef.current = true
    let source = null
    let stopWatch = null
    let cancelled = false
    let reconnectTimer = null
    // attention 回拉快照节流：服务端连发多帧时合并为 ≤1 次/2s 的重取；
    // 尾随定时器保证最后一帧不被丢掉。
    let attentionTimer = null
    let lastAttentionFetchAt = 0
    const ATTENTION_FETCH_MIN_GAP_MS = 2_000
    const requestAttentionSnapshot = () => {
      if (attentionTimer) return
      const wait = Math.max(0, ATTENTION_FETCH_MIN_GAP_MS - (Date.now() - lastAttentionFetchAt))
      attentionTimer = setTimeout(() => {
        attentionTimer = null
        lastAttentionFetchAt = Date.now()
        api('/api/activity-board').then((payload) => { if (!cancelled) apply(payload) }).catch(() => {})
      }, wait)
    }

    api('/api/activity-board')
      .then((payload) => { if (!cancelled) apply(payload) })
      .catch(() => { if (!cancelled) setAvailable(false) })

    try {
      if (typeof EventSource === 'function') {
        source = new EventSource(withToken('/api/activity-board/events'))
        stopWatch = watchSSE(source, () => {
          if (cancelled) return
          // 僵尸连接退避重建：重连会重拉快照，服务端吃紧时不能连打。
          reconnectTimer = setTimeout(() => setSseKey((key) => key + 1), reconnect.current.next())
        })
        source.onopen = () => {
          if (cancelled) return
          reconnect.current.reset()
          setConnection('live')
        }
        source.onerror = () => { if (!cancelled) setConnection('reconnecting') }
        source.addEventListener('agent.board', (event) => {
          if (cancelled) return
          try {
            apply(JSON.parse(event.data))
          } catch { /* a malformed frame must not tear down the stream */ }
        })
        // Attention transitions are rare but must stay consistent with the agent
        // rows, so they trigger one authoritative snapshot rather than a patch.
        source.addEventListener('agent.attention', () => {
          if (!cancelled) requestAttentionSnapshot()
        })
      }
    } catch {
      // A browser without SSE still gets the snapshot above; the band simply
      // reports that it is not streaming instead of breaking the workspace.
      source = null
    }

    const clock = setInterval(() => {
      if (!cancelled) setNowMs(Date.now())
    }, CLOCK_MS)

    return () => {
      cancelled = true
      aliveRef.current = false
      clearInterval(clock)
      if (reconnectTimer) clearTimeout(reconnectTimer)
      if (attentionTimer) clearTimeout(attentionTimer)
      stopWatch?.()
      source?.close()
    }
  }, [apply, sseKey])

  const setCollapsed = useCallback((value) => {
    setCollapsedState(value)
    try {
      localStorage.setItem(COLLAPSE_KEY, value ? '1' : '0')
    } catch { /* private mode: the choice simply is not persisted */ }
  }, [])

  const ack = useCallback(async (agentId, signalKey) => {
    const payload = await api('/api/activity-board/ack', {
      method: 'POST',
      body: JSON.stringify({ agentId, signalKey }),
    })
    apply(payload)
    return payload
  }, [apply])

  const mute = useCallback(async (agentId, minutes) => {
    const payload = await api('/api/activity-board/mute', {
      method: 'POST',
      body: JSON.stringify({ agentId, minutes }),
    })
    apply(payload)
    return payload
  }, [apply])

  return {
    board,
    agents: board.agents,
    attention: board.attention,
    waitingHuman: board.waitingHuman,
    counts: board.counts,
    thresholds: board.thresholds,
    available,
    connection: typeof EventSource === 'function' ? connection : 'reconnecting',
    nowMs,
    collapsed,
    setCollapsed,
    refresh,
    ack,
    mute,
  }
}