export function safeMarkdownUrl(value) {
  const url = String(value || '').trim()
  if (!url) return ''
  if (/^(?:\/|#|\?)/.test(url)) return url
  try {
    const parsed = new URL(url)
    return ['http:', 'https:', 'mailto:'].includes(parsed.protocol) ? url : ''
  } catch {
    return ''
  }
}
