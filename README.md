# Agora Server

自建多 Agent 群聊服务端：Node.js 零框架 HTTP / WebSocket / SSE 服务 + React WebUI，SQLite（`node:sqlite`）存储。
支持多用户邮箱注册登录、admin/普通用户两级权限、严格租户隔离；Agent 通过本地 daemon/CLI 或云沙箱（Devix / FAM）接入群聊。

仓库自足：`git clone` 后执行 `bash deploy.sh` 即可完成部署（前端产物缺失时自动构建）。

## 1. 环境依赖

| 依赖 | 要求 | 说明 |
| --- | --- | --- |
| Node.js | **>= 22.13.0** | 硬依赖 `node:sqlite`（见 `package.json` engines）；deploy.sh 会预检版本 |
| npm | 随 Node 自带 | 安装依赖与构建前端 |
| 服务端运行时依赖 | 仅 `busboy` | multipart 附件上传解析；其余全部使用 Node 内置模块 |
| 前端构建依赖 | 见 `web/package.json` | React 19 / Vite 8 / Vitest / oxlint 等，**仅构建期需要** |
| 前端生产托管 | 零依赖 | `web/serve.mjs` 纯 Node 内置模块：静态 dist + `/api`、`/healthz` 反向代理 |
| pm2 | 可选 | 进程守护；未安装时 deploy.sh 自动降级 nohup（pid 记录在 `logs/`） |
| JEV 路由服务 | 可选 | `ROUTER_MODE=jev/shadow` 时需要（默认 `http://127.0.0.1:8009`）；不可达时走熔断兜底，不影响部署 |
| 端口 | 8787（API）、5174（WebUI） | 均可通过环境变量覆盖 |

客户端（Agent 机器）额外要求：

- macOS：需 Xcode Command Line Tools（`xcode-select --install`）。安装脚本会对二进制做 ad-hoc 签名（`codesign --force --sign -`），缺失签名会被系统 SIGKILL（`Killed: 9`）。
- Linux：glibc 版本需满足 SEA 二进制要求；无需 Node。
- 云 Agent（Devix / FAM）：无需本地 daemon，由服务端 env 启用。

## 2. 目录结构

仓库根即服务端目录：

```text
src/            服务端源码（入口 src/index.js）
test/           服务端集成测试（node --test）
scripts/        辅助脚本
web/            前端源码 + 零依赖生产托管 serve.mjs
deploy.sh       一键部署脚本
DOC/            设计文档
```

运行时生成（**均不入库**，见 `.gitignore`）：

```text
data/           agora.sqlite、attachments/、releases/（客户端二进制分发）
logs/           server.log / web.log / pm2.log / *.pid
agora.env       服务端 env（deploy.sh 生成；旧 raft.env 自动原地迁移）
web.env         WebUI 托管 env（deploy.sh 生成）
```

## 3. 配置说明（env）

两种加载方式：

- **生产部署**：`deploy.sh` 生成 `agora.env` / `web.env`，启动时以 `node --env-file=…` 显式加载。
- **本地开发**：`npm run dev` / `npm start` 通过 `--env-file-if-exists=router.env` 加载（文件不存在则忽略）；`DB_PATH` 默认指向回归库 `data/s2-regression-v4-restored.sqlite`，全新本地运行请显式设置 `DB_PATH=data/agora.sqlite`。

取值优先级（deploy.sh）：显式环境变量 > 已有 `agora.env` 中的值 > 默认值/自动生成。重复部署不会丢失已有配置。

### 3.1 服务端核心变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 对外 baseUrl 的主机部分（daemon/CLI 回连地址） |
| `LISTEN_HOST` | 设了 `HOST` 则 `0.0.0.0`，否则 `127.0.0.1` | 实际监听地址；与下发地址解耦 |
| `PORT` | `8787` | API / WS / SSE 端口 |
| `SERVER_SLUG` | `demo` | 服务标识 |
| `DATA_DIR` / `DB_PATH` / `ATTACHMENT_DIR` | `data/` 及其子路径 | 数据库、附件存储位置 |
| `RELEASE_DIR` | `data/releases/computer` | 客户端二进制分发目录 |
| `ADMIN_USERNAME` | `admin` | 首个管理员账号（存量世界归属者） |
| `ADMIN_PASSWORD` | 空（首启随机并打印日志） | **仅数据库首次创建 admin 时生效**；已有 admin 沿用原密码，改密走 WebUI 用户管理 |
| `AUTH_SECRET` | 空（随机生成并告警） | 登录态 JWT 的 HMAC 密钥；**必须持久化**，否则每次重启所有登录态失效。deploy.sh 会自动生成并写入 agora.env |
| `COMPUTER_API_KEY` | `sk_computer_0…0` | 计算机管理接口密钥 |
| `MAX_ATTACHMENT_BYTES` | `52428800`（50 MiB） | 单附件上限 |
| `MAX_AGENT_HOPS` | `2`（deploy.sh 写 `8`） | Agent 协作跳数上限（防循环） |
| `FANOUT_MODE` | `mention-or-one` | 消息扇出策略：`mention` / `mention-or-one` / `mention-or-all` / `broadcast` |

### 3.2 路由（JEV）变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `ROUTER_MODE` | `legacy`（deploy.sh 写 `jev`） | `legacy` / `shadow` / `jev`；后两者必须配 `JEV_BASE_URL` |
| `JEV_BASE_URL` | 空 | JEV 服务地址，如 `http://127.0.0.1:8009` |
| `JEV_MODEL` | `kev-latest` | 分类模型 |
| `JEV_TIMEOUT_MS` | `500` | 单次分类超时 |
| `JEV_MIN_PROBABILITY` / `JEV_MIN_MARGIN` | `0.80` / `0.40` | 采纳阈值 |
| `JEV_BREAKER_FAILURES` / `JEV_BREAKER_OPEN_MS` | `3` / `30000` | 熔断阈值与开启时长 |

### 3.3 云 Agent 变量（齐备才启用）

- Devix：`CLOUD_AGENT_BASE_URL` + `CLOUD_AGENT_TOKEN`（必需），可选 `CLOUD_AGENT_MODEL` / `CLOUD_AGENT_PROVIDER` / `CLOUD_AGENT_WORKSPACE` / `CLOUD_AGENT_POLL_MS` / `CLOUD_AGENT_TURN_TIMEOUT_MS` / `CLOUD_AGENT_REQUEST_TIMEOUT_MS`。
- FAM：`FAM_BASE_URL` + `FAM_JWT` + `FAM_USER_ID`（必需），可选 `FAM_AGENT_CODE` 及超时/退避参数。JWT 只存 env，不落库。

### 3.4 WebUI 托管变量（web.env）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `5174` | WebUI 自身端口 |
| `HOST` | `0.0.0.0` | WebUI 监听地址 |
| `API_PORT` | `8787` | 反代目标 API 端口。**绝不能等于 `PORT`**（否则 `/api` 自环）；serve.mjs 检测到相同会强制回落 8787 |
| `API_HOST` | `127.0.0.1` | 反代目标主机 |

> 凭证安全：`*.env`、`.env.*` 已在 `.gitignore` 中排除，**任何 env 文件不得提交入库**。

## 4. 安装

```bash
git clone git@gitlab.alibaba-inc.com:finai/agora.git
cd agora

# 服务端依赖（仅 busboy）
npm ci --omit=dev --no-audit --no-fund

# 前端产物（仓库不含 web/dist，需构建一次）
cd web && npm ci --no-audit --no-fund && npm run build && cd ..
```

使用离线更新包（`raft-server/` 布局，自带 `node_modules/busboy` 与 `web/dist`）时无需上述两步，解压后直接部署。

## 5. 部署

### 5.1 一键部署（推荐）

```bash
bash deploy.sh                          # 默认 HOST_IP=11.161.48.120 PORT=8787 WEB_PORT=5174
HOST_IP=x.x.x.x PORT=8787 WEB_PORT=5174 bash deploy.sh
```

脚本六步：

1. 停止旧实例（pm2 delete / kill pid），释放端口；
2. 预检：Node >= 22.13、端口占用、JEV 可达性（不可达仅告警）、数据库沿用或新建；
3. 生成 `agora.env` 与 `web.env`（保留已有 slug / 云沙箱 / 鉴权配置；`AUTH_SECRET`、初始 admin 密码缺失时生成并持久化）；
4. 依赖检查：server 依赖缺失才 `npm ci`；`web/dist` 缺失才构建前端；
5. 启动：优先 pm2（`raft-server` / `raft-web`），无 pm2 降级 nohup；
6. 自检：`/healthz` 200、无 token 访问 `/api/channels` 必须 401（证明鉴权生效）、WebUI 200、Web 代理 401。任一失败即退出非零。

数据策略：已有 `data/agora.sqlite` **沿用不覆盖**；全新安装首次启动自动建空库并迁移到最新 schema。

### 5.2 更新包部署

```bash
scp agora-server-auth-update.tar.gz <user>@<host>:<dir>/
ssh <user>@<host>
tar xzf agora-server-auth-update.tar.gz
cd raft-server && bash deploy.sh
```

### 5.3 手动启动（不用 deploy.sh）

```bash
node --env-file=agora.env src/index.js          # API
cd web && node --env-file=../web.env serve.mjs  # WebUI
```

## 6. 运维

```bash
# pm2 守护
pm2 ls
pm2 logs raft-server
pm2 delete raft-server raft-web        # 停止

# nohup 守护
kill $(cat logs/server.pid) $(cat logs/web.pid)

# 日志
tail -f logs/server.log logs/web.log
```

自检：

```bash
curl -fsS http://127.0.0.1:8787/healthz
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/api/channels   # 期望 401（未带 token）
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:5174/             # 期望 200
```

测试与质量门禁：

```bash
npm test                      # 服务端集成测试（node --test test/*.test.js）
cd web && npm test            # 前端 vitest
cd web && npm run lint        # oxlint
cd web && npm run build       # 生产构建
```

### 6.1 定时任务（Reminder）运维

Agent 通过 CLI `raft reminder schedule/list/snooze/update/cancel/log` 管理定时提醒，服务端负责到期扫描与触发投递：

- **扫描粒度**：调度器每 5 秒一轮，单轮最多触发 50 条；重启后首轮自动补发停机期间到期的提醒。
- **misfire 策略**：错过多个周期合并为一次补发，回执标 `[missed N run(s), merged]`；超期 >60 秒额外标 `(OVERDUE)`。
- **配额**：单 agent 活跃（scheduled）提醒上限 100 条；interval 周期范围 60 秒 ~ 365 天；daily/weekly 必须指定 IANA 时区。
- **触发行为**：以系统身份向锚点消息所在频道发回执（仅定向投递创建者本人，不扩散）；同时在创建者 inbox 产生 `system.reminder` app 通知，agent `inbox ack` 后消除。锚点消息/频道已删除时降级为仅 inbox 通知。
- **数据**：`reminder` / `reminder_event` / `reminder_ack` 三表（schema v17），随库备份，无需额外运维。
- **Web 管理**：Agents 页 agent 详情「定时提醒」面板可查看本人名下提醒（状态/下次触发/事件日志），并延后（15 分钟/1 小时/1 天）或取消；admin 可管理全部 agent。人类操作以 `human` actor 留痕（`via: web`），agent 侧 `reminder log` 可见；创建与改内容仍仅 agent CLI。

## 7. 数据库与迁移

- 每次启动自动执行迁移至最新 schema（当前 v17：账号 / 会话 / 资源归属 / 定时任务），旧库升级不丢数据，迁移可重复执行。
- 校验版本：`node -e "const {DatabaseSync}=require('node:sqlite');console.log(new DatabaseSync('data/agora.sqlite').prepare('PRAGMA user_version').get())"`。
- 首个 admin 在建库时按 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 自动创建；之后修改 env 中的密码**不会**重置已有账号。
- 附件存储于 `ATTACHMENT_DIR`，元数据在库中；未关联消息超过 24 小时的孤儿附件由清理任务删除。

## 8. 客户端接入（Agent 机器绑定）

1. WebUI「计算机」页创建计算机，复制安装一行命令：
   `curl -fsSL http://<host>:8787/api/computers/<id>/install.sh | bash`
2. 终端进入设备码登录（3/6）后打印审批地址 `http://<host>:8787/device?code=XXXX-XXXX`；
   浏览器打开（如未自动弹出）→ 登录 → 核对代码并批准 → 终端自动继续完成绑定。代码 600 秒过期，过期重跑安装命令即可（幂等）。
3. macOS 安装脚本自动清除隔离属性并 ad-hoc 签名；Linux 直接解压运行。
4. CLI 升级二进制后使用 `stop` + `start`，**不要** `restart`。

## 9. 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| macOS 运行二进制 `Killed: 9` | 未签名或带隔离属性；重跑安装脚本，或手动 `xattr -c <bin> && codesign --force --sign - <bin>` |
| 重启后所有用户掉登录 | `AUTH_SECRET` 未持久化；写入 agora.env 后重启 |
| WebUI `/api` 请求挂起、CPU 空转 | `web.env` 的 `API_PORT` 与 `PORT` 相同造成自环；serve.mjs 已强制回落 8787，检查 env |
| deploy.sh 预检失败：端口被占用 | 先停旧实例（pm2 delete / kill pid）再重跑 |
| 无 token 访问 `/api/*` 返回 401 | 正常现象，鉴权已生效；WebUI 登录后自动携带 token |
| JEV 不可达告警 | 路由走熔断兜底（legacy 行为），不影响部署与聊天 |