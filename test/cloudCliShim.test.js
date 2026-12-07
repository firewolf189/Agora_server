// t5: cloud CLI shim installer contract (files/upload payloads).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createShimInstaller, buildShimConfig, SHIM_WRAPPER } from "../src/cloudCliShim.js";

const here = dirname(fileURLToPath(import.meta.url));
const RUNTIME_SOURCE = readFileSync(join(here, "..", "src", "cloudCliShimRuntime.mjs"), "utf8");

test("installShim uploads the three workspace files plus shared bin copies", async () => {
  const calls = [];
  const client = { uploadFile: async (file) => { calls.push(file); } };
  const member = { name: "alice", display_name: "Alice", credential_key: "sk_agent_x" };
  await createShimInstaller()({ client, member, workspacePath: "/ws/agora-alice", serverUrl: "http://server.test", homeDir: "/home/admin" });
  assert.equal(calls.length, 5);
  const paths = calls.map((c) => c.path);
  assert.deepEqual(paths, [
    "/ws/agora-alice/agora",
    "/ws/agora-alice/agora-shim.mjs",
    "/ws/agora-alice/config.json",
    "/home/admin/.agora-cloud/bin/agora",
    "/home/admin/.agora-cloud/bin/agora-shim.mjs",
  ]);
  for (const call of calls) {
    if (call.path.endsWith("agora")) assert.equal(call.content, SHIM_WRAPPER);
    if (call.path.endsWith("agora-shim.mjs")) assert.equal(call.content, RUNTIME_SOURCE);
  }
  const config = JSON.parse(calls[2].content);
  assert.equal(config.serverUrl, "http://server.test");
  assert.equal(config.credentialKey, "sk_agent_x");
  assert.equal(config.agentName, "alice");
  assert.equal(config.displayName, "Alice");
});

test("wrapper execs the sibling shim with node and forwards args", () => {
  assert.match(SHIM_WRAPPER, /^#!\/bin\/sh/);
  assert.match(SHIM_WRAPPER, /exec node "\$\(dirname "\$0"\)\/agora-shim\.mjs" "\$@"/);
});

test("buildShimConfig falls back displayName to agentName", () => {
  const config = JSON.parse(buildShimConfig({ serverUrl: "http://x", credentialKey: "sk", agentName: "bob" }));
  assert.equal(config.displayName, "bob");
});

test("installShim propagates upload failures so start fails loudly", async () => {
  const client = { uploadFile: async () => { throw new Error("sandbox unreachable"); } };
  await assert.rejects(
    createShimInstaller()({ client, member: { name: "a", credential_key: "sk" }, workspacePath: "/ws/a", serverUrl: "http://x" }),
    /sandbox unreachable/,
  );
});