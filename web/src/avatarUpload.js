import { api } from './api.js'

// 上传前归一化：居中裁方 → 220×220 PNG（与预设头像同规格），
// 服务端只收 ≤1MiB 的 PNG/JPEG/WebP，归一化后必然达标。
export const AVATAR_OUTPUT_SIZE = 220
export const MAX_AVATAR_INPUT_BYTES = 8 * 1024 * 1024
const ACCEPTED_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])

function uploadError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

export async function uploadAvatarFile(file) {
  if (!file) throw uploadError('no_file', 'No image selected.')
  if (!ACCEPTED_TYPES.has(file.type)) {
    throw uploadError('unsupported_type', 'Only PNG, JPEG, or WebP images are supported.')
  }
  if (file.size > MAX_AVATAR_INPUT_BYTES) {
    throw uploadError('too_large', 'Image is too large (max 8 MB).')
  }
  let bitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    throw uploadError('decode_failed', 'The image could not be processed.')
  }
  const canvas = document.createElement('canvas')
  canvas.width = AVATAR_OUTPUT_SIZE
  canvas.height = AVATAR_OUTPUT_SIZE
  const side = Math.min(bitmap.width, bitmap.height)
  const sx = (bitmap.width - side) / 2
  const sy = (bitmap.height - side) / 2
  canvas.getContext('2d').drawImage(bitmap, sx, sy, side, side, 0, 0, AVATAR_OUTPUT_SIZE, AVATAR_OUTPUT_SIZE)
  bitmap.close()
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
  if (!blob) throw uploadError('encode_failed', 'The image could not be processed.')
  const form = new FormData()
  form.append('file', blob, 'avatar.png')
  const result = await api('/api/avatars', { method: 'POST', body: form })
  return result.url
}