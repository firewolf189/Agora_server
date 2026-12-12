import { describe, expect, it } from 'vitest'
import { readShareToken } from './shareToken.js'

describe('readShareToken', () => {
  it('extracts the share token from the landing path', () => {
    expect(readShareToken('/app/share/abc_123-XYZ')).toBe('abc_123-XYZ')
    expect(readShareToken('/app/share/abc123/')).toBe('abc123')
  })

  it('ignores unrelated paths and malformed tokens', () => {
    expect(readShareToken('/app/chat/all')).toBe('')
    expect(readShareToken('/app/share/')).toBe('')
    expect(readShareToken('/app/share/a/b')).toBe('')
    expect(readShareToken('')).toBe('')
  })
})
