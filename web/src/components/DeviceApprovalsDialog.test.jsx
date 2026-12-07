import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import DeviceApprovalsDialog from './DeviceApprovalsDialog.jsx'
import { I18nProvider } from '../i18n.jsx'
import { api } from '../api.js'

vi.mock('../api.js', () => ({ api: vi.fn() }))

function renderDialog(props = {}) {
  return render(
    <I18nProvider>
      <DeviceApprovalsDialog onClose={vi.fn()} {...props} />
    </I18nProvider>,
  )
}

beforeEach(() => {
  api.mockReset()
  api.mockImplementation(async (path, options = {}) => {
    if (path === '/api/auth/device/requests') {
      return { requests: [{ userCode: 'ABCD-5545', expiresIn: 120 }] }
    }
    if (path === '/api/auth/device/approve' && options.method === 'POST') return { ok: true }
    throw new Error(`unexpected api call: ${path}`)
  })
})
afterEach(() => { cleanup() })

describe('DeviceApprovalsDialog link prefill', () => {
  it('prefills the code from the device link and highlights the matching request', async () => {
    renderDialog({ initialCode: 'ABCD-5545' })
    expect(screen.getByLabelText('输入用户码')).toHaveValue('ABCD-5545')
    const row = await screen.findByText('ABCD-5545')
    expect(row.closest('li')).toHaveClass('device-request-match')
  })

  it('approves the linked request with one click', async () => {
    renderDialog({ initialCode: 'ABCD-5545' })
    const row = await screen.findByText('ABCD-5545')
    fireEvent.click(within(row.closest('li')).getByRole('button', { name: '批准' }))
    await waitFor(() => expect(api).toHaveBeenCalledWith('/api/auth/device/approve', {
      method: 'POST',
      body: JSON.stringify({ userCode: 'ABCD-5545' }),
    }))
    expect(await screen.findByText('已批准 ABCD-5545。')).toBeInTheDocument()
  })

  it('marks a typed code as a manual approval for the cross-device path', async () => {
    renderDialog()
    await screen.findByText('ABCD-5545')
    fireEvent.change(screen.getByLabelText('输入用户码'), { target: { value: 'WXYZ-2345' } })
    const buttons = screen.getAllByRole('button', { name: '批准' })
    fireEvent.click(buttons[buttons.length - 1])
    await waitFor(() => expect(api).toHaveBeenCalledWith('/api/auth/device/approve', {
      method: 'POST',
      body: JSON.stringify({ userCode: 'WXYZ-2345', manual: true }),
    }))
  })

  it('explains when the linked code has no pending request', async () => {
    renderDialog({ initialCode: 'ABCD-9999' })
    expect(await screen.findByText(/没有与 ABCD-9999 匹配的待授权请求/)).toBeInTheDocument()
    expect(screen.queryByText('ABCD-5545').closest('li')).not.toHaveClass('device-request-match')
  })
})