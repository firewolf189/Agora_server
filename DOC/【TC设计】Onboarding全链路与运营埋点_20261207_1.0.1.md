# 【TC设计】Onboarding 全链路与运营埋点_20261207_1.0.1

> 需求：P0 onboarding 闭环 + 运营埋点（《产品运营方案 v1.0.2》派工）
> 依据代码基线：`AGORA_github@760a6f8`（master，2026-12-07）
> 关联文档：《【埋点方案】运营指标埋点与取数口径_20261207_1.0.0》
> 编写：木垚（QA）｜评审：@Agora研发_qoder｜截止：2026-12-10
> 环境：本地测试环境（测试机 macOS arm64 + Linux x86_64 虚拟机），回归在 B 机器（ai-town.cn）做冒烟
> **v1.0.1 变更**：新增第六章「本地实测记录」；R-01 已复现（证据见 7.1）；A-11/D-13/D-14 已实测

---

## 一、被测范围（按现有实现核对）

注册与登录
- `POST /api/auth/register`（邮箱 + 密码≥8，重复邮箱 409 `email_taken`，IP 30 次/分钟限速）
- 注册即建 member、独立 `#ALL`（**每个用户一个独立世界，频道内只有自己**）、自动登录发 token

计算机创建与安装
- `POST /api/computers`（名称唯一，冲突 409）→ 返回 `installCommand = curl -fsSL {publicUrl}/api/computers/{id}/install.sh | bash`
- `GET /api/computers/:id/install.sh`：**免登录能力 URL**，不按 owner 校验；版本与双平台 sha256/size 在生成时快照
- 安装脚本 9 步：平台判定（仅 `darwin-arm64` / `linux-x64`，musl 拒绝）→ 下载 + sha256 + size 校验 → 安装 `~/.agora/bin` → macOS `xattr -c` + ad-hoc `codesign` → `login` → `attach` → 升级身份快照 → `start` → `upgrade`（轮询 ≤10 分钟，失败直写 stable slot 兜底）

设备码授权
- `POST /api/auth/device/authorize` → `userCode=ABCD-1234`，`expiresIn=600`，`interval=1`，状态 `pending`
- Web `/device?code=XXXX-XXXX`：登录 → 列出待授权请求 → 批准
- `POST /api/auth/device/token`：未批准 `authorization_pending`，过期 `expired_token`，批准后签发 device JWT（`sub`=批准者）
- `POST /api/computer/attach`：会话 / device JWT / 机器凭证三选一；机器归属 = 批准者；跨用户绑定 403 `computer_owner_required`

daemon 与激活
- `POST /internal/computer/preflight` 更新 `last_seen_at`；`computer.ready_at` 标记就绪
- 激活口径：绑定计算机 + 首条发起/回复话题

---

## 二、用例清单

优先级：P0 = 上线阻塞；P1 = 可延后但需记录。

### A. 注册与埋点（P0）

| # | 用例 | 前置 | 步骤 | 预期 |
| --- | --- | --- | --- | --- |
| A-01 | 正常邮箱注册 | 无 | `?utm_source=zhihu&utm_campaign=launch` 访问 → 注册 | 201；`account.utm_source='zhihu'`、`source='utm:zhihu'`、`landing_path` 记录；自动登录跳转 |
| A-02 | UTM 跨刷新不丢 | 无 | 带 UTM 访问 → 刷新 → 切登录/注册 tab → 注册 | UTM 仍写入（前端存储兜底） |
| A-03 | 中英文落地页 | 无 | `/` 与 `/en` 分别注册 | `landing_path` 分别为 `/`、`/en` |
| A-04 | 直接访问注册 | 无 | 无 UTM 无 referrer 注册 | `source='direct'` |
| A-05 | referrer 白名单 | 无 | 从 zhihu.com 文章点入注册 | `source='ref:zhihu.com'` |
| A-06 | 参数伪造 | 无 | 手工构造 register 请求体带 `utm_source=evil`，URL 无参 | 以服务端归一化结果为准，不得写入伪造值 |
| A-07 | UTM 超长/非法字符 | 无 | utm_source 300 字符、含 `<>'"` | 截断或忽略，不 500，不写入超长值 |
| A-08 | 重复邮箱 | 已注册 a@b.com | 再注册 a@b.com | 409 `email_taken`，中文提示 |
| A-09 | 弱密码 | 无 | 7 位密码 | 400 `weak_password` |
| A-10 | 非法邮箱 | 无 | `abc`、`a@b` | 400 `invalid_email` |
| A-11 | 同 IP 刷注册 | 无 | 同 IP 1 分钟内 31 次注册 | 第 31 次 429 `rate_limited`，且不产生脏数据 |
| A-12 | 海外 IP 注册 | 海外出口 | 注册 | `signup_ip_country` 正确（口径：以出口 IP 国家为准，VPN 场景记录实际出口国） |
| A-13 | 密码明文不落库 | 无 | 注册后查库 | `password_hash` 为 `scrypt$salt$hash`，无明文 |
| A-14 | 老数据兼容 | 已有 seed 账号 | 跑渠道漏斗报表 | seed 账号归 `source='seed'`，不污染渠道数据 |

### B. Onboarding 主链路（P0）

| # | 用例 | 前置 | 步骤 | 预期 |
| --- | --- | --- | --- | --- |
| B-01 | macOS Apple Silicon 首次安装 | 新注册账号、macOS arm64 | 建计算机 → 复制命令 → 终端执行 → 浏览器批准 → 回终端 | 9 步全绿；`agora-computer --version` = 服务端版本；Web 计算机状态 `online/ready`；`computer.ready_at` 非空 |
| B-02 | Linux x86_64 首次安装 | 新注册账号、glibc Linux | 同上 | 同上（跳过 codesign 步骤） |
| B-03 | 首条消息 | B-01 完成 | 在 `#ALL` @ 自己的 Agent（示例模板就位时）发一条 | 消息落库，`message.sender_id` = 该 human/agent；激活计数 +1 |
| B-04 | 重复执行安装命令（幂等） | 已安装绑定 | 再次执行同一 command | 跳过相同版本替换；`attach` 返回 `resumed=true`；不产生第二台机器、不重复绑定 |
| B-05 | 换机器名重装 | 已绑定 | Web 新建第二台计算机 → 安装 | 两台机器独立归属同一账号，均可 online |
| B-06 | 设备码过期后重跑 | 未批准情况下等 600s | 重新执行安装命令 | 生成新码可正常批准，脚本成功（文档承诺"过期重跑即可"） |
| B-07 | 断网/下载中断 | 执行到 1/9 | 断网 | 脚本明确报下载失败并退出非 0，不留下半装的坏二进制 |

### C. 设备码授权（P0/P1）

| # | 用例 | 步骤 | 预期 |
| --- | --- | --- | --- |
| C-01 | 未批准轮询 | 执行 login 后不批准，观察 CLI | CLI 持续 `authorization_pending`，不报错退出（或按 interval 轮询） |
| C-02 | 过期 token | 600s 后用旧 deviceCode 请求 token | 400 `expired_token` |
| C-03 | 错误用户码批准 | 登录后在 /device 输入不存在的码 | 404 `invalid_user_code`，页面提示"可能已过期或已被批准" |
| C-04 | 未登录批准 | 未登录直接 POST approve | 401（approve 必须携带会话） |
| C-05 | **越权批准他人设备（P0 安全）** | 账号 X 登录，从 `/api/auth/device/requests` 看到账号 Y 的 pending 码并批准 | 当前实现：批准成功且 grant 绑定 X。预期：不得看到/批准非本人设备。见「四、疑似缺陷 R-01」 |
| C-06 | **用户码撞码** | 构造两个 pending grant 同码（随机 4 位，理论 1/9000） | 当前 `approve` 按 `find` 取第一个命中。预期：生成时保证唯一。见 R-02 |
| C-07 | 服务重启丢 grant | 执行 login 获取码 → 重启服务 → 再批准 | 当前 grants 存内存，重启后 `invalid_grant`。预期：明确提示用户重跑，不得静默失败。见 R-03 |
| C-08 | 暴力枚举用户码 | 对 approve 连续提交 9000 个码 | 预期有频率限制；当前 approve 未接限速。见 R-04 |
| C-09 | 跨用户绑定拦截 | A 创建的计算机，B 用自己设备 token attach 同名机器 | 403 `computer_owner_required` |
| C-10 | 云端虚拟机会被保护 | attach 一台 `isVirtualComputer` 的机器 | 400 `cloud_computer_protected` |

### D. 安装脚本健壮性（P0）

| # | 用例 | 步骤 | 预期 |
| --- | --- | --- | --- |
| D-05 | 不支持的平台 | 在 Windows / linux-arm64 / macOS x64 执行 | 明确中文报错"仅支持 macOS Apple Silicon 与 Linux x86_64"，非 0 退出 |
| D-06 | musl 系统（Alpine） | 在 Alpine 执行 | 明确拒绝并提示需 glibc ≥2.17 |
| D-07 | 无 codesign（macOS） | 卸载 Xcode CLT 后执行 | 明确报错并提示 `xcode-select --install` |
| D-08 | 未签名二进制 | 手工清掉签名后运行 | 复现 `Killed: 9` 或按 FAQ 指引恢复 |
| D-09 | sha256 不一致 | 篡改下载文件（代理替换） | 校验失败退出，不安装 |
| D-10 | 安装到自定义目录 | `AGORA_BIN_DIR=/opt/agora` | 二进制落在指定目录，PATH 提示正确 |
| D-11 | 版本升级路径 | 已装 1.1.7，服务端 1.1.10 | 轮询对齐版本；K 失败时走直写 stable slot 兜底并成功 |
| D-12 | 安装命令 URL 泄漏 | 第三方拿到他人的 install.sh URL 执行 | 脚本可下载（能力 URL 设计如此），但 attach 因归属不符 403；需确认不泄露凭证。见 R-05 |
| D-13 | install.sh 404 | 构造不存在的机器 id | 404 `computer_not_found` |
| D-14 | 服务端无发布包 | 删除 releases manifest 后请求 install.sh | 404 `release_not_found` |

### E. 激活漏斗数据正确性（P0）

| # | 用例 | 步骤 | 预期 |
| --- | --- | --- | --- |
| E-01 | 三步漏斗 | 新账号完成注册/绑机/首条消息 | 报表 `regs/bound/activated` 三个数依次 +1 |
| E-02 | 只注册未绑机 | 新账号仅注册 | 计入 regs，不计 bound/activated |
| E-03 | 绑机未发言 | 完成 B-01 不发消息 | 计入 regs/bound，不计 activated |
| E-04 | 渠道分组 | 两个新账号分别 utm=zhihu / utm=v2ex | 按渠道分组各 +1 |
| E-05 | 按天新增 | 连续两天注册 | `substr(created_at,1,10)` 分组正确（注意时区：库中为 UTC，报表统一按 UTC+8 展示） |
| E-06 | 周活 | 仅近 7 天发过消息的 human 计入 | 口径正确，不含 agent |

### F. 回归面（P1）

| # | 用例 | 预期 |
| --- | --- | --- |
| F-01 | 老用户登录 | 现有 2 个账号密码登录正常 |
| F-02 | 消息与话题 | 发消息、开 thread、@agent 派单正常 |
| F-03 | 任务与提醒 | task claim / reminder schedule 正常 |
| F-04 | 附件上传下载 | 上传 → 下载 → 内容一致 |
| F-05 | 移动端布局 | 落地页/注册页在 iOS Safari 可完成注册（无横向滚动、输入框不被键盘遮挡） |
| F-06 | 授权页移动端 | 手机浏览器打开 `/device?code=` 可登录并批准 |

---

## 三、执行策略

1. **本地环境**：`DB_PATH=data/agora.sqlite npm start` + 测试机执行安装脚本；先跑 A/B/C/D/E 全量。
2. **Linux 覆盖**：起一台 Ubuntu 22.04 虚拟机跑 B-02、D-05/D-06。
3. **线上冒烟**：B 机器部署后只跑 A-01/A-04、B-01、E-01 四条，不刷注册数据（用可控测试账号，完成后清理）。
4. **测试数据清理**：线上测试账号测试后禁用（`account.disabled_at`），保留审计。

准入：研发提测需同时给出 ① 埋点字段迁移完成 ② onboarding 安装命令 URL 定稿 ③ 示例频道/Agent 模板可用。
准出：A/B/D/E 全 P0 通过；C 级安全项（C-05/C-06/C-07/C-08）有明确处置结论（修复或书面接受风险）。

---

## 四、已发现的疑似缺陷（待 qoder 确认，非结论）

| # | 级别 | 现象（代码位置） | 影响 | 建议 |
| --- | --- | --- | --- | --- |
| R-01 | **高（已复现）** | `/api/auth/device/requests` 返回**全局**所有 pending 请求，任何登录用户可见并 approve（`src/computerApi.js:60-81`）；`approve` 不校验该码是否属于当前用户创建的计算机 | 任意注册用户可批准他人设备，grant 被消费后受害者 attach 失败（DoS + 归属混乱） | 按 creator/owner 归属过滤列表与批准；不在列表暴露他人码 |
| R-02 | 中 | `userCode` 随机 4 位且不与 pending 去重（`computerApi.js:27`） | 撞码时 approve 命中第一个，批准错设备 | 生成时查重，或用 deviceCode 关联 |
| R-03 | 中 | `deviceGrants` 存进程内存 Map（`computerApi.js:21`） | 服务重启/多实例部署时 pending 授权全部丢失，用户批准后 attach 必失败 | 持久化到表，或至少重启后给出明确提示 |
| R-04 | 中 | `approve`/`token` 无频率限制（仅 register/login 有 30/min） | 可枚举用户码（空间 9000） | 对 approve 加每账号/IP 限速与失败计数 |
| R-05 | 中 | `install.sh` 免登录且不校验 owner（`src/humanApi.js:899`） | URL 泄漏后他人可先绑未绑定机器；已绑机器会被 403 拦住 | 保持能力 URL 但加短时签名或一次性 token |
| R-06 | 低 | 新注册用户是**独立世界**（`ensureGeneral` 按 ownerId 建 `#ALL`，`src/channels.js:197`），频道里没有任何 Agent | 「首条消息」激活动作无对象可发，必须靠示例 Agent 模板 | P0 模板必须自动创建 1 个可用 Agent，否则激活指标无法达成 |

> R-01 建议上线前修，否则对外开放注册后是可被批量利用的攻击面。

---

## 五、待产品/研发确认

1. 安装命令是否固定为 `https://ai-town.cn/api/computers/<id>/install.sh`（qoder P0 定稿后我更新 B-01/D-13）。
2. 示例频道 + 角色 Agent 模板的形态（自动创建还是引导手动创建），决定 B-03/E-03 的前置。
3. 是否支持 Windows（当前明确不支持）——对外宣发文案需注明，否则会带来安装失败工单。
4. 报表时区统一口径（建议 UTC+8 展示、库内存 UTC）。

---

## 六、本地实测记录（2026-12-07，`AGORA_github@760a6f8`，独立 DB + 18899 端口）

### 6.1 R-01 越权批准设备 —— 已复现（高）

复现步骤（A=qa1@test.com 受害方，B=qa2@test.com 攻击方，两个普通注册账号）：

1. A 注册 → A 创建计算机 `qa-mac-1`（拿到 install 命令）
2. 未登录调用 `POST /api/auth/device/authorize` → `userCode=ABCD-9926`
3. **B 用自己 token 调 `GET /api/auth/device/requests`** → 返回 `[{"userCode":"ABCD-9926",...}]`（看到了 A 的设备码）
4. **B 用自己 token 批准该码** → `HTTP 200 {"ok":true}`
5. B 用该 `deviceCode` 换 token → `userId=c92fed57-…`（**绑定的是 B，不是 A**）
6. B 用此 device token attach A 的机器 → `403 computer_owner_required`
   → 结论：B 不能抢走机器，但 **A 的 grant 已被 B 消费**，A 的安装流程随即失败（`invalid_grant`），构成对任意新用户的绑定 DoS。

修复建议（任一即可）：`requests` / `approve` 按「该 pending 请求对应的计算机 owner」过滤；或 authorize 时即绑定发起方计算机并校验批准者身份。

### 6.2 同 IP 注册限速 —— 通过

同一 IP 连续注册，第 30 次后返回 `429 rate_limited`（含本次会话前两次注册共 30 次），行为与预期一致（A-11 通过）。

### 6.3 install.sh —— 行为符合设计

- 不存在的机器 id：`404 {"code":"computer_not_found"}`（D-13 通过）
- 服务端无发布包：`404 {"code":"release_not_found"}`（D-14 通过；本地环境即此场景）
- 已知机器：需有 releases manifest 才返回脚本，B 机器上有发布包，将在提测后做真实下载验证（B-01）

### 6.4 未执行但已确认代码路径

- R-04：`approve` / `token` 未接 `rateLimited`（仅 register/login 接），枚举空间 4 位数字（9000）
- R-06：`ensureGeneral` 按 ownerId 建频道，新用户 `#ALL` 内无 Agent

---

## 七、变更记录

| 版本 | 日期 | 变更 |
| --- | --- | --- |
| 1.0.0 | 2026-12-07 | 首版：A–F 六组用例 53 条 + 6 项疑似缺陷 + 4 项待确认 |
| 1.0.1 | 2026-12-07 | 新增第六章本地实测记录；R-01 由「疑似」升级为「已复现」；A-11/D-13/D-14 实测通过 |
