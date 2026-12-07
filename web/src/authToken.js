// Session token shared by api.js (Authorization header) and by SSE / attachment
// URLs (?token=). It lives in its own module so the test mocks of api.js
// (which only export `api`) do not erase these helpers.
export const TOKEN_STORAGE_KEY = 'agora-token'
export const UNAUTHORIZED_EVENT = 'agora:unauthorized'

export function getToken() {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) || null
  } catch {
    return null
  }
}

export function setToken(token) {
  try {
    localStorage.setItem(TOKEN_STORAGE_KEY, token)
  } catch { /* private mode: the session simply is not persisted */ }
}

export function clearToken() {
  try {
    localStorage.removeItem(TOKEN_STORAGE_KEY)
  } catch { /* ignore */ }
}

// EventSource, <img> and <a download> cannot send an Authorization header, so
// they carry the session as a query parameter instead. Without a stored token
// the URL is returned unchanged.
export function withToken(url) {
  const token = getToken()
  if (!token) return url
  return `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`
}