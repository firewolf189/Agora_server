# 【TC设计】Onboarding 全链路与运营埋点_20261207_归档版

> 版本：1.0.9 → **归档版**（2026-12-08 线上验收确认，PM 确认三项增补全部闭环）
> 需求：P0 onboarding 闭环 + 运营埋点（《产品运营方案 v1.0.2》派工）
> 依据代码基线：`AGORA_github@b8870c7`（master，2026-12-07，含看板入口移入设置）
> 关联文档：《【埋点方案】运营指标埋点与取数口径_20261207_1.0.0》、《【技术设计】注册来源埋点_20261207_1.0.1》、《【技术设计】注册后Onboarding闭环_20261207_1.0.1》
> 编写：木垚（QA）｜评审：@Agora研发_qoder｜截止：2026-12-10
> 环境：本地测试环境（测试机 macOS arm64 + Linux x86_64 虚拟机），回归在 B 机器（ai-town.cn）做冒烟
> **v1.0.4 变更**：按慈修 15:21 口径（海外机房不备案、联系邮箱用运营团队）改写 I-01/I-02/I-07；新增 A-21 全站 HTTPS 与双入口校验；A-16 补生产链路实测结论（源站 nginx 未透传 XFF，已确认全站共用 127.0.0.1 桶）；§五补线上网络拓扑事实。用例 115 → 116
> **v1.0.5 变更**：按 PM 15:23 口径修正——I-07 联系方式为「Agora 运营团队（通过产品官网 ai-town.cn 联系）」而非邮箱；I-08 增加海外机房/数据出境告知一致性；A-18 盐缺失口径由 PM 定稿确认。
> **v1.0.6 变更**：更正网络拓扑判断（59.82.113.122 实为办公网「云壳」拦截，公共 DNS 仅 8.220.138.239）；A-21 改为只验源站出口，新增 A-22 国际链路体验（非办公网实测）。
> **v1.0.7 变更**：限流正式值改为 10/min + 100/24h（A-11 同步、新增 A-23 日上限）；新增 M 组数据保留 6 条（PM 180 天口径）。用例 117 → 124。
> **v1.0.9 变更**：补线上反馈回归用例——新增 H-09（切周/本周重试与错误恢复，对应 2026-12-07「点本周无数据」前端缺陷）、H-10（看板入口移入设置页文档管理之后、仅 admin，慈修 18:44 要求）、L-08（后台文档列表与公网文档站一致性）、L-09（已删除文档旧 URL 的 soft-404 观察）。用例 124 → 128。
> **v1.0.8 变更**：按线上验收与研发修复对齐——H-01 明确有效注册=已安装绑定（`api_key_hash` 非空）；C-08 设备令牌限流 30→90 次/分（CLI 轮询需 60s 余量，研发已修）；A-01 补「归因走 body.attribution 驼峰字段」；A-12 补 GeoLite2 库已上线；I-02 标注 P1 预留未实现；H-06 标注 TD 未定义 steps 待 PM 定口径。用例数不变（124）。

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
| A-01 | 正常邮箱注册 | 无 | `?utm_source=zhihu&utm_campaign=launch` 访问 → 注册（前端从 URL/localStorage 收集后以 `body.attribution` 驼峰字段提交） | 201；`account.utm_source='zhihu'`、`source='utm:zhihu'`、`landing_path` 记录；自动登录跳转 |
| A-02 | UTM 跨刷新不丢 | 无 | 带 UTM 访问 → 刷新 → 切登录/注册 tab → 注册 | UTM 仍写入；落地页写入 `localStorage['agora-attribution']`，30 天内有效，新带参访问覆盖旧值 |
| A-03 | 中英文落地页 | 无 | `/` 与 `/en` 分别注册 | `landing_path` 分别为 `/`、`/en` |
| A-04 | 直接访问注册 | 无 | 无 UTM 无 referrer 注册 | `source='direct'` |
| A-05 | referrer 白名单 | 无 | 从 zhihu.com 文章点入注册 | `source='ref:zhihu.com'` |
| A-06 | 参数伪造 | 无 | 手工构造 register 请求体带 `utm_source=<script >`、超长值、控制字符 | **不写入超长/非法字符；`source` 前缀与枚举只由服务端规则推导**（`utm:`/`referral`/`ref:`/`direct`）；强校验（一次性签名）归 P1，见技术设计 §8 R4 |
| A-07 | UTM 超长/非法字符 | 无 | utm_source 300 字符、含 `<>'"` 与控制字符 | 截断到 200 字符、剔除控制字符、空串→NULL；不 500 |
| A-08 | 重复邮箱 | 已注册 a@b.com | 再注册 a@b.com | 409 `email_taken`，中文提示 |
| A-09 | 弱密码 | 无 | 7 位密码 | 400 `weak_password` |
| A-10 | 非法邮箱 | 无 | `abc`、`a@b` | 400 `invalid_email` |
| A-11 | 同 IP 刷注册 | 无 | 同 IP 1 分钟内第 11 次注册 | 第 11 次 429 `rate_limited`，且不产生脏数据（正式值 10 次/分） |
| A-12 | 海外 IP 注册 | 海外出口 | 注册 | `signup_ip_country` 正确（口径：以出口 IP 国家为准，VPN 场景记录实际出口国）；GeoLite2-Country 库已部署于 `DATA_DIR/geo/`，缺失时降级为 NULL 并告警 |
| A-13 | 密码明文不落库 | 无 | 注册后查库 | `password_hash` 为 `scrypt$salt$hash`，无明文 |
| A-14 | 老数据兼容 | 已有 seed 账号 | 跑渠道漏斗报表 | seed 账号归 `source='seed'`，不污染渠道数据 |
| A-15 | 落地页透传 | 无 | 访问 `/?utm_source=v2ex` → 点落地页 `/app/` 按钮 | `/app/` 链接保留 query，注册落 `utm_source='v2ex'` |
| A-16 | 反代限流 IP 正确 | 经 nginx/serve.mjs 反代 | 两个不同真实 IP 各注册 30 次 | 各自独立计数（不得共用 127.0.0.1 桶）；伪造 XFF 不被采信（仅信任 `TRUSTED_PROXIES`）。**已实测生产现状不通过**：源站 nginx 只透传 `Host`、无 `proxy_set_header X-Forwarded-For`，应用拿到 127.0.0.1；修复＝加 `$proxy_add_x_forwarded_for`（代码右→左跳过可信跳，无需改） |
| A-17 | IP 明文不落库 | 注册后 | 全库扫描（account/computer/message/session 等） | 无任何表中出现注册 IP 明文；仅有 `signup_ip_hash`（HMAC-SHA256），且 `SIGNUP_IP_SALT` 来自环境变量 |
| A-18 | 盐缺失降级 | 未设 `SIGNUP_IP_SALT` | 注册 | **不阻断注册**：hash 写 NULL 并打告警日志，注册成功（PM 15:23 已定稿） |
| A-19 | GeoLite 缺失降级 | 删除 mmdb / 换无效文件 | 注册 | `signup_ip_country=NULL`，注册成功，启动/调用有告警日志 |
| A-20 | 迁移幂等 | 老库（v17） | 连续执行两次迁移 | 第二次不改数据；seed 回填只执行一次（`WHERE source IS NULL`）；`PRAGMA user_version` 正确 |
| A-21 | 全站 HTTPS（源站出口） | qoder 配好 443 | `--resolve ai-town.cn:443:8.220.138.239` 访问 `/`、`/api/auth/register`、`/api/computers/<id>/install.sh` | 200、证书链有效且 CN=ai-town.cn；`http://` 301 跳 `https://`；安装命令与脚本 URL 均为 `https://` 前缀；无混合内容告警 |
| A-22 | 国际链路体验 | 非办公网环境（家庭宽带/4G） | 打开首页、登录、进入频道、发消息 | 首屏 ≤3s、`/api` 请求 ≤1s、WS 建连成功且 5 分钟内无异常断开；不达标则记录并评估境内加速（涉备案） |
| A-23 | 单 IP 日注册上限 | 当日该 IP 已成功注册 100 个 | 再注册 | 429 `signup_limit_reached`，中文提示"今日注册次数已达上限"；次日额度恢复 |

### B. Onboarding 主链路（P0）

| # | 用例 | 前置 | 步骤 | 预期 |
| --- | --- | --- | --- | --- |
| B-01 | macOS Apple Silicon 首次安装 | 新注册账号、macOS arm64 | 建计算机 → 复制命令 → 终端执行 → 浏览器批准 → 回终端 | 9 步全绿；`agora-computer --version` = 服务端版本；Web 计算机状态 `online/ready`；`computer.ready_at` 非空 |
| B-02 | Linux x86_64 首次安装 | 新注册账号、glibc Linux | 同上 | 同上（跳过 codesign 步骤） |
| B-03 | 首条消息（激活） | B-01 完成 + 示例模板已创建（G-03） | 进入示例频道，@角色 Agent 发预填示例问题 | 消息落库，`sender_id`=本人；`onboarding_event.first_topic` 写入；看板 activated +1 |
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
| C-05 | **越权批准他人设备（P0 安全，整改后验收）** | 账号 X 在**不同出口 IP** 登录，拉 `/api/auth/device/requests` | 列表中**看不到**账号 Y 的 pending（仅同 IP 可见；admin 可见全部）；直接 POST approve 该码被拒。见技术设计 §5 R-01 |
| C-06 | userCode 唯一性 | 检查生成的码形态与 pending 集合 | 8 位无歧义字符（XXXX-XXXX）；同一时刻 pending 内**无重复**；占用空间远大于 9000 |
| C-07 | grant 持久化 | login 拿码 → **重启服务** → 再批准并换 token | 重启后 grant 仍在，批准+换 token 成功；过期后返回 `expired_token`；`device_grant` 表状态 `pending→approved→consumed` |
| C-08 | 限速与失败计数 | ①同 IP 连续 approve 11 次；②同账号连续输错 5 次；③同 IP 连续 token 91 次 | ①第 11 次 429（approve 10/min）；②5 次后 429（10 分钟窗口）；③第 91 次 429（token 90/min，兼容 CLI 轮询）；正常操作不被误伤 |
| C-09 | 跨用户绑定拦截 | A 创建的计算机，B 用自己设备 token attach 同名机器 | 403 `computer_owner_required` |
| C-10 | 云端虚拟机会被保护 | attach 一台 `isVirtualComputer` 的机器 | 400 `cloud_computer_protected` |
| C-11 | 跨设备手输码批准 | 终端在 A 网络，浏览器在 B 网络 | 列表看不到，但 `/device` 手输正确 userCode → 批准成功，CLI 自动完成登录 |
| C-12 | admin 可见全部 | admin 账号拉 requests | 可见所有 pending；web 端标记来源 IP |
| C-13 | grant 只能消费一次 | 批准后连续两次换 token | 第一次成功；第二次 `invalid_grant`（已 consumed） |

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
| E-05 | 按天新增 | 连续两天注册（含 UTC 16:00 后注册的 UTC+8 跨天样本） | **断言方式**：看板/报表 API 直接返回展示值（UTC+8）；库内保持 UTC；断言 API 返回的日期与 UTC+8 预期一致 |
| E-06 | 周活 | 仅近 7 天发过消息的 human 计入 | 口径正确，不含 agent |
| E-07 | 有效注册口径差异 | attach 已成功但 daemon 尚未 ready（秒级窗口） | 报表已算 bound（`owner_id` 存在），引导页步骤②仍显示未完成（等 `ready_at`）；两者差异在实际中秒级收敛 |
| E-08 | onboarding 事件幂等 | 同一步骤重复触发（刷新/重试） | `onboarding_event` 主键 `(account_id, step)` 只保留首次时间，不重复计数 |
| E-09 | 跳过引导不影响统计 | 注册后点跳过，之后自行绑机发言 | 事件按派生补齐，activated 仍计入；看板不因跳过而漏算 |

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

### G. Onboarding 接口与模板（P0，对齐技术设计 §6/§7）

| # | 用例 | 前置 | 步骤 | 预期 |
| --- | --- | --- | --- | --- |
| G-01 | 引导状态派生（全新） | 新注册账号 | `GET /api/onboarding/state` | 4 步全 false、`activated=false`、返回 3 个可用 `templates` |
| G-02 | 创建引导计算机 | 同上 | `POST /api/onboarding/computer` | 返回 `installCommand`（固定 URL 形态）+ `installScriptUrl`；`computer.ready_at` 为空 |
| G-03 | 模板一键创建 T1 | 计算机已 ready | `POST /api/onboarding/template {templateKey:'T1'}` | 事务成功：频道「示例协作」+ 3 个角色 Agent（displayName/description 非空、各自 runtime/model）+ 种子消息（3 条自我介绍 + 1 条 @设计师 需求）；返回 `sampleChannelId` |
| G-04 | 模板幂等 | 重复调用 G-03 | 再次 POST 同 templateKey | 返回同一频道，不重复建 Agent/消息；`onboarding_state.sample_channel_id` 不变 |
| G-05 | 模板前置拦截 | 计算机未 ready | 调用模板接口 | 明确 4xx（被禁用/需先绑定），**不得半创建**（无孤儿 Agent） |
| G-06 | 频道名冲突 | 已有同名「示例协作」频道 | 创建 T1 模板 | 自动加后缀，不报 500 |
| G-07 | 三套模板可用 | 计算机 ready | T1/T2/T3 各建一次（不同账号） | 角色 Agent 与种子内容符合 §7 定义；T3 含 reminder 说明 |
| G-08 | Agent 自动启动 | G-03 后 | 查看 Agent 状态 | `startImmediately` 生效，数秒内 `active`；未就绪期页面轮询到就绪 |
| G-09 | 步骤事件落库 | 完成 ①②③④⑤ | 查 `onboarding_event` | 4 条记录：`computer_created/computer_bound/sample_created/first_topic`，时间为首次完成时刻 |
| G-10 | 引导可跳过与恢复 | 中途关闭页面 | UserMenu「新手引导」再次进入 | 从当前进度继续，已完成步骤打勾；已建资源不重复创建 |
| G-11 | 轮询与超时 | 步骤②停留 5 分钟未 ready | 观察页面 | 3s 轮询；超时后展示「重新生成命令 / 查看 FAQ / 设备审批」三入口 |
| G-12 | 多 runtime 选择 | 机器上报多个 runtime/model | 建模板 | 弹层选择，默认首项，选择结果落到 Agent |
| G-13 | 计算机删除/离线 | G-03 后删除该机 | 刷新引导页 | 状态回退到②，提示重新绑机；已建模板不误删 |
| G-14 | 未登录访问 | 无会话 | 调 N1/N2/N3 | 401，不泄露任何状态 |

### H. 运营看板 v0（P0-5）

| # | 用例 | 步骤 | 预期 |
| --- | --- | --- | --- |
| H-01 | 数字对账 | 同一 5 分钟窗口内，看板值与本文档报表 SQL 手工查询对比 | 注册/有效注册/激活/周活/W4 五项完全一致（允许窗口内新增，记录时间戳）；**有效注册=已安装绑定（`computer.api_key_hash` 非空），仅创建待绑定机器不计入** |
| H-02 | 按周切换 | 切换到上一周 | 以周一 00:00（UTC+8）为界，跨周数据不串 |
| H-03 | CSV 导出 | 导出当前视图 | UTF-8 BOM（Excel 中文不乱码）；行数、列顺序与页面一致；导出的是当前筛选条件 |
| H-04 | 权限 | 普通用户访问看板 API/页面 | 403/不可见；admin 与运营账号可见 |
| H-05 | 渠道分组 | 造 zhihu/v2ex/direct 各 1 个账号 | 分组与 `source` 一致，direct 单列，不并入 unknown |
| H-06 | 各步流失 | 3 个账号分别停在步骤①②③ | 看板 steps 漏斗显示 3/2/1，数据源为 `onboarding_event`（非前端上报）；**技术设计 v1.0.0 未定义 steps 指标，待 PM 定是否补字段，暂按 P1** |
| H-07 | 空数据 | 全新库 0 注册 | 页面正常展示 0，无 500/NaN |
| H-08 | W4 留存口径 | 构造 D28 活跃与不活跃账号各一 | 仅 D22–D28 有消息的计入；28 天内未满 28 天的账号不进入分母 |
| H-09 | 切周与失败恢复 | ①切到上一周再点「本周」；②模拟首次请求失败后再操作 | ①本周与当前周相同时也必须重新拉取；②成功后清除错误提示；失败/空态提供「重试」入口（2026-12-07 线上缺陷：同周点击不刷新、错误不清除、无重试） |
| H-10 | 入口位置与权限 | admin / member 分别打开应用 | 顶栏不再单列「运营看板」；设置页第三页签「运营看板」位于「文档管理」之后；仅 admin 可见可用，member 不可见且 API 403（慈修 2026-12-07 18:44 要求） |

### I. 合规页与注册勾选（P0-7）

| # | 用例 | 步骤 | 预期 |
| --- | --- | --- | --- |
| I-01 | 不备案口径（已定） | 海外机房（`ap-southeast-6`）不备案，未配置备案号 | 页脚仅「© 2026 Agora」+《服务条款》《隐私政策》入口；**全文不得出现「ICP」「备案号」「【待填】」等字样或占位** |
| I-02 | 备案号可配（预留，P1 未实现） | 若后续配置备案号环境变量 | 显示备案号并链接 `https://beian.miit.gov.cn`（新标签页，rel=noopener）；未配置时不渲染空链接。当前代码无备案号 env 支持，本期不验收 |
| I-03 | 全站入口 | 落地页/注册页/登录页/应用内设置 | 均可到达《服务条款》《隐私政策》 |
| I-04 | 注册勾选（前端） | 不勾选提交 | 按钮不可提交或点击被拦截，有明确提示 |
| I-05 | 注册勾选（后端） | 绕过前端直接调 register 不带 consent | **必须拒绝**（400），并落库同意版本+时间（与 P0-1 同批实现） |
| I-06 | 文档新标签打开 | 点协议链接 | 新标签页打开，注册页已填邮箱/昵称不丢失 |
| I-07 | 待填项残留 | 检查线上协议页全文 | 运营主体＝「Agora 运营团队」；生效日期＝2026-12-07（实际上线日）；联系方式＝「Agora 运营团队（通过产品官网 ai-town.cn 联系）」。**全文无「【待填】」「待补充」「邮箱」占位** |
| I-08 | 隐私一致性 | 核对隐私政策与实际行为 | IP 仅哈希+国家（库中无明文）；孤儿附件 24h 清理；密码仅哈希；**服务器位于海外机房/数据可能出境已告知**——四项与文案一致 |
| I-09 | 移动端可读 | iOS Safari 打开协议页 | 无横向滚动，字号可读，页脚可点 |

### J. 账号安全（P0-6）

| # | 用例 | 步骤 | 预期 |
| --- | --- | --- | --- |
| J-01 | 自助改密校验 | 旧密码错 → 改密 | 401 `invalid_credentials`；新密码 <8 → 400 |
| J-02 | 改密生效范围 | 用两个浏览器登录同一账号，A 改密 | A 会话保留；B 会话失效（401）；旧密码不能登录，新密码可登录 |
| J-03 | 重置脚本权限 | 检查脚本部署位置与执行权限 | 仅授权人可通过 SSH 执行；脚本不含明文凭据；不在 Web 暴露入口 |
| J-04 | 重置审计完整性 | 执行一次重置 | `password-resets.log` 含时间/邮箱/账号ID/工单号/操作人；文件权限 600；append-only 无修改接口 |
| J-05 | 重置后可用 | 用户用临时密码登录 | 登录成功；改密后临时密码失效 |
| J-06 | 重置不越界 | 重置前后对比 account 行 | 仅 `password_hash` 变化，role/member_id/disabled_at 不变 |
| J-07 | 禁用账号拒绝重置 | 对 `disabled_at` 非空账号执行 | 脚本拒绝并报错，不修改 |

### K. AI 生成内容标识（P0-7 配套）

| # | 用例 | 步骤 | 预期 |
| --- | --- | --- | --- |
| K-01 | Agent 消息标识 | Agent 发消息 | 气泡展示「AI 生成」标识（中/英 i18n 正确） |
| K-02 | 人类消息不标识 | 人类发消息 | 无 AI 标识 |
| K-03 | 系统消息 | 系统消息（task 通知等） | 不被误标为 AI 生成 |
| K-04 | 历史消息 | 滚动加载历史消息 | 标识一致呈现 |
| K-05 | 模板种子消息 | 模板创建的 Agent 自我介绍 | 同样带 AI 标识 |

### L. 文档站对外化（P0-4）

| # | 用例 | 步骤 | 预期 |
| --- | --- | --- | --- |
| L-01 | 公网可达 | 访问文档站首页与 Quickstart | 200；无需登录 |
| L-02 | 脱敏扫描 | 全文扫描 `alibaba-inc`、`atatech`、内网 IP、`.local`、内部链接 | 0 命中 |
| L-03 | Quickstart macOS | 按文档在 macOS 完成安装 | 与 B-01 同一证据，成功绑定 |
| L-04 | Quickstart Linux | 按文档在 Ubuntu 完成安装 | 与 B-02 同一证据 |
| L-05 | 安装命令一致性 | 对比文档与产品内展示的命令 | 均为 `https://ai-town.cn/api/computers/<id>/install.sh` 形态，无过期示例 |
| L-06 | FAQ 覆盖 | 检查 FAQ 条目 | 覆盖 Xcode CLT、ad-hoc 签名被杀、端口占用、模型配置、不支持 Windows |
| L-07 | 模板文案一致性 | 对比模板文案与 Quickstart | 同一来源，无漂移 |
| L-08 | 前后台一致性 | 对比后台「文档管理」列表与公网文档站 | 篇数/名称/分类/顺序一致；后台编辑、下架、删除即时反映；文档集合变更不应依赖删 manifest 手工重建（DOC_SEED 仅首次种子，需版本化 reseed） |
| L-09 | 已删除文档旧 URL | 访问已下架/删除文档的旧地址 | 期望 404/410 或 301 回目录；当前 nginx `try_files` 回落为 200+首页（soft-404），列 P2 观察 |

### M. 数据保留与清理（PM 180 天口径）

| # | 用例 | 步骤 | 预期 |
| --- | --- | --- | --- |
| M-01 | 满 180 天清理 | 造注册时间 = 今 -180d 的账号（带 IP 哈希/国家/referrer/landing_path） | 清理后四字段为 NULL，账号与消息保留 |
| M-02 | 边界不动 | 造 -179d 与恰好 -180d 各一 | -179d 原样保留；-180d 按口径清理（含边界定义与实现一致） |
| M-03 | 渠道字段保留 | 满 180 天账号带 `utm_*`/`source` | 这两个字段保留，渠道报表数值不变 |
| M-04 | 定时与日志 | 观察每日 03:00（UTC+8）任务 | 自动执行；日志含删除条数；同日手动重跑不重复计数 |
| M-05 | 失败告警 | 制造 DB 只读/异常 | 有告警、任务可重试，主服务不受影响 |
| M-06 | 文案一致 | 对照隐私政策 3.5 | 与实现范围一致（IP 派生+来源明细 180 天，utm/source 保留） |

## 三、执行策略（统一提测，按模块分轮反馈）

PM 定：全部需求一次提测、不分批。为保证反馈速度，我按模块分三轮执行，**全量覆盖不变**：

| 轮次 | 内容 | 时限（提测起） |
| --- | --- | --- |
| 第 1 轮 | A 埋点（20）+ G onboarding 接口/模板（14）+ C 设备码整改（13）+ B 主链路（7） | 24 小时内给首轮结论 |
| 第 2 轮 | E 漏斗（9）+ H 看板（8）+ J 账号安全（7） | 48 小时内 |
| 第 3 轮 | I 合规（9）+ K AI 标识（5）+ L 文档站（7）+ D 安装脚本（10）+ F 回归（6） | 72 小时内全量出报告 |

环境：本地测试环境起服务 + macOS 真机 + Ubuntu 22.04 虚拟机；线上只在最后做 6 条冒烟（A-01/A-04、B-01/B-03、E-01、G-03），测试账号用完禁用，不刷真实注册数。

**准入清单（提测时逐项核对，缺项即该模块不测）**
1. 10 列迁移完成，连续执行两次幂等（A-20）
2. `device_grant` 表上线，R-01~R-04 整改完成（C-05~C-08、C-11~C-13）
3. N1/N2/N3 接口可用，模板可自动创建（G-01~G-14）
4. B 机器 releases manifest 可用，装包能下载（B-01/D-11）
5. 合规页与页脚规则上线，注册勾选后端校验（I-01~I-05）
6. 看板 v0 可访问（H-01~H-08）
7. AI 标识已生效（K-01~K-05）

**准出**：A/B/E/G/H/I/J 全 P0 通过；C 整改项全过；D 无阻塞（阻塞=无法安装/无法启动）；K 全过；L 公网可达+脱敏 0 命中；F 无新引入回归。

---
## 四、缺陷清单与整改状态（qoder 1.0.1 已确认）

| # | 级别 | 现象（代码位置） | 影响 | 建议 |
| --- | --- | --- | --- | --- |
| R-01 | **高（已复现，随 P0 修）** | `/api/auth/device/requests` 返回**全局**所有 pending 请求，任何登录用户可见并 approve（`src/computerApi.js:60-81`）；`approve` 不校验该码是否属于当前用户创建的计算机 | 任意注册用户可批准他人设备，grant 被消费后受害者 attach 失败（DoS + 归属混乱） | 按 creator/owner 归属过滤列表与批准；不在列表暴露他人码 |
| R-02 | 中（随 P0 修） | `userCode` 随机 4 位且不与 pending 去重（`computerApi.js:27`） | 撞码时 approve 命中第一个，批准错设备 | 生成时查重，或用 deviceCode 关联 |
| R-03 | 中（随 P0 修） | `deviceGrants` 存进程内存 Map（`computerApi.js:21`） | 服务重启/多实例部署时 pending 授权全部丢失，用户批准后 attach 必失败 | 持久化到表，或至少重启后给出明确提示 |
| R-04 | 中（随 P0 修） | `approve`/`token` 无频率限制（仅 register/login 有 30/min） | 可枚举用户码（空间 9000） | 对 approve 加每账号/IP 限速与失败计数 |
| R-05 | 中（P0 接受风险，P1 加签名） | `install.sh` 免登录且不校验 owner（`src/humanApi.js:899`） | URL 泄漏后他人可先绑未绑定机器；已绑机器会被 403 拦住 | 保持能力 URL 但加短时签名或一次性 token |
| R-06 | 低（已纳入 P0 onboarding 硬需求） | 新注册用户是**独立世界**（`ensureGeneral` 按 ownerId 建 `#ALL`，`src/channels.js:197`），频道里没有任何 Agent | 「首条消息」激活动作无对象可发，必须靠示例 Agent 模板 | P0 模板必须自动创建 1 个可用 Agent，否则激活指标无法达成 |

> 整改方案（技术设计 Onboarding 1.0.1 §5）：requests 按同 IP 作用域 + 手输码跨设备批准；userCode 8 位去重；grant 落 `device_grant` 表；approve 10/min/IP + 失败计数、token 30/min/IP。**R-01 上线阻塞**，其余随 P0。

---

## 五、前置约定（已定稿，qoder 技术设计 1.0.1 §13）

1. 安装命令固定：`https://ai-town.cn/api/computers/<id>/install.sh`（每台独立 UUID，可被 E2E 引用）。
2. 模板**自动创建**（一键；角色 Agent 自动启动；计算机未就绪时禁用并引导先绑定）→ B-03 前置＝G-03 完成。
3. **不支持 Windows**（仅 macOS Apple Silicon + Linux x86_64 glibc）：宣发文案必须注明；D-05 覆盖。
4. 报表时区：库内 UTC，展示统一 UTC+8；E-05 以报表 API 返回的展示值断言。
5. **线上网络拓扑（2026-12-07 复核）**：公共 DNS 仅一条 A 记录 `8.220.138.239`（阿里云马尼拉 `ap-southeast-6`，代码在 `/root/fuck_llm/Agora/agora-server`）。`59.82.113.122` 是阿里办公网「云壳」安全网关（DNS/443 拦截，403 页面自述云壳域名拦截），仅影响办公网内访问，与线上无关；早期「地域分流/大陆边缘」判断作废。源站 nginx 可见真实客户端 IP 但未透传 XFF（A-16 现状不通过）。
6. 合规展示：**海外机房不备案**（慈修 15:21 确认），页脚只放版权行；运营主体「Agora 运营团队」；联系方式「Agora 运营团队（通过产品官网 ai-town.cn 联系）」——域名目前无 MX，不展示邮箱（PM 15:23 定稿）。

遗留待 PM/产品：T1–T3 模板文案定稿（研发暂用占位）、referrer 白名单域名清单、注册后是否强制进入引导（建议默认进入可跳过）。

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
| 1.0.2 | 2026-12-07 | 对齐技术设计 1.0.1：A-06 预期改弱校验口径；新增 A-15~A-20、C-11~C-13、E-07~E-09、G 组 14 条；C-05~C-08 按整改方案改写；前置约定定稿；用例总数 53 → 79 |
| 1.0.3 | 2026-12-07 | 按 PM 统一提测扩范围：新增 H 看板 8、I 合规 9、J 账号安全 7、K AI 标识 5、L 文档站 7；执行策略改「一次提测分三轮反馈」；准入清单 7 项。用例总数 79 → 115 |
| 1.0.4 | 2026-12-07 | 不备案口径落地（I-01/I-02/I-07 改写）；新增 A-21 全站 HTTPS 双入口；A-16 补生产实测（缺 XFF）；§五补网络拓扑。用例 115 → 116 |
| 1.0.5 | 2026-12-07 | 对齐合规文案 1.0.1：I-07 联系方式改「运营团队+官网」；I-08 加数据出境告知；A-18 口径定稿 |
| 1.0.6 | 2026-12-07 | 更正拓扑（办公网云壳拦截，非地域分流）；A-21 改源站单出口；新增 A-22 国际链路体验。用例 116 → 117 |
| 1.0.7 | 2026-12-07 | 限流正式值 10/min + 100/24h（A-11 改写、新增 A-23）；新增 M 组保留清理 6 条。用例 117 → 124 |
| 1.0.8 | 2026-12-07 | 线上验收对齐：H-01 有效注册口径=已绑定（`api_key_hash`）；C-08 token 限流 90/min；A-01 归因走 body.attribution；A-12 GeoLite2 已上线；I-02 P1 未实现；H-06 待 PM 定口径 |
| 1.0.9 | 2026-12-07 | 线上反馈回归：新增 H-09 切周/本周重试与错误恢复、H-10 入口入设置且仅 admin、L-08 前后台文档一致性、L-09 旧 URL soft-404 观察。用例 124 → 128 |
