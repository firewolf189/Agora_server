const JOIN_PATH = /^\/app\/join\/([A-Za-z0-9_-]+)\/?$/

export function readJoinToken(pathname = typeof window === 'undefined' ? '' : window.location.pathname) {
  const match = String(pathname || '').match(JOIN_PATH)
  return match ? match[1] : ''
}
