import { useI18n } from '../i18n.jsx'

// 通用二次确认弹窗（删除频道/私聊等破坏性操作）。
export default function ConfirmDialog({ title, message, confirmLabel, busy = false, error = '', onCancel, onConfirm }) {
  const { t } = useI18n()
  return (
    <div className="dialog-backdrop">
      <section className="resource-dialog confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirm-dialog-title">
        <header className="dialog-header">
          <div><h2 id="confirm-dialog-title">{title}</h2></div>
          <button type="button" className="close-panel" onClick={onCancel} disabled={busy} aria-label={t('Cancel')}>×</button>
        </header>
        <div className="confirm-body">
          <p>{message}</p>
          {error && <div className="form-error" role="alert">{error}</div>}
          <div className="dialog-actions">
            <button type="button" className="secondary-action" onClick={onCancel} disabled={busy}>{t('Cancel')}</button>
            <button type="button" className="dialog-danger" onClick={onConfirm} disabled={busy}>
              {busy ? t('Deleting…') : confirmLabel}
            </button>
          </div>
        </div>
      </section>
    </div>
  )
}