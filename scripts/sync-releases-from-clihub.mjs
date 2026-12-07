#!/usr/bin/env node
// 从 Aone cli-hub 拉取 agora-computer 双平台产物，同步进自建发布源 releases 目录。
// 核心逻辑在 src/releaseSync.js（与 WebUI 管理端「客户端发布同步」共用一份代码），
// 本脚本是命令行入口，作为应急/兜底通道。在能直连 cli-hub 的机器（A 机 / 内网 Mac）上运行。
//
// 用法：
//   node scripts/sync-releases-from-clihub.mjs --version 1.1.5 [--channel stable]
//   node scripts/sync-releases-from-clihub.mjs --version 1.1.5 --dest /path/to/data/releases/computer
//
// 目标目录解析优先级：--dest > 环境变量 DATA_DIR（拼 releases/computer）> 脚本相对 ../data/releases/computer。
// A 机部署布局为 agora-server/server/scripts/，data 在 agora-server/data/，
// 与脚本相对路径不一致，务必用 --dest 或 DATA_DIR 显式指定。
//
// 注意：
// - 双平台缺一即失败，根 manifest 不会被更新（install.sh 依赖双 target 齐全）；
// - 同版本重复运行会覆盖（与 cli-hub 重复发布覆盖语义一致；mac 重签后 sha 会变）；
// - channel 必须与流水线发布参数对应：stable=false 发的版本只在 beta 通道；
// - releases 是纯磁盘现读，写完即生效，无需重启服务。
import path from "node:path";
import { fileURLToPath } from "node:url";
import { syncFromCliHub, validateSyncRequest, CLI_HUB_BASE_URL } from "../src/releaseSync.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = { channel: "stable", baseUrl: CLI_HUB_BASE_URL };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const next = argv[i + 1];
    switch (key) {
      case "--version": args.version = next; i++; break;
      case "--channel": args.channel = next; i++; break;
      case "--dest": args.dest = next; i++; break;
      case "--base-url": args.baseUrl = next; i++; break;
      case "-h": case "--help":
        console.log("用法: node sync-releases-from-clihub.mjs --version <semver> [--channel stable|beta] [--dest <releases/computer 目录>]");
        process.exit(0);
      default:
        console.error(`未知参数: ${key}`);
        process.exit(2);
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const validated = validateSyncRequest({ version: args.version, channel: args.channel });
if (!validated.ok) {
  console.error(`错误: ${validated.message}`);
  process.exit(2);
}
const dest = path.resolve(
  args.dest
  || (process.env.DATA_DIR ? path.join(process.env.DATA_DIR, "releases", "computer") : path.join(HERE, "..", "data", "releases", "computer")),
);

console.log(`==> 同步 agora-computer ${validated.version}（channel=${validated.channel}）到 ${dest}`);
try {
  const result = await syncFromCliHub({
    releaseDir: dest,
    version: validated.version,
    channel: validated.channel,
    baseUrl: args.baseUrl,
    onProgress: (platformKey, patch) => {
      if (patch.phase === "downloading" && patch.bytes === 0) console.log(`==> 下载 ${platformKey} …`);
      if (patch.phase === "done") console.log(`    OK ${platformKey} size=${patch.size} sha256=${patch.sha256}`);
    },
  });
  console.log(`==> 版本 manifest 已写入: ${path.join(dest, result.version, "manifest.json")}`);
  console.log(`==> 根 manifest 已更新: version=${result.version}（无需重启服务）`);
  console.log("==> 完成。验证: curl -s <SERVER_URL>/releases/computer/manifest.json");
} catch (error) {
  console.error(`同步失败: ${error.message}`);
  process.exit(1);
}