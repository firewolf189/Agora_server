# FAM 平台 A2A 接入设计方案（FAM-1 对话适配器）

> 状态：实测验证完成，FAM-1 设计定稿待实施；FAM-2 沙箱已修复但被网络平面隔离阻塞（见 2.6）
> 日期：2026-11-13（2.6 复探更新：2026-11-19）
> 关联文档：《Devix接入设计方案.md》（Devix 沙箱路线，骨架复用来源）

## 1. 背景与目标

FAM（Fin-Agent-Management）平台对外暴露 A2A（Agent-to-Agent）协议接口。
目标：让 FAM 上托管的 agent 接入 agora 群聊，复用现有消息链路
（fanout / 路由 / delivery / 回执结算）。

与 devix（CloudAgent OpenAPI）路线的关键差异：

| 维度 | devix | FAM |
|------|-------|-----|
| 协议 | REST（sessions/messages/events） | A2A JSON-RPC 2.0（SendMessage / SendStreamingMessage） |
| 文件推送 API | ✅ files/upload | ❌ 无 |
| 忙时行为 | 插队打断（人类优先天然成立） | **硬拒绝**（-32602，不排队） |
| 会话标识 | session_id（客户端创建） | contextId（**服务端派生**，首轮返回） |
| 沙箱 | 个人容器，node 自带，已验证 | 平台 sandbox_agent，**两环境均故障** |

因此 FAM 有两条路线：

- **FAM-1（对话适配器）**：不传文件、放弃 CLI 通道。server 侧 adapter 把群聊
  消息渲染成文本经 A2A 发给 FAM agent，解析回复文本后以该 agent 身份代发回群聊。
  降级对等，**全部技术前提已实测成立，可立即开工**。
- **FAM-2（沙箱自举）**：利用沙箱 shell 能力，首轮消息指示 agent 自己
  `curl` 下载 shim 三文件（自举），成功后与 devix A2 路径完全同构（全对等）。
  **被沙箱故障卡在第 0 步**，待 FAM 侧修复后复探。

一句话：devix = server 主动推文件（有 API）；FAM = 没有推文件 API，
要么不传（FAM-1 降级），要么让 agent 自己拉（FAM-2，需沙箱可用）。

## 2. 实测结论（日常 + 线上双环境验证）

### 2.1 环境与凭证

| 环境 | 域名 | 测试凭证 |
|------|------|----------|
| 日常 | `fin-agent-management.taobao.net` | credential_id=41 |
| 预发 | `pre-fin-agent-management.alibaba-inc.com` | 未测 |
| 线上 | `fin-agent-management.alibaba-inc.com` | credential_id=18 |

- 测试 agent：`cc_test`（线上展示名"陈诚测试"）；执行工号：`69929`。
- JWT 不入库不入文档，运行时放 server env（测试期在 `/tmp/fam.env`）。
- **凭证按环境隔离**，三要求缺一不可：状态 active、scope 含 chat、
  绑定当前 agent_code。"签发"与"启用"是两个动作：
  401 `Active credential required` = 已签发未启用（日常/线上均踩过）。

### 2.2 请求规范（已验证）

```bash
curl -sS -X POST "$FAM_BASE/a2a/agents/$FAM_AGENT" \
  -H "Authorization: Bearer $FAM_JWT" \
  -H "X-FAM-User-Id: $FAM_USER" \
  -H 'A2A-Version: 1.0' \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":"p1","method":"SendMessage","params":{"message":{
        "messageId":"p1-m1","role":"ROLE_USER",
        "parts":[{"text":"..."}]}}}'
```

- 续聊：`params.message.contextId` 带上首轮返回的 contextId。
- SSE：method 改 `SendStreamingMessage`，加 `Accept: text/event-stream`、`curl -N`。
- 沙箱：加 `X-FAM-Use-Sandbox: true`（当前两环境均失败，见 2.5）。
- Agent Card：`GET $FAM_BASE/a2a/agents/$FAM_AGENT/card`（同鉴权头），
  线上返回 streaming:true、defaultInput/OutputModes=["text/plain"]。

### 2.3 FAM-1 前提逐项验证（两环境均通过）

| # | 前提 | 实测结果 |
|---|------|----------|
| 1 | Agent Card 获取 | ✅ 200，streaming:true |
| 2 | 首轮 SendMessage | ✅ COMPLETED，返回服务端 contextId（线上 8.4s） |
| 3 | contextId 续聊（多轮记忆） | ✅ 暗号验证正确（线上 1.8s；日常"蓝色河马"/线上"绿色帆船"） |
| 4 | SSE 流式 | ✅ task(SUBMITTED)→statusUpdate(WORKING)→artifactUpdate×N/ping→statusUpdate(COMPLETED) |
| 5 | 忙时行为 | ✅ 同 context 并发 → HTTP 200 + JSON-RPC `-32602 Context is busy; running task <id>`，0.2s 快速失败 |
| 6 | 拒绝不污染上下文 | ✅ 忙时拒绝后 context 仍有效，续聊暗号正确 |

关键会话锚点（测试产物）：
- 线上 contextId：`14367cd70622403796cb7fb9a45fb278`
- 日常 contextId：`1f7a7c83d3cd4ad68b2fdbb200270b88`
- contextId 派生维度：credential + tenant + agent + user + contextId。
  **换凭证或换工号，旧 context 全部失效** → 映射表必须按
  (credential, agent_code, user_id) 维度隔离。

### 2.4 线上 60s 网关硬超时（新发现，adapter 设计约束）

线上 Tengine ingress 对**同步**请求 60s 硬超时：长任务同步 SendMessage
被掐断返回 504 HTML，且任务可能仍在服务端继续跑（状态不可知）。
日常环境无此约束。

→ **adapter 统一走 SSE（SendStreamingMessage）**，两环境同一套代码，
彻底绕开网关超时，且拿到完整事件序。

### 2.5 沙箱故障证据（FAM-2 阻塞项，归因 FAM 服务端）

| 环境 | 症状 | 证据 taskId |
|------|------|-------------|
| 日常 | ~1.2s 秒 FAILED，FAILED 前零 artifactUpdate（供给阶段即死） | `a3598854dc7c4e3c841bd9376f212fa9`（四连探针）、`adb10f73acfb4508baa1b261b6ddf756`（pwd）、`f327b7670e9241f7bf7a502d0714a7b7`（SSE） |
| 线上 | WORKING 28~74s 后 FAILED；同步版 504@60s | `71cbdb5243a0424592db5bc49458b0c4`（命令探针）、`d5e298f03d6045519ccb0e27af354199`（**纯聊天也失败**） |

归因闭环（线上）：带沙箱头 + "不需要执行任何命令，直接回复 ok" 的纯聊天
同样失败 → 不是命令执行/提示词/客户端连通问题，而是**只要走沙箱通道，
会话本身就建立/运行不起来**。鉴权、路由、A2A 协议层全部正常。

失败文案均为通用兜底："Agent execution failed, timed out, or requires
unsupported interaction."，客户端拿不到细节，需 FAM 侧按 taskId 查
沙箱执行日志（实例创建、镜像、资源配额）。两环境失败模式不同，需分别排查。

沙箱修复后复探：重跑三前提探针（shell / node 或 curl / 出网到 A 机器
`http://11.161.48.120:8787`），请求体已备好 `/tmp/fam-t5-req.json`，
线上必须走 SSE。三前提全过 → FAM-2 可行，升级全对等。

### 2.6 沙箱修复后复探结果（2026-11-19，线上，SSE + X-FAM-Use-Sandbox: true）

沙箱本体已修复：任务 SUBMITTED→WORKING→COMPLETED 正常，多轮 contextId
续聊正常（锚点 contextId `feec1a3ff39d4c2b9136c0f88cdf6463`，
taskId `c263dc2e7fcb4ba7a51d7e4017bfa95a`）。三前提逐项：

| # | 前提 | 结果 |
|---|------|------|
| 1 | shell 工具 | ✅ bash 可用，pwd=`/home/admin/work-62242bbb8272` |
| 2 | node / curl | ✅ node v22.14.0、curl 7.61.1 |
| 3 | 出网到 A 机 11.161.48.120:8787 | ❌ 连接超时（8787/8009 均超时，非端口问题） |

前提 3 失败根因（工具取证，非猜测）：

1. 沙箱出口是**透明 MITM 代理 + 域名白名单**
   （`OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT=1`）；公网域名 DNS 都不解析，
   仅白名单内集团域名可达（如 FAM 自身域名 200）。
2. `check_sandbox_egress_hosts("11.161.48.120")` 返回
   `invalid: ip_never_allowed` —— **白名单只收域名，裸 IP 一律拒绝**，
   且无 API 写入口（`update_agent_config` 不含 egress 字段），
   静态白名单 91 条，只能平台管理员在 Diamond
   `SANDBOX_AGENT_EGRESS_HOSTS` 登记域名。
3. **平台侧旁路同样不通**：agent 用 `http_request`（平台侧发起、不走沙箱
   出口）请求 A 机 healthz 也超时 → FAM 线上环境（云上 VPC，路由表仅
   172.16/12、192.168/16 等）到集团 11.x 网段**无路由**。
   这不是白名单缺一条的问题，加域名也解决不了，是网络平面隔离。
4. 备选远程沙箱 MCP（`tao_fin_share---agent-sandbox`）未挂载到 cc_test
   （mcp_server_names 为空，API 不可写），且按机制推断同受一套出口策略。

**结论：线上 FAM-2 被网络平面阻塞，非沙箱故障。** 可行方向：

- **日常环境复探**（fin-agent-management.taobao.net 部署在集团内网，
  可能直达 11.x）——需日常 credential_id=41 的 JWT。
- 给 A 机服务一个沙箱可达的域名接入点（内网域名 + 白名单登记，
  或中继转发），需网络/平台侧配合。
- **FAM-1.5 折中**：server 主动经 A2A SSE 投递（方向 server→FAM，不受
  沙箱出网限制），agent 在沙箱内执行命令、结果经 artifact 文本回传。
  有执行能力，但无 shim 直连（附件/主动发消息仍靠文本协议）。
- 维持 FAM-1 纯对话适配器（全部前提已验证，随时可开工）。

### 2.7 日常复探 + FAM-1 真实 e2e（2026-11-20，credential_id=41）

**FAM-1 真实环境 e2e 全链路通过**（`server/scripts/fam-daily-e2e.mjs`，
真实 createApp 接线 → 日常 cc_test）：模型检测（真实 card）→ 启动生命周期 →
mention 投递 → SSE → 真实回复代发回群（"已记住。"）→ contextId 续聊暗号
命中（"紫色长颈鹿"）→ delivery acked + fam_context_map 持久化 → 停止。
日常锚点 contextId：`0c2e827248dc40b1813d0244d3264d9c`。
凭证运行时放 `server/.fam-daily.env`（不入文档不入库）。

**日常沙箱复探（FAM-2 前提）**：沙箱本体已修复（此前 2.5 的秒 FAILED 消失），
bash / node v22.14.0 / curl 7.61.1 全部可用。但第三前提依旧失败，且取证
证明**日常与线上是同一套网络平面隔离**，"日常部署在集团内网可直达 11.x"
的假设被证伪——FAM 管理面在集团内网，沙箱数据面两环境都跑在云上
aone-sandbox K8s 集群（asi-zjk，VPC DNS 100.100.2.x）：

| # | 取证项 | 结果 |
|---|--------|------|
| 1 | 沙箱 → A 机 11.161.48.120:8787 | ❌ 8s 超时（A 机服务本机实测 200，排除服务未起） |
| 2 | 路由表 | 仅 169.254/172.16-21/192.168，**无 11.x 路由** |
| 3 | 出口策略 | `OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT=1`，域名白名单（FAM 自身域名 200，公网域名 DNS 拒绝） |
| 4 | 入站端点 | `AONE_SANDBOX_ENDPOINT_TEMPLATE=c9fa2f-{id}-{port}.agent.alibaba-inc.com` 存在，但网关 404 "sandbox instance not found for ingress session"——**ingress 会话未注册**；沙箱内无任何注册 API/机制（execd/gate/bootstrap 全量取证 0 命中） |
| 5 | 沙箱持久性 | **轮间回收**：常驻进程（PPID=1）与 /tmp 文件在下一轮全部消失，hostname/IP/session ID 轮换（d27d5161… → 3903a33b…） |

**结论：FAM-2 在日常/线上均被阻塞，根因一致**（出网无 11.x 路由 + 入站
ingress 未注册且无自助开通入口 + 沙箱轮间回收无法常驻 daemon）。解锁需
平台侧配合：沙箱 ingress 注册 + 稳定实例，或 egress 白名单加可达中继域名。
反向连接变体（A 机 → 沙箱 endpoint）当前同样不可行。
FAM-1.5（server 主动 SSE 投递、artifact 文本回传）不受影响，但注意沙箱
文件系统轮间丢失，跨消息执行状态只能靠 contextId 对话记忆承载。

## 3. 总体架构（FAM-1）

```
人类 / Web UI
     │
     ▼
server (A 机器)
  ├─ humanApi / agentApi ──► fanout ──► daemonHub（外层）
  │                                        │
  │                     runtime !== fam      │ runtime === fam
  │                            ▼             ▼
  │                     daemonWs(base)    famAdapter
  │                     本地机器 daemon      │ A2A SSE: SendStreamingMessage
  │                            │             ▼
  │                            │        FAM 平台（cc_test 等托管 agent）
  │                            │             │ 回复 artifact 文本
  │                            │             ▼
  │                            │        adapter 解析 [target=…] 协议块
  └──── /internal/agent-api ◄──┴─────────────┘
        （Bearer member.credential_key，代发消息身份与本地 agent 一致）
```

骨架复用《Devix接入设计方案》：

- 消息投递入口不变：fanout → hub.deliver → **delivery 行落库**（与传输层解耦）。
- inbox 消费（consumeRead / consumeResponded / reconcileInbox / peekInbox）
  全部基于 DB pending 行，fam delivery 行自动兼容，零改动。
- 虚拟机器：computer 表插固定 id 行，`runtimes_json = ["fam"]`，
  不 mint computer key、无 daemon 连接 → 现有四处
  `parseRuntimes(computer).includes(runtime)` 校验零改动通过。
- daemonHub 按 runtime 分流（startAgents / stopAgents / deliver / snapshot），
  本地链路（daemonWs.js）零改动。
- 回复统一走 `/internal/agent-api/send`（credential_key 鉴权），
  消息以该 agent 身份进群聊，fanout / 路由 / 回执语义不变。

## 4. FAM-1 adapter 细化设计

### 4.1 状态表（db.js 迁移，沿用 BEGIN IMMEDIATE 模板）

```sql
CREATE TABLE fam_agent_state (
  agent_id TEXT PRIMARY KEY,
  agent_code TEXT NOT NULL,          -- FAM 侧 agent_code
  credential_id TEXT NOT NULL,       -- 凭证标识（JWT 本体只存 env/配置，不落库）
  user_id TEXT NOT NULL,             -- X-FAM-User-Id 工号
  env TEXT NOT NULL,                 -- daily | prod
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE fam_context_map (
  agent_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,           -- 会话作用域：channel / thread / dm 维度
  context_id TEXT,                   -- FAM 服务端派生，首轮后回填
  busy_task_id TEXT,                 -- 最近一次 -32602 返回的 running task
  queue_json TEXT DEFAULT '[]',      -- 待发消息队列（见 4.3）
  updated_at TEXT,
  PRIMARY KEY (agent_id, scope_key)
);
```

- contextId 映射粒度：**每 (agent, channel/thread/DM) 一个 contextId**，
  与群聊对话归属模型对齐；首轮不传 contextId，从响应回填。
- 凭证/工号变更 → 清空该 agent 全部 context_map（旧 context 已失效）。
- context 失效（服务端窗口过期/报错）→ 降级重建：清 context_id 重发，
  并在文本中补注关键上下文摘要（提示词约定）。

### 4.2 配置（config.js）

- `FAM_BASE_URL`：按环境选择域名（日常/线上）。
- `FAM_JWT`：chat scope、active、绑定 agent_code 的凭证。
- `FAM_USER_ID`：执行工号。
- 可选：排队退避参数、SSE 读超时、虚拟机器 id。
- 未配置时 fam runtime 不可用（虚拟机器标 offline），本地链路零影响。

### 4.3 投递与排队（deliver）

FAM 忙时**硬拒绝、不插队**（与 devix 相反），adapter 必须自己排队：

1. 复刻 base deliver 的 delivery 行 SQL（delivery_seq 自增 + INSERT pending）。
2. 渲染 concrete 文本：`[target=… msg=… time=… sender_type=…]` 头 + 正文 +
   mention 信息（与本地 daemon 注入格式一致，提示词解析约定不变）。
3. 查 fam_context_map 对应 scope：
   - 空闲 → 直接发 SSE 请求；
   - 忙 → 入 queue_json 排队（FIFO）。
4. 收到 `-32602 Context is busy` → 记录 busy_task_id，消息回队列，
   **指数退避重试**（如 2s/4s/8s…上限 60s；或监听当前 SSE 终态后立即冲刷队列）。
5. 当前任务 SSE 到 COMPLETED/FAILED 终态 → 立即冲刷该 scope 队列（下一条出队）。
6. 发送成功 → delivery 标 sent；重试耗尽 → 标 failed，走既有失败通知路径。
7. 返回值形状对齐 base（sent / automatic / routeReason），fanout 零改动。

**人类优先的取舍**（FAM-1 固有限制）：人类消息可能排队到当前任务结束。
备选：为人类紧急消息开独立 contextId 插队（代价：丢失该频道上下文记忆）。
MVP 采用排队 + 终态冲刷，不做插队；提示词 addendum 要求 agent 回复尽量简短、
长任务分轮汇报，缩短忙窗口。

### 4.4 SSE 消费

- method `SendStreamingMessage`，`Accept: text/event-stream`。
- 事件处理：
  - `task`(SUBMITTED)：记录 taskId（排障锚点，落日志）。
  - `statusUpdate`(WORKING)：agent 状态标 working；可映射粗粒度 activity 帧。
  - `artifactUpdate`：增量拼接回复文本（拼接规则与 FAM 文档一致，已实测）。
  - `ping`：心跳，刷新读超时计时。
  - `statusUpdate`(COMPLETED)：终态 → 解析全文 → 代发 → 冲刷队列。
  - `statusUpdate`(FAILED)：终态 → delivery 标 failed + 失败通知（附 taskId）→
    冲刷队列（拒绝/失败不污染 context，已实测）。
- 读超时：无事件超过阈值（如 120s，ping 会续命）→ 断流、标 failed、附 taskId。
- SSE 断连但任务可能仍在跑：**不盲目重发**（会撞 busy），先退避探测。

### 4.5 文本回传协议（无 shim 的替代约定）

FAM-1 没有 CLI shim，回复路由靠**提示词定义的文本协议**：

- FAM agent 系统提示词（FAM 平台侧配置 + adapter 首轮注入 addendum）约定：
  - 回复普通消息：直接输出正文（默认发回来源 scope）。
  - 定向发送：输出协议块

    ```
    [target=#channel]
    正文…
    [/target]
    ```

    target 语法沿用：`#channel`、线程 `#channel:msgShortId`、DM `dm:@peer`。
  - 一条回复可含多个协议块（多目标分发）。
- adapter 解析：
  - 有协议块 → 逐块调 `/internal/agent-api/send`（credential_key）。
  - 无协议块 → 整段文本发回来源 scope（兜底，保证永远有回复）。
  - 解析失败/非法 target → 正文兜底回来源 + 日志告警，不丢消息。
- 协议是**尽力而为**（LLM 输出无协议保证），这是 FAM-1 与 shim 路线的本质
  差距：回执/路由语义仍由 server 侧 send 落库保证，但"agent 想发给谁"
  依赖模型遵守格式。提示词需给 few-shot 示例并强调格式纪律。

### 4.6 提示词 addendum（首轮注入 / FAM 平台侧系统提示词）

1. 你在 agora 群聊中，收到的消息带 `[target=… sender_type=…]` 头；
2. 回复格式纪律（4.5 协议 + 示例）；
3. 你是顾问/评审角色：不能执行命令、不能收发附件，执行类任务明确说明
   并建议转给有执行能力的 agent；
4. 长任务分轮简短汇报，避免长时间占用 context（忙时人类消息会排队）；
5. 不要虚构执行结果（无 tool 证据链，进度自报不可校验）。

### 4.7 生命周期

- **start(member)**：校验凭证（Agent Card 探活）→ 状态落库 →
  重放 DB pending inbox 行（复刻 replayAgent 语义）。无沙箱供给，
  start 是轻量操作，沿用 agentOperationTimeoutMs 即可。
- **stop(member)**：终止在途 SSE 流 → 队列冻结（保留）→ 状态落库。
  在途 FAM 任务无法取消（平台无 cancel API 验证记录），自然跑完，
  终态回调时若已 stop 则只落日志不代发。
- **snapshot**：配置了 FAM_* 即虚拟机器标 online；agent 状态由
  SSE 在途/队列深度推导（idle / working / queued）。

## 5. 能力边界（FAM-1 降级对等）

| 能力 | 本地/devix agent | FAM-1 agent | 说明 |
|------|------------------|-------------|------|
| DM / 群聊 / 线程 / mention 路由 | ✅ | ✅ | delivery + fanout 零改动 |
| 回执结算 / awaitHuman 暂停闸 | ✅ | ✅ | 基于 DB，server 侧保证 |
| 多轮上下文 | ✅ | ✅（受限） | 服务端 context 窗口，脆弱性见 4.1 |
| 发消息/读历史 | agent 主动、协议保证 | ⚠️ adapter 代发 | 读历史需 adapter 注入文本；发靠协议块解析 |
| 附件上传/下载/reaction/task | ✅ | ❌ | FAM 无文件 API，纯文本通道 |
| tool 级活动帧 | ✅ | ❌ | 只有 WORKING/终态粗粒度状态 |
| 忙时人类优先 | 插队打断（devix） | ❌ 排队 | 硬拒绝特性决定，见 4.3 |
| 执行命令 / 跑代码 | ✅ | ❌ | 无沙箱 |

**角色定位：顾问 / 评审 / 问答**。执行类任务显式路由给有沙箱或本地
runtime 的 agent（路由描述必须含具体领域关键词，避免泛化描述导致误路由）。
FAM-2 验证通过后此表升级为全对等。

## 6. FAM-2 升级路径（待沙箱修复）

1. FAM 侧修复沙箱（日常/线上分别排查，taskId 见 2.5）。
2. 重跑三前提探针（SSE 版）：
   - shell 工具可用（`pwd` 有真实输出）；
   - node 或 curl 可用（`node --version` / `curl --version`）；
   - 出网到 A 机器（`curl http://11.161.48.120:8787/api/server`）。
3. 三前提全过 → 首轮消息自举：指示 agent curl 下载 shim 三文件
   （wrapper / shim.mjs / config.json，产物复用 cloudCliShim.js）→
   之后走与 devix A2 完全相同的路径（shim 直连 /internal/agent-api）。
4. 任一前提不过 → 维持 FAM-1，不赌。

FAM-1 与 FAM-2 共享 delivery / daemonHub 分流 / 虚拟机器 / 状态表骨架，
升级只替换 runner 内部实现，外层零改动。

## 7. 实施顺序（FAM-1，五步）

1. **基础设施**：db.js 迁移（fam_agent_state / fam_context_map）；
   config.js 加 FAM_* env；ensureFamComputer 虚拟机器。
2. **famAdapter**：server/src/famAgent.js
   （A2A SSE client + contextId 映射 + 排队/退避 + 终态冲刷）。
3. **文本协议解析 + 代发**：协议块解析器 + /internal/agent-api/send 代调；
   兜底回来源策略。
4. **daemonHub 分流**：runtime==='fam' 分流接线；detectRuntimeModels 特判；
   snapshot 合并。本地链路零改动。
5. **验证与部署**：mock SSE 单测（排队/退避/终态冲刷/协议解析兜底）→
   日常环境真实凭证 e2e（DM/群聊/mention/回执/忙时排队）→
   线上 e2e（重点验证 SSE 绕过 60s 网关）。

## 8. 文件清单

新增：
- `server/src/famAgent.js`（adapter：SSE client + 队列 + 状态机）
- `server/src/famProtocol.js`（文本协议块解析/渲染）
- `server/test/famAgent.test.js`

改动：
- `server/src/daemonHub.js`（外层分流，与 cloudagent 分流同构）
- `server/src/db.js`（迁移）
- `server/src/config.js`（FAM_* env）
- `server/src/index.js`（接线）

不动：
- `server/src/daemonWs.js` 及全部本地 agent 链路
- `server/src/agentApi.js`、fanout、routing、messages、activityBoard
- 前端（runtime 选项由机器 runtimes_json 驱动，自动出现）

## 9. 风险与缓解

| 风险 | 缓解 |
|------|------|
| 线上 60s 网关同步超时 | 统一 SSE（4.4），已实测约束 |
| 忙时硬拒绝导致消息积压 | 按 contextId 排队 + 终态冲刷 + 指数退避（4.3） |
| 文本协议被模型破坏（格式漂移） | few-shot + 格式纪律提示词；无块兜底回来源；解析失败告警不丢消息 |
| context 窗口过期/凭证变更失效 | 映射表按 (credential, agent, user) 隔离；失效降级重建 + 上下文摘要补注 |
| SSE 断连后任务状态不可知 | 不盲目重发，退避探测 busy；taskId 全量落日志供排障 |
| FAM 任务失败无细节（通用文案） | taskId 落日志 + 失败通知附锚点，FAM 侧查服务端日志 |
| 无 tool 证据链，进度自报不可校验 | 定位顾问角色；执行任务路由给有沙箱 agent；提示词禁止虚构执行结果 |
| 沙箱长期不修，FAM-2 无法升级 | FAM-1 独立可用，不依赖 FAM-2；骨架预留升级位 |

## 10. 待决事项

1. **实施开工批准**：FAM-1 设计已定稿（本文档），等用户确认后开工。
2. **人类紧急消息插队**：MVP 不做（排队 + 终态冲刷）；若实际忙窗口过长
   再评估独立 contextId 插队方案（代价：丢频道上下文）。
3. **FAM 侧沙箱修复**：用户拿 2.5 的 taskId 找 FAM 排查；修复后复探三前提。
4. **预发环境**：未验证；上线前如需预发灰度，补一轮同清单探针。