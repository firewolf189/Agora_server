import { useState } from 'react'
import { agentDisplayName } from '../presence.js'
import { useI18n } from '../i18n.jsx'
import Avatar from './Avatar.jsx'
import { agentAvatarSrc, channelAvatarSrc } from '../avatars.js'

const SEGMENT_KEY = 'agora-mobile-conversations-filter'

function listTime(value, language) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString(language, { month: '2-digit', day: '2-digit' })
}

function previewText(channel, t) {
  const last = channel?.lastMessage
  if (!last) return ''
  const body = last.preview || (last.attachmentCount ? t('Attachments') : '')
  return body && last.senderName ? `${last.senderName}: ${body}` : body
}

export default function ConversationList({ groups, directEntries, unreadCounts = {}, onSelect, onOpenDm, activitySummary }) {
  const { t, language } = useI18n()
  const [query, setQuery] = useState('')
  const [segment, setSegment] = useState(() => {
    try {
      const saved = localStorage.getItem(SEGMENT_KEY)
      return saved === 'groups' || saved === 'dm' ? saved : 'all'
    } catch { return 'all' }
  })
  const filters = [['all', t('All')], ['groups', t('Group chats')], ['dm', t('Direct messages')]]
  const needle = query.trim().toLowerCase()
  const entries = [
    ...groups.map((channel) => ({ channel, name: channel.name, kind: 'groups' })),
    ...directEntries.map(({ agent, channel, presence }) => ({ agent, channel, presence, name: agentDisplayName(agent), kind: 'dm' })),
  ].filter(({ kind, name, agent }) => (segment === 'all' || kind === segment)
    && (!needle || [name, agent?.name].some((value) => String(value || '').toLowerCase().includes(needle))))
    .sort((a, b) => (Date.parse(b.channel?.lastMessage?.at) || 0) - (Date.parse(a.channel?.lastMessage?.at) || 0))

  function changeSegment(next) {
    setSegment(next)
    try { localStorage.setItem(SEGMENT_KEY, next) } catch { /* 仍可切换当前视图 */ }
  }

  return (
    <section className="conversation-list" aria-label={t('Conversations')}>
      <header className="conversation-list-header">
        <label className="conversation-search">
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><circle cx="10.5" cy="10.5" r="5.5" /><path d="m15 15 5 5" /></svg>
          <input type="search" value={query} placeholder={t('Search conversations')} aria-label={t('Search conversations')}
            onChange={(event) => setQuery(event.target.value)} />
        </label>
        {activitySummary}
        <div className="conversation-segments" aria-label={t('Conversations')}>
          {filters.map(([key, label]) => <button key={key} type="button" aria-pressed={segment === key}
            className={segment === key ? 'selected' : ''} onClick={() => changeSegment(key)}>{label}</button>)}
        </div>
      </header>
      <div className="conversation-list-scroll">
        {entries.map(({ agent, channel, name, kind, presence }) => {
          const unread = unreadCounts[channel?.id] || 0
          return <button key={channel?.id || `agent:${agent.id}`} type="button" className="conversation-item"
            onClick={() => channel ? onSelect(channel.id) : onOpenDm(agent.id)}>
            <Avatar as="span" className={`conversation-avatar ${kind === 'dm' ? 'dm' : 'group'}`}
              src={agent ? agentAvatarSrc(agent) : channelAvatarSrc(channel)} name={name} fallback={agent ? undefined : '#'} />
            <span className="conversation-body">
              <strong className="conversation-name">{name}</strong>
              <span className="conversation-preview">{previewText(channel, t) || (!channel ? t('Start a direct message') : '')}</span>
            </span>
            <span className="conversation-meta">
              {channel?.lastMessage?.at && <time className="conversation-time">{listTime(channel.lastMessage.at, language)}</time>}
              {presence && <span className={`agent-state dm-agent-state ${presence.tone}`}>{t(presence.label)}</span>}
              {unread > 0 && <span className="channel-unread" aria-label={t('{count} unread', { count: unread })}>{unread > 99 ? '99+' : unread}</span>}
            </span>
          </button>
        })}
        {!entries.length && <p className="empty-nav">{needle ? t('No matching conversations') : t('No conversations yet')}</p>}
      </div>
    </section>
  )
}
