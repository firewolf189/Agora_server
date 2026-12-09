import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n.jsx'
import AttachmentList from './AttachmentList.jsx'
import { resetInlineImageCache } from '../inlineImageCache.js'

const markdown = {
  id: 'attachment-markdown', filename: 'design.md', mimeType: 'text/markdown', sizeBytes: 128,
}
const image = {
  id: 'attachment-image', filename: 'preview.png', mimeType: 'image/png', sizeBytes: 2048,
}

function renderAttachments(attachments) {
  return render(<I18nProvider><AttachmentList attachments={attachments} /></I18nProvider>)
}

beforeEach(() => {
  localStorage.setItem('agora-language', 'en')
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('message attachments', () => {
  it('loads Markdown only for an explicit preview and keeps a download action', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => '# Design\n\n**Ready for review**',
    })
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    renderAttachments([markdown])

    expect(fetchMock).not.toHaveBeenCalled()
    expect(screen.getByRole('link', { name: 'Download design.md' })).toHaveAttribute(
      'href', '/api/attachments/attachment-markdown',
    )
    await user.click(screen.getByRole('button', { name: 'Preview design.md' }))

    const dialog = await screen.findByRole('dialog', { name: 'design.md' })
    expect(await within(dialog).findByRole('heading', { name: 'Design' })).toBeInTheDocument()
    expect(within(dialog).getByText('Ready for review')).toHaveProperty('tagName', 'STRONG')
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/attachments/attachment-markdown?disposition=inline',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
    await user.click(within(dialog).getByRole('button', { name: 'Close attachment preview' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('previews supported images without fetching their bytes as text', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    renderAttachments([image])

    await user.click(screen.getByRole('button', { name: 'Preview preview.png' }))

    const dialog = screen.getByRole('dialog', { name: 'preview.png' })
    expect(within(dialog).getByRole('img', { name: 'preview.png' })).toHaveAttribute(
      'src', '/api/attachments/attachment-image?disposition=inline',
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('previews large photos up to 20MB and keeps download-only above that', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    renderAttachments([
      { id: 'photo', filename: 'photo.jpg', mimeType: 'image/jpeg', sizeBytes: 3 * 1024 * 1024 },
      { id: 'huge', filename: 'huge.png', mimeType: 'image/png', sizeBytes: 20 * 1024 * 1024 + 1 },
    ])

    // Phone photos routinely exceed the old 2MB ceiling: preview must stay available.
    await user.click(screen.getByRole('button', { name: 'Preview photo.jpg' }))
    const dialog = screen.getByRole('dialog', { name: 'photo.jpg' })
    expect(within(dialog).getByRole('img', { name: 'photo.jpg' })).toHaveAttribute(
      'src', '/api/attachments/photo?disposition=inline',
    )
    expect(fetchMock).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: 'Close attachment preview' }))

    expect(screen.queryByRole('button', { name: 'Preview huge.png' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Download huge.png' })).toHaveAttribute('download', 'huge.png')
  })

  it('offers download only for oversized HTML and text attachments', () => {
    renderAttachments([
      { id: 'html', filename: 'game.html', mimeType: 'text/html', sizeBytes: 5 * 1024 * 1024 + 1 },
      { id: 'large', filename: 'large.txt', mimeType: 'text/plain', sizeBytes: 3 * 1024 * 1024 },
    ])

    expect(screen.queryByRole('button', { name: /Preview/ })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Download game.html' })).toHaveAttribute('download', 'game.html')
    expect(screen.getByRole('link', { name: 'Download large.txt' })).toHaveAttribute('download', 'large.txt')
  })

  it('previews HTML in a scripts-only sandboxed iframe without fetching its bytes', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    renderAttachments([
      { id: 'report', filename: 'report.html', mimeType: 'text/html', sizeBytes: 5 * 1024 * 1024 },
    ])

    await user.click(screen.getByRole('button', { name: 'Preview report.html' }))

    const dialog = screen.getByRole('dialog', { name: 'report.html' })
    const iframe = within(dialog).getByTitle('report.html')
    expect(iframe).toHaveProperty('tagName', 'IFRAME')
    expect(iframe).toHaveAttribute('sandbox', 'allow-scripts')
    expect(iframe).toHaveAttribute('src', '/api/attachments/report?disposition=inline')
    expect(fetchMock).not.toHaveBeenCalled()

    const openTab = within(dialog).getByRole('link', { name: 'Open in new tab' })
    expect(openTab).toHaveAttribute('href', '/api/attachments/report?disposition=inline')
    expect(openTab).toHaveAttribute('target', '_blank')
    expect(openTab).toHaveAttribute('rel', 'noopener')
    expect(within(dialog).getByRole('link', { name: 'Download' })).toHaveAttribute(
      'href', '/api/attachments/report',
    )
  })

  it('previews legacy octet-stream .html attachments via extension fallback', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    renderAttachments([
      { id: 'legacy', filename: 'old-report.HTM', mimeType: 'application/octet-stream', sizeBytes: 4096 },
    ])

    await user.click(screen.getByRole('button', { name: 'Preview old-report.HTM' }))

    const dialog = screen.getByRole('dialog', { name: 'old-report.HTM' })
    expect(within(dialog).getByTitle('old-report.HTM')).toHaveAttribute('sandbox', 'allow-scripts')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('shows a recoverable error when a text preview cannot be loaded', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404 }))
    const user = userEvent.setup()
    renderAttachments([markdown])

    await user.click(screen.getByRole('button', { name: 'Preview design.md' }))

    const dialog = await screen.findByRole('dialog', { name: 'design.md' })
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Unable to load attachment preview.')
    expect(within(dialog).getByRole('link', { name: 'Download' })).toBeInTheDocument()
  })
})

describe('inline chat images', () => {
  function blobResponse() {
    return { ok: true, blob: async () => new Blob([new Uint8Array(8)], { type: 'image/png' }) }
  }

  function renderInline(attachments) {
    return render(<I18nProvider><AttachmentList attachments={attachments} inlineImages /></I18nProvider>)
  }

  beforeEach(() => {
    // jsdom 没有 objectURL 实现；缓存是模块级的，用例间必须清空。
    URL.createObjectURL = vi.fn(() => `blob:mock-${Math.random().toString(36).slice(2)}`)
    URL.revokeObjectURL = vi.fn()
    resetInlineImageCache()
  })

  afterEach(() => {
    resetInlineImageCache()
    delete URL.createObjectURL
    delete URL.revokeObjectURL
  })

  it('renders a small image inline and opens the full preview on click', async () => {
    const fetchMock = vi.fn().mockResolvedValue(blobResponse())
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    renderInline([image])

    const inline = await screen.findByRole('img', { name: 'preview.png' })
    expect(inline.getAttribute('src')).toMatch(/^blob:/)
    expect(fetchMock).toHaveBeenCalledWith('/api/attachments/attachment-image?disposition=inline')

    await user.click(screen.getByRole('button', { name: 'Preview preview.png' }))
    const dialog = screen.getByRole('dialog', { name: 'preview.png' })
    expect(within(dialog).getByRole('img', { name: 'preview.png' })).toHaveAttribute(
      'src', '/api/attachments/attachment-image?disposition=inline',
    )
  })

  it('keeps cards by default and for oversized or non-image attachments', async () => {
    const fetchMock = vi.fn().mockResolvedValue(blobResponse())
    vi.stubGlobal('fetch', fetchMock)

    // 默认（文件面板口径）：不内联、不下载任何字节。
    const { unmount } = renderAttachments([image])
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Preview preview.png' })).toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()
    unmount()

    // 内联开启：>5MB 大图与非图片仍走卡片。
    renderInline([
      image,
      { id: 'big', filename: 'big.png', mimeType: 'image/png', sizeBytes: 6 * 1024 * 1024 },
      markdown,
    ])
    await screen.findByRole('img', { name: 'preview.png' })
    expect(screen.getAllByRole('img')).toHaveLength(1)
    expect(screen.getByRole('link', { name: 'Download big.png' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Preview design.md' })).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('falls back to a card when the inline download fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500 }))
    renderInline([image])

    expect(await screen.findByRole('button', { name: 'Preview preview.png' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Download preview.png' })).toBeInTheDocument()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })

  it('reuses the cached blob across remounts despite no-store responses', async () => {
    const fetchMock = vi.fn().mockResolvedValue(blobResponse())
    vi.stubGlobal('fetch', fetchMock)

    const first = renderInline([image])
    await screen.findByRole('img', { name: 'preview.png' })
    first.unmount()

    renderInline([image])
    await screen.findByRole('img', { name: 'preview.png' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('evicts the oldest cached blobs beyond the entry cap', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(blobResponse()))
    const many = Array.from({ length: 25 }, (_, index) => ({
      id: `img-${index}`, filename: `img-${index}.png`, mimeType: 'image/png', sizeBytes: 64,
    }))
    renderInline(many)

    await screen.findByRole('img', { name: 'img-24.png' })
    // 25 张超过 24 张上限：最旧的一张被逐出并 revoke。
    expect(URL.revokeObjectURL).toHaveBeenCalled()
  })
})
