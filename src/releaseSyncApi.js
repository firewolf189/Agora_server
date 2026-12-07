import fs from "node:fs";
import path from "node:path";
import { json, parseJson } from "./http.js";
import {
  CLI_HUB_BASE_URL, RELEASE_SYNC_TARGETS, fetchCliHubMetadata, syncFromCliHub, validateSyncRequest,
} from "./releaseSync.js";

// WebUI 管理端「客户端发布同步」（仅 admin）：把 cli-hub 产物拉进自建发布源。
// 下载 ~300MB 耗时可达分钟级，不做同步 HTTP 等待——POST 启动后台单飞任务立即
// 返回 202，前端轮询 GET status 拿进度。任务状态为内存态（与升级生命周期快照
// 同策略）：重启即丢，无副作用——产物落盘是原子的，根 manifest 最后更新。
// cli-hub 不可达（如 B 机公网环境）时 status 返回 reachable:false，前端降级
// 禁用同步入口，本地发布源读取不受影响。
export function createReleaseSyncApi({ releaseDir, baseUrl = CLI_HUB_BASE_URL, fetchImpl = fetch }) {
  let job = null;

  function localSnapshot() {
    let currentVersion = null;
    try {
      const root = JSON.parse(fs.readFileSync(path.join(releaseDir, "manifest.json"), "utf8"));
      currentVersion = typeof root?.version === "string" ? root.version : null;
    } catch { /* 发布源尚未初始化 */ }
    let versions = [];
    try {
      versions = fs.readdirSync(releaseDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(releaseDir, entry.name, "manifest.json")))
        .map((entry) => entry.name)
        .sort();
    } catch { /* 目录不存在 */ }
    return { currentVersion, versions };
  }

  function freshJob(version, channel, operator) {
    const targets = {};
    for (const target of RELEASE_SYNC_TARGETS) targets[target.platformKey] = { phase: "pending", bytes: 0 };
    return {
      state: "running", version, channel, operator,
      startedAt: Date.now(), finishedAt: null, targets, error: null,
    };
  }

  return async function handleReleaseSyncApi(req, res, url, rawBody) {
    if (url.pathname === "/api/admin/releases/status" && req.method === "GET") {
      if (req.ctx?.role !== "admin") {
        json(res, 403, { code: "admin_required" });
        return true;
      }
      const cliHub = await fetchCliHubMetadata({ baseUrl, fetchImpl });
      json(res, 200, { local: localSnapshot(), cliHub, job });
      return true;
    }

    if (url.pathname === "/api/admin/releases/sync" && req.method === "POST") {
      if (req.ctx?.role !== "admin") {
        json(res, 403, { code: "admin_required" });
        return true;
      }
      const validated = validateSyncRequest(parseJson(rawBody));
      if (!validated.ok) {
        json(res, 400, { code: validated.code, message: validated.message });
        return true;
      }
      if (job?.state === "running") {
        json(res, 409, { code: "sync_in_progress", message: "已有同步任务在运行，请等待完成" });
        return true;
      }
      const { version, channel } = validated;
      job = freshJob(version, channel, req.ctx.username);
      const running = job;
      console.log(`[release-sync] ${running.operator} 开始同步 ${version}（channel=${channel}）`);
      // 后台执行，不阻塞响应；进度经 onProgress 写入内存任务态供轮询。
      void (async () => {
        try {
          await syncFromCliHub({
            releaseDir, version, channel, baseUrl, fetchImpl,
            onProgress: (platformKey, patch) => Object.assign(running.targets[platformKey], patch),
          });
          running.state = "success";
          console.log(`[release-sync] ${running.operator} 同步 ${version} 成功，根 manifest 已更新`);
        } catch (error) {
          running.state = "failed";
          running.error = error.message;
          console.error(`[release-sync] ${running.operator} 同步 ${version} 失败: ${error.message}`);
        } finally {
          running.finishedAt = Date.now();
        }
      })();
      json(res, 202, { ok: true, job: running });
      return true;
    }

    return false;
  };
}