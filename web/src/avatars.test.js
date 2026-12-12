import { describe, expect, it } from 'vitest'
import {
  DEFAULT_AGENT_AVATAR_URL,
  DEVIX_MACHINE_AVATAR_URL,
  FAM_MACHINE_AVATAR_URL,
  agentAvatarSrc,
  machineAvatarSrc,
} from './avatars.js'

describe('machineAvatarSrc', () => {
  it('Devix 云沙箱用 Devix 平台 logo', () => {
    expect(machineAvatarSrc({ isCloud: true, serverManaged: true })).toBe(DEVIX_MACHINE_AVATAR_URL)
  })

  it('FAM 托管平台用 FAM 平台 logo', () => {
    expect(machineAvatarSrc({ isCloud: false, serverManaged: true })).toBe(FAM_MACHINE_AVATAR_URL)
  })

  it('本地与普通机器回落默认 logo2', () => {
    expect(machineAvatarSrc({ id: 'local', serverManaged: false })).toBe(DEFAULT_AGENT_AVATAR_URL)
    expect(machineAvatarSrc({})).toBe(DEFAULT_AGENT_AVATAR_URL)
    expect(machineAvatarSrc(null)).toBe(DEFAULT_AGENT_AVATAR_URL)
  })
})

describe('agentAvatarSrc', () => {
  it('有头像用成员头像，缺失回落默认 logo', () => {
    expect(agentAvatarSrc({ avatarUrl: '/app/avatars/avada_b1.png' })).toBe('/app/avatars/avada_b1.png')
    expect(agentAvatarSrc({})).toBe(DEFAULT_AGENT_AVATAR_URL)
    expect(agentAvatarSrc(null)).toBe(DEFAULT_AGENT_AVATAR_URL)
  })
})