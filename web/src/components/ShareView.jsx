import { useEffect, useRef, useState } from 'react'
import { copyText } from '../clipboard.js'
import { useSharedConversation } from '../hooks/useSharedConversation.js'
import { useI18n } from '../i18n.jsx'
import Conversation from './Conversation.jsx'

const noop = () => {}

function channelTitle(channel, parent) {
  if (!channel) return ''
  if (channel.kind === 'dm') return `@${channel.name}`
  if (channel.kind === 'thread') return `${parent ? `#${parent.name}` : ''} · Thread ${channel.shortId || ''}`
  return `#${channel.name}`
}

function workspaceHref(meta) {
  const base = import.meta.env.BASE_URL.replace(/\/$/, '')
  const channel = meta?.channel
  if (!channel) return `${base}/chat`
  if (channel.kind === 'thread' && channel.parentChannelId) {
    const parentKey = meta.parent?.system ? 'all' : channel.parentChannelId
    return `${base}/chat/${encodeURIComponent(parentKey)}?thread=${encodeURIComponent(channel.shortId || '')}`
  }
  const key = channel.system ? 'all' : channel.id
  return `${base}/chat/${encodeURIComponent(key)}`
}

// 只读分享页：数据只经 /api/shares/:token 读取；Conversation 以 readOnly
// 渲染（无输入框、无回复/开 thread 按钮），服务端也没有分享写接口。
export default function ShareView({ token, currentUser }) {
  const { t } = useI18n()
  const { meta, messages, rootMessage, hasOlder, loading, loadingOlder, connection, error, errorCode, loadOlder } = useSharedConversation(token)
  const scrollPositions = useRef(new Map())
  const [notice, setNotice] = useState('')

  useEffect(() => {
    document.title = meta?.channel ? `${channelTitle(meta.channel, meta.parent)} · Agora` : 'Agora'
  }, [meta])

  async function copy() {
    if (await copyText(window.location.href)) setNotice(t('Share link copied.'))
    else setNotice(t('Copy failed. Select the link and copy it manually.'))
  }

  if (loading && !meta) {
    return <div className="share-shell"><div className="share-loading empty-state" role="status">{t('Loading shared conversation…')}</div></div>
  }

  if (!meta) {
    const messagesByCode = {
      share_not_found: t('This share link is invalid or has been stopped.'),
      channel_not_found: t('The shared conversation no longer exists.'),
      network_error: t('Network request failed. Check your connection and retry.'),
    }
    return (
      <div className="share-shell">
        <section className="share-error-card" role="alert">
          <h1>{t('Unable to open this share')}</h1>
          <p>{messagesByCode[errorCode] || t('The shared conversation could not be loaded.')}</p>
          <a className="primary-action" href={import.meta.env.BASE_URL || '/app/'}>{t('Back to workspace')}</a>
        </section>
      </div>
    )
  }

  const channel = meta.channel
  const conversation = {
    messages,
    rootMessage,
    hasOlder,
    loading: false,
    loadingOlder,
    sending: false,
    error,
    errorCode: null,
    fanoutByMessage: {},
    clearError: noop,
    loadOlder,
    locateMessage: async () => false,
    markRead: noop,
    sendMessage: async () => null,
    resetIdempotencyKey: noop,
    updateRoute: noop,
  }
  const sharer = meta.share?.createdBy?.displayName || meta.share?.createdBy?.name

  return (
    <div className="share-shell">
      <header className="chat-header share-header">
        <div className="chat-title">
          <span className="share-badge">{t('Read-only share')}</span>
          <h1>{channelTitle(channel, meta.parent)}</h1>
          <p>
            {sharer ? t('Shared by {name}', { name: sharer }) : null}
            {sharer ? ' · ' : ''}
            {t('Anyone signed in can read this conversation but cannot reply.')}
          </p>
        </div>
        <div className="chat-header-actions">
          {notice && <span className="share-notice" role="status">{notice}</span>}
          <button type="button" className="header-button" onClick={copy}>{t('Copy link')}</button>
          {meta.member && (
            <a className="header-button" href={workspaceHref(meta)}>{t('Open in workspace')}</a>
          )}
          <div className={`live-badge ${connection}`}><span className={`status-dot ${connection}`}></span>
            {connection === 'live' ? t('Live') : t('Reconnecting')}
          </div>
        </div>
      </header>
      <main className="chat-main share-main">
        {error && <div className="error-banner" role="alert">{error}</div>}
        <Conversation channel={channel} agents={[]} humans={[]} currentUser={currentUser}
          conversation={conversation} draft="" onDraftChange={noop}
          onMentionsChange={noop} scrollPositions={scrollPositions}
          readOnly shareToken={token} />
      </main>
    </div>
  )
}
