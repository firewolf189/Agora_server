import { useEffect, useRef, useState } from 'react'
import { api } from '../api.js'
import { errorText } from '../errorText.js'
import { useI18n } from '../i18n.jsx'
import TaskBadge from './TaskBadge.jsx'
import { taskStatusLabel } from '../taskStatus.js'

const EVENT_LABELS = {
  created: 'created the task',
  claimed: 'claimed the task',
  unclaimed: 'released the task',
  assigned: 'assigned the task',
  status_changed: 'changed status',
  submitted: 'submitted for review',
  accepted: 'accepted the task',
  rejected: 'rejected the task',
  reopened: 'reopened the task',
  amended: 'amended the task',
}

function eventTime(value, language) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString(language, {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  })
}

function canReview(task, currentUser, channel) {
  if (!currentUser || !task || task.status !== 'in_review') return false
  // R1: the submitter never reviews their own work, admins included.
  if (task.claimedById && task.claimedById === currentUser.id) return false
  // R2: human-created tasks are scoped to the creator, channel owner, admin.
  if (task.createdByType !== 'agent') {
    return task.createdById === currentUser.id
      || currentUser.role === 'admin'
      || (channel?.ownerId && channel.ownerId === currentUser.id)
  }
  // R3: agent-created tasks can be reviewed by any human channel member.
  return true
}

export default function TaskDetail({
  channelId,
  channel = null,
  taskNumber,
  currentUser = null,
  revision = 0,
  onBack,
  onChanged,
  onLocateMessage,
}) {
  const { t, language } = useI18n()
  const [state, setState] = useState({ key: null, task: null, events: [], error: '' })
  const [action, setAction] = useState('')
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [formError, setFormError] = useState('')
  const requestId = useRef(0)
  const requestKey = `${channelId}|${taskNumber}|${revision}`

  useEffect(() => {
    if (!channelId || !taskNumber) return undefined
    const id = ++requestId.current
    let cancelled = false
    api(`/api/channels/${encodeURIComponent(channelId)}/tasks/${taskNumber}`)
      .then((data) => {
        if (cancelled || id !== requestId.current) return
        setState({ key: requestKey, task: data.task, events: data.events || [], error: '' })
      })
      .catch((reason) => {
        if (cancelled || id !== requestId.current) return
        setState({ key: requestKey, task: null, events: [], error: errorText(t, reason) })
      })
    return () => { cancelled = true }
  }, [channelId, taskNumber, requestKey, t])

  const loading = !state.key || (state.key !== requestKey && !state.error)
  const task = state.task
  const assignee = task?.claimedByDisplayName || task?.claimedByName || t('Unassigned')
  const reviewable = canReview(task, currentUser, channel)
  const isMine = Boolean(task?.claimedById) && task.claimedById === currentUser?.id

  async function run(path, body) {
    if (busy) return
    setBusy(true)
    setFormError('')
    try {
      await api(`/api/channels/${encodeURIComponent(channelId)}/tasks/${taskNumber}${path}`, {
        method: 'POST', body: JSON.stringify(body || {}),
      })
      setAction('')
      setText('')
      onChanged?.()
    } catch (reason) {
      setFormError(errorText(t, reason))
    } finally {
      setBusy(false)
    }
  }

  function openForm(kind) {
    setAction(kind)
    setText('')
    setFormError('')
  }

  function submitForm(event) {
    event.preventDefault()
    if (busy) return
    if (action === 'submit') {
      if (!text.trim()) { setFormError(t('Describe the conclusion before submitting for review.')); return }
      run('/status', { status: 'in_review', comment: text.trim() })
    } else if (action === 'accept') {
      run('/review', { decision: 'accept', comment: text.trim() || null })
    } else if (action === 'reject') {
      if (!text.trim()) { setFormError(t('A reason is required when rejecting a task.')); return }
      run('/review', { decision: 'reject', reason: text.trim() })
    } else if (action === 'reopen') {
      if (!text.trim()) { setFormError(t('A reason is required when reopening a task.')); return }
      run('/reopen', { reason: text.trim() })
    }
  }

  const formTitle = {
    submit: t('Submit for review'),
    accept: t('Accept task'),
    reject: t('Reject task'),
    reopen: t('Reopen task'),
  }[action]
  const formHint = {
    submit: t('The conclusion is stored in the timeline and shown to the reviewer.'),
    accept: t('Optional note shared as an acceptance receipt.'),
    reject: t('The task returns to In progress and keeps its assignee.'),
    reopen: t('Only a server admin can reopen a Done task.'),
  }[action]

  return (
    <div className="task-detail">
      <div className="task-detail-top">
        <button type="button" className="task-back" onClick={onBack}>‹ {t('All tasks')}</button>
        {task && <TaskBadge status={task.status} />}
      </div>
      {loading && !task && <p className="task-hint" role="status">{t('Loading task…')}</p>}
      {state.error && <div className="form-error" role="alert">{state.error}</div>}
      {task && (
        <>
          <h3 className="task-detail-title">#{task.taskNumber} {task.title}</h3>
          <dl className="task-facts">
            <dt>{t('Assignee')}</dt>
            <dd>{assignee}{task.assigneeLeft ? ` · ${t('Left the channel')}` : ''}</dd>
            <dt>{t('Created by')}</dt>
            <dd>{task.createdByDisplayName || task.createdByName || t('Unknown')}</dd>
            <dt>{t('Updated')}</dt>
            <dd>{eventTime(task.updatedAt, language)}</dd>
            <dt>{t('Source message')}</dt>
            <dd>
              {task.messageDeleted
                ? <span className="task-hint">{t('The source message was deleted.')}</span>
                : <button type="button" className="task-link" onClick={() => onLocateMessage?.(task.messageId, task.messageSeq)}>
                  {t('Show source message')}
                </button>}
            </dd>
          </dl>
          {task.description && <p className="task-detail-description">{task.description}</p>}

          <section className="task-actions" aria-label={t('Task actions')}>
            {!task.claimedById && !['done', 'closed'].includes(task.status) && (
              <button type="button" className="primary-action" disabled={busy}
                onClick={() => run('/claim')}>{t('Claim task')}</button>
            )}
            {isMine && !['done', 'closed'].includes(task.status) && (
              <button type="button" className="secondary-action" disabled={busy}
                onClick={() => run('/unclaim')}>{t('Release task')}</button>
            )}
            {isMine && task.status === 'in_progress' && (
              <button type="button" className="primary-action" disabled={busy}
                onClick={() => openForm('submit')}>{t('Submit for review')}</button>
            )}
            {reviewable && (
              <>
                <button type="button" className="primary-action" disabled={busy}
                  onClick={() => openForm('accept')}>{t('Accept')}</button>
                <button type="button" className="secondary-action" disabled={busy}
                  onClick={() => openForm('reject')}>{t('Reject')}</button>
              </>
            )}
            {task.status === 'done' && currentUser?.role === 'admin' && (
              <button type="button" className="secondary-action" disabled={busy}
                onClick={() => openForm('reopen')}>{t('Reopen')}</button>
            )}
            {task.status === 'in_review' && !reviewable && (
              <p className="task-hint">
                {isMine
                  ? t('You submitted this task, so the channel owner or an admin has to review it.')
                  : t('Only the creator, channel owner, or an admin can review this task.')}
              </p>
            )}
          </section>

          {action && (
            <form className="task-action-form" onSubmit={submitForm}>
              <strong>{formTitle}</strong>
              <p>{formHint}</p>
              <textarea rows={3} value={text} autoFocus
                onChange={(event) => { setText(event.target.value); setFormError('') }}
                placeholder={action === 'submit' ? t('What was done and how was it verified?')
                  : action === 'accept' ? t('Optional acceptance note')
                    : t('Reason')} />
              {formError && <div className="form-error" role="alert">{formError}</div>}
              <div className="task-action-buttons">
                <button type="button" className="secondary-action" onClick={() => setAction('')} disabled={busy}>
                  {t('Cancel')}
                </button>
                <button type="submit" className="primary-action" disabled={busy}>
                  {busy ? t('Saving…') : t('Confirm')}
                </button>
              </div>
            </form>
          )}

          <section className="task-timeline" aria-label={t('Task timeline')}>
            <h4>{t('Timeline')}</h4>
            {!state.events.length && <p className="task-hint">{t('No events yet.')}</p>}
            <ol>
              {state.events.map((event) => (
                <li key={event.id}>
                  <div className="task-event-line">
                    <strong>{event.actorName || t('System')}</strong>
                    <span>{t(EVENT_LABELS[event.eventType] || event.eventType)}</span>
                    <time>{eventTime(event.createdAt, language)}</time>
                  </div>
                  {event.payload?.from && event.payload?.to && (
                    <p className="task-event-note">
                      {taskStatusLabel(t, event.payload.from)} → {taskStatusLabel(t, event.payload.to)}
                    </p>
                  )}
                  {event.payload?.conclusion && <p className="task-event-note">{event.payload.conclusion}</p>}
                  {event.payload?.reason && <p className="task-event-note">{event.payload.reason}</p>}
                  {event.payload?.comment && <p className="task-event-note">{event.payload.comment}</p>}
                  {event.payload?.assignee && <p className="task-event-note">{event.payload.assignee}</p>}
                </li>
              ))}
            </ol>
          </section>
        </>
      )}
    </div>
  )
}
