import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useI18n } from '../i18n.jsx'

function readDismissed(key) {
  try { return localStorage.getItem(key) === '1' } catch { return false }
}

// 机器分支 6 步：导航 → 添加机器 → 起名 → 创建 → 复制命令 → 去终端执行；
// Agent 分支 9 步：导航 → 新增 Agent → 内部名称 → 展示名 → 选机器 → 运行时
// → 描述 → 模型 → 创建。锚点用 data-tour 标记在真实控件上（「继续绑定」
// 对话框复用 machine-copy/machine-run 两个锚点，中断后可续接）。
const MACHINE_STEPS = [
  { key: 'machines', nav: 'machines', title: 'Bind a machine', body: 'Click to open Machines and bind your machine', action: 'Open Machines' },
  { key: 'machine-add', title: 'Add a machine record', body: 'Click "Add machine" to create a machine record.', whenAnchors: ['machine-name', 'machine-copy'], actionClick: true },
  { key: 'machine-name', title: 'Name your machine', body: 'Type a name for the machine, e.g. my-macbook.', advanceOn: 'value', whenAnchors: ['machine-copy'] },
  { key: 'machine-create', title: 'Create the machine', body: 'Click "Create machine" to generate the install command.', whenAnchors: ['machine-copy'] },
  { key: 'machine-copy', title: 'Copy the install command', body: 'Click "Copy command" to copy the one-command install.', eventAdvance: 'click' },
  { key: 'machine-run', title: 'Run it on your machine', body: 'Paste the command into a terminal on your machine and run it. Keep this dialog open until the machine shows online, then click Done.', nextPrimary: true },
]
const AGENT_STEPS = [
  { key: 'agents', nav: 'agents', title: 'Create your first agent', body: 'Click to open Agents and create your first agent', action: 'Open Agents' },
  { key: 'agent-add', title: 'Add an agent', body: 'Click "Add agent" to open the creation form.', whenAnchors: ['agent-name'], actionClick: true },
  { key: 'agent-name', title: 'Internal name', body: 'Type a unique internal name, e.g. reviewer.', advanceOn: 'value' },
  { key: 'agent-display', title: 'Display name', body: 'Type the display name shown in chat.', advanceOn: 'value' },
  { key: 'agent-machine', title: 'Pick your machine', body: 'Select the machine you just bound from the dropdown.', eventAdvance: 'change' },
  { key: 'agent-runtime', title: 'Pick a runtime', body: 'Choose the runtime reported by that machine.', eventAdvance: 'change' },
  { key: 'agent-description', title: 'Describe the agent', body: 'Describe its role and responsibilities. This becomes the agent prompt.', advanceOn: 'value' },
  { key: 'agent-model', title: 'Pick a model', body: 'Pick a detected model or type provider/model.', advanceOn: 'value' },
  { key: 'agent-create', title: 'Create the agent', body: 'Click "Create agent" to finish.', advanceOn: 'gone' },
]

function anchor(key) {
  return document.querySelector(`[data-tour="${key}"]`)
    || (key === 'agents' || key === 'machines' ? document.querySelector('[data-tour="resources"]') : null)
}

// 每一步的自动推进判定（300ms 轮询评估）；点击/下拉步另挂锚点事件监听，
// 终端执行步靠「下一步」或关闭对话框收尾。判定都带跨步兜底，用户操作快于
// 轮询或中途关对话框也不会卡死。
function shouldAdvance(step, activeView) {
  if (step.nav) return activeView === step.nav
  if (step.whenAnchors?.some((key) => anchor(key))) return true
  if (step.advanceOn === 'value') {
    const el = anchor(step.key)
    return Boolean(el && el.value.trim())
  }
  if (step.advanceOn === 'gone') return !anchor(step.key)
  const dialogOpen = Boolean(document.querySelector('.dialog-backdrop'))
  if (step.key === 'machine-copy' || step.key === 'machine-run') {
    return !dialogOpen && !anchor(step.key)
  }
  // Agent 表单步：创建结果已出现（表单被替换）或对话框已关闭 → 直接收尾。
  if (step.key.startsWith('agent-') && step.key !== 'agent-add') {
    return Boolean(document.querySelector('.creation-result')) || !dialogOpen
  }
  return false
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), Math.max(min, max))
}

// 存量用户的轻量引导：不占版面，用一个移动的虚线框依次罩住真实控件，
// 旁边跟一个小气泡。机器/Agent 齐备后自动不再出现；「暂时跳过」按用户 id
// 记忆关闭（独立于旧版提示卡的记忆键）。
export default function OnboardingTour({ computers, agents, currentUser, activeView, onNavigate, restartSignal = 0 }) {
  const { t } = useI18n()
  // 记忆键随引导形态版本化（v4=15 步全链路 + 下一步代点/菜单重开）：跳过旧形态的用户仍应看到新形态。
  const dismissKey = currentUser ? `agora-onboarding-tour-v4-dismissed:${currentUser.id}` : null
  const [dismissed, setDismissed] = useState(() => (dismissKey ? readDismissed(dismissKey) : false))
  const [stepIndex, setStepIndex] = useState(0)
  // 菜单主动重开时强制走完整引导：机器/Agent 齐备的账号 steps 会收缩为空，
  // 若仍按自动弹出的门控走，点「新手引导」将没有任何反应。
  const [forced, setForced] = useState(false)
  const [rect, setRect] = useState(null)
  const advanceRef = useRef(() => {})
  const lastSignal = useRef(restartSignal)

  // 共享虚拟机（serverManaged）不算「绑定机器」；pending（attached=false）也不算。
  const ownMachine = Boolean(currentUser) && computers.some((computer) => computer.ownerId === currentUser.id
    && computer.attached && !computer.serverManaged)
  const hasAgent = agents.length > 0
  const steps = forced
    ? [...MACHINE_STEPS, ...AGENT_STEPS]
    : [...(ownMachine ? [] : MACHINE_STEPS), ...(hasAgent ? [] : AGENT_STEPS)]
  const index = Math.min(stepIndex, steps.length - 1)
  const step = steps[index] || null
  const visible = Boolean(currentUser && !dismissed && step)
  const stepKey = step?.key || ''

  function finish() {
    try { localStorage.setItem(dismissKey, '1') } catch { /* 存储不可用时仅本次隐藏 */ }
    setDismissed(true)
    setForced(false)
  }
  function advance() {
    if (index >= steps.length - 1) finish()
    else setStepIndex(index + 1)
  }
  advanceRef.current = advance

  // 用户菜单「新手引导」入口：信号变化时清掉关闭记忆并强制从头走完整引导。
  useEffect(() => {
    if (restartSignal === lastSignal.current) return
    lastSignal.current = restartSignal
    try { localStorage.removeItem(dismissKey) } catch { /* 存储不可用时忽略 */ }
    setDismissed(false)
    setForced(true)
    setStepIndex(0)
  }, [restartSignal, dismissKey])

  // 定位 + 推进共用一个 300ms 轮询：跟随锚点矩形（resize/滚动即时重测），
  // 并评估自动推进条件；点击/下拉步给锚点挂对应事件监听（触发即推进）。
  useLayoutEffect(() => {
    if (!visible || !stepKey) { setRect(null); return undefined }
    const current = steps[index]
    let eventEl = null
    const onEvent = () => advanceRef.current()
    const measure = () => {
      const el = anchor(stepKey)
      if (current.eventAdvance && el && el !== eventEl) {
        eventEl?.removeEventListener(current.eventAdvance, onEvent)
        eventEl = el
        el.addEventListener(current.eventAdvance, onEvent)
      }
      if (!el) { setRect(null); return }
      const r = el.getBoundingClientRect()
      if (!r.width || !r.height) { setRect(null); return }
      setRect((prev) => (prev && prev.top === r.top && prev.left === r.left
        && prev.width === r.width && prev.height === r.height)
        ? prev
        : { top: r.top, left: r.left, width: r.width, height: r.height })
    }
    const tick = () => {
      measure()
      if (shouldAdvance(current, activeView)) advanceRef.current()
    }
    tick()
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', measure, true)
    const timer = setInterval(tick, 300)
    return () => {
      window.removeEventListener('resize', measure)
      window.removeEventListener('scroll', measure, true)
      clearInterval(timer)
      eventEl?.removeEventListener(current.eventAdvance, onEvent)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, stepKey, index, steps.length, activeView])

  // 条件变化（机器绑定成功/Agent 建好）时步表收缩，钳制越界下标。
  useEffect(() => {
    if (stepIndex > steps.length - 1) setStepIndex(Math.max(0, steps.length - 1))
  }, [stepIndex, steps.length])

  if (!visible || !rect) return null
  const pad = 5
  const ringStyle = {
    top: rect.top - pad,
    left: rect.left - pad,
    width: rect.width + pad * 2,
    height: rect.height + pad * 2,
  }
  // 锚点在下半屏（移动端底部标签栏）时气泡放上方，避免出屏。
  const below = rect.top < window.innerHeight / 2
  const tipStyle = {
    left: clamp(rect.left, 8, window.innerWidth - 288),
    ...(below ? { top: rect.top + rect.height + 14 } : { bottom: window.innerHeight - rect.top + 14 }),
  }
  const isLast = index >= steps.length - 1
  // 「下一步」在按钮锚点步直接替用户点被罩住的按钮（如打开添加对话框），
  // 避免空跳索引后锚点未出现导致引导整体隐藏。
  function next() {
    if (step.actionClick) {
      const el = anchor(step.key)
      if (el) { el.click(); return }
    }
    advance()
  }
  return (
    <>
      <div className="onboarding-tour-ring" style={ringStyle} aria-hidden="true" />
      <div className="onboarding-tour-tip" style={tipStyle} role="dialog" aria-label={t('Getting started')}>
        <small>{t('Step {current} of {total}', { current: index + 1, total: steps.length })}</small>
        <strong>{t(step.title)}</strong>
        <p>{t(step.body)}</p>
        <div className="onboarding-tour-actions">
          {step.action && (
            <button type="button" className="primary-action" onClick={() => onNavigate?.(step.nav)}>{t(step.action)}</button>
          )}
          {(step.nextPrimary || step.actionClick) && (
            <button type="button" className="primary-action" onClick={next}>{t('Next')}</button>
          )}
          {!step.action && !step.nextPrimary && !step.actionClick && !isLast && (
            <button type="button" className="onboarding-tour-skip" onClick={advance}>{t('Next')}</button>
          )}
          <button type="button" className="onboarding-tour-skip" onClick={finish}>{t('Skip for now')}</button>
        </div>
      </div>
    </>
  )
}