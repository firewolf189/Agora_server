import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import UpgradeProgressSteps from './UpgradeProgressSteps.jsx'
import { I18nProvider, useI18n } from '../i18n.jsx'
import { upgradeStepIndex, upgradeFailedStepIndex, UPGRADE_STEPS } from '../machines.js'

afterEach(cleanup)

function Harness({ state }) {
  const { t } = useI18n()
  return <UpgradeProgressSteps state={state} t={t} />
}

function renderSteps(state) {
  return render(<I18nProvider><Harness state={state} /></I18nProvider>)
}

const stepOf = (label) => screen.getByText(label).closest('li')

describe('upgrade step mapping', () => {
  it('maps every reported stage to its step index', () => {
    expect(upgradeStepIndex({ stage: 'requested' })).toBe(0)
    expect(upgradeStepIndex({ stage: 'checking' })).toBe(0)
    expect(upgradeStepIndex({ stage: 'downloading' })).toBe(1)
    expect(upgradeStepIndex({ stage: 'verifying' })).toBe(2)
    expect(upgradeStepIndex({ stage: 'staging' })).toBe(3)
    expect(upgradeStepIndex({ stage: 'handing-over' })).toBe(4)
    expect(upgradeStepIndex({ stage: 'restarting' })).toBe(5)
    expect(upgradeStepIndex({})).toBe(0)
    expect(UPGRADE_STEPS).toHaveLength(6)
  })

  it('attributes failures by error code, falling back to the last active stage', () => {
    expect(upgradeFailedStepIndex({ error: 'DOWNLOAD_FAILED: download timed out after 10000ms' })).toBe(1)
    expect(upgradeFailedStepIndex({ error: 'K_SOURCE_UNAVAILABLE' })).toBe(1)
    expect(upgradeFailedStepIndex({ error: 'SHA256_MISMATCH: …' })).toBe(2)
    expect(upgradeFailedStepIndex({ error: 'upgrade_timeout', stage: 'restarting' })).toBe(5)
    expect(upgradeFailedStepIndex({ error: 'control_busy', stage: 'requested' })).toBe(0)
  })
})

describe('UpgradeProgressSteps rendering', () => {
  it('marks prior steps done, current active, later pending; download shows byte progress bar', () => {
    renderSteps({ phase: 'progress', stage: 'downloading', downloaded: 90 * 1024 * 1024, total: 145 * 1024 * 1024 })
    expect(stepOf('下发升级请求')).toHaveClass('done')
    expect(stepOf('下载更新')).toHaveClass('active')
    expect(stepOf('校验完整性')).toHaveClass('pending')
    expect(stepOf('等待新版本上报')).toHaveClass('pending')
    expect(screen.getByText('62% · 90.0/145.0 MB')).toBeInTheDocument()
    expect(document.querySelector('.upgrade-step-bar > span')).toHaveStyle({ width: '62%' })
    expect(screen.queryByText(/已耗时/)).not.toBeInTheDocument()
  })

  it('omits the progress bar when the daemon reports no byte counts', () => {
    renderSteps({ phase: 'progress', stage: 'downloading' })
    expect(stepOf('下载更新')).toHaveClass('active')
    expect(document.querySelector('.upgrade-step-bar')).not.toBeInTheDocument()
  })

  it('restarting lights the last step with all five prior steps done', () => {
    renderSteps({ phase: 'progress', stage: 'restarting', version: '1.1.5' })
    expect(stepOf('等待新版本上报')).toHaveClass('active')
    expect(stepOf('切换并重启服务')).toHaveClass('done')
    expect(stepOf('下发升级请求')).toHaveClass('done')
  })

  it('marks the download step failed for DOWNLOAD_FAILED and shows the reason', () => {
    renderSteps({ phase: 'done', ok: false, stage: 'downloading', error: 'DOWNLOAD_FAILED: download timed out after 10000ms' })
    expect(stepOf('下发升级请求')).toHaveClass('done')
    expect(stepOf('下载更新')).toHaveClass('failed')
    expect(stepOf('校验完整性')).toHaveClass('pending')
    expect(screen.getByRole('alert')).toHaveTextContent('升级失败: DOWNLOAD_FAILED')
    // 失败态不占 status 角色：视图的重试提醒仍是唯一 status。
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('marks the verifying step failed for SHA256_MISMATCH', () => {
    renderSteps({ phase: 'done', ok: false, stage: 'verifying', error: 'SHA256_MISMATCH: got abc…' })
    expect(stepOf('下载更新')).toHaveClass('done')
    expect(stepOf('校验完整性')).toHaveClass('failed')
  })
})