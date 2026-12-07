import { UPGRADE_STEPS, upgradeStepIndex, upgradeFailedStepIndex } from '../machines.js'

// 升级步骤清单：替代单行「阶段文案 · 已耗时」。当前 stage 亮起、之前步骤打 ✓，
// 下载步附字节进度条；失败按错误码定位失败步打 ✗ 并附原因（重试入口由视图渲染）。
// MachinesView 卡片与 AgentsView 详情卡共用；成功终态由视图收敛为徽标，不进本组件。
const MB = 1024 * 1024

export default function UpgradeProgressSteps({ state, t }) {
  const failed = state?.phase === 'done' && !state.ok
  const currentIndex = failed ? upgradeFailedStepIndex(state) : upgradeStepIndex(state)
  const percent = Number.isFinite(state?.downloaded) && Number.isFinite(state?.total) && state.total > 0
    ? Math.min(100, Math.round((state.downloaded / state.total) * 100))
    : null
  return (
    <div className="upgrade-steps" role={failed ? undefined : 'status'}>
      <ol>
        {UPGRADE_STEPS.map((step, index) => {
          const status = index < currentIndex ? 'done'
            : index === currentIndex ? (failed ? 'failed' : 'active')
              : 'pending'
          return (
            <li key={step.key} className={`upgrade-step ${status}`}>
              <span className="upgrade-step-marker" aria-hidden="true">
                {status === 'done' ? '✓' : status === 'failed' ? '✗' : status === 'active' ? '◉' : '○'}
              </span>
              <span className="upgrade-step-label">{t(step.label)}</span>
              {step.key === 'downloading' && status === 'active' && percent != null && (
                <span className="upgrade-step-detail">
                  <span className="upgrade-step-bar"><span style={{ width: `${percent}%` }} /></span>
                  <span>{percent}% · {(state.downloaded / MB).toFixed(1)}/{(state.total / MB).toFixed(1)} MB</span>
                </span>
              )}
            </li>
          )
        })}
      </ol>
      {failed && <p className="upgrade-error" role="alert">{t('Upgrade failed')}{state.error ? `: ${state.error}` : ''}</p>}
    </div>
  )
}