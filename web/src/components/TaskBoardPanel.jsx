import { useEffect, useRef, useState } from 'react'
import { api } from '../api.js'
import { errorText } from '../errorText.js'
import { useI18n } from '../i18n.jsx'
import { taskStatusLabel } from '../taskStatus.js'
import TaskBadge from './TaskBadge.jsx'
import TaskDetail from './TaskDetail.jsx'

const FILTERS = [
  { value: 'all', label: 'All tasks' },
  { value: 'todo', label: 'Todo' },
  { value: 'in_progress', label: 'In progress' },
  { value: 'in_review', label: 'In review' },
  { value: 'done', label: 'Done' },
]

function taskTime(value, language) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString(language, {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  })
}

export default function TaskBoardPanel({
  channel,
  revision = 0,
  focusTaskNumber = null,
  currentUser = null,
  onChanged,
  onLocateMessage,
}) {
  const { t, language } = useI18n()
  const [status, setStatus] = useState('all')
  const [selected, setSelected] = useState(focusTaskNumber || null)
  const [page, setPage] = useState({ key: null, tasks: [], stats: { inReview: 0, total: 0 }, error: '' })
  const [retry, setRetry] = useState(0)
  const requestId = useRef(0)
  const channelId = channel?.id || null
  const requestKey = `${channelId}|${status}|${revision}|${retry}`
  const busy = Boolean(channelId) && page.key !== requestKey
  const orderedTasks = [...page.tasks].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))

  useEffect(() => {
    if (!channelId) return undefined
    const id = ++requestId.current
    let cancelled = false
    api(`/api/channels/${encodeURIComponent(channelId)}/tasks?status=${status}`)
      .then((data) => {
        if (cancelled || id !== requestId.current) return
        setPage({
          key: requestKey,
          tasks: data.tasks || [],
          stats: data.stats || { inReview: 0, total: 0 },
          error: '',
        })
      })
      .catch((reason) => {
        if (cancelled || id !== requestId.current) return
        setPage({ key: requestKey, tasks: [], stats: { inReview: 0, total: 0 }, error: errorText(t, reason) })
      })
    return () => { cancelled = true }
  }, [channelId, status, requestKey, t])

  if (selected) {
    return (
      <div className="task-board">
        <TaskDetail channelId={channelId} channel={channel} taskNumber={selected}
          currentUser={currentUser} revision={revision}
          onBack={() => setSelected(null)} onChanged={onChanged} onLocateMessage={onLocateMessage} />
      </div>
    )
  }

  return (
    <div className="task-board">
      <div className="task-filters" role="group" aria-label={t('Filter tasks by status')}>
        {FILTERS.map((filter) => (
          <button key={filter.value} type="button" className={`files-chip ${status === filter.value ? 'active' : ''}`}
            aria-pressed={status === filter.value} onClick={() => setStatus(filter.value)}>
            {t(filter.label)}
            {filter.value === 'all' && page.stats.total ? ` ${page.stats.total}` : ''}
          </button>
        ))}
      </div>
      <p className="files-summary" role="status">
        {busy ? t('Loading tasks…')
          : t('{count} tasks · {pending} waiting for acceptance', {
            count: page.tasks.length, pending: page.stats.inReview,
          })}
      </p>
      {page.error && (
        <div className="form-error" role="alert">
          {page.error}
          <button type="button" className="task-link" onClick={() => setRetry((value) => value + 1)}
            disabled={busy}>{t('Retry')}</button>
        </div>
      )}
      {!busy && !page.error && !page.tasks.length && (
        <div className="empty-state">
          <strong>{t('No tasks here yet')}</strong>
          <span>{t('Hover a message and choose “Convert to task” to start one.')}</span>
        </div>
      )}
      <ol className="task-list">
        {orderedTasks.map((task) => (
          <li key={task.taskNumber} className="task-row-item">
            <button type="button" className="task-row" onClick={() => setSelected(task.taskNumber)}>
              <span className="task-row-head">
                <strong>#{task.taskNumber} {task.title}</strong>
                <TaskBadge status={task.status} />
              </span>
              <span className="task-row-meta">
                <span>{task.claimedByDisplayName || task.claimedByName || t('Unassigned')}
                  {task.assigneeLeft ? ` · ${t('Left the channel')}` : ''}</span>
                <span>{taskStatusLabel(t, task.status)}</span>
                <time>{taskTime(task.updatedAt, language)}</time>
              </span>
            </button>
            {onLocateMessage && (task.messageDeleted
              ? <span className="task-hint task-row-source">{t('The source message was deleted.')}</span>
              : <button type="button" className="task-link task-row-source"
                onClick={() => onLocateMessage(task.messageId, task.messageSeq)}>{t('Source message')}</button>)}
          </li>
        ))}
      </ol>
    </div>
  )
}
