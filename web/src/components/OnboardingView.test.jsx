import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import OnboardingView from './OnboardingView.jsx'
import { I18nProvider } from '../i18n.jsx'
import { api } from '../api.js'

vi.mock('../api.js', () => ({ api: vi.fn() }))

const TEMPLATES = [{
  key: 'T1',
  title: '三 Agent 协作',
  description: '设计师拆需求、工程师写实现、测试员挑毛病。',
  agentCount: 3,
}]

function state(overrides = {}) {
  return {
    steps: {
      computer_created: { done: false, at: null },
      computer_bound: { done: false, at: null },
      sample_created: { done: false, at: null },
      first_topic: { done: false, at: null },
      ...overrides.steps,
    },
    activated: overrides.activated ?? false,
    sampleChannelId: overrides.sampleChannelId ?? null,
    sampleChannelName: overrides.sampleChannelName ?? null,
    templates: TEMPLATES,
  }
}

function renderView(props = {}) {
  return render(
    <I18nProvider>
      <OnboardingView computers={[]} onChanged={vi.fn()} onOpenChannel={vi.fn()} onSkip={vi.fn()} {...props} />
    </I18nProvider>,
  )
}

beforeEach(() => {
  api.mockReset()
})
afterEach(() => { cleanup() })

describe('OnboardingView', () => {
  it('creates a machine and shows the install command', async () => {
    api.mockImplementation(async (path, options = {}) => {
      if (path === '/api/onboarding/state') return state()
      if (path === '/api/onboarding/computer' && options.method === 'POST') {
        return { computer: { id: 'c1', name: 'my-computer' }, installCommand: 'curl -fsSL https://x/install.sh | bash', installScriptUrl: 'https://x/install.sh' }
      }
      throw new Error(`unexpected ${path}`)
    })
    renderView()
    fireEvent.click(await screen.findByRole('button', { name: '创建我的计算机' }))
    expect(await screen.findByText('curl -fsSL https://x/install.sh | bash')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '复制命令' })).toBeInTheDocument()
  })

  it('creates a template once a machine is ready', async () => {
    const onChanged = vi.fn()
    api.mockImplementation(async (path, options = {}) => {
      if (path === '/api/onboarding/state') {
        return state({ steps: { computer_created: { done: true, at: 't1' }, computer_bound: { done: true, at: 't2' } } })
      }
      if (path === '/api/onboarding/template' && options.method === 'POST') {
        return { channel: { id: 'ch1', name: '示例协作' }, agents: [], templateKey: 'T1' }
      }
      throw new Error(`unexpected ${path}`)
    })
    renderView({ computers: [{ id: 'c1', name: 'box', displayName: 'box', ready: true, attached: true, runtimes: ['codex'] }], onChanged })
    fireEvent.click(await screen.findByRole('button', { name: '创建' }))
    await waitFor(() => expect(api).toHaveBeenCalledWith('/api/onboarding/template', {
      method: 'POST',
      body: JSON.stringify({ templateKey: 'T1', computerId: 'c1', runtime: 'codex' }),
    }))
    expect(await screen.findByText('示例频道已创建：示例协作')).toBeInTheDocument()
    expect(onChanged).toHaveBeenCalled()
  })

  it('disables template creation until a machine is ready', async () => {
    api.mockImplementation(async (path) => {
      if (path === '/api/onboarding/state') {
        return state({ steps: { computer_created: { done: true, at: 't1' } } })
      }
      throw new Error(`unexpected ${path}`)
    })
    // 服务端托管的虚拟机器（Devix/FAM）不能承载模板 Agent，必须被过滤掉。
    renderView({ computers: [{ id: 'virt', name: 'Devix 云沙箱', displayName: 'Devix 云沙箱', ready: true, attached: true, serverManaged: true, runtimes: ['cloudagent'] }] })
    expect(await screen.findByText('请先在第 2 步完成计算机绑定。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '创建' })).toBeDisabled()
  })

  it('shows the activated banner with a jump to the sample channel', async () => {
    const onOpenChannel = vi.fn()
    api.mockImplementation(async (path) => {
      if (path === '/api/onboarding/state') {
        return state({
          activated: true,
          sampleChannelId: 'ch1',
          sampleChannelName: '示例协作',
          steps: {
            computer_created: { done: true, at: 't1' },
            computer_bound: { done: true, at: 't2' },
            sample_created: { done: true, at: 't3' },
            first_topic: { done: true, at: 't4' },
          },
        })
      }
      throw new Error(`unexpected ${path}`)
    })
    renderView({ onOpenChannel })
    expect(await screen.findByText('你已激活。')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '去聊天' }))
    expect(onOpenChannel).toHaveBeenCalledWith('ch1')
  })
})
