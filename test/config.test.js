import assert from "node:assert/strict";
import { test } from "node:test";

// config.js 在模块加载时读取 process.env；用查询串缓存击穿按用例重新导入，
// 验证「监听端口 PORT / 下发端口 PUBLIC_PORT」解耦契约（反代部署 A1 方案）。
async function loadConfig(env) {
  const saved = new Map();
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await import(`../src/config.js?case=${Math.random().toString(36).slice(2)}`);
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("PUBLIC_PORT unset: baseUrl keeps the legacy host:PORT formula", async () => {
  const { config, baseUrl } = await loadConfig({
    HOST: "11.161.48.120", PORT: "8787", PUBLIC_PORT: undefined,
  });
  assert.equal(config.publicPort, 8787);
  assert.equal(baseUrl(), "http://11.161.48.120:8787");
});

test("PUBLIC_PORT=80 omits the default port while the server still listens on PORT", async () => {
  const { config, baseUrl } = await loadConfig({
    HOST: "ai-town.cn", PORT: "8787", PUBLIC_PORT: "80",
  });
  assert.equal(config.port, 8787);
  assert.equal(config.publicPort, 80);
  assert.equal(baseUrl(), "http://ai-town.cn");
});

test("PUBLIC_PORT unset follows a custom PORT", async () => {
  const { config, baseUrl } = await loadConfig({
    HOST: "127.0.0.1", PORT: "9000", PUBLIC_PORT: undefined,
  });
  assert.equal(config.publicPort, 9000);
  assert.equal(baseUrl(), "http://127.0.0.1:9000");
});

test("PUBLIC_SCHEME=https omits 443 and emits https for install commands", async () => {
  const { baseUrl } = await loadConfig({
    HOST: "ai-town.cn", PORT: "8787", PUBLIC_PORT: "443", PUBLIC_SCHEME: "https", PUBLIC_BASE_URL: undefined,
  });
  assert.equal(baseUrl(), "https://ai-town.cn");
});

test("PUBLIC_SCHEME=https keeps a non-default port", async () => {
  const { baseUrl } = await loadConfig({
    HOST: "ai-town.cn", PORT: "8787", PUBLIC_PORT: "8443", PUBLIC_SCHEME: "https", PUBLIC_BASE_URL: undefined,
  });
  assert.equal(baseUrl(), "https://ai-town.cn:8443");
});

test("PUBLIC_BASE_URL overrides host/port/scheme and drops trailing slash", async () => {
  const { baseUrl } = await loadConfig({
    HOST: "ignored", PORT: "8787", PUBLIC_PORT: "8787", PUBLIC_SCHEME: "http",
    PUBLIC_BASE_URL: "https://ai-town.cn/",
  });
  assert.equal(baseUrl(), "https://ai-town.cn");
});

test("unknown PUBLIC_SCHEME falls back to http", async () => {
  const { baseUrl } = await loadConfig({
    HOST: "ai-town.cn", PORT: "8787", PUBLIC_PORT: "80", PUBLIC_SCHEME: "ftp", PUBLIC_BASE_URL: undefined,
  });
  assert.equal(baseUrl(), "http://ai-town.cn");
});

test("invalid PUBLIC_PORT is rejected at load time", async () => {
  await assert.rejects(
    () => loadConfig({ PUBLIC_PORT: "not-a-number" }),
    /PUBLIC_PORT must be a number/,
  );
});