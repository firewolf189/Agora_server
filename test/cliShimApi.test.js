// CLI shim 下载端点测试（FAM-2 沙箱自举）：鉴权绑定 agent 本人、三文件产物
// 与 Devix 推送一致、config.json 注入 publicUrl 与凭证。
import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/index.js";
import { buildShimFiles } from "../src/cloudCliShim.js";
import { getMemberByName, mintAgentToken, upsertMember } from "../src/members.js";

const PUBLIC_URL = "http://11.161.48.120:8787";

async function setup(t) {
  const app = createApp({ dbPath: ":memory:", publicUrl: PUBLIC_URL });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  const coder = getMemberByName(app.db, "coder");
  const fam = upsertMember(app.db, {
    kind: "agent", name: "famshim", displayName: "FAM 小沙",
    credentialKey: mintAgentToken(21), runtime: "fam", model: "cc_test",
  });
  return { app, coder, fam, base: `http://127.0.0.1:${app.server.address().port}` };
}

async function get(base, route, { token, bearerToken, agentId } = {}) {
  const url = new URL(base + route);
  if (token) url.searchParams.set("token", token);
  const response = await fetch(url, {
    headers: {
      ...bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {},
      ...agentId ? { "X-Agent-Id": agentId } : {},
    },
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text };
}

test("manifest requires the agent's own credential and lists the three files", async (t) => {
  const { base, fam } = await setup(t);
  const ok = await get(base, "/internal/cli-shim/famshim", { bearerToken: fam.credential_key });
  assert.equal(ok.status, 200);
  const body = JSON.parse(ok.text);
  assert.equal(body.agent, "famshim");
  assert.equal(body.serverUrl, PUBLIC_URL);
  assert.deepEqual(body.files, ["agora", "agora-shim.mjs", "config.json"]);
});

test("query token downloads all three files identical to the Devix push artifacts", async (t) => {
  const { base, fam } = await setup(t);
  const expected = buildShimFiles({
    serverUrl: PUBLIC_URL,
    credentialKey: fam.credential_key,
    agentName: "famshim",
    displayName: "FAM 小沙",
  });
  for (const file of Object.keys(expected)) {
    const res = await get(base, `/internal/cli-shim/famshim/${file}`, { token: fam.credential_key });
    assert.equal(res.status, 200, file);
    assert.equal(res.text, expected[file], file);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(Number(res.headers.get("content-length")), Buffer.byteLength(expected[file]));
  }
  const config = JSON.parse(expected["config.json"]);
  assert.deepEqual(config, {
    serverUrl: PUBLIC_URL,
    credentialKey: fam.credential_key,
    agentName: "famshim",
    displayName: "FAM 小沙",
  });
  assert.ok(expected.agora.startsWith("#!/bin/sh"));
});

test("no token, wrong token and X-Agent-Id alone are all rejected", async (t) => {
  const { base, fam, coder } = await setup(t);
  for (const file of ["", "/config.json"]) {
    const route = `/internal/cli-shim/famshim${file}`;
    assert.equal((await get(base, route)).status, 401, `anon ${route}`);
    assert.equal((await get(base, route, { token: "wrong" })).status, 401, `wrong ${route}`);
    // 免密头单独不放行（config.json 含凭证）；别的 agent 的凭证也不行：
    // 凭证先定位本人，URL 名字不匹配视为不存在（404）。
    assert.equal((await get(base, route, { agentId: fam.id })).status, 401, `header-only ${route}`);
    assert.equal((await get(base, route, { token: coder.credential_key })).status, 404, `cross ${route}`);
    assert.equal((await get(base, route, { bearerToken: coder.credential_key })).status, 404, `cross-bearer ${route}`);
  }
});

test("unknown agent / unknown file / non-GET are rejected", async (t) => {
  const { base, fam } = await setup(t);
  assert.equal((await get(base, "/internal/cli-shim/nobody/config.json", { token: fam.credential_key })).status, 404);
  assert.equal((await get(base, "/internal/cli-shim/famshim/evil.sh", { token: fam.credential_key })).status, 404);
  const post = await fetch(`${base}/internal/cli-shim/famshim/agora?token=${fam.credential_key}`, { method: "POST" });
  assert.equal(post.status, 405);
  const head = await fetch(`${base}/internal/cli-shim/famshim/agora?token=${fam.credential_key}`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal((await head.text()).length, 0);
});

test("human member name cannot be used to mint a shim", async (t) => {
  const { base } = await setup(t);
  const res = await get(base, "/internal/cli-shim/chencheng", { token: "anything" });
  assert.equal(res.status, 404);
});