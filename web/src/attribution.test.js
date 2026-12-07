import { afterEach, describe, expect, it } from 'vitest'
import {
  ATTRIBUTION_STORAGE_KEY,
  ATTRIBUTION_TTL_MS,
  attributionFromUrl,
  clearAttribution,
  collectAttribution,
} from './attribution.js'

function fakeWindow({ search = '', pathname = '/app/' } = {}) {
  return { localStorage: window.localStorage, location: { search, pathname } }
}

describe('attribution', () => {
  afterEach(() => clearAttribution())

  it('parses utm / invite / ref from the URL', () => {
    expect(attributionFromUrl('?utm_source=zhihu&utm_campaign=launch&invite=abc&ref=v2ex.com')).toEqual({
      utmSource: 'zhihu',
      utmCampaign: 'launch',
      inviteCode: 'abc',
      referrer: 'v2ex.com',
    })
    expect(attributionFromUrl('')).toEqual({})
  })

  it('merges URL over stored values and keeps the first landing path', () => {
    window.localStorage.setItem(
      ATTRIBUTION_STORAGE_KEY,
      JSON.stringify({ utmSource: 'old', landingPath: '/en', at: Date.now() }),
    )
    const value = collectAttribution(fakeWindow({ search: '?utm_source=new', pathname: '/app/' }))
    expect(value).toEqual({ utmSource: 'new', landingPath: '/en' })
  })

  it('falls back to the stored value when the URL has no params', () => {
    window.localStorage.setItem(
      ATTRIBUTION_STORAGE_KEY,
      JSON.stringify({ utmSource: 'zhihu', landingPath: '/', at: Date.now() }),
    )
    expect(collectAttribution(fakeWindow())).toEqual({ utmSource: 'zhihu', landingPath: '/' })
  })

  it('drops expired storage and returns null without attribution', () => {
    window.localStorage.setItem(
      ATTRIBUTION_STORAGE_KEY,
      JSON.stringify({ utmSource: 'zhihu', landingPath: '/', at: Date.now() - ATTRIBUTION_TTL_MS - 1 }),
    )
    expect(collectAttribution(fakeWindow())).toBeNull()
    expect(window.localStorage.getItem(ATTRIBUTION_STORAGE_KEY)).toBeNull()
  })

  it('uses the current pathname when nothing was stored', () => {
    expect(collectAttribution(fakeWindow({ pathname: '/app/' }))).toBeNull()
    window.localStorage.setItem(
      ATTRIBUTION_STORAGE_KEY,
      JSON.stringify({ utmSource: 'zhihu', at: Date.now() }),
    )
    expect(collectAttribution(fakeWindow({ pathname: '/app/' }))).toEqual({
      utmSource: 'zhihu',
      landingPath: '/app/',
    })
  })

  it('clears the stored attribution after registration', () => {
    window.localStorage.setItem(ATTRIBUTION_STORAGE_KEY, JSON.stringify({ utmSource: 'zhihu', at: Date.now() }))
    clearAttribution()
    expect(window.localStorage.getItem(ATTRIBUTION_STORAGE_KEY)).toBeNull()
  })
})
