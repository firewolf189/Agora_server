import { useEffect, useRef, useState } from 'react'
import { api } from '../api.js'
import { useI18n } from '../i18n.jsx'
import AttachmentList from './AttachmentList.jsx'

const PAGE_SIZE = 50
const TYPE_FILTERS = [
  { value: 'all', label: 'All files' },
  { value: 'document', label: 'Documents' },
  { value: 'image', label: 'Images' },
  { value: 'other', label: 'Other files' },
]

function fileTime(value, language) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString(language, {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  })
}

function buildQuery(channelId, { search, type, uploaderId, cursor }) {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE) })
  if (search) params.set('q', search)
  if (type && type !== 'all') params.set('type', type)
  if (uploaderId) params.set('uploaderId', uploaderId)
  if (cursor) {
    params.set('before', cursor.createdAt)
    params.set('beforeId', cursor.id)
  }
  return `/api/channels/${encodeURIComponent(channelId)}/files?${params}`
}

const emptyPage = { files: [], total: 0, hasMore: false, uploaders: [] }

// The panel is keyed by channel id upstream, so filter state resets on switch.
export default function ChannelFilesPanel({ channel, revision = 0, onLocate }) {
  const { t, language } = useI18n()
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')
  const [type, setType] = useState('all')
  const [uploaderId, setUploaderId] = useState('')
  const [page, setPage] = useState({ key: null, error: '', ...emptyPage })
  const [loadingMore, setLoadingMore] = useState(false)
  const requestId = useRef(0)
  const channelId = channel?.id || null
  // Loading is derived from the request key so no setState is needed when a
  // fetch starts; the previous results stay visible until the new ones arrive.
  const requestKey = `${channelId}|${search}|${type}|${uploaderId}|${revision}`
  const busy = Boolean(channelId) && page.key !== requestKey

  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 300)
    return () => clearTimeout(timer)
  }, [query])

  useEffect(() => {
    if (!channelId) return undefined
    const id = ++requestId.current
    let cancelled = false
    api(buildQuery(channelId, { search, type, uploaderId }))
      .then((data) => {
        if (cancelled || id !== requestId.current) return
        setPage({
          key: requestKey,
          error: '',
          files: data.files || [],
          total: Number(data.total) || 0,
          hasMore: Boolean(data.hasMore),
          uploaders: data.uploaders || [],
        })
      })
      .catch((reason) => {
        if (cancelled || id !== requestId.current) return
        setPage({ key: requestKey, error: reason.message, ...emptyPage })
      })
    return () => { cancelled = true }
  }, [channelId, search, type, uploaderId, revision, requestKey])

  async function loadMore() {
    const cursor = page.files.at(-1)
    if (!channelId || loadingMore || !page.hasMore || !cursor) return
    const id = requestId.current
    setLoadingMore(true)
    try {
      const data = await api(buildQuery(channelId, { search, type, uploaderId, cursor }))
      if (id !== requestId.current) return
      setPage((current) => {
        const known = new Set(current.files.map((file) => file.id))
        const appended = (data.files || []).filter((file) => !known.has(file.id))
        return {
          ...current,
          files: [...current.files, ...appended],
          total: Number(data.total) || current.total,
          hasMore: Boolean(data.hasMore),
          uploaders: data.uploaders || current.uploaders,
        }
      })
    } catch (reason) {
      if (id === requestId.current) setPage((current) => ({ ...current, error: reason.message }))
    } finally {
      if (id === requestId.current) setLoadingMore(false)
    }
  }

  function sourceLabel(file) {
    if (file.channelKind === 'thread') return `${t('Thread')} ${file.channelShortId || ''}`.trim()
    if (file.channelId !== channelId) return `#${file.channelName}`
    return t('This conversation')
  }

  const filtered = Boolean(search) || type !== 'all' || Boolean(uploaderId)

  return (
    <div className="channel-files">
      <div className="files-toolbar">
        <label className="files-search" htmlFor="channel-files-search">
          <span className="visually-hidden">{t('Search files by name')}</span>
          <input id="channel-files-search" type="search" value={query} autoComplete="off"
            placeholder={t('Search files by name')} onChange={(event) => setQuery(event.target.value)} />
        </label>
        <div className="files-chips" role="group" aria-label={t('Filter by file type')}>
          {TYPE_FILTERS.map((filter) => (
            <button key={filter.value} type="button" className={`files-chip ${type === filter.value ? 'active' : ''}`}
              aria-pressed={type === filter.value} onClick={() => setType(filter.value)}>
              {t(filter.label)}
            </button>
          ))}
        </div>
        <label className="files-uploader" htmlFor="channel-files-uploader">
          <span>{t('Uploaded by')}</span>
          <select id="channel-files-uploader" value={uploaderId} onChange={(event) => setUploaderId(event.target.value)}>
            <option value="">{t('Everyone')}</option>
            {page.uploaders.map((uploader) => (
              <option key={uploader.id} value={uploader.id}>{uploader.name} · {uploader.count}</option>
            ))}
          </select>
        </label>
      </div>

      <p className="files-summary" role="status">
        {busy ? t('Loading files…') : t('{count} files', { count: page.total })}
        {!busy && filtered && page.total > 0 && <span> · {t('filtered')}</span>}
      </p>

      {page.error && <div className="form-error" role="alert">{page.error}</div>}

      {!busy && !page.files.length && !page.error && (
        <div className="empty-state">
          <strong>{filtered ? t('No files match these filters.') : t('No files shared yet')}</strong>
          <span>{filtered
            ? t('Clear the search or filters to see every file in this conversation.')
            : t('Files shared here and inside its task threads will appear automatically.')}</span>
        </div>
      )}

      <AttachmentList attachments={page.files} label={t('Channel files')}
        renderMeta={(file) => (
          <span className="attachment-file-source">
            {file.uploaderName || t('Unknown')} · {fileTime(file.createdAt, language)} · {sourceLabel(file)}
          </span>
        )}
        renderActions={(file) => (
          <button type="button" className="attachment-locate" onClick={() => onLocate?.(file)}
            aria-label={t('Show original message of {name}', { name: file.filename })}>
            {t('Original message')}
          </button>
        )} />

      {page.hasMore && (
        <button type="button" className="load-older files-load-more" onClick={loadMore} disabled={loadingMore}>
          {loadingMore ? t('Loading…') : t('Load more files')}
        </button>
      )}
    </div>
  )
}