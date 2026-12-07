# 云端 Agent Per-Agent 凭证配置设计（Devix / FAM）

> 状态：已实施并验证（219/219 回归 + 真实日常 e2e per-agent 路径通过）。决策日期 2026-11-13。
> 关联文档：`DOC/Devix接入设计方案.md`、`DOC/FAM平台A2A接入设计方案.md`。

## 1. 背景与目标

现状：Devix（CloudAgent OpenAPI）与 FAM（A2A）的调用凭证全部来自服务端全局
env（`CLOUD_AGENT_BASE_URL/TOKEN`、`FAM_BASE_URL/JWT/USER_ID`），单例 client，
所有云端 agent 共用一套凭证。问题：

- 每个用户的 Devix 沙箱地址（baseUrl 含个人沙箱 session id）与 Token 不同，
  全局 env 无法承载多用户；FAM 凭证必须绑定调用者工号与 agent_code 授权。
- 虚拟云机器"存在与否"由 env 齐备决定，未配置 env 的部署连创建云端 agent
  的入口都没有。

目标：**用户在创建 / 编辑 agent 时填入该 agent 调用所需的凭证**（FAM：JWT +
工号，可选服务地址；Devix：沙箱地址 + Token），per-agent 存储、per-agent
client；env 降级为默认回退；凭证缺失的报错下沉到 agent 启动时。

## 2. 决策记录

| # | 决策点 | 结论 |
|---|--------|------|
| D1 | 凭证存储 | **A：明文落库 + API 严格脱敏**。secret 只进不出：任何 API 响应不回显本体，只回摘要（configured / credential_id / env / user_id / secret 尾 4 位）。工作区非 git 仓库、单机自托管，加密落库收益低；后续如需加密可平滑升级存储层。 |
| D2 | env 去留 | **保留为默认回退**。agent 无凭证行（或行内字段为空）时逐字段回退 env；表单可预填 env 摘要；存量部署零破坏。 |
| D3 | Devix 填写范围 | **沙箱地址 + Token 都填**。Devix baseUrl 含个人沙箱 session id，只填 Token 不够。 |
| D4 | 校验时机 | **创建前填完即验证**：新增草稿探测端点，FAM 拉 agent card、Devix 探活 workspaces；401/403/超时当场报错。启动时仍做最终校验（双保险）。 |

沿用既有决策：FAM 的 `agent_code` 继续走 `member.model` 字段（不新增字段）；
改名不搬家、contextId 续聊、busy 退避等 FAM-1 语义全部不变。

## 3. 数据模型（db v13）

```sql
CREATE TABLE IF NOT EXISTS agent_cloud_credential (
  agent_id   TEXT PRIMARY KEY,
  runtime    TEXT NOT NULL CHECK (runtime IN ('cloudagent','fam')),
  base_url   TEXT,          -- 可空：回退 env
  secret     TEXT,          -- FAM=JWT；Devix=Token。明文（D1），API 永不回显
  user_id    TEXT,          -- FAM 工号；Devix 不用
  env        TEXT,          -- FAM 由 baseUrl 派生 daily/prod；Devix 为 NULL
  created_at TEXT,
  updated_at TEXT
);
ALTER TABLE cloud_agent_state ADD COLUMN credential_fingerprint TEXT;
```

- 无行 = 完全回退 env；有行 = 行内非空字段优先，空字段仍回退 env（逐字段合并）。
- `credential_fingerprint` = sha256(baseUrl|token)，Devix 换凭证时作废旧
  session（沙箱换了，旧 session 必然失效）。FAM 侧复用 `fam_agent_state`
  既有维度（agent_code/credential_id/user_id/env）变更清 context 的逻辑。
- agent 删除（软删）时同步删除凭证行；runtime 改离云端时删除凭证行。

## 4. 凭证解析（server/src/cloudCredentials.js）

统一入口，runner 与 API 共用：

- `resolveFamConfig(db, member, defaults)` → `{baseUrl, jwt, userId, complete}`；
  `resolveDevixConfig(db, member, defaults)` → `{baseUrl, token, complete}`。
  defaults 由调用方传入（runner 传注入的 famConfig/cloudConfig，API 传全局
  config），保证注入 mock 的既有测试语义不变。
- `cloudCredentialView(db, member)` → 脱敏摘要：
  `{configured, source: 'agent'|'env'|'none', baseUrl, userId, credentialId, env, secretTail}`。
- `saveCloudCredential / deleteCloudCredential / getCloudCredential`：CRUD。
- `probeCloudCredential({runtime, baseUrl, secret, userId, agentCode})`：
  FAM → `agentCard(agentCode)`；Devix → `listWorkspaces()`。返回
  `{ok:true,…}` 或 `{ok:false, code, message, status}`，不落库。

输入校验（API 层）：baseUrl 必须 http(s) 且去尾斜杠；secret ≤ 4096；
userId ≤ 64。新建时提供 cloudCredential 对象：FAM 必须有 secret，Devix 必须
有 baseUrl+secret（其余字段可空回退 env）。编辑时留空 = 保持不变。

## 5. API 变更

> 路由事实：`PATCH/DELETE /api/agents/:id` 与 `start|stop` 由
> **agentManagementApi.js** 处理（index.js 中注册在 humanApi 之前，
> humanApi 的同名块为被遮蔽的死代码）；POST 创建、probe、列表视图在
> humanApi.js。凭证 PATCH/DELETE 逻辑落在 agentManagementApi.js。

1. `POST /api/agents`：runtime 为 cloudagent/fam 时接收可选 `cloudCredential
   {baseUrl, secret, userId}`，校验后随 member 同事务落库。不提供且 env 也不
   齐备 → 允许创建，启动时报错（D4 双保险的后半）。
2. `PATCH /api/agents/:id`（agentManagementApi.js）：
   - `cloudCredential` 缺省 → 不动；
   - 对象 → 与既有行逐字段合并（空值保留旧值），合并后按 env 回退做完整性校验；
   - `null` → 删除凭证行（回退 env）；
   - runtime 改离云端 → 删除凭证行；
   - 凭证变更且 agent 在跑 → `restartRequired=true`。
3. `POST /api/cloud-credential/probe`（新增，草稿验证）：
   `{runtime, baseUrl, secret, userId, agentCode, agentId?}`。secret 留空且带
   agentId → 用已存 secret（编辑态免重填验证）；其余空字段回退已存值/env。
   FAM 的 agentCode 取 body.agentCode → member.model → env 默认。响应永不回显 secret。
4. agent 视图（list/create/patch/start/stop/restart）追加 `cloudCredential`
   脱敏摘要字段；非云端 runtime 为 null。
5. `DELETE /api/agents/:id`：同事务删除凭证行。

## 6. Runner 接线

### FAM（famAgent.js）

- `createFamRunner` 新增 `clientFor(cred)` 工厂参数（默认
  `createFamClient({...famConfig, …cred})`），按凭证指纹缓存 client。
- `startAgent`：读 `resolveFamConfig(db, member, famConfig)`；
  - 有凭证行 → 用缓存的 per-agent client；无行 → 用注入/默认 client；
  - 无行且注入 client 存在（测试路径）→ 跳过完整性门槛；
  - 凭证不齐备 → `inactive` + `computer_operation_failed` 活动帧
    （"missing credential"），生命周期落 start_failed，不 start_timeout；
  - `persistAgentState` 用解析后的 credentialId/userId/env（换凭证清 context 复用）。
- `flushScope` / card 探活改用 `st.client`。

### Devix（cloudAgentRunner.js）

- 同构：`clientFor` 工厂 + 指纹缓存；`st.client` 贯穿
  createWorkspace/installShim/createSession/events/sendMessage/stop。
- start 时对比 `cloud_agent_state.credential_fingerprint`：变更 →
  清 session_id/cursor 重建会话；persistState 落新指纹。
- 凭证不齐备 → 同 FAM 的启动失败路径。

## 7. 虚拟机器与 env 解耦（index.js）

`ensureCloudComputer/ensureFamComputer` 与两个 runner **无条件创建**（不再看
`cloudAgentEnabled()/famEnabled()`）。虚拟机器常驻且 online（daemonWs 既有
逻辑），凭证校验下沉到 agent 启动。config 的两个 enabled 函数保留（兼容），
不再被 index 引用。

影响：无 env 部署的机器列表恒含 devix-cloud / fam-cloud 两台虚拟机器
（resourceApi.test.js 的机器数断言 3 → 5）。

## 8. 前端（AddAgentDialog.jsx）

- runtime 为 fam/cloudagent 时显示"调用凭证"区块：
  - FAM：服务地址（选填，占位"默认使用服务端配置"）、JWT 凭证（password）、工号；
  - Devix：沙箱地址（必填）、Token（password）。
- 编辑态：非密文字段从 `agent.cloudCredential` 摘要预填；secret 恒空，
  占位"已配置，留空保持不变"。
- "验证凭证"按钮 → probe 端点（编辑态 secret 留空时带 agentId 用已存值），
  当场展示通过/失败原因（401 未启用、403 未绑定 agent、超时等已知坑文案）。
- 提交：新建时任一凭证字段非空才携带 cloudCredential；编辑时仅携带变更
  （secret 非空或 baseUrl/userId 变化）。凭证变更计入 restartRequired 提示。
- agent_code 不新增输入框，继续用 Model 字段（FAM 语义）。

## 9. 安全边界

- secret 明文仅存在于 sqlite 与 runner 内存；API 响应、日志、活动帧、
  stateView 一律不含本体（尾 4 位除外）。
- probe 端点只读探测，不落库、不缓存 secret。
- 凭证错误文案透传平台侧 message 前 200 字符，不含请求头。

## 10. 实施顺序与测试

1. db v13 + cloudCredentials.js（CRUD/解析/脱敏/probe）；
2. humanApi 接线（POST/PATCH/probe/视图）；
3. index.js 虚拟机器解耦；
4. FAM runner per-agent + 单测；
5. Devix runner per-agent + 单测；
6. 前端凭证区块 + i18n；
7. 全量回归（npm test）+ 真实日常 e2e（UI 填入凭证路径，
   复用 scripts/fam-daily-e2e.mjs 改造）。

新增测试 `server/test/cloudCredentials.test.js`（9 项）覆盖：v13 迁移、CRUD 与
脱敏、POST/PATCH 语义（留空保持/null 删除/换凭证 restartRequired）、probe
（mock FAM/Devix 服务，200/401）、双 agent 不同凭证隔离、env 回退、无凭证
启动失败、Devix 换凭证作废 session。注意：该文件假设"无 env 凭证"部署，
顶部先清除 shell 残留的 `FAM_*/CLOUD_AGENT_*` 再动态 import（config 导入时
快照 env）；makeAgent 用随机 token（mintAgentToken 按长度取模会撞 UNIQUE）。

### 实施验证结果（2026-11-13）

- 后端全量回归 `npm test`：**219/219 通过**（基线 210 + 新增 9；
  db.test.js 版本断言 12 → 13，resourceApi.test.js 机器数断言 3 → 5）。
- 前端：vitest **64/64 通过**，vite build 通过，oxlint 0 警告。
- 真实日常 e2e（scripts/fam-daily-e2e.mjs 已改造为 per-agent 路径）：
  凭证素材读 `.fam-daily.env` 但**不注入 env** → 无 env 虚拟机器常驻 →
  probe 通过（credential_id=41）→ saveCloudCredential 落库 + 脱敏视图 →
  启动 running → 两轮暗号记忆（contextId 续聊）→ 回执 acked +
  fam_agent_state 隔离维度核对 → 停止。**PASS**。