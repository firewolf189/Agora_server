import { useI18n } from '../i18n.jsx'
import { taskStatusLabel } from '../taskStatus.js'

export default function TaskBadge({ taskNumber = null, status, onClick = null, title = null }) {
  const { t } = useI18n()
  const label = `${taskNumber ? `${t('Task')} #${taskNumber} · ` : ''}${taskStatusLabel(t, status)}`
  const className = `task-badge ${status}`
  if (!onClick) return <span className={className} title={title || undefined}>{label}</span>
  return (
    <button type="button" className={className} onClick={onClick} title={title || undefined}>
      {label}
    </button>
  )
}
