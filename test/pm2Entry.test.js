import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = path.join(ROOT, "src", "index.js");

// pm2 7.x fork 模式：argv[1] 是 ProcessContainerFork.js，真实入口在 pm_exec_path。
// 用子进程精确模拟该形态（-e 后首个附加参数即 argv[1]），断言服务仍然监听。
test("pm2 fork style entry (container argv + pm_exec_path) still starts the server", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "agora-pm2-entry-"));
  const port = 18787;
  const child = spawn(process.execPath, [
    "--input-type=module",
    "-e",
    `await import(${JSON.stringify(pathToFileURL(ENTRY).href)})`,
    "/usr/local/lib/node_modules/pm2/lib/ProcessContainerFork.js",
  ], {
    env: {
      ...process.env,
      pm_exec_path: ENTRY,
      HOST: "127.0.0.1",
      LISTEN_HOST: "127.0.0.1",
      PORT: String(port),
      ROUTER_MODE: "legacy",
      DATA_DIR: dir,
      DB_PATH: path.join(dir, "t.sqlite"),
      ATTACHMENT_DIR: path.join(dir, "att"),
      AUTH_SECRET: "test-secret",
      ADMIN_PASSWORD: "test-password",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  try {
    let healthy = false;
    for (let i = 0; i < 60; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      try {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`);
        if (res.ok) { healthy = true; break; }
      } catch { /* 尚未监听，继续等 */ }
      if (child.exitCode !== null) break;
    }
    assert.equal(healthy, true, `server never listened under pm2-style entry; stderr=${stderr}`);
  } finally {
    child.kill("SIGTERM");
    rmSync(dir, { recursive: true, force: true });
  }
});