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
  const [submitTarget, setSubmitTarget] = useState(null)
  const [submitText, setSubmitText] = useState('')
  const [formError, setFormError] = useState('')
  // 展开态：行点击切换展开看全文与全部动作（行高统一，不再有的带按钮有的不带）。
  const [expandedKey, setExpandedKey] = useState('')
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

  // 人类认领任务的推进抓手：停滞标记（认领超 2 天无更新）+ 行内提交验收/放弃认领。
  function stalledDays(task) {
    if (task.status !== 'in_progress' || !task.claimedAt) return 0
    const days = Math.floor((Date.now() - Date.parse(task.claimedAt)) / 86_400_000)
    return days >= 2 ? days : 0
  }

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

  async function quickUnclaim(task) {
    const key = `${task.channelId}:${task.taskNumber}`
    if (busyKey) return
    setBusyKey(key)
    setNotice('')
    try {
      await api(`/api/channels/${encodeURIComponent(task.channelId)}/tasks/${task.taskNumber}/unclaim`, { method: 'POST' })
      setNotice(t('Task #{number} released.', { number: task.taskNumber }))
      setRetry((value) => value + 1)
    } catch (reason) {
      setNotice(errorText(t, reason))
    } finally {
      setBusyKey('')
    }
  }

  // 催办：向任务所在频道发一条 @ 认领人的消息（服务端解析提及并通知对方）。
  async function nudge(task) {
    const key = `${task.channelId}:${task.taskNumber}`
    if (busyKey) return
    setBusyKey(key)
    setNotice('')
    const assigneeName = task.claimedByDisplayName || task.claimedByName || ''
    try {
      await api(`/api/channels/${encodeURIComponent(task.channelId)}/messages`, {
        method: 'POST',
        body: JSON.stringify({
          content: `@${assigneeName} 任务 #${task.taskNumber}「${task.title}」认领后好久没动静了，请推进一下或转手。`,
        }),
      })
      setNotice(t('Nudged the assignee in the channel.', { number: task.taskNumber }))
    } catch (reason) {
      setNotice(errorText(t, reason))
    } finally {
      setBusyKey('')
    }
  }

  async function submitReview(event) {
    event.preventDefault()
    if (!submitTarget || busyKey) return
    if (!submitText.trim()) { setFormError(t('Describe the conclusion before submitting for review.')); return }
    const key = `${submitTarget.channelId}:${submitTarget.taskNumber}`
    setBusyKey(key)
    setFormError('')
    try {
      await api(`/api/channels/${encodeURIComponent(submitTarget.channelId)}/tasks/${submitTarget.taskNumber}/status`, {
        method: 'POST', body: JSON.stringify({ status: 'in_review', comment: submitText.trim() }),
      })
      setNotice(t('Task #{number} submitted for review.', { number: submitTarget.taskNumber }))
      setSubmitTarget(null)
      setSubmitText('')
      setRetry((value) => value + 1)
    } catch (reason) {
      setFormError(errorText(t, reason))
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
          {tasks.map((task) => {
            const stalled = stalledDays(task)
            const myClaim = task.claimedById && task.claimedById === currentUser?.id && task.status === 'in_progress'
            const key = `${task.channelId}:${task.taskNumber}`
            const expanded = expandedKey === key
            // 推进抓手对创建人/admin 也可见（认领人卡顿时有权催办）。
            const canNudge = !myClaim && task.status === 'in_progress' && task.claimedById
              && (task.createdById === currentUser?.id || currentUser?.role === 'admin')
            return (
              <li key={key} className={`task-center-item${expanded ? ' expanded' : ''}`}>
                <div className="task-center-rowwrap">
                  <button type="button" className="task-center-row" aria-expanded={expanded}
                    onClick={() => setExpandedKey(expanded ? '' : key)}>
                  <span className="task-center-line1">
                    <TaskBadge status={task.status} />
                    <span className="task-center-title">#{task.taskNumber} {task.title}
                      {stalled > 0 && <em className="task-center-stalled">{t('Claimed {days}d, no update', { days: stalled })}</em>}
                    </span>
                    <span className="task-center-chevron" aria-hidden="true">{expanded ? '▴' : '▾'}</span>
                  </span>
                  <span className="task-center-line2">
                    <span className="task-center-channel">{task.channelKind === 'dm' ? t('Direct messages') : `#${task.channelName}`}</span>
                    <span className="task-center-assignee">{task.claimedByDisplayName || task.claimedByName || t('Unassigned')}</span>
                    <time>{fmtTime(task.updatedAt)}</time>
                  </span>
                </button>
                {task.reviewable && (
                  <button type="button" className="primary-action task-center-accept"
                    disabled={busyKey === key} onClick={() => quickAccept(task)}>
                    {busyKey === key ? t('Saving…') : t('Accept')}
                  </button>
                )}
                </div>
                {expanded && (
                  <div className="task-center-expand">
                    {task.description && <p className="task-center-description">{task.description}</p>}
                    <div className="task-center-actions">
                      <button type="button" className="secondary-action" onClick={() => onOpenTask?.(task)}>
                        {t('Open in channel')}
                      </button>
                      {myClaim && (
                        <>
                          <button type="button" className="primary-action"
                            disabled={busyKey === key}
                            onClick={() => { setSubmitTarget(task); setSubmitText(''); setFormError('') }}>
                            {t('Submit for review')}
                          </button>
                          <button type="button" className="secondary-action"
                            disabled={busyKey === key} onClick={() => quickUnclaim(task)}>
                            {t('Release task')}
                          </button>
                        </>
                      )}
                      {canNudge && (
                        <button type="button" className="secondary-action"
                          disabled={busyKey === key} onClick={() => nudge(task)}>
                          {busyKey === key ? t('Saving…') : t('Nudge assignee')}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </li>
            )
          })}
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
      {submitTarget && (
        <div className="dialog-backdrop">
          <section className="resource-dialog" role="dialog" aria-modal="true" aria-labelledby="tc-submit-title">
            <header className="dialog-header">
              <div><h2 id="tc-submit-title">{t('Submit for review')} · #{submitTarget.taskNumber}</h2></div>
              <button type="button" className="close-panel" onClick={() => setSubmitTarget(null)} aria-label={t('Close')}>×</button>
            </header>
            <form className="resource-form" onSubmit={submitReview}>
              <label htmlFor="tc-submit-text">{t('What was done and how was it verified?')}</label>
              <textarea id="tc-submit-text" rows={4} value={submitText} autoFocus
                onChange={(event) => { setSubmitText(event.target.value); setFormError('') }} />
              {formError && <div className="form-error" role="alert">{formError}</div>}
              <div className="dialog-actions">
                <button type="button" className="secondary-action" onClick={() => setSubmitTarget(null)}>{t('Cancel')}</button>
                <button type="submit" className="primary-action" disabled={busyKey}>{busyKey ? t('Saving…') : t('Confirm')}</button>
              </div>
            </form>
          </section>
        </div>
      )}
    </div>
  )
}
