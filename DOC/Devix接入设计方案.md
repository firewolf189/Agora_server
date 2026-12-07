# Devix 接入设计方案（方案 A + A2）

> 状态：设计定稿（含前端交互决策），待实施
> 日期：2026-11-13
> 定位约束：云 agent 与本地 agent 在群聊中完全对等，无功能差别。
> 命名约定：平台对外展示名 **Devix**（底层为 CloudAgent OpenAPI / Aone 个人沙箱）；
> 内部 runtime id 沿用 `cloudagent`，env 前缀沿用 `CLOUD_AGENT_*`，不改内部契约。

## 1. 背景与目标

现有 agent 运行链路依赖本地机器上的 agora-computer daemon（WebSocket 接入 server，
拉起本地 CLI runtime）。目标：接入 Devix（CloudAgent OpenAPI，Aone 个人沙箱），
让 agent 可以直接运行在云沙箱中，复用现有群聊的全部能力：

- DM / 群聊 / 线程 / mention 路由
- fanout、对话归属（conversation owner）、awaitHuman 暂停闸
- 回执结算（read / responded）、inbox 消费
- 附件上传 / 下载 / 分享
- Agent 页面启停、活动看板（activity board）、在线状态

### 方案选型结论

- **方案 A**：server 侧新增 Devix REST 适配器（cloudAgent runner），不经过 daemon WS。
- **A2**：沙箱内放置 `agora` CLI shim（纯 JS），直连 server 的 `/internal/agent-api`，
  agent 回复走与本地 agent 完全相同的协议路径。

否决的替代方案：
- 方案 B（在沙箱里跑 agora-computer daemon 回连 server）：沙箱 → 本机 Mac 网络不可达，
  且 CentOS/glibc/SEA 二进制分发历史坑多，部署复杂。
- 纯 events 文本解析回收回复：无协议保证，破坏回执/路由语义，无法对等。

## 2. 实测结论（探针验证，已完成）

CloudAgent OpenAPI：
- Base: `https://c9fa2f-sandbox-sessiond10266e126084d25b8-58596.agent.alibaba-inc.com/open-api/v1`
- 鉴权：`Authorization: Bearer ck_…`（个人 token，单容器，无生产 SLA）
- 端点：workspaces / sessions CRUD、`POST /sessions`（project_path + prompt +
  provider(默认 claude) + model，立即返回 session_id）、
  `POST /sessions/:id/messages`（异步）、`GET /sessions/:id/events?after=cursor`（增量）、
  stop、clear-context、`files/upload`。

三个关键实测结论：

1. **events schema**：
   `{events:[{cursor,type:"text"|"thinking"|"tool_use"|"tool_result",role,content,tool_name,tool_input,timestamp}],has_more,is_processing,pending_approvals}`
2. **网络可达性**：沙箱 → A 机器（11.161.48.120:8787）可达；沙箱 → 本机 Mac 不可达。
   **端到端验证必须在 A 机器部署环境进行。**
3. **忙时行为**：session 处理中时 `POST messages` 仍被接受，且会打断当前 tool
   （约 2 秒内处理插队消息）；原任务的 tool 被拒两次后 agent 会放弃重试。
   → 云端提示词 addendum 必须写明"回复插队消息后继续原任务"。

沙箱环境：node v22.22.2 自带，无需安装任何二进制。

## 3. 总体架构

```
人类 / Web UI
     │
     ▼
server (A 机器)
  ├─ humanApi / agentApi ──► fanout ──► daemonHub（外层）
  │                                        │
  │                     runtime !== cloudagent │ runtime === cloudagent
  │                            ▼               ▼
  │                     daemonWs(base)     cloudAgentRunner
  │                     本地机器 daemon      │ REST: sessions/messages/events
  │                            │             ▼
  │                            │        Devix 云沙箱（共享容器）
  │                            │          ├─ session A ← workspace/agora-a/
  │                            │          ├─ session B ← workspace/agora-b/
  │                            │          └─ agora shim（纯 JS）
  │                            │                │
  └──── /internal/agent-api ◄──┴────────────────┘
        （Bearer member.credential_key，回复路径完全一致）
```

要点：
- 消息投递入口不变：fanout → hub.deliver → **delivery 行落库**（与传输层解耦）。
- inbox 消费（consumeRead / consumeResponded / reconcileInbox / peekInbox）
  全部基于 DB pending 行，cloud delivery 行自动兼容，零改动。
- agent 回复统一走 `/internal/agent-api`（send/history/inbox/attachment…），
  shim 用 member.credential_key 直连，无需 daemon proxy。

## 4. 已定稿决策（用户批准）

| # | 决策点 | 结论 |
|---|--------|------|
| 1 | 沙箱共享方式 | 多云 agent 共享一个沙箱容器 + 一个 token；每 agent 独立 session + 独立 workspace 目录 `workspace/agora-<name>/` |
| 2 | task 命令面 | 二期实现；MVP shim 对 task 类命令明确报错"此 runtime 暂不支持" |
| 3 | 忙时消息策略 | 直发 concrete 文本（利用平台插队打断特性，人类优先天然成立）；提示词 addendum 写明"被打断后先回复人类，然后继续原任务" |
| 4 | session 恢复 | server 重启后优先恢复已有 session（状态存 cloud_agent_state 表）；session 失效则降级重建（重新注入系统提示词） |
| 5 | 新建 agent 默认机器 | Devix 虚拟机器存在且 online 时**默认选中**；机器下拉保留可切本地，不隐藏；未配置 CLOUD_AGENT_* 时回退现有行为 |
| 6 | 工作区创建 | **全自动派生** `workspace/agora-<name>/`，MVP 无用户输入框；**改名不搬家**：首次 start 落库 workspace_path 后复用，不随改名重新派生 |
| 7 | Machines 页展示 | Devix 虚拟机器显示为特殊条目「Devix 云沙箱」，**只读禁删**（同 local-computer 逻辑，server 自动重建）；无绑定/继续绑定/编辑入口 |
| 8 | 启动反馈 | Devix start 为异步长操作，UI 展示真实生命周期（正在创建云会话 → 运行正常 / 启动失败附原因），不得以"命令已发送"充当完成 |

## 5. 模块设计

### 5.1 虚拟云机器（cloud-sandbox computer 行）

- 在 computer 表插入固定 id 的虚拟机器（如 `66666666-6666-6666-6666-666666666666`），
  `runtimes_json = ["cloudagent"]`，不 mint computer key、无 daemon 连接。
- 效果：现有创建 / PATCH / start / stop API 的
  `parseRuntimes(computer).includes(runtime)` 校验（agentManagementApi L168、
  humanApi L631 / L749 / L831 共四处）**零改动通过**。
- 外层 snapshot 将该机器标为 online（配置了 CLOUD_AGENT_* 即视为在线）。
- detectRuntimeModels 对 cloudagent 特判：返回 default 模型（后续可接平台模型列表）。
- 接线点：index.js createApp 中 ensureCloudComputer（参照 ensureDefaultComputer）。
- 机器行需携带可识别标记（固定 id + 无 computer key），供前端判定「Devix 云沙箱」
  只读展示与禁删（见 6.3）。

### 5.2 DB 迁移（db.js，version < 11）

沿用现有 BEGIN IMMEDIATE / COMMIT 迁移模板，新增表：

```sql
CREATE TABLE cloud_agent_state (
  agent_id TEXT PRIMARY KEY,
  session_id TEXT,
  workspace_path TEXT,
  provider TEXT,
  model TEXT,
  cursor INTEGER DEFAULT 0,
  created_at TEXT,
  updated_at TEXT
);
```

workspace_path 语义（决策 6）：首次 start 派生 `workspace/agora-<name>/` 并落库，
之后改名 / 重启 / session 重建均复用落库值，不重新派生（避免旧工作区文件孤儿化）。

### 5.3 配置（config.js）

新增 env（沿用现有 env 读取模式）：
- `CLOUD_AGENT_BASE_URL`：OpenAPI base（含 /open-api/v1）
- `CLOUD_AGENT_TOKEN`：Bearer token
- 可选：轮询间隔（默认 ~1.5s）、虚拟机器 id

未配置时 cloudagent runtime 不可用（虚拟机器不创建或标 offline），本地链路零影响。

### 5.4 提示词 vendor（cloudPromptBuilder.js + build/ 生成脚本）

- 生成脚本从 bundle-agora.cjs 提取自包含 prompt block：
  - START 标记：`function describeSlockInstallation(audience) {`
  - END 标记：`function resolveDefaultSlockHome(`
  - 约 57792 bytes；机制复用 agora-computer-src/build/verify-responsiveness.cjs 的 vm 提取。
- prelude 两常量：
  - `MESSAGE_HEREDOC_DELIMITER2 = "SLOCKMSG"`
  - `AGENT_LOGIN_INTEGRATION_INVENTORY_PROJECTION3 = {copy:{heading:"",scope:"",exclusion:"",boundary:"",reference:""}}`
- 渲染参数（direct 风格，产物 ~44244 chars，基准 /tmp/cloud-prompt-ref.txt）：
  `buildPrompt({name,displayName},{commandShell:"posix",extraCriticalRules:[],includeStdinNotificationSection:true,messageNotificationStyle:"direct",postStartupNotes:[]})`
- 云端 addendum（追加在提示词末尾）：
  1. 运行环境为云沙箱，workspace 即当前目录；
  2. 被打断时：先处理并回复插队的人类消息，然后**继续被打断前的原任务**；
  3. task 命令面暂不支持，不要使用；
  4. 其余命令面（message/inbox/channel/server/attachment/auth）与本地一致。
- 渲染后做命令名替换：`\braft\b` → `agora`（词边界正则，已验证基准提示词中
  157 处 raft 全部为 CLI 命令名，唯一形似词 "drafts" 不会被误伤）。
  云侧 wrapper 因此命名 `agora`，与替换后的提示词一致。
- 其余内部契约严格保留：heredoc 分隔符 `SLOCKMSG`、
  `[Slock inbox notice...]` 前缀、`[target=… msg=shortid …]` 消息头格式、SLOCK_* env。
- 注意：本地 agent 链路的 wrapper 仍名 `raft`（L1 改名决策，agora-computer 不动）；
  本次改名仅作用于云侧 shim 与云端提示词渲染。

### 5.5 cloudAgentRunner（server/src/cloudAgent.js）

REST client + 生命周期管理，接口对齐 daemonHub 所需子集：

- **start(member)**：
  1. ensure workspace：优先读 cloud_agent_state.workspace_path（改名不搬家），
     无则派生 `workspace/agora-<name>/`（POST workspaces，幂等）并落库；
  2. files/upload 推送 shim 三文件：`agora`（wrapper）、`agora-shim.mjs`、`config.json`
     （含 serverUrl、credential_key、agentName）；
  3. 查 cloud_agent_state：有 session → 探活恢复；无 / 失效 → POST /sessions
     （project_path + 完整系统提示词 + provider/model），落库 session_id；
  4. 启动 events 轮询循环（`GET events?after=cursor`，~1.5s，has_more 立即续拉）；
  5. 重放 DB 中该 agent 的 pending inbox 行（复刻 replayAgent 语义）。
- **deliver(member, message, …)**：
  1. 复刻 base deliver 的 delivery 行 SQL：
     `UPDATE member SET delivery_seq=delivery_seq+1 … RETURNING` +
     `INSERT INTO delivery (…, state='pending', inbox_state='pending', …)`；
  2. 用 toAgentEnvelope 渲染 concrete 文本（与本地 daemon 注入格式一致，含
     `[target=… msg=… time=… sender_type=…]` 头 + 正文 + mention 信息）；
  3. `POST /sessions/:id/messages`（忙时也直发，见决策 3）；
  4. 成功后 `UPDATE delivery SET state='sent', attempts=attempts+1`；
     失败标 failed 并走既有失败通知路径；
  5. 返回值形状对齐 base（sent / automatic / routeReason 等），fanout 零改动。
- **stop(member)**：POST stop → 停轮询 → 状态落库（保留 session 供恢复）。
- **轮询产物 → activity 帧**：把 events 映射为 daemon 风格帧
  （clientSeq / launchId / observedAtMs / toolName / target / detail / detailKind），
  经 noteActivity 同款去重（clientSeq+launchId）进入 activityBoard，
  actionRuns 按 toolName+target 分组规则自动兼容。
- **状态机对接**：cloud start 为异步长操作，外层 beginOperation 后由 runner 回调
  completeStart / failOperation；超时沿用 agentOperationTimeoutMs 语义但云端
  start 需放宽（建 session + 注入提示词可能 >15s，单独超时配置）。

### 5.6 daemonHub 分流（外层 daemonHub.js）

- `startAgents`：按 member.runtime 拆 targets；cloud 组走 runner（异步
  completeStart/failOperation），本地组走原 base.startAgents 逻辑，结果合并。
- `stopAgents` / `deliver` / `snapshot` / `isStarted`：同样按 runtime 分流。
- snapshot：base agents + cloud agents 合并，cloud 机器标 online。
- events：runner 产生的 delivery / agent.status / agent.activity 等价事件并入现有
  事件流，UI 无感知。
- **本地 agent 链路零改动**（base daemonWs.js 不动）。

### 5.7 agora CLI shim（server/src/cloudCliShim.js 输出产物）

三个文本文件，start 时经 files/upload 推送到各 workspace：

1. `agora`：shell wrapper，`exec node "$(dirname "$0")/agora-shim.mjs" "$@"`
2. `agora-shim.mjs`：纯 JS（node 22 自带 fetch），读同目录 config.json，
   将 CLI 命令翻译为 `/internal/agent-api` 调用：

| 命令 | 后端端点 |
|------|----------|
| `agora message send --target … <<'SLOCKMSG'` | POST /send |
| `agora message read --channel/--around/--before/--after` | GET /history |
| `agora message check` | GET /events |
| `agora message search / react / resolve` | GET /search、POST·DELETE /messages/:id/reactions、GET /messages/:id/resolve |
| `agora inbox check / ack` | GET /inbox、POST /inbox/ack |
| `agora channel members` | GET /channel-members |
| `agora server info` | GET /server |
| `agora attachment upload --path --target` | POST /upload（multipart）→ 返回 attachmentId 供 send --attachment-id |
| `agora attachment view --id --output` | GET /attachments/:id |
| `agora auth whoami` | GET /server（取自身身份） |
| task 类命令 | 明确报错"此 runtime 暂不支持"（决策 2） |

3. `config.json`：`{serverUrl, credentialKey, agentName, displayName}`

输出格式严格仿本地 CLI：`[target=… msg=short8 time=… sender_type=…]` 消息头、
Read window 格式、inbox notice 前缀，保证提示词中的解析约定成立。

target 语法沿用：`#channel`、线程 `#channel:msgShortId`、DM `dm:@peer`。

## 6. 前端交互设计（决策 5~8 落地）

### 6.1 新建 Agent 弹窗（AddAgentDialog.jsx）

- **默认机器**：新建时若 Devix 虚拟机器存在且 online → `firstComputer` 优先选它
  （替换现有 `computers[0]` 逻辑）；编辑已有 agent 时仍尊重 agent.computerId。
- **机器下拉保留**：可切换本地机器，不隐藏选择项；未配置 CLOUD_AGENT_* 时
  虚拟机器不存在/offline，自动回退现有默认行为，本地用户零感知。
- **Runtime 展示**：下拉用友好名「Devix 云沙箱」（runtimes.js runtimeLabel 映射），
  持久化与提交值仍为内部 id `cloudagent`（遵循 Runtime 展示规范）。
- **模型字段**：detectRuntimeModels 特判返回 default 模型 → 检测状态直接 live、
  模型自动填充；用户创建 Devix agent 基本只需填内部名 + 展示名 + 描述。
- **无工作区输入框**：MVP 不出现任何 workspace 路径字段（决策 6）；
  二期如需自定义，加折叠「高级设置」并做路径校验，本期不做。
- **无新增机器引导**：Devix 机器不走 AddMachineDialog / attach 绑定流程；
  弹窗中"先绑定机器"类提示仅对本地机器生效。

### 6.2 创建/启动结果反馈

- Devix start 是异步长操作（建 session + 注入提示词可能 >15s），结果面板按
  真实生命周期展示：`正在创建云会话 → 运行正常 / 启动失败（附原因）`。
- 依托 runner 的 completeStart / failOperation 回调 + launchId 关联，
  忽略过期操作状态；失败保留明确错误原因（token 失效 / 沙箱不可达 / 超时），
  不得把"命令已发送"当成完成（遵循启停交互规范）。
- 编辑运行中 Devix agent 的模型/描述：沿用「保存并重启」主按钮 + 「仅保存」次按钮；
  云侧重启 = stop session → 重建/恢复 session，迁移语义与本地一致。

### 6.3 Machines 页面（MachinesView.jsx）

- Devix 虚拟机器显示为特殊条目「Devix 云沙箱」，状态只读：
  - 无绑定 / 继续绑定 / 编辑 / 删除按钮（server 启动自动重建，禁删同 local-computer）；
  - 详情展示：online 状态、承载的 agent 列表、沙箱共享说明（多 agent 共享容器）；
  - 不展示 hostname / OS / attach 命令等 daemon 专属字段。
- 判定依据：固定虚拟机器 id（或 computer 行无 key + runtimes 仅 cloudagent 标记），
  前后端用同一判定，避免误伤本地机器。
- 聊天侧栏机器状态摘要中同样以「Devix 云沙箱」只读呈现。

### 6.4 前端改动清单

- `AddAgentDialog.jsx`：默认机器选择逻辑（决策 5）。
- `runtimes.js`：cloudagent → 「Devix 云沙箱」展示名映射。
- `MachinesView.jsx` / `MachineStatusList.jsx`：虚拟机器只读条目 + 禁删（决策 7）。
- 创建结果面板：云会话生命周期文案与状态（决策 8，复用现有 lifecycleState 通道）。
- i18n：新增文案中英双语。

## 7. 对等能力边界

| 能力 | 云 agent | 实现方式 |
|------|----------|----------|
| DM / 群聊 / 线程 / mention | ✅ 对等 | delivery 行 + fanout 零改动 |
| 路由（owner / jev / default） | ✅ 对等 | routing 层不感知 runtime |
| awaitHuman 暂停闸 / 回执结算 | ✅ 对等 | agentApi 消费逻辑基于 DB |
| 附件上传 / 下载 / 分享 | ✅ 对等 | shim → /upload、/attachments |
| 启停 / 状态 / 活动看板 | ✅ 对等 | 虚拟机器 + runner 状态机 + activity 帧映射 |
| 忙时人类优先 | ✅（打断式） | 平台插队特性 + addendum 兜底 |
| task 命令面 | ❌ 二期 | shim 明确报错 |
| 本地文件 / 机器操作 | ❌ 语义不同 | 云 agent 操作的是沙箱 workspace，属预期 |

## 8. 部署形态

- **沙箱**：零安装。node v22 自带，shim 为 3 个文本文件经 files/upload 推送。
  不下载 agora-computer 二进制，绕开 glibc / SEA / EDR 全部历史坑。
- **A 机器**：只更新 server 代码 + 配置 CLOUD_AGENT_* env，重启 server。
- **本机 Mac**：仅构建时用 bundle 提取提示词（生成脚本），不参与运行时。
- **e2e 必须走 A 机器**（沙箱 → Mac 不可达）。

## 9. 实施顺序（七步）

1. **提示词 vendor**：build/ 生成脚本提取 prompt block →
   生成 server/src/cloudPromptBuilder.js + 云端 addendum；node --check 验证。
2. **基础设施**：db.js version<11 迁移（cloud_agent_state）；
   config.js 加 CLOUD_AGENT_* env；ensureCloudComputer 虚拟机器。
3. **cloudAgentRunner**：server/src/cloudAgent.js
   （REST client + start/stop/deliver/轮询/pending 重放；workspace 落库复用）。
4. **daemonHub 分流**：startAgents/stopAgents/deliver/snapshot 按
   runtime==='cloudagent' 分流；index.js 接线；detectRuntimeModels 特判；
   snapshot 云机器标 online。本地链路零改动。
5. **agora shim**：server/src/cloudCliShim.js
   （wrapper + shim.mjs + config.json 产物；MVP 命令面见 5.7）。
6. **前端交互**：AddAgentDialog 默认机器 + runtimes 展示名 +
   MachinesView 只读禁删 + 云会话生命周期反馈 + i18n（见 6.4）。
7. **验证与部署**：本地 mock 单测 → 同步 deploy/a-full/raft-server →
   A 机器部署命令（用户执行）→ 群聊 e2e
   （DM / 群聊 / mention / 回执 / 忙时人类优先 / 改名不搬家 / 重启恢复 session）。

## 10. 文件清单

新增：
- `server/src/cloudPromptBuilder.js`（生成产物）
- `server/src/cloudAgent.js`
- `server/src/cloudCliShim.js`
- `build/`（或 agora-computer-src/build/）提示词提取生成脚本

改动：
- `server/src/daemonHub.js`（外层分流）
- `server/src/db.js`（迁移 v11）
- `server/src/config.js`（cloud env）
- `server/src/index.js`（接线，如需）
- `server/web/src/components/AddAgentDialog.jsx`（默认机器）
- `server/web/src/components/MachinesView.jsx`、`MachineStatusList.jsx`（只读禁删）
- `server/web/src/runtimes.js`（展示名映射）
- `server/web/src/i18n.jsx`（新增文案）

不动：
- `server/src/daemonWs.js` 及全部本地 agent 链路
- `server/src/agentApi.js`、fanout、routing、messages、activityBoard
- AddMachineDialog（Devix 不走绑定流程）

## 11. 风险与缓解

| 风险 | 缓解 |
|------|------|
| 单容器无 SLA，沙箱重建后 session 全失效 | cloud_agent_state 探活失败自动降级重建（决策 4） |
| 忙时打断导致原任务 tool 被拒后放弃 | addendum 明确"回复后继续原任务"（实测结论 3） |
| token 泄漏面（config.json 含 credential_key） | credential_key 本就是 per-agent 最小权限凭据，与本地 daemon 下发等价；token 只存 server env |
| events 轮询延迟（~1.5s） | activity 看板秒级刷新可接受；消息回复走 shim 直连不受轮询影响 |
| 云端 start 超过 15s 操作超时 | cloud start 单独放宽超时配置；UI 展示真实生命周期（决策 8） |
| 多 agent 共享容器资源竞争 | MVP 接受（个人沙箱定位）；后续可扩多容器 |
| agent 改名导致工作区孤儿化 | workspace_path 首次落库后复用，改名不搬家（决策 6） |
| 虚拟机器被误删/误绑定 | 前端只读禁删 + server 启动自动重建（决策 7） |