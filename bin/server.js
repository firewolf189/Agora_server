#!/usr/bin/env node
// Aone nodejsctl 唯一认可的启动入口（PORTAL 只找 bin/server.js，不读 npm start）。
// src/index.js 的 isMain 判定看 argv[1]，经由本文件启动时不会自启，须显式调 startServer。
// setenv.sh 会向容器注入 NODEJS_PORT=6001，PORT 未显式配置时回落到它。
process.env.PORT = process.env.PORT || process.env.NODEJS_PORT || "6001";
// health.sh（preload.sh）用 pod 外部 IP 探测 :6001/check.node，nodejsctl 体系要求
// node 监听 0.0.0.0；src 默认 127.0.0.1 是本地自托管的安全默认，仅在此入口覆盖。
process.env.LISTEN_HOST = process.env.LISTEN_HOST || "0.0.0.0";
const { startServer } = await import("../src/index.js");
const app = await startServer();
const shutdown = async () => {
  await app.close();
  process.exit(0);
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
