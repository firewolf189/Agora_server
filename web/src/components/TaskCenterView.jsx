import { useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api.js'
import { errorText } from '../errorText.js'
import { useI18n } from '../i18n.jsx'
import TaskBadge from './TaskBadge.jsx'
import { taskStatusLabel } from '../taskStatus.js'

// 全局任务中心：跨频道聚合「我可见的任务」。分区：待我验收（置顶、可快捷验收）、
// 我的（我创建/我负责）、其他进行中、已完成。点行跳转到对应频道的任务详情。
export default function TaskCenterView({ currentUser, revision = 0, onOpenTask }) {
  const { t, language } = useI18n()
  const [state, setState] = useState({ key: null, tasks: [], stats: {}, error: '' })
  const [retry, setRetry] = useState(0)
  const [busyKey, setBusyKey] = useState('')
  const [notice, setNotice] = useState('')
  const requestId = useRef(0)
  const requestKey = `${revision}|${retry}`

  useEffect(() => {
    const id = ++requestId.current
    let cancelled = false
    api('/api/tasks')
      .then((data) => {
        if (cancelled || id !== requestId.current) return
        setState({ key: requestKey, tasks: data.tasks || [], stats: data.stats || {}, error: '' })
      })
      .catch((reason) => {
        if (cancelled || id !== requestId.current) return
        setState({ key: requestKey, tasks: [], stats: {}, error: errorText(t, reason) })
      })
    return () => { cancelled = true }
  }, [requestKey, t])

  const groups = useMemo(() => {
    const review = []
    const mine = []
    const active = []
    const done = []
    for (const task of state.tasks) {
      if (task.reviewable) review.push(task)
      else if (task.status === 'done') done.push(task)
      else if (task.mine) mine.push(task)
      else active.push(task)
    }
    return { review, mine, active, done }
  }, [state.tasks])

  async function quickAccept(task) {
    const key = `${task.channelId}:${task.taskNumber}`
    if (busyKey) return
    setBusyKey(key)
    setNotice('')
    try {
      await api(`/api/channels/${encodeURIComponent(task.channelId)}/tasks/${task.taskNumber}/review`, {
        method: 'POST', body: JSON.stringify({ decision: 'accept' }),
      })
      setNotice(t('Task #{number} accepted.', { number: task.taskNumber }))
      setRetry((value) => value + 1)
    } catch (reason) {
      setNotice(errorText(t, reason))
    } finally {
      setBusyKey('')
    }
  }

  function fmtTime(value) {
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) return ''
    return date.toLocaleString(language, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
  }

  function renderSection(titleKey, tasks, { collapsible = false } = {}) {
    if (!tasks.length) return null
    return (
      <section className="task-center-group" key={titleKey}>
        <h3>{t(titleKey)} <span className="task-center-count">{tasks.length}</span></h3>
        <ul>
          {tasks.map((task) => (
            <li key={`${task.channelId}:${task.taskNumber}`}>
              <button type="button" className="task-center-row"
                onClick={() => onOpenTask?.(task)}>
                <TaskBadge status={task.status} />
                <span className="task-center-title">#{task.taskNumber} {task.title}</span>
                <span className="task-center-channel">{task.channelKind === 'dm' ? t('Direct messages') : `#${task.channelName}`}</span>
                <span className="task-center-meta">
                  <small>{task.claimedByDisplayName || task.claimedByName || t('Unassigned')}</small>
                  <time>{fmtTime(task.updatedAt)}</time>
                </span>
              </button>
              {task.reviewable && (
                <button type="button" className="primary-action task-center-accept"
                  disabled={busyKey === `${task.channelId}:${task.taskNumber}`}
                  onClick={() => quickAccept(task)}>
                  {busyKey === `${task.channelId}:${task.taskNumber}` ? t('Saving…') : t('Accept')}
                </button>
              )}
            </li>
          ))}
        </ul>
      </section>
    )
  }

  const loading = state.key !== requestKey && !state.error
  return (
    <div className="task-center">
      {notice && <div className="notice-banner" role="status">{notice}<button onClick={() => setNotice('')} aria-label={t('Dismiss')}>×</button></div>}
      {state.error && <div className="form-error" role="alert">{state.error}</div>}
      {loading && <div className="empty-state"><strong>{t('Loading…')}</strong></div>}
      {!loading && !state.tasks.length && (
        <div className="empty-state"><strong>{t('No tasks yet')}</strong><span>{t('Tasks created in any of your channels show up here.')}</span></div>
      )}
      {renderSection('Pending my review', groups.review)}
      {renderSection('My tasks', groups.mine)}
      {renderSection('In progress', groups.active)}
      {renderSection('Completed', groups.done, { collapsible: true })}
    </div>
  )
}
