const SHARE_PATH = /^\/app\/share\/([A-Za-z0-9_-]+)\/?$/

export function readShareToken(pathname = typeof window === 'undefined' ? '' : window.location.pathname) {
  const match = String(pathname || '').match(SHARE_PATH)
  return match ? match[1] : ''
}
