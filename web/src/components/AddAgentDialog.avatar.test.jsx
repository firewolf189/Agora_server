import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import AddAgentDialog from './AddAgentDialog.jsx'
import { I18nProvider } from '../i18n.jsx'
import { api } from '../api.js'
import { AGENT_AVATAR_PRESETS, DEFAULT_AGENT_AVATAR_URL } from '../avatars.js'

vi.mock('../api.js', () => ({ api: vi.fn() }))

const computers = [{ id: 'c1', name: 'local', displayName: 'Local', status: 'online', runtimes: ['pi'] }]
const agent = {
  id: 'a1', name: 'reviewer', displayName: 'Reviewer', description: '初始职责',
  computerId: 'c1', runtime: 'pi', model: 'm1', started: false,
  avatarUrl: '/app/avatars/avada_b3.png',
}

function mockApi() {
  api.mockImplementation(async (path, options) => {
    if (path.includes('/models')) return { outcome: { kind: 'live' }, models: [{ id: 'm1' }], default: 'm1' }
    if (options?.method === 'POST') return { agent: { ...agent, name: 'new_agent' }, startResult: null }
    if (options?.method === 'PATCH') return { ok: true, configSaved: true, restartRequired: false, agent }
    return { agents: [] }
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

it('offers five preset avatars, defaults to logo2, and submits the picked avatar on create', async () => {
  renderDialog()
  const picker = screen.getByRole('group', { name: 'Avatar' })
  const options = picker.querySelectorAll('button.avatar-option[aria-pressed]')
  expect(options).toHaveLength(AGENT_AVATAR_PRESETS.length)
  expect(options[0]).toHaveAttribute('aria-pressed', 'true')
  expect(options[0].querySelector('img')).toHaveAttribute('src', DEFAULT_AGENT_AVATAR_URL)

  fireEvent.click(options[1])
  expect(options[1]).toHaveAttribute('aria-pressed', 'true')
  expect(options[0]).toHaveAttribute('aria-pressed', 'false')

  fireEvent.change(screen.getByLabelText('Internal name'), { target: { value: 'new_agent' } })
  fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'New Agent' } })
  fireEvent.change(screen.getByLabelText(/Description/), { target: { value: '职责描述' } })
  await waitFor(() => expect(screen.getByLabelText('Model')).toHaveValue('m1'))
  fireEvent.click(screen.getByRole('button', { name: 'Create agent' }))
  await waitFor(() => {
    const call = api.mock.calls.find(([path, options]) => path === '/api/agents' && options?.method === 'POST')
    expect(call).toBeTruthy()
    expect(JSON.parse(call[1].body).avatarUrl).toBe(AGENT_AVATAR_PRESETS[1])
  })
})

it('echoes the saved avatar when editing and saves an avatar change without requiring a restart', async () => {
  renderDialog({ agent })
  const picker = screen.getByRole('group', { name: 'Avatar' })
  const options = picker.querySelectorAll('button.avatar-option[aria-pressed]')
  const savedIndex = AGENT_AVATAR_PRESETS.indexOf(agent.avatarUrl)
  expect(options[savedIndex]).toHaveAttribute('aria-pressed', 'true')

  fireEvent.click(options[4])
  // 仅换头像不算运行配置变更：主按钮仍是普通保存，不出现“保存并重启”。
  expect(screen.getByRole('button', { name: 'Save changes' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Save and restart agent' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  await waitFor(() => {
    const call = api.mock.calls.find(([path, options]) => path === '/api/agents/a1' && options?.method === 'PATCH')
    expect(call).toBeTruthy()
    const body = JSON.parse(call[1].body)
    expect(body.avatarUrl).toBe(AGENT_AVATAR_PRESETS[4])
    expect(body.restart).toBe(false)
  })
})