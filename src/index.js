#!/usr/bin/env node
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createActivityBoard } from "./activityBoard.js";
import { createRunSupervisor } from "./runSupervisor.js";
import { createAgentApi } from "./agentApi.js";
import { createAgentManagementApi } from "./agentManagementApi.js";
import { createAttachmentStorage } from "./attachments.js";
import { createAvatarStorage } from "./avatarStorage.js";
import { bearerToken, createAuthApi, ensureAdminAccount, resolveDeviceSession, resolveSession } from "./auth.js";
import { backfillThreadMembers, ensureGeneral } from "./channels.js";
import { createComputerApi } from "./computerApi.js";
import { createComputerManagementApi } from "./computerManagementApi.js";
import { ensureCloudComputer, ensureDefaultComputer, ensureFamComputer } from "./computers.js";
import { baseUrl, config } from "./config.js";
import { createCtlApi } from "./ctlApi.js";
import { createDaemonHub } from "./daemonHub.js";
import { createDebugApi } from "./debugApi.js";
import { createDocsAdminApi } from "./docsAdmin.js";
import { createMetricsApi } from "./metricsApi.js";
import { createAuditApi } from "./auditApi.js";
import { createCloudAgentRunner } from "./cloudAgentRunner.js";
import { createFamRunner } from "./famAgent.js";
import { createShimInstaller } from "./cloudCliShim.js";
import { createCliShimApi } from "./cliShimApi.js";
import { openDatabase } from "./db.js";
import { createFanout } from "./fanout.js";
import { json, readBody } from "./http.js";
import { createHumanApi } from "./humanApi.js";
import { createInviteApi } from "./inviteApi.js";
import { seedMembers } from "./members.js";
import { createReleaseStore } from "./releases.js";
import { createReleaseSyncApi } from "./releaseSyncApi.js";
import { CLI_HUB_BASE_URL } from "./releaseSync.js";
import { createReminderManagementApi } from "./reminderManagementApi.js";
import { createReminderScheduler } from "./reminderScheduler.js";
import { scheduleRetentionSweep } from "./retention.js";
import { createShareApi } from "./shareApi.js";
import { createTaskApi } from "./taskApi.js";

export function createApp({
  dbPath = config.dbPath,
  publicUrl = baseUrl(),
  fanoutMode = config.fanoutMode,
  defaultAgentName = config.defaultAgentName,
  maxAgentHops = config.maxAgentHops,
  routerMode = config.routerMode,
  routerConfig = config,
  jevClient = null,
  modelDetectionTimeoutMs = 8_000,
  upgradeTimeoutMs = config.upgradeTimeoutMs,
  agentOperationTimeoutMs = 15_000,
  disconnectGraceMs = 120_000,
  codexConfigPath,
  attachmentDir = config.attachmentDir,
  releaseDir = config.releaseDir,
  docsSourceDir = config.docsSourceDir,
  docsPublicDir = config.docsPublicDir,
  cliHubBaseUrl = CLI_HUB_BASE_URL,
  maxAttachmentBytes = config.maxAttachmentBytes,
  activityBoardRefreshMs = 5_000,
  activityBoardThresholds = {},
  runSupervisorDefaults = {},
  autoResumeCloudAgents = true,
} = {}) {
  const db = openDatabase({ path: dbPath });
  seedMembers(db);
  // 首个 admin 账号（存量世界归属者）；缺省密码首启随机生成并打印。
  const seedAdmin = ensureAdminAccount(db);
  ensureDefaultComputer(db);
  // 虚拟云机器常驻（与 env 解耦）：凭证校验下沉到 agent 启动，
  // per-agent 凭证见 cloudCredentials.js。
  ensureCloudComputer(db);
  ensureFamComputer(db);
  ensureGeneral(db);
  // 存量 thread 成员幂等回填：修复历史版本"加入父频道不传播到已有 thread"的缺口。
  backfillThreadMembers(db);
  const cloudRunner = createCloudAgentRunner({
    db,
    publicUrl,
    receiveFrame: (frame) => hub.receiveCloudFrame(frame),
    replay: (agentId) => hub.replayCloudAgent(agentId),
    installShim: createShimInstaller(),
  });
  const famRunner = createFamRunner({
    db,
    publicUrl,
    receiveFrame: (frame) => hub.receiveCloudFrame(frame),
    replay: (agentId) => hub.replayCloudAgent(agentId),
    // fanout is created after the hub; resolve it lazily at call time.
    fanout: (message) => fanout(message),
    noteSend: (agentId) => hub.noteSend(agentId),
    consumeResponded: (agentId, channelId, createdAt) => hub.consumeResponded(agentId, channelId, createdAt),
    consumeRead: (agentId, messageIds) => hub.consumeRead(agentId, messageIds),
  });
  const hub = createDaemonHub({
    db,
    publicUrl,
    fanoutMode,
    maxAgentHops,
    modelDetectionTimeoutMs,
    upgradeTimeoutMs,
    agentOperationTimeoutMs,
    disconnectGraceMs,
    cloudRunner,
    famRunner,
  });
  const fanout = createFanout({
    db, hub, mode: fanoutMode, defaultAgentName, maxAgentHops, routerMode, routerConfig, jevClient,
  });
  const attachmentStorage = createAttachmentStorage({ directory: attachmentDir, maxBytes: maxAttachmentBytes });
  const avatarStorage = createAvatarStorage({
    directory: process.env.AVATAR_DIR || path.join(path.dirname(attachmentDir), "avatars"),
  });
  // Derived run-state transparency. Everything it reports is computed from the
  // database and the daemon's own activity frames; agents never self-report.
  const board = createActivityBoard({
    db, hub, refreshMs: activityBoardRefreshMs, thresholds: activityBoardThresholds,
  });
  const humanApi = createHumanApi({ db, hub, fanout, publicUrl, codexConfigPath, attachmentStorage, avatarStorage, board, releaseDir });
  // 群聊邀请人类（/api/invites/*、/api/channels/:id/invites|leave、人类移除）：
  // 须先于 humanApi——agents 移除路由靠「非 account id 返回 false」区分。
  const inviteApi = createInviteApi({ db, hub, publicUrl });
  // 只读分享链接（/api/channels/:id/shares*、/api/shares/:token*）：同样先于 humanApi。
  const shareApi = createShareApi({ db, hub, publicUrl });
  const attachmentCleanup = setInterval(() => {
    try {
      attachmentStorage.cleanupOrphans(db);
    } catch (error) {
      console.error("Attachment cleanup failed", error);
    }
    avatarStorage.cleanupOrphans(db).catch((error) => console.error("Avatar cleanup failed", error));
  }, 60 * 60 * 1000);
  attachmentCleanup.unref();
  // Reminder 触发引擎：5s 扫描，启动立即补发停机期间错过的任务。
  const reminderScheduler = createReminderScheduler({ db, hub });
  reminderScheduler.start();
  // 模型报错自动恢复监督：检测到 stalled/runtime-error 信号指向模型 API 报错时
  // 自动重启 agent 并补发待办投递（限流防抖，详见 runSupervisor.js）。
  const runSupervisor = createRunSupervisor({ db, hub, board, fanout, defaults: runSupervisorDefaults });
  runSupervisor.start();
  const handlers = [
    createReleaseStore({ directory: releaseDir }),
    createAuthApi({ db }),
    createComputerApi({ db, hub, publicUrl }),
    createComputerManagementApi({ db, hub, publicUrl }),
    // Must precede createAgentApi, which answers 404 for any other
    // /internal/agent-api/* path and would otherwise swallow the task routes.
    createTaskApi({ db, hub, fanout }),
    // FAM-2 沙箱自举：shim 三文件下载（per-agent credential_key 鉴权）。
    createCliShimApi({ db, publicUrl }),
    createAgentApi({ db, hub, fanout, attachmentStorage }),
    createAgentManagementApi({ db, hub }),
    // Web 提醒管理（/api/agents/:id/reminders*）：须先于 humanApi，避免被其路由吞掉。
    createReminderManagementApi({ db }),
    // 操作监控（/api/debug/operations，仅 admin）：诊断挂起的 start/stop 与运行集脱节。
    createDebugApi({ hub }),
    // 客户端发布同步（/api/admin/releases/*，仅 admin）：cli-hub → releases。
    // 须先于 humanApi，避免被其 /api/* 路由吞掉。
    createReleaseSyncApi({ releaseDir, baseUrl: cliHubBaseUrl }),
    // 产品文档运维（/api/admin/docs*，仅 admin）：同样须先于 humanApi。
    createDocsAdminApi({
      sourceDir: docsSourceDir,
      publicDir: docsPublicDir,
      rootDir: config.root,
      seedDocDir: path.join(config.root, "DOC"),
      receiveUpload: (req) => attachmentStorage.receive(req),
      discardUpload: (file) => attachmentStorage.discard(file),
    }),
    // 运营看板（/api/admin/metrics*，仅 admin）：须先于 humanApi。
    createMetricsApi({ db }),
    // 审计只读/导出（/api/admin/audit*，仅 admin）：须先于 humanApi。
    createAuditApi({ db }),
    (req, res, url, rawBody) => inviteApi.handle(req, res, url, rawBody, { json }),
    (req, res, url) => shareApi.handle(req, res, url),
    humanApi,
    createCtlApi({ db, hub, fanout }),
  ];

  // 会话鉴权：/api/* 需登录（公开端点除外）；Agent/机器内部通道
  // （/internal/*、/_ctl/*、daemon WS）沿用各自凭证，不受影响。
  const PUBLIC_API_PATHS = new Set([
    "/api/auth/register",
    "/api/auth/login",
    "/api/auth/logout",
    "/api/auth/device/authorize",
    "/api/auth/device/token",
    // attach 在 handler 内自行鉴权：会话 / device JWT / 机器凭证三者其一。
    "/api/computer/attach",
  ]);
  function requiresSession(pathname, method) {
    if (!pathname.startsWith("/api/")) return false;
    if ((method === "GET" || method === "HEAD") && /^\/api\/avatars\/[a-f0-9]{32}\.(?:png|jpg|webp)$/.test(pathname)) return false;
    if (PUBLIC_API_PATHS.has(pathname)) return false;
    // install.sh 是目标机 curl 自举入口（能力 URL，机器 id 不可猜），免登录。
    if (/^\/api\/computers\/[^/]+\/install\.sh$/.test(pathname)) return false;
    // 邀请预览同为能力 URL（token 256bit 不可猜）：链接卡片爬虫与未登录落地页
    // 都要读频道名/邀请人；accept 仍须会话，避免匿名占成员位。
    if (method === "GET" && /^\/api\/invites\/[^/]+$/.test(pathname)) return false;
    return true;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, publicUrl);
    try {
      if (url.pathname === "/healthz" && req.method === "GET") {
        json(res, 200, { ok: true });
        return;
      }
      if (requiresSession(url.pathname, req.method)) {
        const token = bearerToken(req, url);
        const session = resolveSession(db, token) || resolveDeviceSession(db, token);
        if (!session) {
          // 先排空请求体再回 401：大 body（如上传）未读完就关连接会触发 TCP RST，
          // 已发出的 401 响应被丢弃，经 nginx/serve.mjs 代理链表现为 502。
          await new Promise((resolve) => {
            req.on("end", resolve);
            req.on("error", resolve);
            req.resume();
          });
          json(res, 401, { code: "unauthorized", message: "login required" });
          return;
        }
        req.ctx = {
          humanId: session.humanId,
          role: session.role,
          accountId: session.accountId,
          username: session.username,
          member: session.member,
        };
      }
      const isAttachmentUpload = req.method === "POST"
        && (url.pathname === "/internal/agent-api/upload" || url.pathname === "/api/attachments"
          || url.pathname === "/api/avatars" || url.pathname === "/api/admin/docs/assets");
      const rawBody = req.method === "GET" || req.method === "HEAD" || isAttachmentUpload
        ? "" : await readBody(req);
      for (const handler of handlers) {
        if (await handler(req, res, url, rawBody)) return;
      }
      json(res, 404, { code: "not_found", path: url.pathname });
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      const status = Number(error.statusCode) || 500;
      json(res, status, {
        code: error.code || (status === 500 ? "internal_error" : "bad_request"),
        message: status === 500 ? "internal server error" : error.message,
      });
      if (status === 500) console.error(error);
    }
  });
  server.on("upgrade", hub.upgrade);

  // 方案 A：云端 agent 开机自愈。启动后下一 tick 拉起重启前仍 active 的
  // 云端 agent（会话/上下文恢复路径，非重建）；本地 agent 由 daemon 重连
  // 的 ready 帧自动对账，不在此处理。失败不阻塞启动，状态帧会如实报告。
  let resumeTimer = null;
  if (autoResumeCloudAgents) {
    resumeTimer = setTimeout(() => {
      resumeTimer = null;
      try {
        const result = hub.resumeCloudAgents();
        if (result.resumed) console.log(`Cloud agents auto-resumed: ${result.resumed}`);
      } catch (error) {
        console.error("Cloud agent auto-resume failed", error);
      }
    }, 0);
    resumeTimer.unref();
  }

  return {
    db,
    hub,
    fanout,
    board,
    attachmentStorage,
    reminderScheduler,
    runSupervisor,
    server,
    // 首启生成的 admin 凭证（测试助手/部署日志用）；非首启 password=null。
    seedAdmin,
    async close() {
      if (resumeTimer) clearTimeout(resumeTimer);
      clearInterval(attachmentCleanup);
      reminderScheduler.stop();
      runSupervisor.stop();
      board.close();
      humanApi.close();
      hub.close();
      if (server.listening) {
        await new Promise((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
        });
      }
      db.close();
    },
  };
}

export async function startServer(options = {}) {
  const app = createApp(options);
  const host = options.host || config.listenHost;
  const port = options.port ?? config.port;
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(port, host, resolve);
  });
  return app;
}

// pm2 fork 模式的 argv[1] 是 ProcessContainerFork.js 而非真实入口（pm2 7.x 不再
// 重写 argv），真实脚本路径在 pm_exec_path；不兼容则 isMain 恒 false，进程在线
// 但永不 listen。前台直跑无 pm_exec_path，仍走 argv[1]。
const mainPath = process.env.pm_exec_path || process.argv[1];
const isMain = mainPath
  && import.meta.url === pathToFileURL(path.resolve(mainPath)).href;
if (isMain) {
  const app = await startServer();
  if (app.seedAdmin.created && !config.adminPassword) {
    console.log(`Admin account created: ${app.seedAdmin.username} / ${app.seedAdmin.password} (set ADMIN_PASSWORD to override)`);
  }
  if (config.authSecretGenerated) {
    console.warn("AUTH_SECRET not set; using a random secret (device tokens will not survive restarts)");
  }
  if (!config.signupIpSalt) {
    console.warn("[signup] SIGNUP_IP_SALT 未配置：signup_ip_hash 记录为空，注册不受影响");
  }
  // Deliveries stranded before the read/reply consumption hooks existed would
  // otherwise read as permanent owed receipts. Settle the ones the agent has
  // demonstrably answered in the same channel afterwards.
  const reconciled = app.hub.reconcileInbox();
  if (reconciled) console.log(`Inbox reconciled: ${reconciled} already-answered deliveries settled`);
  scheduleRetentionSweep(app.db);
  console.log(`Agora self-hosted server listening on ${baseUrl()}`);
  console.log(`Channel: #ALL; fan-out: ${config.fanoutMode}; router: ${config.routerMode}`);
  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
