import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api.js'
import { useI18n } from '../i18n.jsx'

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
const MAX_IMAGE_BYTES = 10 * 1024 * 1024

// Admin-only docs operations: maintain the Markdown sources behind the public
// /docs/ site. Every published mutation rebuilds the static site server-side.
export default function AdminDocsView() {
  const { t } = useI18n()
  const [docs, setDocs] = useState([])
  const [kinds, setKinds] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busyId, setBusyId] = useState('')
  const [rebuilding, setRebuilding] = useState(false)
  const [editor, setEditor] = useState(null)
  const [draft, setDraft] = useState({ name: '', kind: '', desc: '', content: '' })
  const [saving, setSaving] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState(null)
  const [deleting, setDeleting] = useState(false)
  const [uploadingImage, setUploadingImage] = useState(false)
  const contentRef = useRef(null)
  const imageInputRef = useRef(null)

  const load = useCallback(async () => {
    try {
      const data = await api('/api/admin/docs')
      setDocs(data.docs || [])
      setKinds(data.kinds || [])
      setError('')
    } catch (reason) {
      setError(reason.message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  function openCreate() {
    setDraft({ name: '', kind: kinds[0] || '', desc: '', content: '' })
    setEditor({ mode: 'create' })
    setError('')
    setNotice('')
  }

  async function openEdit(doc) {
    setBusyId(doc.id)
    setError('')
    setNotice('')
    try {
      const data = await api(`/api/admin/docs/${encodeURIComponent(doc.id)}`)
      const full = data.doc
      setDraft({ name: full.name, kind: full.kind, desc: full.desc || '', content: full.content || '' })
      setEditor({ mode: 'edit', id: doc.id })
    } catch (reason) {
      setError(reason.message)
    } finally {
      setBusyId('')
    }
  }

  async function saveDoc(event) {
    event.preventDefault()
    if (!editor) return
    setSaving(true)
    setError('')
    try {
      const payload = {
        name: draft.name.trim(),
        kind: draft.kind.trim(),
        desc: draft.desc.trim(),
        content: draft.content,
      }
      if (editor.mode === 'create') {
        await api('/api/admin/docs', { method: 'POST', body: JSON.stringify(payload) })
        setNotice(t('Document created as a draft. Publish it to show on the docs site.'))
      } else {
        await api(`/api/admin/docs/${encodeURIComponent(editor.id)}`, { method: 'PATCH', body: JSON.stringify(payload) })
        setNotice(t('Document saved.'))
      }
      setEditor(null)
      await load()
    } catch (reason) {
      setError(reason.message)
    } finally {
      setSaving(false)
    }
  }

  async function patchDoc(doc, patch, message) {
    setBusyId(doc.id)
    setError('')
    setNotice('')
    try {
      await api(`/api/admin/docs/${encodeURIComponent(doc.id)}`, { method: 'PATCH', body: JSON.stringify(patch) })
      setNotice(t(message))
      await load()
    } catch (reason) {
      setError(reason.message)
    } finally {
      setBusyId('')
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return
    setDeleting(true)
    setError('')
    try {
      await api(`/api/admin/docs/${encodeURIComponent(deleteTarget.id)}`, { method: 'DELETE' })
      setNotice(t('Document deleted.'))
      setDeleteTarget(null)
      await load()
    } catch (reason) {
      setError(reason.message)
    } finally {
      setDeleting(false)
    }
  }

  async function rebuild() {
    setRebuilding(true)
    setError('')
    setNotice('')
    try {
      const data = await api('/api/admin/docs/rebuild', { method: 'POST' })
      setNotice(t('Docs site rebuilt: {count} published documents.', { count: data.count }))
    } catch (reason) {
      setError(reason.message)
    } finally {
      setRebuilding(false)
    }
  }

  // 插图上传后把 Markdown 引用插到光标处；粘贴截图走同一条链路。
  function insertAtCursor(snippet) {
    const textarea = contentRef.current
    const start = textarea?.selectionStart ?? draft.content.length
    const end = textarea?.selectionEnd ?? start
    // 上传期间用户可能继续输入：以最新 content 计算拼接，光标位置沿用上传前选区。
    setDraft((current) => ({
      ...current,
      content: current.content.slice(0, start) + snippet + current.content.slice(end),
    }))
    requestAnimationFrame(() => {
      if (!textarea) return
      textarea.focus()
      const caret = start + snippet.length
      textarea.setSelectionRange(caret, caret)
    })
  }

  async function uploadImage(file) {
    if (!file || uploadingImage) return
    if (!IMAGE_TYPES.includes(file.type)) {
      setError(t('Only PNG, JPEG, GIF, or WebP images are allowed.'))
      return
    }
    if (file.size > MAX_IMAGE_BYTES) {
      setError(t('Images must be 10 MB or smaller.'))
      return
    }
    setUploadingImage(true)
    setError('')
    try {
      const form = new FormData()
      form.append('file', file, file.name || 'image')
      const data = await api('/api/admin/docs/assets', { method: 'POST', body: form })
      const alt = (file.name || 'image').replace(/\.[^.]+$/, '').replace(/[[\]]/g, '')
      insertAtCursor(`![${alt}](${data.url})`)
    } catch (reason) {
      setError(reason.message)
    } finally {
      setUploadingImage(false)
      if (imageInputRef.current) imageInputRef.current.value = ''
    }
  }

  function handleContentPaste(event) {
    const file = Array.from(event.clipboardData?.files || []).find((f) => IMAGE_TYPES.includes(f.type))
    if (!file) return
    event.preventDefault()
    void uploadImage(file)
  }

  return (
    <div className="admin-docs-view">
      <header className="admin-users-header">
        <div><p>{t('Maintain the product docs shown on the public docs site. Drafts stay private until published.')}</p></div>
        <div className="admin-docs-toolbar">
          <a className="secondary-action" href="/docs/" target="_blank" rel="noreferrer">{t('View docs site')}</a>
          <button type="button" className="secondary-action" disabled={rebuilding} onClick={rebuild}>
            {rebuilding ? t('Rebuilding…') : t('Rebuild docs site')}
          </button>
          <button type="button" className="secondary-action" onClick={() => { setNotice(''); void load() }}>{t('Refresh')}</button>
          <button type="button" className="primary-action" onClick={openCreate}>{t('Create document')}</button>
        </div>
      </header>
      {notice && <p className="form-notice" role="status">{notice}</p>}
      {error && !editor && !deleteTarget && <div className="form-error" role="alert">{error}</div>}

      {loading ? (
        <div className="empty-state" role="status">{t('Loading documents…')}</div>
      ) : docs.length === 0 ? (
        <div className="empty-state">{t('No documents yet. Create one to get started.')}</div>
      ) : (
        <table className="admin-users-table admin-docs-table">
          <thead>
            <tr>
              <th>{t('Document')}</th>
              <th>{t('Category')}</th>
              <th>{t('Status')}</th>
              <th>{t('Updated')}</th>
              <th>{t('Actions')}</th>
            </tr>
          </thead>
          <tbody>
            {docs.map((doc) => (
              <tr key={doc.id} className={doc.published ? '' : 'disabled'}>
                <td><strong>{doc.name}</strong>{doc.desc && <small className="admin-docs-desc">{doc.desc}</small>}</td>
                <td>{doc.kind}</td>
                <td>{doc.published ? t('Published') : t('Draft')}</td>
                <td>{doc.updatedAt ? new Date(doc.updatedAt).toLocaleString() : '—'}</td>
                <td className="admin-user-actions">
                  <button type="button" className="secondary-action" disabled={Boolean(busyId)} onClick={() => openEdit(doc)}>
                    {t('Edit')}
                  </button>
                  <button type="button" className="secondary-action" disabled={Boolean(busyId)}
                    onClick={() => patchDoc(doc, { published: !doc.published }, doc.published ? 'Document unpublished.' : 'Document published.')}>
                    {doc.published ? t('Unpublish') : t('Publish')}
                  </button>
                  <button type="button" className="secondary-action" disabled={Boolean(busyId)}
                    onClick={() => { setDeleteTarget(doc); setError(''); setNotice('') }}>
                    {t('Delete')}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {editor && (
        <div className="dialog-backdrop">
          <section className="resource-dialog admin-docs-editor" role="dialog" aria-modal="true" aria-labelledby="doc-editor-title">
            <header className="dialog-header">
              <div><h2 id="doc-editor-title">{editor.mode === 'create' ? t('Create document') : t('Edit document')}</h2>
                <p>{t('Markdown source. Publishing rebuilds the public docs site.')}</p></div>
              <button type="button" className="close-panel" onClick={() => setEditor(null)} disabled={saving}
                aria-label={t('Close document editor')}>×</button>
            </header>
            <form className="resource-form" onSubmit={saveDoc}>
              <label htmlFor="doc-name">{t('Document name')}</label>
              <input id="doc-name" value={draft.name} required maxLength={80} autoFocus
                onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
              <label htmlFor="doc-kind">{t('Category')}</label>
              <input id="doc-kind" value={draft.kind} required maxLength={40} list="doc-kind-options"
                onChange={(event) => setDraft({ ...draft, kind: event.target.value })} />
              <datalist id="doc-kind-options">
                {kinds.map((kind) => <option key={kind} value={kind} />)}
              </datalist>
              <label htmlFor="doc-desc">{t('Description')}</label>
              <input id="doc-desc" value={draft.desc} maxLength={200}
                onChange={(event) => setDraft({ ...draft, desc: event.target.value })} />
              <div className="admin-docs-content-head">
                <label htmlFor="doc-content">{t('Markdown content')}</label>
                <button type="button" className="secondary-action" disabled={uploadingImage}
                  onClick={() => imageInputRef.current?.click()}>
                  {uploadingImage ? t('Uploading image…') : t('Insert image')}
                </button>
                <input ref={imageInputRef} type="file" accept={IMAGE_TYPES.join(',')} hidden
                  aria-label={t('Insert image')} onChange={(event) => void uploadImage(event.target.files?.[0])} />
              </div>
              <textarea id="doc-content" ref={contentRef} className="admin-docs-content" value={draft.content} rows={16} spellCheck={false}
                onPaste={handleContentPaste}
                onChange={(event) => setDraft({ ...draft, content: event.target.value })} />
              <p className="field-help">{t('PNG/JPEG/GIF/WebP up to 10 MB. You can also paste an image directly.')}</p>
              {error && <div className="form-error" role="alert">{error}</div>}
              <div className="dialog-actions">
                <button type="button" className="secondary-action" onClick={() => setEditor(null)} disabled={saving}>{t('Cancel')}</button>
                <button type="submit" className="primary-action" disabled={saving}>{saving ? t('Saving…') : t('Save document')}</button>
              </div>
            </form>
          </section>
        </div>
      )}

      {deleteTarget && (
        <div className="dialog-backdrop">
          <section className="resource-dialog" role="dialog" aria-modal="true" aria-labelledby="doc-delete-title">
            <header className="dialog-header">
              <div><h2 id="doc-delete-title">{t('Delete document')}</h2>
                <p>{t('Delete "{name}"? Its page is removed from the docs site.', { name: deleteTarget.name })}</p></div>
              <button type="button" className="close-panel" onClick={() => setDeleteTarget(null)} disabled={deleting}
                aria-label={t('Close delete dialog')}>×</button>
            </header>
            <div className="resource-form">
              {error && <div className="form-error" role="alert">{error}</div>}
              <div className="dialog-actions">
                <button type="button" className="secondary-action" onClick={() => setDeleteTarget(null)} disabled={deleting}>{t('Cancel')}</button>
                <button type="button" className="primary-action" onClick={confirmDelete} disabled={deleting}>
                  {deleting ? t('Deleting…') : t('Delete')}
                </button>
              </div>
            </div>
          </section>
        </div>
      )}
    </div>
  )
}