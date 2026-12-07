# 定时任务（Reminder）服务端补齐设计

- 状态：已实现（2026-11-13，T1-T5 落码完成，服务端 264 项测试全绿，含新增 reminders.test.js 13 项；真实 CLI 端到端验收待执行）
- 日期：2026-11-13
- 范围：自建服务端 `server/`（AGORA_git 仓库），客户端 agora-computer-src 零改动
- 关联文档：《群聊消息路由与对话归属设计》《消息路由暂停与回执结算设计》《Devix接入设计方案》

## 1. 背景与问题

排查确认：**agora-computer-src 客户端已具备完整的定时任务能力，缺口在服务端**。

### 1.1 客户端已有能力（取证结论）

CLI 内置 `raft reminder` 命令族（agora-computer-src/packages/daemon/dist/dist-UT7IQEHX.js L15740-L15960）：

| 命令 | 作用 |
| --- | --- |
| `reminder schedule` | 创建提醒：`--title`、`--delay-seconds` / `--fire-at` / `--repeat`、`--tz`、`--message-id`（锚点，必填）、`--channel` |
| `reminder list` | 列出本人提醒，支持 `--status`、`--all`、id 前缀匹配 |
| `reminder snooze` | 延后：`--delay-seconds`（支持 `30s/15m/2h/1d` 时长写法） |
| `reminder update` | 修改标题/时间/周期（`--cadence`） |
| `reminder cancel` | 取消 |
| `reminder log` | 查看生命周期事件（scheduled/fired/snoozed/updated/canceled） |

周期规则（`--repeat`）：`every:15m | every:2h | every:1d | daily@09:00 | weekly:mon,fri@09:00`，配 IANA 时区 `--tz`。

> **命令命名边界说明**：raft→agora 改名当时仅覆盖云侧（shim 与云端提示词，见 cloudPromptBuilder.js 的 `\braft\b → agora` 替换）；本地 daemon 生成的 wrapper 名仍为 `raft`（cli-transport/<agentId>/<launchId>/raft），CLI 内部提示词亦为 raft 文案。本文描述本地链路，故命令写作 `raft reminder`，与现状一致。若未来统一本地命令名为 agora，需另行改造 wrapper 生成与 bootstrap，不在本期范围。

### 1.2 触发机制（关键架构事实）

- CLI **不做本地定时**，只把 `repeat` 字符串透传给服务端；到期扫描、周期滚算、触发投递全部由**服务端**负责。
- 触发后服务端向**创建者本人**的 inbox 投递 app 通知：`appId="system.reminder"`、`notificationClass="due"`、`sourceRef.kind="reminder"`（常量取证：dist-UT7IQEHX.js L65298-L65299）。
- daemon/managed-runner 通过 `inbox check/ack` 消费该通知并唤醒作者 agent；唤醒所有权不转移——要通知别人，由被唤醒的 agent 自行 @mention。
- daemon 事件流中的 `cron.fired` 仅是运行时事件枚举，无本地 cron 实现；提示词明确要求用 reminder 替代运行时原生 ScheduleWakeup/CronCreate。

### 1.3 服务端现状

| 项 | 现状 |
| --- | --- |
| `/reminders*` API | 未实现（agentApi.js 0 命中） |
| reminder 存储/定时器 | 无 |
| 提示词 | cloudPromptBuilder.js L134-L141 已注入 reminder 使用指南 → agent 会调用并收到 404，**当前是误导状态** |
| inbox 基础设施 | 已具备：`GET /inbox`、`POST /inbox/ack`（agentApi.js L284-L297）；peekInbox 已返回契约要求的 `items/pending_app_items/acknowledged_app_sources` 结构，app 项恒为空（daemonWs.js L710-L717） |
| 消息投递/唤醒 | delivery 表 + WS `agent:deliver` + wake-hints 链路完整 |
| 云端 shim | cloudPromptAddendum.js 明确 reminders 不在 Devix 云运行时支持清单内 |

## 2. 目标与非目标

### 2.1 目标

1. 按客户端既有契约实现 6 条 reminder API，CLI 命令族开箱即用，客户端零改动。
2. 支持一次性（delaySeconds/fireAt）与周期（interval/daily/weekly）两类定时。
3. 到期可靠触发：持久化、重启可恢复、错过可补发（不静默丢弃）。
4. 触发走现有 inbox + delivery 唤醒链路，只唤醒作者。
5. 严格 owner 隔离 + 多用户租户隔离（沿用现有 auth/ownership 体系）。
6. 生命周期事件可审计（log 命令）。

### 2.2 非目标（本期不做）

- 人类用户直接创建提醒的 Web UI（可后续在 humanApi 扩展，本期仅 agent API）。
- Devix 云端 agent 支持（shim 无 reminder 命令，维持现状；云端提示词已有不支持声明）。
- cron 表达式（`0 9 * * 1`）等复杂规则；契约仅 interval/daily/weekly，其余归 `unsupported`。
- 跨 agent 委托唤醒、提醒转让。
- FAM 外部 agent 的 reminder 支持（其适配器不支持该命令族）。

## 3. 总体架构

```mermaid
graph TB
    A[CLI raft reminder schedule] --> B[agentApi /reminders 路由]
    B --> C[reminders 表 + reminder_event 表]
    B --> D[recurrence 解析器 计算 nextFireAt]
    E[reminderScheduler 到期扫描 setInterval] --> C
    E --> F[fire 事务: 状态滚算 + 事件落库]
    F --> G[锚点频道系统回执消息]
    F --> H[inbox app 通知 system.reminder/due]
    G --> I[现有 delivery 扇出]
    H --> J[peekInbox 返回 app items]
    I --> K[WS agent:deliver 唤醒作者]
    J --> L[CLI inbox check/ack]
    L --> K
```

新增模块：

| 文件 | 职责 |
| --- | --- |
| `server/src/reminders.js` | 领域逻辑：recurrence 解析、CRUD、fire 结算、事件记录 |
| `server/src/reminderScheduler.js` | 到期扫描定时器（启动/停止/补发），进程内单例 |
| `server/src/agentApi.js`（改） | 挂 6 条 `/reminders*` 路由 |
| `server/src/daemonWs.js`（改） | peekInbox 合并 app items；inbox/ack 支持 app 项 |
| `server/src/db.js` + `schema.sql`（改） | v17 迁移：reminder、reminder_event、reminder_ack 表 |
| `server/src/index.js`（改） | 启动 scheduler；优雅停机 clearInterval |

## 4. 数据模型（DB v17 迁移）

沿用 db.js 既有 `PRAGMA user_version` 事务迁移模式（当前 v16 → v17），schema.sql 同步建表（新库直建）。

```sql
CREATE TABLE IF NOT EXISTS reminder (
  id            TEXT PRIMARY KEY,              -- uuid
  owner_agent_id TEXT NOT NULL,                -- 创建者（member.id, kind='agent'）
  owner_user_id TEXT,                          -- 租户归属（沿用 member 的 user 归属链）
  title         TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'scheduled'
                CHECK (status IN ('scheduled','fired','canceled')),
  fire_at       TEXT NOT NULL,                 -- 下一次触发时间 ISO-8601 UTC
  fired_at      TEXT,                          -- 最近一次实际触发时间
  repeat_rule   TEXT,                          -- 原始规则字符串，如 daily@09:00；一次性为 NULL
  repeat_kind   TEXT,                          -- interval|daily|weekly|NULL
  tz            TEXT,                          -- IANA 时区，周期必填
  msg_id        TEXT,                          -- 锚点消息（创建时必填）
  channel_id    TEXT,                          -- 锚点所在频道（冗余，fire 时校验）
  payload_json  TEXT,                          -- 透传 payload
  fire_count    INTEGER NOT NULL DEFAULT 0,    -- 周期任务已触发次数，兼作 sourceRef.revision
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reminder_due ON reminder(status, fire_at);
CREATE INDEX IF NOT EXISTS idx_reminder_owner ON reminder(owner_agent_id, status);

CREATE TABLE IF NOT EXISTS reminder_event (
  id           TEXT PRIMARY KEY,
  reminder_id  TEXT NOT NULL,
  event_type   TEXT NOT NULL
               CHECK (event_type IN ('scheduled','fired','snoozed','updated','canceled')),
  actor_type   TEXT NOT NULL CHECK (actor_type IN ('agent','human','system')),
  actor_id     TEXT,
  next_fire_at TEXT,
  metadata_json TEXT,
  occurred_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reminder_event_r ON reminder_event(reminder_id, occurred_at);

CREATE TABLE IF NOT EXISTS reminder_ack (
  reminder_id   TEXT NOT NULL,
  revision      INTEGER NOT NULL,              -- 对应 fire_count
  item_id       TEXT NOT NULL,
  acknowledged_at TEXT NOT NULL,
  PRIMARY KEY (reminder_id, revision)
);
```

设计要点：
- `fire_count` 单调递增，作为 inbox `sourceRef.revision`（契约要求正整数字符串），天然支持"同一提醒多次触发"的逐次 ack。
- 一次性任务 fire 后 `status='fired'` 终态；周期任务 fire 后仍 `scheduled`，`fire_at` 滚算到下一次。
- 租户隔离：创建时从 agent 归属链取 `owner_user_id`；list/cancel/snooze/update 一律 `owner_agent_id=?` 过滤，跨租户不可见（与现有频道隔离一致）。

## 5. recurrence 解析器

输入 `repeat` 字符串，输出 `{ kind, intervalSeconds | dailyTime | weeklyDays+time, description }`；非法规则返回 400 `invalid_repeat_rule`。

| 规则 | 解析 | nextFireAt 算法 |
| --- | --- | --- |
| `every:<N><s\|m\|h\|d>` | interval | `上次 fire_at + N*单位`（从实际触发时刻滚算，避免漂移累积） |
| `daily@HH:MM` | daily | 按 tz 取下一个 HH:MM（今天未到取今天，否则明天） |
| `weekly:mon,fri@HH:MM` | weekly | 按 tz 取下一个匹配星期几的 HH:MM |

- 时区计算用 Node 内置 `Intl.DateTimeFormat`（可解析 IANA 时区），不引第三方依赖（服务端运行时依赖仅 busboy 的约束保持）。
- 首次 fireAt：`every:` 从创建时刻+间隔；`daily@/weekly:` 从创建时刻起下一个匹配点。
- 无法识别但格式合法的规则：按契约返回 `recurrence.kind="unsupported"` + warning（不阻断创建，但服务端不滚算，等价一次性）——**本期决策：直接 400 拒绝**，避免"看似周期实际一次性"的静默降级；契约的 unsupported 枚举仅用于兼容官方服务端历史数据，自建服务端不产生。
- `--tz` 缺省时 CLI 已自动填本机时区（buildScheduleBody L15841），服务端仍做 IANA 合法性校验。
- 下限保护：interval 最小 60s（防 `every:1s` 打爆投递链路）；上限 365d。

## 6. API 设计（按客户端契约逐条实现）

路由挂在 agentApi.js 现有 agent 鉴权之后（沿用 bearer agent token → agent 身份解析），**注意处理器顺序：必须放在会遮蔽路径的处理器之前**（历史教训：agentManagementApi 遮蔽 agent 路由）。

| # | 方法/路径 | 请求 | 响应 |
| --- | --- | --- | --- |
| 1 | `POST /reminders` | `{title, fireAt?, delaySeconds?, msgId?, payload?, repeat?, tz?, channel?}` | `{reminder, warning?}` |
| 2 | `GET /reminders?status=&all=` | status 逗号分隔；all=true 含终态 | `{reminders:[…]}` |
| 3 | `DELETE /reminders/:id` | — | `{reminder}`（status=canceled） |
| 4 | `POST /reminders/:id/snooze` | `{delaySeconds}`（正数） | `{reminder}` |
| 5 | `PATCH /reminders/:id` | `{fireAt?, delaySeconds?, repeat?, title?, tz?}` | `{reminder, warning?}` |
| 6 | `GET /reminders/:id/log` | — | `{events:[…]}` |

reminder 摘要字段（契约 agentApiReminderSummarySchema）：
`reminderId, ownerAgentId, title, fireAt, firedAt?, createdAt, status, msgRef, msgPermalink, recurrence:{kind,description}|null`。

关键语义：
- **创建**：`delaySeconds/fireAt/repeat` 三选一（CLI 已前置校验，服务端兜底）；`msgId` 必填且必须对作者可见（visibleMessage 校验，跨频道/跨租户 404）；`fireAt` 必须晚于当前时间；delaySeconds 正整数。
- **snooze**：`scheduled` 与 `fired` 均可（契约描述 "scheduled or fired"）；fired 的一次性任务 snooze 后回到 `scheduled`，fire_at=now+delay；周期任务 snooze 只推迟当前这一次，不改变周期相位。
- **update**：仅 `scheduled` 可改（契约描述）；改 repeat/tz 重算 fire_at；改 title 不动时间；每次写 `updated` 事件。
- **cancel**：`scheduled` 与 `fired` 均可（契约描述）；幂等，已 canceled 返回 409 `reminder_already_canceled`。
- **id 前缀**：CLI 侧已做前缀解析（resolveReminderId），服务端只收完整 id；不存在/非本人 → 404 `reminder_not_found`（不泄露他人提醒存在性）。
- **list 默认**：仅 `scheduled`（CLI 默认 active 语义）；`status` 显式过滤；`all=true` 全量。
- 错误码沿用现有风格：400 `invalid_*`、404 `*_not_found`、409 状态冲突。

## 7. 触发引擎（reminderScheduler）

### 7.1 扫描循环

- 进程内 `setInterval` 每 **5s** 扫描：`SELECT … FROM reminder WHERE status='scheduled' AND fire_at<=now ORDER BY fire_at LIMIT 50`。
- 启动时立即跑一轮（覆盖停机期间错过的任务）。
- 单进程部署（pm2/nohup 单实例），无需分布式锁；若未来多实例，用 `UPDATE … WHERE status='scheduled' AND fire_at<=?` 的行级抢占即可平滑升级。

### 7.2 fire 事务（单个 reminder）

```
BEGIN IMMEDIATE
1. 复核 status='scheduled' AND fire_at<=now（防并发重复 fire）
2. fire_count += 1；fired_at = now
3. 一次性 → status='fired'；周期 → fire_at = nextFireAt(rule, tz, now)
4. 写 reminder_event(fired, actor=system, next_fire_at)
5. 写锚点频道系统回执消息（见 7.3）
COMMIT
→ 事务外：走现有 fanout/delivery 投递回执消息 + 刷新作者 inbox app 项
```

### 7.3 触发产物（两路，缺一不可）

1. **锚点频道系统回执消息**：sender 为系统（沿用现有系统消息机制），内容形如
   `⏰ Reminder fired: "<title>" (recurring · daily@09:00, next=…)`，锚定原 msgId 所在频道/线程。该消息经现有扇出投递，作者必然被唤醒；频道内其他人可见回执但**不被唤醒**（与契约"fire 系统消息可见、唤醒所有权不转移"一致）。
2. **inbox app 通知**：作者 inbox 增加 app 项（见 §8），供 `inbox check` 结构化消费与 ack 结算。

### 7.4 错过补发（misfire 策略）

- 停机期间错过的一次性任务：启动扫描立即补发，回执消息标注 `OVERDUE`（CLI formatReminder 已有 OVERDUE 展示逻辑）。
- 周期任务错过多次：只补发**一次**（合并错过），fire_at 直接滚算到 now 之后第一个匹配点，event metadata 记录 `missed_count`。对齐官方提示词 `pattern/recurring-recovery`（recover a missed recurring run without a silent drop）。
- 锚点消息/频道已删除或作者已退出频道：不投递回执，仅写 `fired` 事件（metadata 标注 `anchor_unavailable`），周期任务继续滚算；作者 inbox app 项仍生成（唤醒不依赖频道成员身份时降级为仅 inbox 通知）。

### 7.5 资源保护

- 单轮最多处理 50 条，超出下一轮继续（5s 粒度足够）。
- 单 agent 活跃提醒上限 **100**（创建时校验，409 `reminder_limit_exceeded`），防滥用。
- fire 投递失败不回滚 reminder 状态（消息投递本身有 delivery 重试/暂停结算机制兜底）。

## 8. inbox 集成（daemonWs.js 改造）

### 8.1 peekInbox 扩展

现有返回（L710-L717）已预留 app 字段，改为真实合并：

```
items = [
  …rows.map(row => ({source:"message_target", row})),
  …未 ack 的到期提醒.map(r => ({
    source: "app",
    itemId: `reminder:${r.id}:${r.fire_count}`,
    appId: "system.reminder",
    notificationClass: "due",
    sourceRef: { kind:"reminder", id:r.id, revision:String(r.fire_count) },
    primaryAction: …,            // 按 daemonApiInboxPrimaryActionSchema
    actionCli: `raft reminder log --id ${r.id}`,   // 注册表闭合 CLI，非自由 shell
    retention: "until_explicit_ack",
    title: r.title,
    summary: `Reminder due: ${r.title}`,
    createdAtMs: …
  }))
]
pending_app_items = app 项数量
acknowledged_app_sources = reminder_ack 表映射（含 acknowledgedAtMs）
```

- 只展示**已到期且未 ack** 的提醒（status='fired' 的一次性，或周期任务最近一次 fire 未 ack）；未到期的 scheduled 不出现在 inbox。
- 周期任务新一次 fire 产生新 revision → 新 itemId，旧 revision 未 ack 也保留（逐次结算）。

### 8.2 inbox/ack 扩展

现有 ack 仅认 `itemId` 且恒返回 `remaining_app_items: 0`（agentApi.js L289-L297）。改为：
- itemId 形如 `reminder:<id>:<revision>` → 写 reminder_ack（幂等），返回真实 `remaining_app_items`。
- 其他 itemId 维持现状。
- 响应结构不变（`{ok, itemId, remaining_app_items}`），CLI `runReminderAck` 的精确匹配逻辑（appId+class+sourceRef+revision）天然兼容。

### 8.3 唤醒路径

唤醒**不新增通道**：fire 回执消息走现有 delivery → WS `agent:deliver` / wake-hints，作者 daemon 被唤醒后 `inbox check` 看到 app 项，按提示词指引处理并 ack。agent 离线时 delivery 持久化 pending，上线重放（现有 reconcileInbox 语义），提醒不丢。

## 9. 提示词与云端边界

- cloudPromptBuilder.js 的 Reminders 段落（L134-L141）**保留不动**：服务端实现后该指引变为真实可用。
- cloudPromptAddendum.js（Devix 云 shim）维持"reminders 不支持"声明；云端 agent 调用时 shim 返回 not supported，符合现有约定。
- 本地 daemon 注入的系统提示词（chunk-ZHWD6VKE.js 内官方文案）无需改动。

## 10. 测试计划

新增 `server/test/reminders.test.js`（node:test，沿用现有测试基建）：

1. **recurrence 解析**：every/daily/weekly 合法样例、非法规则 400、时区边界（跨日/跨周/月末）、interval 下限。
2. **API 契约**：6 条路由请求/响应字段与契约 schema 逐一对齐；三选一校验、msgId 锚点校验、owner 隔离（A 的 token 操作 B 的提醒 → 404）、跨租户隔离。
3. **生命周期**：schedule→snooze→update→cancel 事件链完整；fired 后 snooze 复活；cancel 幂等冲突。
4. **触发引擎**：注入可控时钟（scheduler 接受 now 参数），验证一次性终态、周期滚算、misfire 合并补发、锚点缺失降级、单轮 50 条上限。
5. **inbox 集成**：fire 后 peekInbox 出现 app 项、ack 后进入 acknowledged_app_sources、remaining_app_items 计数正确、周期多次 fire 多 revision 并存。
6. **重启恢复**：内存库导出/重开（或新建连接）后 scheduler 首轮补发 OVERDUE。
7. 回归：现有 251 项后端测试全绿（尤其 inbox/ack 既有断言）。

验收口径：本地起服 → 用真实 CLI（agora-computer）对本地服务端跑 `reminder schedule --repeat every:1m --message-id <锚点>` → 观察 1 分钟后作者被唤醒、频道出现回执、`inbox check` 有 due 项、ack 后清空；`reminder log` 事件链完整。

## 11. 实施拆分

| 任务 | 内容 | 依赖 |
| --- | --- | --- |
| T1 | db v17 迁移 + schema.sql + reminders.js 领域层（解析器/CRUD/事件） | — |
| T2 | agentApi 6 条路由 + 单测（契约/隔离/生命周期） | T1 |
| T3 | reminderScheduler + fire 事务 + 回执消息 + 单测（可控时钟） | T1 |
| T4 | peekInbox/ack app 项集成 + 单测 | T3 |
| T5 | index.js 接线（启动/停机）+ 全量回归 + 真实 CLI 端到端验收 | T2-T4 |
| T6 | README 运维补充（提醒上限/扫描粒度/misfire 策略）+ DOC 状态更新 | T5 |

## 12. 风险与开放问题

1. **系统消息 sender 身份**：现有系统消息（如路由回执）的 sender 约定需实现时取证复用，避免新造 member 破坏名册/mention 解析。
2. **primaryAction 结构**：daemonApiInboxPrimaryActionSchema 细节实现时按 shared/src/daemonApiContract.ts 对齐，本文不展开。
3. **周期相位漂移**：every 类从实际触发时刻滚算，长期运行有秒级漂移，可接受；daily/weekly 按 tz 墙钟对齐无漂移。
4. **DST（夏令时）**：IANA 时区换算需处理 daily@02:30 在 DST 跳变日的存在性；策略：不存在的墙钟时间顺延到当日下一个有效时刻，event metadata 记录。
5. **多实例部署**：当前单实例假设成立；若未来 pm2 cluster，需先落行级抢占再扩容（§7.1 已预留）。
6. **人类用户入口**：创建仍仅 agent API；人类可观测与止损（list/log/snooze/cancel）已由《定时任务ReminderWeb管理设计》（B 档）实现，WebUI 创建提醒（C 档）留待后续需求。

## 13. 实现决策记录（落地与设计的差异/细化）

1. **系统 sender（风险 §12.1 落地）**：新增固定 `SYSTEM_SENDER_ID = "00000000-0000-4000-8000-000000000000"`（reminderScheduler.js），`ensureSystemMember` 创建**软删除** member 行（kind='agent'、name/mention_key='system'、deleted_at 置位、creator_id=NULL）。MESSAGE_SELECT 的 JOIN 不过滤 deleted 可正常取到 sender；listMembers/getMemberById/callerAgent 均过滤 deleted_at，故名册与鉴权不受污染；mention 唯一索引仅覆盖 deleted_at IS NULL，无冲突。
2. **投递路径细化**：fire 事务 COMMIT 后事务外 `hub.noteMessage`（Web SSE）+ `hub.deliver(receipt,[author],{mention:{ids:[author.id]},routeReason:"direct",routeDetail:"reminder_fire"})`，**绕过 fanout**（避免 ownership/gate/hop 副作用；routed 策略对无 mention 的非 human 消息会 skip）。投递失败仅记日志，不回滚 fire 状态。
3. **missed_count 边界语义**：interval 类用 `max(0, ceil((now-scheduled)/interval) - 1)`——now 恰落在匹配点上时，该点即本次合并补发，不计 missed；daily/weekly 用墙钟滚算循环计严格早于 now 的匹配点（cap 1000）。
4. **OVERDUE 阈值**：`OVERDUE_GRACE_MS = 60_000`，超期 >60s 在回执正文标 `(OVERDUE)` 并写 event metadata.overdue。
5. **锚点降级**：锚点消息/频道/作者活跃性/作者仍在频道四项全通过才发回执；否则仅保留 inbox app 项，event metadata 标 anchor_unavailable。
6. **投影字段**：`msgRef = formatTarget(锚点频道)`（如 "#ALL"）、`msgPermalink = null`（服务端无 Web permalink 生成能力，留待后续）；recurrence.description 保留原始规则串。
7. **snooze 语义**：scheduled/fired 均可 snooze；fired 一次性复活回 scheduled；周期任务 repeat_rule 不动（相位不变），下次 fire 按规则滚算。
8. **DST 实现**：Intl.DateTimeFormat(h23) 取 zonedParts；墙钟→UTC 用双候选法（DST 折叠取早、缺口顺延），与设计 §12.4 一致。
9. **测试基线**：db user_version 断言由 16 → 17（db.test.js / cloudCredentials.test.js / multiUserMigration.test.js）；全量 251 旧 + 13 新 = 264 项全绿。
10. **提醒唯一唤醒源（治本修复，2026-11-25）**：线上复现「延后+取消后 1 分钟仍执行」——取证确认服务端引擎从未 fire（fire_count=0、无 fired 事件），执行者是 Agent 在存活回合内 `exec_command sleep 75` 的本地定时器（旧提示词「≤1 分钟可短暂轮询」许可诱导 + 双保险习惯）；Web snooze/cancel 只改服务端状态，打断不了本地 sleep。治本：通用提示词删除轮询许可，改为硬规则「提醒覆盖待办动作后，创建完立即结束回合，提醒 fire 是该动作唯一唤醒源；禁止本地 sleep/定时器/轮询兜底（即使等待不足 1 分钟）」。落地为补丁链新环节 `agora-computer-src/build/patch-reminder-wait.cjs`（同步 bundle.cjs 与 daemon dist/chunk-ZHWD6VKE.js，幂等 MARKER），经 build-all.sh --cloud-prompt 重打包 SEA 并再生 cloudPromptBuilder.js。端到端复测：①不干预→引擎正常 fire 并投递笑话；②创建后立即 snooze 900s + cancel→fire_count=0、fired_at=null、DM 零消息，回合内无 sleep 命令。snooze/cancel 自此由平台唯一控制，无需 Agent 或用户事后判断。