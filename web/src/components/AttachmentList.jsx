import { useEffect, useId, useState } from 'react'
import { withToken } from '../authToken.js'
import { useI18n } from '../i18n.jsx'
import MarkdownContent from './MarkdownContent.jsx'

const MAX_PREVIEW_BYTES = 2 * 1024 * 1024
const MAX_HTML_PREVIEW_BYTES = 5 * 1024 * 1024
// Keep in sync with src/attachments.js: photos and screenshots routinely
// exceed 2MB, and <img> streams the bytes without buffering them into JS.
const MAX_IMAGE_PREVIEW_BYTES = 20 * 1024 * 1024
const IMAGE_MIME_TYPES = new Set(['image/gif', 'image/jpeg', 'image/png', 'image/webp'])
const TEXT_MIME_TYPES = new Set(['text/markdown', 'text/plain'])

function attachmentUrl(attachment, inline = false) {
  // <img>/<iframe>/<a download> cannot send Authorization headers; the session
  // rides along as ?token= instead.
  return withToken(`/api/attachments/${encodeURIComponent(attachment.id)}${inline ? '?disposition=inline' : ''}`)
}

// Legacy uploads stored .html as octet-stream; recognize them by extension so
// old reports preview without a data migration.
function isHtmlAttachment(attachment) {
  const mime = attachment.mimeType || ''
  return mime === 'text/html'
    || ((!mime || mime === 'application/octet-stream') && /\.html?$/i.test(attachment.filename || ''))
}

function canPreview(attachment) {
  if (isHtmlAttachment(attachment)) return Number(attachment.sizeBytes) <= MAX_HTML_PREVIEW_BYTES
  if (IMAGE_MIME_TYPES.has(attachment.mimeType)) return Number(attachment.sizeBytes) <= MAX_IMAGE_PREVIEW_BYTES
  return TEXT_MIME_TYPES.has(attachment.mimeType)
    && Number(attachment.sizeBytes) <= MAX_PREVIEW_BYTES
}

function fileSize(value) {
  const bytes = Number(value) || 0
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function AttachmentPreview({ attachment, onClose }) {
  const { t } = useI18n()
  const titleId = useId()
  const isImage = IMAGE_MIME_TYPES.has(attachment.mimeType)
  const isHtml = isHtmlAttachment(attachment)
  const [textState, setTextState] = useState({ status: 'loading', content: '', error: '' })

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  useEffect(() => {
    // HTML renders straight from the inline URL inside a sandboxed iframe; the
    // bytes never pass through this page's JS.
    if (isImage || isHtml) return undefined
    const controller = new AbortController()
    fetch(attachmentUrl(attachment, true), { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Request failed (${response.status})`)
        return response.text()
      })
      .then((content) => setTextState({ status: 'ready', content, error: '' }))
      .catch((reason) => {
        if (reason.name !== 'AbortError') {
          setTextState({ status: 'error', content: '', error: reason.message })
        }
      })
    return () => controller.abort()
  }, [attachment, isImage, isHtml])

  return (
    <div className="dialog-backdrop attachment-preview-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose()
    }}>
      <section className="resource-dialog attachment-preview-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <header className="dialog-header">
          <div>
            <p className="eyebrow">{t('Attachment preview')}</p>
            <h2 id={titleId}>{attachment.filename}</h2>
            <p>{fileSize(attachment.sizeBytes)} · {attachment.mimeType}</p>
          </div>
          <button type="button" className="close-panel" onClick={onClose} autoFocus
            aria-label={t('Close attachment preview')}>×</button>
        </header>
        <div className="attachment-preview-content">
          {isImage && <img className="attachment-image-preview" src={attachmentUrl(attachment, true)} alt={attachment.filename} />}
          {/* Untrusted HTML: scripts may run for embedded charts, but without
              allow-same-origin they cannot touch cookies, storage, or this page.
              The server also sends CSP sandbox as a second layer. */}
          {isHtml && (
            <iframe className="attachment-html-preview" src={attachmentUrl(attachment, true)}
              sandbox="allow-scripts" title={attachment.filename} />
          )}
          {!isImage && !isHtml && textState.status === 'loading' && <div className="empty-state" role="status">{t('Loading preview…')}</div>}
          {!isImage && !isHtml && textState.status === 'error' && (
            <div className="empty-state" role="alert">
              <strong>{t('Unable to load attachment preview.')}</strong>
              <span>{textState.error}</span>
            </div>
          )}
          {!isImage && !isHtml && textState.status === 'ready' && attachment.mimeType === 'text/markdown' && (
            <MarkdownContent content={textState.content} allowAll={false} />
          )}
          {!isImage && !isHtml && textState.status === 'ready' && attachment.mimeType === 'text/plain' && (
            <pre className="attachment-text-preview">{textState.content}</pre>
          )}
        </div>
        <footer className="attachment-preview-footer">
          {isHtml && (
            <a className="attachment-open-tab" href={attachmentUrl(attachment, true)} target="_blank" rel="noopener">
              {t('Open in new tab')}
            </a>
          )}
          <a className="primary-action" href={attachmentUrl(attachment)} download={attachment.filename}>
            {t('Download')}
          </a>
        </footer>
      </section>
    </div>
  )
}

// renderMeta/renderActions are optional so message bubbles keep their original
// markup while the channel file panel can add provenance and a jump action.
export default function AttachmentList({ attachments = [], renderMeta = null, renderActions = null, label = null }) {
  const { t } = useI18n()
  const [selected, setSelected] = useState(null)
  if (!attachments.length) return null

  return (
    <>
      <div className="attachment-list" aria-label={label || t('Attachments')}>
        {attachments.map((attachment) => (
          <div className="attachment-card" key={attachment.id}>
            <span className="attachment-icon" aria-hidden="true">↓</span>
            <div className="attachment-file-info">
              <strong title={attachment.filename}>{attachment.filename}</strong>
              <span>{fileSize(attachment.sizeBytes)} · {attachment.mimeType}</span>
              {renderMeta?.(attachment)}
            </div>
            <div className="attachment-actions">
              {canPreview(attachment) && (
                <button type="button" onClick={() => setSelected(attachment)}
                  aria-label={t('Preview {name}', { name: attachment.filename })}>
                  {t('Preview')}
                </button>
              )}
              <a href={attachmentUrl(attachment)} download={attachment.filename}
                aria-label={t('Download {name}', { name: attachment.filename })}>
                {t('Download')}
              </a>
              {renderActions?.(attachment)}
            </div>
          </div>
        ))}
      </div>
      {selected && <AttachmentPreview key={selected.id} attachment={selected} onClose={() => setSelected(null)} />}
    </>
  )
}
