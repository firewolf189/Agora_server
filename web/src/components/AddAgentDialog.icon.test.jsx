import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import AddAgentDialog from './AddAgentDialog.jsx'
import { I18nProvider } from '../i18n.jsx'
import { api } from '../api.js'
import { DEFAULT_AGENT_AVATAR_URL, DEVIX_MACHINE_AVATAR_URL, FAM_MACHINE_AVATAR_URL } from '../avatars.js'

vi.mock('../api.js', () => ({ api: vi.fn() }))

const computers = [
  { id: 'c1', name: 'local', displayName: 'Local', status: 'online', online: true, runtimes: ['codex', 'qoder'] },
  { id: 'c2', name: 'devix-cloud', displayName: 'Devix云Agent', status: 'online', online: true, isCloud: true, runtimes: ['cloudagent'] },
  { id: 'c3', name: 'fam-host', displayName: 'FAM Machine', status: 'online', online: true, serverManaged: true, runtimes: ['fam'] },
]

function mockApi() {
  api.mockImplementation(async (path, options) => {
    if (path.includes('/models')) return { outcome: { kind: 'live' }, models: [{ id: 'm1' }], default: 'm1' }
    return {}
  })
}

function renderDialog(props = {}) {
  return render(
    <I18nProvider>
      <AddAgentDialog computers={computers} initialComputerId="c1" onClose={() => {}} onCreated={() => {}} {...props} />
    </I18nProvider>,
  )
}

beforeEach(() => {
  localStorage.setItem('agora-language', 'en')
  mockApi()
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.clearAllMocks()
})

// 「创建/编辑 Agent」里的 Machine/Runtime 下拉必须是自定义 IconSelect（带 logo），
// 而不是原生 <select>：原生 option 无法嵌 img，历史同步遗漏过一次。
it('renders machine dropdown as a combobox with per-option brand logo', async () => {
  renderDialog()
  const trigger = screen.getByRole('combobox', { name: 'Machine' })
  // 默认选中第一台本地机器，展示默认 logo。
  expect(trigger.querySelector('img')).toHaveAttribute('src', DEFAULT_AGENT_AVATAR_URL)

  fireEvent.click(trigger)
  const options = await screen.findByRole('listbox', { name: 'Machine' })
  const items = options.querySelectorAll('li[role="option"]')
  expect(items).toHaveLength(computers.length)
  // 本机：默认 logo2；Devix 云沙箱：devix.png；serverManaged：fam.png。
  expect(items[0].querySelector('img')).toHaveAttribute('src', DEFAULT_AGENT_AVATAR_URL)
  expect(items[1].querySelector('img')).toHaveAttribute('src', DEVIX_MACHINE_AVATAR_URL)
  expect(items[2].querySelector('img')).toHaveAttribute('src', FAM_MACHINE_AVATAR_URL)
  // 状态文案（Online/Offline 等）随选项一并渲染。
  expect(items[0].textContent).toMatch(/Online/)
})

it('renders runtime dropdown with each brand logo and switches on click', async () => {
  renderDialog()
  const trigger = screen.getByRole('combobox', { name: 'Runtime' })
  // 初始 runtime = 首台机器的第一个 runtime = codex。
  expect(trigger.querySelector('img')).toHaveAttribute('src', '/app/avatars/codex.svg')

  fireEvent.click(trigger)
  const listbox = await screen.findByRole('listbox', { name: 'Runtime' })
  const items = listbox.querySelectorAll('li[role="option"]')
  expect(items).toHaveLength(2)
  expect(items[0].querySelector('img')).toHaveAttribute('src', '/app/avatars/codex.svg')
  expect(items[1].querySelector('img')).toHaveAttribute('src', '/app/avatars/qoder.svg')

  fireEvent.click(items[1])
  await waitFor(() => {
    expect(screen.getByRole('combobox', { name: 'Runtime' }).querySelector('img'))
      .toHaveAttribute('src', '/app/avatars/qoder.svg')
  })
})
