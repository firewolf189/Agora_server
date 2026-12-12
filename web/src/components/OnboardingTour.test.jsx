import '@testing-library/jest-dom/vitest'
import { useState } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n.jsx'
import OnboardingTour from './OnboardingTour.jsx'

const user = { id: 'h-1', name: 'chen', displayName: 'Chen' }
const ownMachine = { id: 'm-1', ownerId: 'h-1', attached: true, serverManaged: false, isCloud: false, online: true }
const agent = { id: 'a-1', name: 'coder', displayName: 'Coder' }

// stage 模拟真实界面阶段：list=机器页、form=新建机器对话框、command=安装命令区、
// agent-list=Agents 页、agent-form=新建 Agent 表单、agent-result=创建结果面板。
function Harness({ stage = null, activeView = 'chat', computers = [], agents = [], currentUser = user, onNavigate, onAddMachine, restartSignal = 0 }) {
  return (
    <I18nProvider>
      <nav>
        <button type="button" data-tour="machines">Machines</button>
        <button type="button" data-tour="agents">Agents</button>
      </nav>
      {stage === 'list' && <button type="button" data-tour="machine-add" onClick={onAddMachine}>Add machine</button>}
      {(stage === 'form' || stage === 'command') && (
        <div className="dialog-backdrop">
          {stage === 'form' && (
            <>
              <input data-tour="machine-name" defaultValue="" aria-label="Machine name" />
              <button type="button" data-tour="machine-create">Create machine</button>
            </>
          )}
          {stage === 'command' && (
            <div data-tour="machine-run">
              <button type="button" data-tour="machine-copy">Copy command</button>
            </div>
          )}
        </div>
      )}
      {stage === 'agent-list' && <button type="button" data-tour="agent-add">Add agent</button>}
      {(stage === 'agent-form' || stage === 'agent-result') && (
        <div className="dialog-backdrop">
          {stage === 'agent-form' && (
            <>
              <input data-tour="agent-name" defaultValue="" aria-label="Internal name" />
              <input data-tour="agent-display" defaultValue="" aria-label="Display name" />
              <select data-tour="agent-machine" defaultValue="m-cloud" aria-label="Machine">
                <option value="m-cloud">cloud</option>
                <option value="m-1">my-mac</option>
              </select>
              <select data-tour="agent-runtime" defaultValue="claude" aria-label="Runtime">
                <option value="claude">claude</option>
                <option value="qoder">qoder</option>
              </select>
              <textarea data-tour="agent-description" defaultValue="" aria-label="Description" />
              <input data-tour="agent-model" defaultValue="" aria-label="Model" />
              <button type="button" data-tour="agent-create">Create agent</button>
            </>
          )}
          {stage === 'agent-result' && <div className="creation-result">created</div>}
        </div>
      )}
      <OnboardingTour computers={computers} agents={agents} currentUser={currentUser}
        activeView={activeView} onNavigate={onNavigate} restartSignal={restartSignal} />
    </I18nProvider>
  )
}

// 有状态包装：点「添加机器」真的打开新建对话框，验证「下一步」代点按钮的链路。
function InteractiveHarness(props) {
  const [stage, setStage] = useState('list')
  return <Harness activeView="machines" stage={stage} onAddMachine={() => setStage('form')} {...props} />
}

beforeEach(() => {
  localStorage.setItem('agora-language', 'en')
  // jsdom 没有真实布局，给锚点一个非零矩形让虚框可见。
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    top: 10, left: 100, width: 80, height: 40, right: 180, bottom: 50, x: 100, y: 10,
  })
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('OnboardingTour', () => {
  it('walks the full machine flow then the agents step', async () => {
    const onNavigate = vi.fn()
    const view = render(<Harness onNavigate={onNavigate} />)
    expect(screen.getByText('Step 1 of 15')).toBeInTheDocument()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Open Machines' }))
    expect(onNavigate).toHaveBeenCalledWith('machines')

    // 进入机器页 → 罩「添加机器」
    view.rerender(<Harness onNavigate={onNavigate} activeView="machines" stage="list" />)
    await vi.waitFor(() => expect(screen.getByText('Step 2 of 15')).toBeInTheDocument())
    expect(screen.getByText('Add a machine record')).toBeInTheDocument()

    // 打开新建对话框 → 罩机器名输入框
    view.rerender(<Harness onNavigate={onNavigate} activeView="machines" stage="form" />)
    await vi.waitFor(() => expect(screen.getByText('Step 3 of 15')).toBeInTheDocument())

    // 输入名字 → 罩「创建机器」
    fireEvent.change(screen.getByLabelText('Machine name'), { target: { value: 'my-mac' } })
    await vi.waitFor(() => expect(screen.getByText('Step 4 of 15')).toBeInTheDocument())

    // 创建完成出命令区 → 罩「复制命令」
    view.rerender(<Harness onNavigate={onNavigate} activeView="machines" stage="command" />)
    await vi.waitFor(() => expect(screen.getByText('Step 5 of 15')).toBeInTheDocument())

    // 点复制 → 终端执行提示步
    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }))
    await vi.waitFor(() => expect(screen.getByText('Step 6 of 15')).toBeInTheDocument())
    expect(screen.getByText('Run it on your machine')).toBeInTheDocument()

    // 「下一步」→ 罩 Agents 导航
    await userEvent.setup().click(screen.getByRole('button', { name: 'Next' }))
    expect(screen.getByText('Step 7 of 15')).toBeInTheDocument()
  }, 20_000)

  it('walks the agent form flow and finishes on creation', async () => {
    const view = render(<Harness activeView="agents" stage="agent-list" computers={[ownMachine]} />)
    // 已有机器 → 9 步 Agent 分支；进入 Agents 页自动到「新增 Agent」
    await vi.waitFor(() => expect(screen.getByText('Step 2 of 9')).toBeInTheDocument())
    expect(screen.getByText('Add an agent')).toBeInTheDocument()

    // 打开表单 → 内部名称
    view.rerender(<Harness activeView="agents" stage="agent-form" computers={[ownMachine]} />)
    await vi.waitFor(() => expect(screen.getByText('Step 3 of 9')).toBeInTheDocument())
    fireEvent.change(screen.getByLabelText('Internal name'), { target: { value: 'reviewer' } })
    await vi.waitFor(() => expect(screen.getByText('Step 4 of 9')).toBeInTheDocument())

    // 展示名
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: '评审员' } })
    await vi.waitFor(() => expect(screen.getByText('Step 5 of 9')).toBeInTheDocument())

    // 下拉选机器 → 运行时
    fireEvent.change(screen.getByLabelText('Machine'), { target: { value: 'm-1' } })
    await vi.waitFor(() => expect(screen.getByText('Step 6 of 9')).toBeInTheDocument())
    fireEvent.change(screen.getByLabelText('Runtime'), { target: { value: 'qoder' } })
    await vi.waitFor(() => expect(screen.getByText('Step 7 of 9')).toBeInTheDocument())

    // 描述 → 模型 → 创建按钮
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: '负责代码评审' } })
    await vi.waitFor(() => expect(screen.getByText('Step 8 of 9')).toBeInTheDocument())
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'provider/model' } })
    await vi.waitFor(() => expect(screen.getByText('Step 9 of 9')).toBeInTheDocument())
    expect(screen.getByText('Create the agent')).toBeInTheDocument()

    // 创建成功（表单被结果面板替换）→ 收尾并记忆
    view.rerender(<Harness activeView="agents" stage="agent-result" computers={[ownMachine]} />)
    await vi.waitFor(() => expect(screen.queryByText('Step 9 of 9')).not.toBeInTheDocument())
    cleanup()
    render(<Harness computers={[ownMachine]} />)
    expect(screen.queryByText('Step 1 of 9')).not.toBeInTheDocument()
  }, 20_000)

  it('closing the dialog at the run step advances to the agents step', async () => {
    const view = render(<Harness activeView="machines" stage="command" />)
    // 命令区已就绪时自动推进应直达复制步（跨步兜底），点复制进入终端执行步
    await vi.waitFor(() => expect(screen.getByText('Step 5 of 15')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }))
    await vi.waitFor(() => expect(screen.getByText('Step 6 of 15')).toBeInTheDocument())
    // 关闭对话框（点「完成」）→ 自动推进到 Agents 步
    view.rerender(<Harness activeView="machines" />)
    await vi.waitFor(() => expect(screen.getByText('Step 7 of 15')).toBeInTheDocument())
  }, 15_000)

  it('renders nothing once the user has a bound machine and an agent', () => {
    render(<Harness computers={[ownMachine]} agents={[agent]} />)
    expect(document.querySelector('.onboarding-tour-ring')).toBeNull()
    expect(screen.queryByText(/Step 1 of/)).not.toBeInTheDocument()
  })

  it('menu restart forces the full tour even when machine and agent exist', async () => {
    const view = render(<Harness computers={[ownMachine]} agents={[agent]} />)
    expect(document.querySelector('.onboarding-tour-ring')).toBeNull()
    view.rerender(<Harness computers={[ownMachine]} agents={[agent]} restartSignal={1} />)
    await vi.waitFor(() => expect(screen.getByText('Step 1 of 15')).toBeInTheDocument())
    // 跳过收尾后恢复门控：齐备账号不再自动弹出
    await userEvent.setup().click(screen.getByRole('button', { name: 'Skip for now' }))
    expect(screen.queryByText('Step 1 of 15')).not.toBeInTheDocument()
    cleanup()
    render(<Harness computers={[ownMachine]} agents={[agent]} />)
    expect(document.querySelector('.onboarding-tour-ring')).toBeNull()
  })

  it('shows six machine steps when only the machine is missing', () => {
    render(<Harness agents={[agent]} />)
    expect(screen.getByText('Step 1 of 6')).toBeInTheDocument()
  })

  it('Next on the add-machine step clicks the covered button instead of vanishing', async () => {
    render(<InteractiveHarness />)
    await vi.waitFor(() => expect(screen.getByText('Step 2 of 15')).toBeInTheDocument())
    await userEvent.setup().click(screen.getByRole('button', { name: 'Next' }))
    // 「下一步」代点「添加机器」→ 对话框打开 → 自动推进到起名步，引导不消失
    await vi.waitFor(() => expect(screen.getByText('Step 3 of 15')).toBeInTheDocument())
    expect(screen.getByLabelText('Machine name')).toBeInTheDocument()
  }, 15_000)

  it('restartSignal brings the tour back from step 1 after skipping', async () => {
    const view = render(<Harness />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Skip for now' }))
    expect(screen.queryByText('Step 1 of 15')).not.toBeInTheDocument()
    view.rerender(<Harness restartSignal={1} />)
    await vi.waitFor(() => expect(screen.getByText('Step 1 of 15')).toBeInTheDocument())
  })

  it('skip is remembered per user', async () => {
    render(<Harness />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Skip for now' }))
    expect(screen.queryByText('Step 1 of 15')).not.toBeInTheDocument()
    cleanup()
    render(<Harness />)
    expect(screen.queryByText('Step 1 of 15')).not.toBeInTheDocument()
    cleanup()
    render(<Harness currentUser={{ ...user, id: 'h-2' }} />)
    expect(screen.getByText('Step 1 of 15')).toBeInTheDocument()
  })
})