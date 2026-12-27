import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { withToken } from '../authToken.js'
import { acquireInlineBlob } from '../inlineImageCache.js'
import { useI18n } from '../i18n.jsx'
import MarkdownContent from './LazyMarkdownContent.jsx'

const MAX_PREVIEW_BYTES = 2 * 1024 * 1024
const MAX_HTML_PREVIEW_BYTES = 5 * 1024 * 1024
// Keep in sync with src/attachments.js: photos and screenshots routinely
// exceed 2MB, and <img> streams the bytes without buffering them into JS.
const MAX_IMAGE_PREVIEW_BYTES = 20 * 1024 * 1024
const IMAGE_MIME_TYPES = new Set(['image/gif', 'image/jpeg', 'image/png', 'image/webp'])
const TEXT_MIME_TYPES = new Set(['text/markdown', 'text/plain'])
// 聊天内联缩略图只对 ≤5MB 的图片开放；更大的照片保留卡片，点开弹窗才拉原图。
const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024

function isInlineImage(attachment) {
  return IMAGE_MIME_TYPES.has(attachment.mimeType)
    && Number(attachment.sizeBytes) <= MAX_INLINE_IMAGE_BYTES
}

function attachmentUrl(attachment, inline = false, shareToken = null) {
  // <img>/<iframe>/<a download> cannot send Authorization headers; the session
  // rides along as ?token= instead. 只读分享页额外带 ?share= 证明该附件在
  // 分享会话范围内（服务端按分享 token 校验，不要求成员资格）。
  const params = new URLSearchParams()
  if (inline) params.set('disposition', 'inline')
  if (shareToken) params.set('share', shareToken)
  const query = params.toString()
  return withToken(`/api/attachments/${encodeURIComponent(attachment.id)}${query ? `?${query}` : ''}`)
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

function AttachmentPreview({ attachment, onClose, shareToken = null }) {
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
    fetch(attachmentUrl(attachment, true, shareToken), { signal: controller.signal })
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
  }, [attachment, isImage, isHtml, shareToken])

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
          {isImage && <img className="attachment-image-preview" src={attachmentUrl(attachment, true, shareToken)} alt={attachment.filename} />}
          {/* 手机端（尤其 iOS）<a download> 会直接跳走且难存照片：图片用 inline 新标签打开，长按即可存。 */}
          {isImage && <p className="attachment-save-hint">{t('Tip: long-press the image (or open it in a new tab) to save it to Photos.')}</p>}
          {/* Untrusted HTML: scripts may run for embedded charts, but without
              allow-same-origin they cannot touch cookies, storage, or this page.
              The server also sends CSP sandbox as a second layer. */}
          {isHtml && (
            <iframe className="attachment-html-preview" src={attachmentUrl(attachment, true, shareToken)}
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
            <a className="attachment-open-tab" href={attachmentUrl(attachment, true, shareToken)} target="_blank" rel="noopener">
              {t('Open in new tab')}
            </a>
          )}
          <a className="primary-action" href={attachmentUrl(attachment, isImage, shareToken)} download={attachment.filename}
            target="_blank" rel="noopener noreferrer">
            {t('Download')}
          </a>
        </footer>
      </section>
    </div>
  )
}

// 聊天内联缩略图：固定高度框保证加载前后布局不跳变；IntersectionObserver 把
// 下载/解码推迟到视口附近，历史里几百张图也只加载眼前几张。失败回退卡片。
function InlineImage({ attachment, onOpen, onError }) {
  const { t } = useI18n()
  const frameRef = useRef(null)
  const [state, setState] = useState({ status: 'loading', url: '' })
  const attachmentId = attachment.id

  useEffect(() => {
    let cancelled = false
    const load = () => {
      acquireInlineBlob(attachmentId, attachmentUrl({ id: attachmentId }, true))
        .then((url) => { if (!cancelled) setState({ status: 'ready', url }) })
        .catch(() => { if (!cancelled) onError(attachmentId) })
    }
    const element = frameRef.current
    if (!element || typeof IntersectionObserver === 'undefined') {
      load()
      return () => { cancelled = true }
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect()
        load()
      }
    }, { rootMargin: '200px' })
    observer.observe(element)
    return () => { cancelled = true; observer.disconnect() }
    // 依赖只认 id：SSE 合并会给同一消息换新对象，按对象依赖会反复重载闪烁。
  }, [attachmentId, onError])

  return (
    <div className="attachment-inline-image" ref={frameRef}>
      {state.status === 'ready' ? (
        <button type="button" className="attachment-inline-button" onClick={onOpen}
          aria-label={t('Preview {name}', { name: attachment.filename })}>
          <img src={state.url} alt={attachment.filename} decoding="async" />
        </button>
      ) : (
        <span className="attachment-inline-placeholder" role="status">{t('Loading preview…')}</span>
      )}
    </div>
  )
}

// renderMeta/renderActions are optional so message bubbles keep their original
// markup while the channel file panel can add provenance and a jump action.
// inlineImages 只在聊天气泡开启；文件面板保持卡片列表，不预载任何图片字节。
export default function AttachmentList({ attachments = [], renderMeta = null, renderActions = null, label = null, inlineImages = false, shareToken = null }) {
  const { t } = useI18n()
  const [selected, setSelected] = useState(null)
  const [inlineFailed, setInlineFailed] = useState(() => new Set())
  // 稳定回调：InlineImage 的 effect 依赖它，逐渲染新建会触发反复重载。
  const markInlineFailed = useCallback((id) => {
    setInlineFailed((current) => new Set(current).add(id))
  }, [])
  if (!attachments.length) return null

  return (
    <>
      <div className="attachment-list" aria-label={label || t('Attachments')}>
        {attachments.map((attachment) => (
          inlineImages && isInlineImage(attachment) && !inlineFailed.has(attachment.id) ? (
            <InlineImage key={attachment.id} attachment={attachment}
              onOpen={() => setSelected(attachment)} onError={markInlineFailed} />
          ) : (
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
                <a href={attachmentUrl(attachment, false, shareToken)} download={attachment.filename}
                  aria-label={t('Download {name}', { name: attachment.filename })}>
                  {t('Download')}
                </a>
                {renderActions?.(attachment)}
              </div>
            </div>
          )
        ))}
      </div>
      {selected && <AttachmentPreview key={selected.id} attachment={selected} shareToken={shareToken} onClose={() => setSelected(null)} />}
    </>
  )
}
