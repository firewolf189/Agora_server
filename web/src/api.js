import { clearToken, getToken, UNAUTHORIZED_EVENT } from './authToken.js'

// 401 on these endpoints is a form error (wrong credentials / wrong current
// password), not an expired session, so it must not sign the user out.
const AUTH_FORM_PATHS = /^\/api\/auth\/(login|register|password)(\?|$)/

export async function api(path, options = {}) {
  const token = getToken()
  // 网络层瞬态挂起（终端安全过滤/半开连接）时 fetch 会永久 pending，
  // 表现为按钮无限转圈。30s 超时把挂起变成可诊断的明确报错。
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000)
  let response
  try {
    response = await fetch(path, {
      ...options,
      signal: controller.signal,
      headers: {
        // FormData must keep the browser-generated multipart boundary.
        ...options.body && !(options.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {},
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...options.headers,
      },
    })
  } catch (cause) {
    if (controller.signal.aborted) {
      const error = new Error('网络请求超时（30s）：服务端可能正常但本机网络路径挂起，请检查网络/终端安全软件后重试')
      error.code = 'network_timeout'
      throw error
    }
    // 浏览器原生网络错误是英文 TypeError（Failed to fetch），换成可本地化的错误码。
    const error = new Error('Network request failed. Check your connection and retry.')
    error.code = 'network_error'
    error.cause = cause
    throw error
  } finally {
    clearTimeout(timer)
  }
  const text = await response.text()
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = { message: text }
  }
  if (!response.ok) {
    if (response.status === 401 && !AUTH_FORM_PATHS.test(path)) {
      clearToken()
      window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT))
    }
    const error = new Error(data?.message || data?.code || `Request failed (${response.status})`)
    error.code = data?.code
    error.status = response.status
    throw error
  }
  return data
}
