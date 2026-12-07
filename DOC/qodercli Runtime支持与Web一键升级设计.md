# qodercli Runtime 支持与 Web 一键升级设计

> 状态：设计评审稿（未实施）
> 关联仓库：`finai/agora`（服务端/Web）、`finai/agora-computer-src`（客户端）
> 撰写日期：2026-11-13

## 1. 背景与目标

本机新装了 Qoder CLI（`qodercli`，v1.1.99），希望像 Claude Code / Codex 一样作为
agora-computer 的 runtime 接入 Agora 群聊。同时希望用户无需命令行操作，在 Web
界面点击"升级"即可完成客户端（daemon）升级，为后续 runtime 扩展铺平分发通道。

两个目标相互独立、可分别实施：

- **方案 A**：agora-computer 新增 `qoder` runtime（仅客户端改动，服务端/Web 零功能改动）。
- **方案 B**：Web 机器详情增加"升级"按钮，远程触发 daemon 自升级（服务端 + Web 改动，客户端零改动）。

## 2. 现状取证结论

### 2.1 runtime 支持链路（为什么现在不支持 qodercli）

| 环节 | 位置 | 现状 |
| --- | --- | --- |
| runtime 注册表 | `build/bundle-agora.cjs` `RUNTIMES2`（L757359） | 仅 claude/codex/grok/builtin/antigravity/kimi-sdk/kimi/copilot/cursor/gemini/opencode/pi 12 项，无 qoder |
| 驱动工厂 | 同文件 `driverFactories`（L762112） | 无 qoder，`getDriver("qoder")` 抛错 |
| runtime 探测 | `detectRuntimes`（L752354） | 遍历 RUNTIMES2，`driver.probe()` 优先，否则 PATH 上找 `runtime.binary` |
| 服务端校验 | `server/src/humanApi.js` L886/L1010 | `parseRuntimes(computer).includes(runtime)`，只认 daemon 上报，**无硬编码枚举** |
| 上报落库 | `server/src/daemonWs.js` L842-846 | `frame.runtimes` → `computer.runtimes_json` |
| 模型探测 | `GET /api/computers/:id/runtimes/:runtime/models` | 服务端转发 `machine:runtime_models:detect` → daemon `driver.detectModels()`，链路现成 |
| Web 选项 | `web/src/components/AddAgentDialog.jsx` L49 | runtime 选项直接取 `computer.runtimes`，**不过滤**；`OFFICIAL_RUNTIMES` 常量无人引用 |
| Web 展示名 | `web/src/runtimes.js` `runtimeLabel` | 未知 runtime 回落原串，qoder 会直接显示 "qoder" |

**结论**：堵点全在客户端 daemon 注册表 + 驱动；服务端 runtime-agnostic，Web 不改也能完整工作。

### 2.2 qodercli 实测（v1.1.99，与 Claude Code 协议高度同形）

| 能力 | 实测结果 |
| --- | --- |
| `--output-format` | choices：`text` / `json` / `stream-json` |
| stream-json 输出 | 与 Claude 完全同形：`system/init`（含 session_id/tools/model/permissionMode）→ `assistant`（content blocks：thinking/text）→ `result/success` |
| stream-json 输入 | Claude 式 `{"type":"user","message":{"role":"user","content":[{"type":"text","text":…}]}}` 直接可用 |
| 常驻多轮 | 单进程保持 stdin 打开，连发两条消息得到两个独立 result ✅（persistent/gated 生命周期可整套照搬 ClaudeDriver） |
| 会话恢复 | `--resume [id]`、`--session-id`、`--fork-session`、`--continue` |
| 模型列表 | `--list-models`：Auto/Ultimate/Fast/Efficient/Sonus/Qwen4-Max/Qwen3.8-Max/Qwen3.8-Flash/Kimi-K3.1-Pro/Kimi-K2.8-Preview/GLM-5.4/GLM-5.3/GLM-5.3-Flash/DeepSeek-V4-Pro/DeepSeek-Flash/MiniMax-M3.1-Flash |
| 权限/MCP | `--dangerously-skip-permissions`、`--permission-mode`（default/accept_edits/bypass_permissions/dont_ask/auto）、`--mcp-config`、`--strict-mcp-config` |
| 系统提示词 | `--system-prompt`、`--append-system-prompt <text>`（**无** `--append-system-prompt-file`） |

**关键细节**：`qodercli` 只是 shell function（loongsuite-pilot 观测 wrapper，仅做 token
拦截），daemon spawn 子进程看不到它；真实二进制 **`qoder` 在 PATH 上**
（`~/.real/.bin/node/bin/qoder`，`qoder --version` = 1.1.99）。注册时 `binary:"qoder"`。

### 2.3 客户端升级链路（方案 B 的协议基础，官方基线自带）

- daemon WS 指令处理：`computer:upgrade`（bundle L774448，`original-bundle.cjs` 同样存在，
  **所有已安装老版本均支持**），带 operationId 幂等去重；
- 回执：`computer:upgrade:progress`（进度）、`computer:upgrade:done`（ok/error）；
- 内部走 `trigger:"web"` 通道（L55592 `upgrade-start`），下载源
  `DEFAULT_UPGRADE_BASE_URL = http://11.161.48.120:8787/releases/computer`
  （可用环境变量 `RAFT_COMPUTER_UPGRADE_BASE_URL` 覆盖）；
- `kReleaseSource.checkForUpdate`：对比根 manifest 版本 → 拉取版本 manifest →
  sha256 + size 双校验 → `kUpgrader`（policy: confirm）替换二进制并自重启；
- CLI 已有 `agora-computer upgrade`（支持 `--target-version`、channel latest/alpha/pinned）；
- 服务端发布源 `server/src/releases.js` 静态服务 `/releases/computer/*`；
  `publish-agora.sh` 生成 staging（当前 VER=1.0.18-agora.2）；
- 服务端活动看板事件类型 `computer_upgraded` **已预留**（activityBoard.js L79），尚未接线；
- 服务端目前**没有** `computer:upgrade` 下发/回执处理（grep 0 命中），Web 无升级按钮。

## 3. 方案 A：新增 qoder runtime

### 3.1 落地方式

遵循既有决策（不逆向还原 TS 工程、维持补丁链）：新增 `build/patch-qoder-runtime.cjs`，
挂入 `build-all.sh` 补丁链（display-names → attachments → responsiveness →
reminder-wait → agora → **qoder-runtime**），对 bundle 定点注入。

### 3.2 改动清单（客户端）

1. **RUNTIMES2** 追加：
   `{ id: "qoder", displayName: "Qoder CLI", abbreviation: "QD", binary: "qoder", supported: true }`
   → `detectRuntimes` 自动探测上报，服务端/Web 自动可见。
2. **driverFactories** 追加 `qoder: () => new QoderDriver()`。
3. **QoderDriver**：复制 ClaudeDriver 骨架（L758068-758193），保留：
   - lifecycle `{kind:"persistent", stdin:"gated", inFlightWake:"queue"}`；
   - communication `{chat:"slock_cli", runtimeControl:"none"}`（消息回传走 agora/slock
     CLI shim HTTP，`prepareCliTransport` 注入 tokenFile/spawnEnv，与 Claude 一致）；
   - session.recovery `resume_or_fresh`；busyDeliveryMode `gated`；
   - `supportsNativeStandingPrompt` / `supportsStdinNotification`；
   - eventNormalizer 复用 `ClaudeEventNormalizer`（事件同形；需容忍额外 system subtype
     `artifacts_update` / `hook_diagnostics`，实施时验证其忽略行为）。
4. **启动参数映射**（相对 `buildClaudeArgs` L739290 的差异）：

   | Claude 参数 | qoder 处理 |
   | --- | --- |
   | `--allow-dangerously-skip-permissions` | 去掉（qoder 无此 flag） |
   | `--dangerously-skip-permissions` | 保留 |
   | `--verbose`、`--include-partial-messages` | 去掉（qoder 无；无增量流事件，活动看板粒度略粗，不影响消息回传） |
   | `--permission-mode bypassPermissions` | 改 `bypass_permissions`（snake_case） |
   | `--output-format stream-json --input-format stream-json` | 保留 |
   | `--model sonnet`（默认） | 默认改 `Auto` |
   | `--append-system-prompt-file <path>` | 改 `--append-system-prompt <text>`：读 standing prompt 文件内容 inline 传入（几 KB，远低于 ARG_MAX） |
   | `--effort <level>` | 改 `--reasoning-effort <level>` |
   | `--disallowed-tools` | 保留（qoder 支持） |
   | `--resume <sessionId>` | 保留 |
   | `--settings` fastMode | 去掉（qoder 无 fastMode 语义，可选 `--thinking`/`--reasoning-effort` 后续再议） |

5. **probe()**：`qoder --version`（参照 probeClaude）。
6. **detectModels()**：执行 `qoder --list-models` 解析为 `{id,label}[]`，默认 `Auto`；
   `RUNTIME_MODELS` 增加 qoder 静态兜底条目。
7. stdin 消息编码沿用 Claude 形（已实测兼容）。

### 3.3 服务端 / Web

- 服务端：**零改动**（校验、模型探测、路由、发布全部现成）。
- Web：**零功能改动**。可选装饰项：`runtimes.js` labels 加 `qoder: 'Qoder CLI'`（本期按用户要求不做）。

### 3.4 风险与验证点

| 风险 | 等级 | 对策 |
| --- | --- | --- |
| `--model` 接受 `--list-models` 的大小写混排 id（如 Kimi-K3.1-Pro） | 低 | 实施时实测一次 |
| normalizer 对未知 system subtype 的容忍 | 低 | 实测事件流已见该 subtype，验证忽略行为 |
| slock shim 忙时拉取（`raft message check`）依赖 Bash 工具 | 低 | qoder 工具集含 Bash，链路同 Claude |
| wrapper 不在 PATH | 已消除 | 注册 binary 用 `qoder` |
| 会话 resume 语义 | 低 | 协议同形，实测恢复一次 |

## 4. 方案 B：Web 一键升级

### 4.1 交互设计

位置：Agents 页机器详情卡 "Daemon version" 行旁（AgentsView.jsx L228）。

- 当 `latestVersion > daemonVersion`（semver 比较，含 pre-release）：显示
  "升级到 <latestVersion>" 主按钮；
- 点击 → 二次确认弹窗：提示"升级会重启 daemon，运行中 Agent 会话将自动恢复；
  期间机器短暂离线"；
- 确认 → `POST /api/computers/:id/upgrade` → 按钮进入进度态（SSE 驱动：
  下载中 → 校验中 → 重启中）；
- `done ok` → 机器重连、`daemonVersion` 刷新、按钮消失，活动看板记 `computer_upgraded`；
- `done !ok` / 超时 → 显示失败原因（control_busy / self_relaunch_unavailable /
  computer_control_failed / 超时），可重试；
- 禁用态：机器离线、已是最新、服务端无发布包（release manifest 缺失），均给出原因文案。

### 4.2 服务端改动（约 100 行）

1. **daemonWs.js**：仿 `detectRuntimeModels`（L165-202）请求-回执模式：
   - `upgradeRequests` Map + `requestComputerUpgrade(machineId)`：生成 requestId/operationId，
     `sendFrame({type:"computer:upgrade", requestId, operationId})`，超时兜底（建议 120s，
     下载+校验+重启耗时高于模型探测）；
   - 接收 `computer:upgrade:progress` / `computer:upgrade:done` → settle 请求；
   - 通过现有 SSE 推 `machine.upgrade` 事件（progress/done）给 Web；
   - done ok → 活动看板记 `computer_upgraded`（事件类型已预留）。
2. **humanApi.js**（或 computerManagementApi.js）：
   - `POST /api/computers/:id/upgrade`：owner/admin 权限校验 + 机器在线校验 +
     发布包存在性校验，返回 requestId；
   - computer 详情响应附带 `latestVersion`（读 releaseDir 根 manifest，
     复用 humanApi L794-810 现成读取逻辑）。
3. daemon 重连上报新 `daemonVersion` 的链路现成，无需改动。

### 4.3 Web 改动（约 60 行 + i18n）

- AgentsView.jsx：机器详情卡升级按钮 + 确认弹窗 + 进度态（订阅现有 SSE 事件流）；
- i18n.jsx：新增键（升级/升级到/确认提示/下载中/校验中/重启中/失败原因等）；
- App.test.jsx：按钮显隐、确认流程、进度/完成/失败态测试。

### 4.4 注意点

- **升级源**：客户端默认从 A 机拉包。本机闭环测试需本机能访问 A 机，或设
  `RAFT_COMPUTER_UPGRADE_BASE_URL` 指向本机 8787 并在本机 releaseDir 放发布包；
- **升级期间**：daemon 自重启、WS 短暂断连，agent 走 resume 恢复，与 CLI upgrade 行为一致；
- **权限**：仅机器 owner 或 admin 可触发；
- **老客户端兼容**：`computer:upgrade` 为官方基线协议，已安装老版本可直接被 Web 升级，
  无需先 CLI 升级。

## 5. 发布与用户升级流程（方案 A 交付路径）

1. `build-all.sh` 编译含 qoder 补丁的双平台 SEA 二进制（`--skip-sea` 可先仅验证补丁）；
2. 版本号 bump：`1.0.18-agora.2` → `1.0.18-agora.3`（publish-agora.sh / install 脚本 VER）；
3. `publish-agora.sh` 生成 `deploy/agora-release/`（根 manifest 版本指针 +
   每版本 sha256/size manifest + 双二进制 + install 脚本）；
4. scp 至 A 机 server releaseDir，`releases.js` 自动静态服务；
5. 用户升级三条现成路径（方案 B 落地后新增第 ④ 条）：
   - ① `agora-computer upgrade`（推荐，sha256+size 双校验后自替换自重启）；
   - ② 重跑一键安装脚本 `curl -fsSL <server>/api/computers/<id>/install.sh | bash`；
   - ③ `bash install-agora-computer.sh` 手动覆盖安装；
   - ④（方案 B）Web 机器详情"升级"按钮。
6. 升级后 daemon 重启 → 探测到 PATH 上的 `qoder` → 上报 → Web 新增 Agent 对话框
   自动出现 qoder 选项；未升级老 daemon 一切照旧，无兼容性问题。

## 6. 测试与验收

### 方案 A
- 补丁链 verify 三件套 + `regress-agora.sh` 隔离回归（注意 device flow 需 admin API 批准）；
- 本机 daemon 重编译，stop → start（严禁 restart 加载旧二进制）；
- 验收：机器详情出现 qoder runtime；模型探测返回 --list-models 列表；
  创建 qoder agent 后群聊 @ 投递 → 回复落库；忙时排队（gated）；活动看板有事件；
  会话 resume 恢复。

### 方案 B
- 服务端：upgrade 端点权限/在线/无发布包分支测试；progress/done 帧中继与超时测试；
- Web：按钮显隐（版本比较）、确认弹窗、进度态、完成刷新、失败重试测试；
- 端到端：本机 releaseDir 放 1.0.18-agora.3 包 → Web 点击升级 → daemon 版本刷新 →
  qoder runtime 出现（与方案 A 串联验收）。

## 7. 工作量与实施顺序

| 项 | 规模 | 依赖 |
| --- | --- | --- |
| 方案 A：patch-qoder-runtime.cjs + 构建验证 | 补丁约 300~500 行，1 次迭代 | 无 |
| 方案 B：服务端中继 + API | 约 100 行 + 测试 | 无（协议基线自带） |
| 方案 B：Web 按钮 + i18n + 测试 | 约 60 行 + 测试 | 服务端先行 |
| 发布：版本 bump + publish + A 机上架 | 脚本现成，操作级 | 方案 A 完成 |

建议顺序：A 与 B 可并行开发；串联验收（Web 点升级 → 拿到含 qoder 的新版）放在最后。