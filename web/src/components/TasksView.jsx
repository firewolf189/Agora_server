import { useState } from 'react'
import { useI18n } from '../i18n.jsx'
import RemindersView from './RemindersView.jsx'
import TaskCenterView from './TaskCenterView.jsx'

// 「任务」一级入口：任务中心（跨频道聚合）+ 定时任务 两个页签。
export default function TasksView({ agents, currentUser, tasksRevision = 0, onOpenTask }) {
  const { t } = useI18n()
  const [tab, setTab] = useState('center')
  return (
    <div className="tasks-view">
      <div className="tasks-view-tabs" role="group" aria-label={t('Tasks')}>
        {[['center', 'Task center'], ['reminders', 'Reminders']].map(([key, label]) => (
          <button key={key} type="button" className={tab === key ? 'selected' : ''}
            aria-pressed={tab === key} onClick={() => setTab(key)}>{t(label)}</button>
        ))}
      </div>
      {tab === 'center'
        ? <TaskCenterView currentUser={currentUser} revision={tasksRevision} onOpenTask={onOpenTask} />
        : <RemindersView agents={agents} />}
    </div>
  )
}
