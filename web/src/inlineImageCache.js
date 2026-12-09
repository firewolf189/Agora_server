// 聊天内联图片的 objectURL LRU 缓存。服务端附件响应是 Cache-Control: private,
// no-store，浏览器不缓存；切频道再切回会重下全量字节。模块级缓存兜住最近看过
// 的内联图，逐出时 revoke 释放。独立成模块避免组件文件混出非组件导出。
const INLINE_CACHE_MAX_ENTRIES = 24
const INLINE_CACHE_MAX_BYTES = 64 * 1024 * 1024

const inlineBlobCache = new Map()
const inlineBlobPending = new Map()
let inlineCacheBytes = 0

function evictInlineCache() {
  while (inlineBlobCache.size > INLINE_CACHE_MAX_ENTRIES || inlineCacheBytes > INLINE_CACHE_MAX_BYTES) {
    let oldest = null
    for (const [id, entry] of inlineBlobCache) {
      if (!oldest || entry.used < oldest.entry.used) oldest = { id, entry }
    }
    if (!oldest) break
    URL.revokeObjectURL(oldest.entry.url)
    inlineCacheBytes -= oldest.entry.size
    inlineBlobCache.delete(oldest.id)
  }
}

export function acquireInlineBlob(id, url) {
  const cached = inlineBlobCache.get(id)
  if (cached) {
    cached.used = Date.now()
    return Promise.resolve(cached.url)
  }
  // 同一附件的并发挂载（如 React StrictMode 双调用）共享一次下载。
  if (inlineBlobPending.has(id)) return inlineBlobPending.get(id)
  const task = fetch(url)
    .then(async (response) => {
      if (!response.ok) throw new Error(`Request failed (${response.status})`)
      const blob = await response.blob()
      const objectUrl = URL.createObjectURL(blob)
      inlineBlobCache.set(id, { url: objectUrl, size: blob.size, used: Date.now() })
      inlineCacheBytes += blob.size
      evictInlineCache()
      return objectUrl
    })
    .finally(() => inlineBlobPending.delete(id))
  inlineBlobPending.set(id, task)
  return task
}

// 仅供测试：清空模块级缓存，避免用例间互相命中。
export function resetInlineImageCache() {
  for (const entry of inlineBlobCache.values()) URL.revokeObjectURL(entry.url)
  inlineBlobCache.clear()
  inlineBlobPending.clear()
  inlineCacheBytes = 0
}