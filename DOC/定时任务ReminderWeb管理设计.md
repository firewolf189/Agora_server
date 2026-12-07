# 定时任务（Reminder）Web 管理设计

- 状态：已实现（2026-11-13，W1-W3 落码完成；2026-11-24 增补顶部一级「定时提醒」聚合页；后端 274 项、前端 77 项测试全绿，lint 0 新增告警，构建通过；真实浏览器验收待部署后执行）
- 日期：2026-11-13
- 范围：自建服务端 `server/`（humanApi 侧新增只读 + 止损操作）+ WebUI 管理面板；CLI / daemon / 云端 shim 零改动
- 前置依赖：一期《定时任务Reminder服务端补齐设计》已实现（schema v17、reminders.js 领域层、触发引擎）
- 关联文档：《定时任务Reminder服务端补齐设计》《定时任务Reminder二期云端Shim设计》《多用户登录升级方案》

## 1. 背景与目标

一期 reminder 的语义主体是 agent：创建靠 CLI、到期结算靠 agent 的 `inbox check/ack`，人类只能在频道里看到触发回执（system 消息）。缺两类能力：

1. **可观测**：人类无法查看某 agent 名下有哪些提醒、状态、下次触发时间、生命周期事件。
2. **止损**：agent 失联/行为异常（如创建了高频周期提醒刷屏）时，人类无法取消或延后它名下的提醒。

本期（B 档）补齐这两类能力，**不做**人类创建提醒（C 档，owner 语义变化大，另行设计）、不做人类修改提醒内容（update 仍归 agent）。

### 1.1 现状取证

| 项 | 事实 |
| --- | --- |
| Web reminder 代码 | 0 命中（web/src 全量 grep） |
| 回执展示 | 已兼容：`senderType="system"` 走现有 SSE，Conversation.jsx 正常渲染；i18n 已补 `system: '系统'` |
| reminder 表 | 已预留 `owner_user_id`（创建时写 `agent.creator_id`），本期无需迁移 |
| reminder_event 表 | `actor_type CHECK IN ('agent','human','system')` 已允许 human，零迁移 |
| 领域层 | `requireOwnedReminder(db, agent, id)` 仅比对 `owner_agent_id`；snooze/cancel 的 `actorType` 硬编码 `"agent"` |
| agent 管理权限 | agentManagementApi.js L92：`member.creator_id === humanId`，否则 404 `agent_not_found`（不泄露存在性） |
| admin 先例 | computerManagementApi.js L55：共享机器仅 admin 可管；auth.js `req.ctx.role` 可用 |

## 2. 权限模型

两级校验，顺序固定：

1. **agent 归属**：`member.kind === 'agent'` 且（`member.creator_id === humanId` **或** `req.ctx.role === 'admin'`）。不满足 → 404 `agent_not_found`（与 agentManagementApi 一致，不泄露存在性）。
2. **reminder 归属**：`reminder.owner_agent_id === agentId`。不满足 → 404 `reminder_not_found`（复用一期 `requireOwnedReminder`）。

决策说明：

- **admin 可管全部**：止损是运维兜底能力——agent 刷屏时其 owner 可能不在线；与共享机器 admin 管理模式一致。普通用户严格 creator 隔离，跨租户天然不可见（creator_id 属于各自租户）。
- **admin 操作同样留痕**：事件 `actorId` 记 admin 的账号 id，agent 侧 `reminder log` 可见是谁动了它的提醒。
- 存量世界 agent 的 `creator_id` 为 admin，admin 天然可管，无需数据订正。

## 3. API 设计（humanApi 侧）

新增独立处理器 `reminderManagementApi.js`（仿 agentManagementApi 模式），挂载在 humanApi 鉴权之后、agentManagementApi 同层。所有路由先过 §2 两级校验。

| 方法 | 路径 | 请求 | 响应 |
| --- | --- | --- | --- |
| GET | `/api/agents/:agentId/reminders` | query：`status`（逗号分隔）、`all=true/1` | `{ reminders: [reminderSummary] }` |
| GET | `/api/reminders` | query：`status`、`all=true/1`、`agentId`（可选过滤） | `{ reminders: [reminderSummary + agentName] }`（跨 agent 聚合） |
| GET | `/api/agents/:agentId/reminders/:reminderId/log` | — | `{ events: [reminderEventSummary] }` |
| POST | `/api/agents/:agentId/reminders/:reminderId/snooze` | `{ delaySeconds: number }` | `{ reminder: reminderSummary }` |
| DELETE | `/api/agents/:agentId/reminders/:reminderId` | — | `{ reminder: reminderSummary }`（cancel） |

- 投影**逐字复用**一期 `reminderSummary`（10 字段）与 `reminderEventSummary`（8 字段），不新造 DTO；聚合路由仅追加 `agentName`（展示名优先，`display_name || name`，与 Web `agentDisplayName` 同口径）。
- 聚合路由权限：非 admin 仅汇总 `creator_id = 当前用户` 的 agent（`listMembers(db,'agent',humanId)`）；admin 全量；`agentId` 过滤命中不可见 agent 时 404 `agent_not_found`。
- 语义与一期 agent API 完全一致：snooze 允许 scheduled/fired（fired 一次性复活回 scheduled，周期相位不变）；cancel 对已 canceled 返回 409 `reminder_already_canceled`；list 默认仅 scheduled。
- 错误码复用一期清单（`invalid_status` / `invalid_delay_seconds` / `invalid_reminder_state` / `reminder_already_canceled` / `reminder_not_found`）+ `agent_not_found`。
- **不提供** POST 创建 / PATCH 修改：创建与改内容的语义主体仍是 agent；人类只做观察与止损。

## 4. 领域层改造（最小侵入）

一期函数签名扩展**可选 actor 参数**，默认行为不变（agent 链路零影响）：

```js
// reminders.js
export function snoozeReminder(db, agent, id, delaySeconds, { nowMs, actor } = {}) {
  // actor 缺省 { type: "agent", id: agent.id }
  // recordReminderEvent 改用 actor.type / actor.id
}
export function cancelReminder(db, agent, id, { nowMs, actor } = {}) { /* 同上 */ }
```

- humanApi 侧调用：`snoozeReminder(db, member, rid, delaySeconds, { actor: { type: "human", id: humanId } })`。`member` 即 agent 行（有 `.id`），`requireOwnedReminder` / `listReminders` 直接复用，无需新函数。
- 事件 `metadata` 追加 `via: "web"`，与 CLI 操作区分；`actor_type='human'` 已在 CHECK 约束内，**零迁移**。
- 触发引擎、inbox/ack、CLI 契约全部不动。

## 5. 一致性与边界

1. **human cancel 与 scheduler fire 竞态**：同一 SQLite 写事务串行化。fire 事务内复核 status（一期已实现），cancel 先提交 → fire 跳过；fire 先提交 → cancel 作用于 fired 行（一次性 fired 可 cancel，语义与 agent 侧一致）。无需新锁。
2. **inbox 结算语义不变**：human cancel/snooze **不清除**已产生的 app 项（`until_explicit_ack`，仍由 agent ack）；snooze 复活后新 fire 产生新 revision。人类操作不代替 agent 结算。
3. **agent 感知**：agent 下次 `reminder list/log` 自然看到 canceled/snoozed 事件与 human actor，提示词无需改动（透明留痕即足够，避免 agent 误以为提醒丢失）。
4. **Web 实时性**：reminder 变更无 SSE 事件，本期面板采用**动作后重载 + 手动刷新**，不做轮询；频道内的触发回执仍走现有 SSE 实时可见。

## 6. WebUI 设计

### 6.1 挂点

`AgentsView.jsx`（管理页，天然只列本人名下 agent，与 §2 权限一致）：每个 agent 卡片新增「定时提醒」入口，展开 `RemindersPanel.jsx` 新组件。**不放** AgentActivityDrawer（活动看板面向观测，操作语义混入会破坏其"只呈证据"定位）。

**顶部一级 Tab（2026-11-24 增补）**：导航「聊天」之后、「机器」之前新增「定时提醒」Tab，挂 `RemindersView.jsx` 聚合页：汇总当前用户名下所有 agent 的提醒（admin 全量），工具栏含 Agent 下拉过滤（选项来自 Workspace 已有 agents 列表）+ 状态筛选 + 手动刷新；行内展示 `@agentName` 标签，操作与事件日志复用 per-agent 路由（按 `ownerAgentId` 拼 base）。Agents 详情内原面板保留，两入口共用 `useReminders` hook 与 `ReminderList` 展示组件。

### 6.2 RemindersPanel 交互

```text
┌ 定时提醒 ────────────────────────────────┐
│ [状态筛选: 进行中▾] [全部] [刷新]          │
│ ⏰ 日报汇总   every:1h   下次 17:30       │
│    #ALL · 已触发 3 次                    │
│    [延后▾ 15m/1h/1d] [取消] [事件日志▾]   │
│ …                                        │
└──────────────────────────────────────────┘
```

- 列表行：title、recurrence.description（无周期显示"一次性"）、fireAt（本地时间）、status 徽标、msgRef、fire_count。
- 延后：预设 15m / 1h / 1d 三档（换算 delaySeconds），成功后重载列表。
- 取消：二次确认（展示 title 与周期），成功后重载。
- 事件日志：行内展开，按 occurredAt 倒序显示 eventType / actor（human 显示账号名，agent 显示 agent 名，system 显示"系统"）/ nextFireAt / metadata 摘要（missed/overdue/fromStatus）。
- 错误提示：409 冲突（已被 agent 取消/状态已变）toast 后自动重载，展示最新状态。
- i18n：新增词条走现有 i18n.jsx 模式；admin 视角额外显示 agent 归属者。

### 6.3 前端改动清单

| 文件 | 改动 |
| --- | --- |
| `web/src/components/RemindersPanel.jsx` | 新增（约 200 行） |
| `web/src/components/AgentsView.jsx` | 卡片加入口 + 展开态（约 20 行） |
| `web/src/api.js` | 复用现有 `api()`，无需改 |
| `web/src/i18n.jsx` | 新增词条（约 15 条） |
| `web/src/App.css` | 面板样式（约 40 行） |

## 7. 测试计划

新增 `server/test/reminderManagement.test.js`（沿用现有测试基建）：

1. **权限**：owner 可访问；非 owner 普通用户 → 404 agent_not_found；admin 可管他人 agent；reminder 不属于该 agent → 404 reminder_not_found；未登录 → 401。
2. **操作语义**：human cancel/snooze 后事件 `actorType='human'`、`actorId=humanId`、`metadata.via='web'`；fired snooze 复活；canceled 再 cancel → 409。
3. **竞态**：cancel 提交后 fireReminder 复核跳过（可控时钟）；fire 后 cancel 作用于 fired 行。
4. **回归**：agent 链路（CLI API）行为不变——actor 缺省仍为 agent；一期 reminders.test.js 13 项与全量后端测试全绿。
5. **前端**：RemindersPanel vitest（列表渲染、延后/取消调用与重载、409 toast）。

验收口径：WebUI 用 owner 账号打开 AgentsView → 展开某 agent 提醒面板 → 对 agent 刚创建的 `every:1m` 提醒点「取消」→ 频道不再出现回执；`raft reminder log`（agent 侧）可见 canceled 事件且 actor 为人类账号。

## 8. 实施拆分

| 任务 | 内容 | 依赖 |
| --- | --- | --- |
| W1 | reminders.js actor 参数化 + reminderManagementApi.js 4 路由 + 单测 | 一期已完成 |
| W2 | index.js 挂载处理器 + 全量回归 | W1 |
| W3 | RemindersPanel.jsx + AgentsView 挂点 + i18n/样式 + vitest | W2 |
| W4 | README 补 Web 管理说明 + 一期设计 §12.6 状态更新 + 真实浏览器验收 | W3 |

预估工作量：服务端半天、前端半天。

## 9. 风险与开放问题

1. **admin 全量可见**：admin 可跨租户看到他人 agent 的提醒标题/payload 摘要（仅 summary，不含 payload 正文投影）。与 admin 既有运维定位一致；若需收紧可后续加租户开关。
2. **人类 snooze 与 agent 意图冲突**：agent 可能随即再 update/snooze 覆盖人类操作。本期不做"人类锁定"标记，靠事件留痕透明化；真实诉求出现再议。
3. **update 未开放**：人类改时间/周期仍须通过 agent；若止损场景高频出现"改周期"诉求，可按同模式追加 PATCH（领域层已支持 actor 参数化）。
4. **C 档（人类创建提醒）**：owner 为人类时投递对象、inbox 归属、CLI 可见性均需新设计，明确不在本期。

## 10. 实现决策记录（落地与设计的差异/细化）

1. **处理器挂载**：独立 `reminderManagementApi.js` 挂在 agentManagementApi 之后、humanApi 之前（避免被 humanApi 路由吞掉）；agent 归属校验在处理器内完成，两级 404 语义与设计一致。
2. **fire_count 不展示**：一期 `reminderSummary` 恰好 10 字段，不含 fire_count；为守住“逐字复用投影、不新造 DTO”约束，列表行不显示触发次数（可从事件日志观察 fired 事件）。
3. **actor 展示**：human 事件显示“人类 + actorId 前 8 位”（前端无账号名查询接口，不新增 API）；agent 事件显示当前面板 agent 名；system 显示“系统”。
4. **挂点细化**：AgentsView agent 详情区新增 detail-section（Live activity 之后），`RemindersPanel key={agent.id}` 切换 agent 时重挂载；未动 AgentActivityDrawer。
5. **事件排序**：服务端 log 按 occurredAt 升序返回，前端 reverse 后最新在前。
6. **实时性**：无轮询无 SSE；动作后重载 + 手动刷新；409 冲突转 notice 并自动重载；切换筛选/agent 时收起已展开日志。
7. **测试基线**：后端 272 + 2 聚合路由 = 274 项全绿；前端 72 + 5 RemindersView vitest = 77 项全绿（RemindersPanel 重构为薄壳后原 6 项不变仍绿）。
8. **聚合页入口（2026-11-24）**：用户反馈 Agents 详情内入口太深，提升为顶部一级 Tab；聚合查询走新路由 `GET /api/reminders`（`listRemindersForAgents` 领域函数，状态过滤解析与 per-agent 共用 `resolveStatusFilter`），不做前端 N 次 per-agent 请求。
9. **共享拆分**：`hooks/useReminders.js`（fetch/act/toggleLog/409 转 notice，`baseFor(reminder)` 参数化 base）+ `components/ReminderList.jsx`（行渲染/操作按钮/事件日志，`agentName` 存在时行内显示 @标签）；RemindersPanel 与 RemindersView 均为薄壳。