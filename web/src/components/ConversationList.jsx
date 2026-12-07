import { useState } from 'react'
import { agentDisplayName, agentPresence } from '../presence.js'
import { useI18n } from '../i18n.jsx'

const SEGMENT_KEY = 'agora-mobile-list-segment'

function listTime(value, language) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const sameDay = date.toDateString() === new Date().toDateString()
  return sameDay
    ? date.toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString(language, { month: '2-digit', day: '2-digit' })
}

function previewText(channel, t) {
  const last = channel?.lastMessage
  if (!last) return ''
  const body = last.preview || (last.attachmentCount ? t('Attachments') : '')
  if (!body) return ''
  return last.senderName ? `${last.senderName}: ${body}` : body
}

// 手机端聊天首页：微信式会话列表。群聊/私信分段在外层切换，
// 点击条目才进入聊天页；PC 端不渲染此组件。
export default function ConversationList({
  groups,
  directEntries,
  onSelect,
  onOpenDm,
  onCreateChannel,
  onCreateAgent,
}) {
  const { t, language } = useI18n()
  const [segment, setSegment] = useState(() => (localStorage.getItem(SEGMENT_KEY) === 'dm' ? 'dm' : 'groups'))

  function switchSegment(next) {
    setSegment(next)
    localStorage.setItem(SEGMENT_KEY, next)
  }

  const entries = segment === 'groups' ? groups : directEntries
  return (
    <section className="conversation-list" aria-label={t('Conversations')}>
      <header className="conversation-list-header">
        <div className="conversation-segments" role="tablist" aria-label={t('Conversations')}>
          <button type="button" role="tab" aria-selected={segment === 'groups'}
            className={segment === 'groups' ? 'selected' : ''} onClick={() => switchSegment('groups')}>
            {t('Group chats')}
          </button>
          <button type="button" role="tab" aria-selected={segment === 'dm'}
            className={segment === 'dm' ? 'selected' : ''} onClick={() => switchSegment('dm')}>
            {t('Direct messages')}
          </button>
        </div>
        <button type="button" className="conversation-add"
          onClick={segment === 'groups' ? onCreateChannel : onCreateAgent}
          aria-label={segment === 'groups' ? t('Add channel') : t('Add agent')}>＋</button>
      </header>
      <div className="conversation-list-scroll">
        {segment === 'groups' && groups.map((channel) => (
          <button key={channel.id} type="button" className="conversation-item" onClick={() => onSelect(channel.id)}>
            <span className="conversation-avatar group">#</span>
            <span className="conversation-body">
              <span className="conversation-name">{channel.name}</span>
              <span className="conversation-preview">{previewText(channel, t)}</span>
            </span>
            <span className="conversation-meta">
              <span className="conversation-time">{listTime(channel.lastMessage?.at, language)}</span>
              <span className="channel-count" title={t('Members {count}', { count: channel.memberCount ?? 0 })}>
                {channel.memberCount ?? channel.messageCount}
              </span>
            </span>
          </button>
        ))}
        {segment === 'dm' && directEntries.map(({ agent, channel }) => {
          const presence = agentPresence(agent)
          const name = agentDisplayName(agent)
          return (
            <button key={agent.id} type="button" className="conversation-item"
              onClick={() => (channel ? onSelect(channel.id) : onOpenDm(agent.id))}>
              <span className="conversation-avatar dm">{name.slice(0, 1).toUpperCase()}</span>
              <span className="conversation-body">
                <span className="conversation-name">
                  <span className={`status-dot ${presence.tone}`}></span>@{name}
                </span>
                <span className="conversation-preview">{previewText(channel, t)}</span>
              </span>
              <span className="conversation-meta">
                <span className="conversation-time">{listTime(channel?.lastMessage?.at, language)}</span>
                <span className="channel-count">{channel?.messageCount || 0}</span>
              </span>
            </button>
          )
        })}
        {!entries.length && (
          <p className="empty-nav">{segment === 'groups' ? t('No channels yet') : t('Add an agent to start a direct message.')}</p>
        )}
      </div>
    </section>
  )
}