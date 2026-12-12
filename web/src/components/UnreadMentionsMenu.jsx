import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api.js'
import { useI18n } from '../i18n.jsx'

const HISTORY_PAGE_SIZE = 30
const REVEAL_STEP = 5

function formatWhen(value, language) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString(language, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function channelLabel(item, t) {
  if (item.channelKind === 'dm') return `@${item.channelName || ''}`
  if (item.channelKind === 'thread' && item.parentChannelName) {
    return `#${item.parentChannelName} › ${t('Thread')}`
  }
  return `#${item.channelName || ''}`
}

// 顶栏铃铛：未读页签来自轮询汇总，全部页签按需拉 @我 历史（不受读游标限制）；
// 频道级未读数由侧栏徽标展示。
export default function UnreadMentionsMenu({ mentions = [], total = 0, onOpenMention }) {
  const { language, t } = useI18n()
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState('unread')
  const [history, setHistory] = useState({ mentions: [], hasMore: false, loading: false })
  const [visible, setVisible] = useState(REVEAL_STEP)
  const rootRef = useRef(null)
  const requestSeq = useRef(0)
  const prevTotal = useRef(total)

  useEffect(() => {
    if (!open) return undefined
    const onPointer = (event) => {
      if (!rootRef.current?.contains(event.target)) setOpen(false)
    }
    const onKey = (event) => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onPointer)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onPointer)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  // 只有未读数从有到无（读完最后一条）才自动收起；手动切回「未读」页签不能闪关。
  useEffect(() => {
    const was = prevTotal.current
    prevTotal.current = total
    if (was > 0 && total === 0 && tab === 'unread') setOpen(false)
  }, [total, tab])

  const loadHistory = useCallback(async (offset) => {
    const seq = ++requestSeq.current
    setHistory((current) => ({ ...current, loading: true }))
    try {
      const data = await api(`/api/mentions?limit=${HISTORY_PAGE_SIZE}&offset=${offset}`)
      if (seq !== requestSeq.current) return
      setHistory((current) => ({
        mentions: offset === 0 ? data.mentions : [...current.mentions, ...data.mentions],
        hasMore: Boolean(data.hasMore),
        loading: false,
      }))
    } catch {
      if (seq === requestSeq.current) setHistory((current) => ({ ...current, loading: false }))
    }
  }, [])

  useEffect(() => {
    if (open && tab === 'all') void loadHistory(0)
  }, [open, tab, loadHistory])

  // 历史列表固定折叠长度：打开面板或切到「全部」都从首屏 5 条重新开始。
  const openAllTab = () => {
    setVisible(REVEAL_STEP)
    setTab('all')
  }
  const toggleOpen = () => {
    if (!open) setVisible(REVEAL_STEP)
    setOpen(!open)
  }

  const revealMore = async () => {
    const target = visible + REVEAL_STEP
    if (history.mentions.length < target && history.hasMore) {
      await loadHistory(history.mentions.length)
    }
    setVisible(target)
  }

  const list = tab === 'unread' ? mentions : history.mentions.slice(0, visible)
  const canReveal = tab === 'all' && (visible < history.mentions.length || history.hasMore)
  const empty = tab === 'unread' ? t('No unread mentions') : t('No mentions yet')

  return (
    <div className="unread-menu" ref={rootRef}>
      <button type="button" className={`unread-bell ${total > 0 ? 'has-unread' : ''}`}
        aria-label={total > 0 ? t('{count} unread mentions', { count: total }) : t('No unread mentions')}
        title={t('Mentions')}
        aria-haspopup="true" aria-expanded={open}
        onClick={toggleOpen}>
        <span aria-hidden="true">🔔</span>
        {total > 0 && <span className="unread-badge">{total > 99 ? '99+' : total}</span>}
      </button>
      {open && (
        <div className="unread-panel" role="dialog" aria-label={t('Mentions')}>
          <header className="unread-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={tab === 'unread'}
              className={tab === 'unread' ? 'active' : ''} onClick={() => setTab('unread')}>
              {t('Unread mentions')}
              {total > 0 && <span className="unread-tab-count">{total > 99 ? '99+' : total}</span>}
            </button>
            <button type="button" role="tab" aria-selected={tab === 'all'}
              className={tab === 'all' ? 'active' : ''} onClick={openAllTab}>
              {t('All mentions')}
            </button>
          </header>
          {list.length === 0 ? (
            <p className="unread-empty">{empty}</p>
          ) : (
            <ul>
              {list.map((item) => (
                <li key={`${item.channelId}:${item.messageId}`}>
                  <button type="button" onClick={() => { setOpen(false); onOpenMention?.(item) }}>
                    <div className="unread-item-head">
                      <strong>{t('{name} mentioned you', { name: item.senderName || t('Someone') })}</strong>
                      <span className="unread-when">{formatWhen(item.createdAt, language)}</span>
                    </div>
                    <div className="unread-channel">{channelLabel(item, t)}</div>
                    <p className="unread-snippet">{item.snippet}</p>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {canReveal && (
            <button type="button" className="unread-more" disabled={history.loading}
              onClick={() => void revealMore()}>
              {history.loading ? t('Loading…') : t('Show more')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
