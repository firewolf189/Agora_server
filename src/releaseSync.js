import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

// cli-hub → 自建发布源同步核心。两个入口共用这一份逻辑：
//   1. scripts/sync-releases-from-clihub.mjs（命令行，应急/兜底通道）
//   2. releaseSyncApi.js（WebUI 管理端，admin 触发）
// 写入协议与 releases.js / 客户端 kReleaseSource 对齐：
//   <releaseDir>/manifest.json           -> { version }（根 manifest，最后更新）
//   <releaseDir>/<ver>/manifest.json     -> { targets: { <platformKey>: { file, sha256, size } } }
// releases 是纯磁盘现读，写完即生效，无需重启服务。
export const CLI_HUB_BASE_URL = process.env.CLI_HUB_BASE_URL || "https://cli-hub.alibaba-inc.com";
export const SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;

// platformKey -> cli-hub 下载参数与落盘文件名。cli-hub 的 arch 是 Go 口径
// （amd64/arm64），linux 产物下载后改名 x64 落盘以对齐客户端协议。
export const RELEASE_SYNC_TARGETS = [
  { platformKey: "darwin-arm64", os: "darwin", arch: "arm64", file: "agora-computer-darwin-arm64" },
  { platformKey: "linux-x64", os: "linux", arch: "amd64", file: "agora-computer-linux-x64" },
];

// 校验同步请求。version 直接拼目录路径，必须严格纯 semver 防穿越；
// channel 枚举固定；baseUrl 不接受调用方传入（防 SSRF），只走 env 覆盖。
export function validateSyncRequest(body) {
  const version = typeof body?.version === "string" ? body.version.trim() : "";
  const channel = typeof body?.channel === "string" ? body.channel.trim() : "stable";
  if (!SEMVER_PATTERN.test(version)) {
    return { ok: false, code: "invalid_version", message: "version 必须是纯 semver（如 1.1.5，不带 v 前缀）" };
  }
  if (!["stable", "beta"].includes(channel)) {
    return { ok: false, code: "invalid_channel", message: "channel 只支持 stable / beta" };
  }
  return { ok: true, version, channel };
}

// cli-hub 工具元数据（stable 版本 / beta 列表）。B 机等公网环境不可达时
// 返回 reachable:false，由调用方降级展示，不影响本地发布源读取。
export async function fetchCliHubMetadata({
  baseUrl = CLI_HUB_BASE_URL, tool = "agora-computer", timeoutMs = 8_000, fetchImpl = fetch,
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${baseUrl}/v1/tools/${tool}`, { signal: controller.signal });
    if (!res.ok) return { reachable: false, error: `HTTP ${res.status}` };
    const data = await res.json();
    return {
      reachable: true,
      stableVersion: typeof data?.stable?.version === "string" ? data.stable.version : null,
      betas: Object.keys(data?.betas || {}),
    };
  } catch (error) {
    return { reachable: false, error: error.message };
  } finally {
    clearTimeout(timer);
  }
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

// 流式下载单平台产物到临时文件，边写边算 sha256。
// 先以 manual 重定向拿 cli-hub 响应头里的期望 sha/size（302 到 OSS 后头会丢），
// 下载完成后交叉校验，防止 OSS 侧内容损坏。
async function downloadTarget({ target, versionDir, version, channel, baseUrl, tool, fetchImpl, minBytes, onProgress }) {
  const url = `${baseUrl}/v1/tools/${tool}/download?os=${target.os}&arch=${target.arch}&version=${version}&channel=${channel}`;
  let res = await fetchImpl(url, { redirect: "manual" });
  const expectedSha = res.headers.get("x-clihub-sha256");
  const expectedSize = res.headers.get("x-clihub-size");
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get("location");
    if (!location) throw new Error(`${target.platformKey}: 302 响应缺少 Location 头`);
    res = await fetchImpl(location);
  }
  if (!res.ok) {
    throw new Error(`${target.platformKey}: 下载失败 HTTP ${res.status}（确认版本已发布到 ${channel} 通道且安全扫描 PASS）`);
  }
  const tmpFile = path.join(versionDir, `${target.file}.downloading`);
  const hash = crypto.createHash("sha256");
  let size = 0;
  const out = fs.createWriteStream(tmpFile);
  try {
    for await (const chunk of res.body) {
      hash.update(chunk);
      size += chunk.length;
      onProgress(target.platformKey, { phase: "downloading", bytes: size });
      if (!out.write(chunk)) await new Promise((resolve) => out.once("drain", resolve));
    }
    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
    const sha256 = hash.digest("hex");
    // 错误页/JSON 兜底：正常 SEA 二进制 >100MB，用 1MB 下限拦截非产物响应
    if (size < minBytes) throw new Error(`${target.platformKey}: 产物仅 ${size} 字节，疑似错误响应而非二进制`);
    if (expectedSha && expectedSha.toLowerCase() !== sha256) {
      throw new Error(`${target.platformKey}: sha256 与 cli-hub 响应头不一致（期望 ${expectedSha}，实得 ${sha256}）`);
    }
    if (expectedSize && Number(expectedSize) !== size) {
      throw new Error(`${target.platformKey}: size 与 cli-hub 响应头不一致（期望 ${expectedSize}，实得 ${size}）`);
    }
    fs.renameSync(tmpFile, path.join(versionDir, target.file));
    onProgress(target.platformKey, { phase: "done", bytes: size, sha256, size });
    return { file: target.file, sha256, size };
  } catch (error) {
    out.destroy();
    fs.rmSync(tmpFile, { force: true });
    onProgress(target.platformKey, { phase: "failed", error: error.message });
    throw error;
  }
}

// 双平台全部成功后才更新根 manifest —— install.sh / K 升级以它为准，
// 任一平台失败则线上版本不受影响。同版本重复运行覆盖（与 cli-hub 重复
// 发布覆盖语义一致；mac 重签后 sha 会变）。
export async function syncFromCliHub({
  releaseDir, version, channel, baseUrl = CLI_HUB_BASE_URL, tool = "agora-computer",
  onProgress = () => {}, fetchImpl = fetch, minBytes = 1_000_000,
}) {
  const versionDir = path.join(releaseDir, version);
  fs.mkdirSync(versionDir, { recursive: true });
  const targets = {};
  for (const target of RELEASE_SYNC_TARGETS) {
    onProgress(target.platformKey, { phase: "downloading", bytes: 0 });
    targets[target.platformKey] = await downloadTarget({
      target, versionDir, version, channel, baseUrl, tool, fetchImpl, minBytes, onProgress,
    });
  }
  writeJsonAtomic(path.join(versionDir, "manifest.json"), { targets });
  writeJsonAtomic(path.join(releaseDir, "manifest.json"), { version });
  return { version, targets };
}