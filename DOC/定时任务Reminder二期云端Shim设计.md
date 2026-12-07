# 定时任务 Reminder 二期：云端 Shim 支持设计

- 状态：设计定稿（待一期 T1-T5 落地后实施）
- 关联文档：`DOC/定时任务Reminder服务端补齐设计.md`（一期，服务端能力补齐）
- 适用范围：云端 Devix 推送链路 与 FAM `/internal/cli-shim` 自举链路
- 命令名说明：云端提示词经 `cloudPromptBuilder.js` 的 `\braft\b → agora` 替换，云端 CLI 命令为 **`agora reminder`**（本地 wrapper 仍名 `raft`，两期边界不同，见一期文档 §1.1）。

## 1. 背景与问题

一期完成后，服务端 `/internal/agent-api/reminders*` 六条路由、触发引擎、inbox app 项集成全部就绪，**本地 daemon 链路**的 agent 已可通过 `raft reminder …` 完整使用定时任务能力。

但云端两条链路目前**双重不支持** reminder，取证结论：

1. **同一份 shim**：Devix 推送与 FAM 自举（`GET /internal/cli-shim/:agentName` 清单 + `/:file` 单文件）共用 `buildShimFiles` 产出的三件套，其中命令运行时为 `cloudCliShimRuntime.mjs`（约 541 行）。该 runtime 的 `main()` 只分发 `message / inbox / channel / server / attachment / auth / version` 命令族，其余命令落入 `unsupported()` 兜底，输出 `NOT_SUPPORTED`。
2. **提示词显式声明不支持**：`cloudPromptAddendum.js` L14 的不支持清单中明确包含 reminders，云端 agent 被告知不要尝试该能力。

因此即使一期把服务端 API 补齐，云端 shim 也**不会自动获得** reminder 能力——必须二期改造 shim 与提示词。

## 2. 目标与非目标

### 2.1 目标

- G1：云端 agent（Devix / FAM 两条链路）可用 `agora reminder schedule/list/snooze/update/cancel/log` 完整管理定时任务，行为与本地 CLI 一致（同一套服务端 API 与契约）。
- G2：云端 `agora inbox check` 能展示 reminder 的 app 项，`agora inbox ack --item-id …` 能确认，`pending_app_items` 反映真实未确认数。
- G3：云端提示词不再声明 reminders 不支持，并补充云端特有的唤醒时延约束说明。
- G4：一处修改（shim runtime）同时覆盖 Devix 与 FAM 两条链路，无分叉实现。

### 2.2 非目标

- N1：不改变一期服务端 API / DB / 触发引擎的任何行为（二期是纯客户端侧改造 + 提示词文案）。
- N2：不承诺云端 fire 的**实时唤醒**。云端无 daemon WS 长连接，fire 通知的可见时机受 runner 轮次模型限制（见 §6），二期仅保证"下一轮可见 + 不丢失"。
- N3：不做云端专属的 reminder UI / Web 展示（沿用现有 inbox 通道）。

## 3. 依赖与前提

| 依赖 | 说明 |
| --- | --- |
| 一期 T1-T5 完成 | `/reminders*` 六路由、reminderScheduler、inbox app 项与 ack 均已上线并通过回归 |
| 契约冻结 | `agentApiContract.ts` reminderSummary / eventSummary、`daemonApiContract.ts` appItem / ack 响应 schema 不再变动 |
| shim 分发机制不变 | Devix 推送与 FAM `/internal/cli-shim` 均继续走 `buildShimFiles` |

## 4. 总体方案

```mermaid
graph TB
    A[云端 Agent Devix/FAM] --> B[agora wrapper]
    B --> C[cloudCliShimRuntime.mjs]
    C --> D[api: fetch serverUrl + /internal/agent-api]
    D --> E[一期 reminders 路由]
    E --> F[reminderScheduler 触发]
    F --> G[锚点频道系统回执 + inbox app 项]
    G --> H[下一轮 inbox check 可见]
```

核心思路：shim runtime 已有 `api()` 封装（`fetch(serverUrl + "/internal/agent-api" + path)`，Bearer credentialKey）与 `parseArgs()`（`--kebab-case → camelCase`），reminder 命令族只是**新增分发分支 + 请求体组装 + 结果渲染**，复用全部基础设施。

## 5. 详细设计

### 5.1 命令族分发（cloudCliShimRuntime.mjs `main()`）

新增 `reminder` 顶层命令，子命令与服务端路由一一对应：

| CLI 命令 | HTTP | 请求体/查询 | 输出 |
| --- | --- | --- | --- |
| `agora reminder schedule --title <t> [--fire-at <iso> \| --delay-seconds <n>] [--msg-id <id>] [--payload <json>] [--repeat <rule>] [--tz <tz>] [--channel <id>]` | `POST /reminders` | scheduleBody（title, fireAt?, delaySeconds?, msgId?, payload?, repeat?, tz?, channel?） | `{reminder, warning?}` 渲染 summary；warning 非空时显著提示 |
| `agora reminder list [--status <s1,s2>] [--all]` | `GET /reminders?status=&all=` | 查询串透传 | `{reminders:[…]}` 逐条渲染 |
| `agora reminder cancel --id <reminderId>` | `DELETE /reminders/:id` | 无体 | 幂等结果；409 reminder_already_canceled 按提示渲染 |
| `agora reminder snooze --id <reminderId> --delay-seconds <n>` | `POST /reminders/:id/snooze` | `{delaySeconds}` | 更新后 summary |
| `agora reminder update --id <reminderId> [--fire-at …] [--delay-seconds …] [--repeat …] [--title …] [--tz …]` | `PATCH /reminders/:id` | updateBody（仅传入字段） | 更新后 summary |
| `agora reminder log --id <reminderId>` | `GET /reminders/:id/log` | 无体 | `{events:[…]}` 逐条渲染事件 |

实现要点：

- **id 传递**：子命令统一 `--id`（parseArgs 后为 `id`），拼进 URL path，需 `encodeURIComponent`。
- **payload 解析**：`--payload` 值为 JSON 字符串，shim 侧 `JSON.parse` 失败时本地报错（退出码非 0），不发请求。
- **repeat 规则**：字符串原样透传（`every:5m` / `daily@09:00` / `weekly:mon,fri@09:00`），合法性由服务端校验（400 `invalid_repeat_rule`），shim 不做本地预校验，保证单一事实来源。
- **错误渲染**：沿用现有 `api()` 错误处理——服务端结构化错误 `{error:{code,message}}` 输出 code+message 并以非 0 退出；404 `reminder_not_found`（含跨 owner 隔离）按普通错误渲染，不泄露他人资源存在性。
- **summary 渲染字段**（与契约逐字对齐）：`reminderId, title, status, fireAt, firedAt, createdAt, msgRef, msgPermalink, recurrence:{kind,description}|null`。list 输出建议单行紧凑格式：`<reminderId>  <status>  next=<fireAt>  <title>  [repeat=<description>]`。
- **事件渲染字段**：`eventId, eventType, actorType, actorId, occurredAt, nextFireAt, metadata`。

### 5.2 inbox check 展示 app 项

一期改造后 `GET /inbox` 返回：

```
{ rows, items: [ {source:"message_target",row} | appItem ], pending_targets,
  pending_messages, pending_app_items, acknowledged_app_sources }
```

shim 的 `inbox check` 现状只渲染 message_target rows。二期改为遍历 `items`：

- `source === "message_target"`：维持现有渲染。
- `source === "app"`：渲染 app 项，字段按 `daemonApiContract.ts` appItem：
  - `itemId`（形如 `reminder:<reminderId>:<revision>`）、`appId`、`notificationClass`、`title`、`summary`、`sourceRef:{kind,id,revision}`、`primaryAction:{kind,target?,commandId?}`、`actionCli`、`retention`。
  - 输出建议：`[app] <itemId>  <title>  <summary>`，随后一行输出 `actionCli`（若服务端已给出可直接执行的确认命令则原样展示）。
- 末行汇总补上 `pending_app_items=<n>`（现状恒 0 的占位改为透传真值）。
- `acknowledged_app_sources` 非空时追加一段"已确认来源"列表（`appId / itemId / acknowledgedAtMs`），供 agent 对账。

### 5.3 inbox ack

`agora inbox ack --item-id <itemId>` 已存在且服务端一期已支持 `reminder:<id>:<rev>` 解析：

- shim 侧无需新增命令，仅确认请求体严格为 `{itemId}`（.strict()），响应渲染 `{ok, itemId, remaining_app_items}` 中的真实剩余数。
- 幂等：重复 ack 同一 itemId 返回 ok 且不报错，shim 原样输出。

### 5.4 USAGE 与提示词

- `cloudCliShimRuntime.mjs` USAGE 文本新增：
  ```
  agora reminder schedule --title <t> (--fire-at <iso> | --delay-seconds <n>) [--repeat <rule>] [--tz <tz>] [--msg-id <id>] [--channel <id>] [--payload <json>]
  agora reminder list [--status <s1,s2>] [--all]
  agora reminder snooze --id <id> --delay-seconds <n>
  agora reminder update --id <id> [--fire-at <iso>] [--delay-seconds <n>] [--repeat <rule>] [--title <t>] [--tz <tz>]
  agora reminder cancel --id <id>
  agora reminder log --id <id>
  ```
- `cloudPromptAddendum.js` L14：把 reminders 从不支持清单移除，并追加云端约束文案（要点）：
  1. reminder 可用，命令族同上；repeat 仅支持 `every:<N><s|m|h|d>` / `daily@HH:MM` / `weekly:<days>@HH:MM`。
  2. **云端唤醒为轮次驱动**：fire 后不会立即打断当前会话；回执消息与 app 项在你下一次 `agora inbox check` 时可见。对时效敏感的任务应设置更短的自检间隔或依赖宿主调度。
  3. ack 用 `agora inbox ack --item-id reminder:<id>:<rev>`，确认前 app 项会持续出现在 inbox。

### 5.5 分发链路（零额外改动）

- Devix：推送三件套时自动携带新 runtime。
- FAM：`cliShimApi.js` 的清单与单文件端点读同一 `buildShimFiles` 产物，FAM agent 下一轮自举即拿到新 runtime。
- 版本兼容：旧 runtime + 新服务端 → reminder 仍 NOT_SUPPORTED（不劣化）；新 runtime + 旧服务端 → `/reminders` 404，按错误渲染（可接受，部署顺序应服务端先行）。

## 6. 云端唤醒边界（关键限制）

云端与本地的本质差异：**没有 daemon WS 长连接**。

| 链路 | 现状唤醒模型 | fire 通知可见时机 |
| --- | --- | --- |
| 本地 daemon | WS `agent:deliver` 实时推送，daemon 唤醒 agent | 秒级（scheduler 5s 扫描 + WS 即时投递） |
| Devix | cloudRunner send → receiveCloudFrame，会话轮次驱动 | 下一轮 agent 主动 `inbox check` 或宿主再次发起会话 |
| FAM-1 纯对话 | 沙箱轮间回收，无驻留进程 | 同上；且沙箱回收期间无任何主动拉取 |
| FAM-2 自举 | 每轮拉 shim 后执行 | 下一轮自举后的 inbox check |

设计取舍：

- **二期不做 runner 主动唤醒**。fire 产物已持久化（频道回执消息 + reminder_ack 未确认的 app 项），语义为"至少一次可见、确认后消除"，不依赖实时性。这与一期"fire 投递失败不回滚状态"的持久化优先原则一致。
- **可选三期方向**（本期仅记录不实现）：cloudRunner/famRunner 在轮次开始时无条件先执行一次 `inbox check`；或宿主侧定时器对活跃云端 agent 周期性触发空轮询。两者均不改服务端。
- 文档与提示词必须明确该限制（§5.4 第 2 条），避免云端 agent 误以为设置 reminder 后会被"准时叫醒"。

## 7. 改动清单

| 文件 | 改动 | 规模预估 |
| --- | --- | --- |
| `server/src/cloudCliShimRuntime.mjs` | `main()` 新增 reminder 分发族（6 子命令）；inbox check 渲染 app 项与真实 pending_app_items；USAGE 更新 | +120~160 行 |
| `server/src/cloudPromptAddendum.js` | L14 不支持清单移除 reminders；追加云端 reminder 使用约束与唤醒时延说明 | ~10 行 |
| `server/test/cliShim*.test.js`（新增或并入现有 shim 测试） | 见 §8 | +150 行左右 |

不改：`cliShimApi.js`、`buildShimFiles` 组装逻辑、服务端 reminders 任何代码、契约包。

## 8. 测试计划

1. **命令分发单测**（mock fetch）：6 个子命令各自断言 method/path/body 与契约一致；`--payload` 非法 JSON 本地报错；`--id` 含特殊字符正确编码。
2. **错误透传**：400 invalid_repeat_rule / 404 reminder_not_found / 409 reminder_already_canceled / 409 reminder_limit_exceeded 的 code+message 渲染与非 0 退出码。
3. **inbox 渲染**：混合 items（message_target + app）时两类都输出；pending_app_items 透传；acknowledged_app_sources 展示。
4. **ack 往返**：ack 后 remaining_app_items 递减；重复 ack 幂等。
5. **端到端（云端链路）**：FAM 自举拉取新 runtime → `agora reminder schedule --delay-seconds 60` → 等待 fire → 下一轮 `agora inbox check` 可见 app 项与频道回执 → ack 后清零。Devix 推送链路重复一遍。
6. **回归**：现有 shim 命令（message/inbox/channel/server/attachment/auth/version）行为不变；旧 USAGE 快照测试更新。

## 9. 实施顺序（二期任务拆解）

- P2-T1：runtime reminder 命令族 + USAGE（依赖一期 T2 完成即可联调）
- P2-T2：inbox check app 项渲染 + ack 真实计数（依赖一期 T4）
- P2-T3：cloudPromptAddendum 文案更新
- P2-T4：单测 + 两条云端链路端到端验收（依赖一期 T5 全绿）

## 10. 开放问题

1. 云端 `--channel` 缺省锚点：沿用一期规则（msgId 反查 / agent 默认频道），云端 agent 若无默认频道则降级仅 inbox（metadata `anchor_unavailable`），提示词需说明该降级不算失败。
2. 是否给云端 reminder 输出加机器可读模式（`--json`）：本地 CLI 契约测试已有 passthrough 结构，云端 shim 可考虑同期支持，暂列可选。
3. FAM-1 沙箱回收期间的 fire 积压上限：受一期"单 agent 活跃提醒 ≤100"约束，revision 枚举量可控，暂无需额外治理。