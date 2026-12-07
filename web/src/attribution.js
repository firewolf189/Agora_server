// 注册来源归因：URL 参数优先于首页写入的 localStorage（30 天有效），
// 归一化只在服务端做，这里只负责收集原始值随注册请求一起提交。
const STORAGE_KEY = 'agora-attribution'
const TTL_MS = 30 * 24 * 60 * 60 * 1000

const UTM_PARAMS = {
  utm_source: 'utmSource',
  utm_medium: 'utmMedium',
  utm_campaign: 'utmCampaign',
  utm_content: 'utmContent',
  utm_term: 'utmTerm',
}

function resolveWindow(win) {
  return win || (typeof window === 'undefined' ? null : window)
}

function readStored(win) {
  try {
    const raw = win.localStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const value = JSON.parse(raw)
    if (!value || typeof value.at !== 'number' || Date.now() - value.at > TTL_MS) {
      win.localStorage.removeItem(STORAGE_KEY)
      return null
    }
    return value
  } catch {
    return null
  }
}

export function attributionFromUrl(search) {
  const params = new URLSearchParams(search || '')
  const result = {}
  for (const [param, field] of Object.entries(UTM_PARAMS)) {
    const value = params.get(param)
    if (value) result[field] = value
  }
  const invite = params.get('invite')
  if (invite) result.inviteCode = invite
  const ref = params.get('ref')
  if (ref) result.referrer = ref
  return result
}

export function collectAttribution(win = resolveWindow()) {
  if (!win) return null
  const stored = readStored(win)
  const fromUrl = attributionFromUrl(win.location?.search || '')
  const merged = { ...(stored || {}), ...fromUrl }
  delete merged.at
  if (!Object.keys(merged).length) return null
  if (!merged.landingPath) merged.landingPath = win.location?.pathname || '/'
  return merged
}

export function clearAttribution(win = resolveWindow()) {
  try {
    win?.localStorage?.removeItem(STORAGE_KEY)
  } catch {
    // 隐私模式忽略
  }
}

export { STORAGE_KEY as ATTRIBUTION_STORAGE_KEY, TTL_MS as ATTRIBUTION_TTL_MS }
