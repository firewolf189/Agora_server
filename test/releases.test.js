import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/index.js";

const VERSION = "1.0.18-agora.1";

async function setup(t) {
  const releaseDir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-releases-"));
  fs.writeFileSync(path.join(releaseDir, "manifest.json"), JSON.stringify({ version: VERSION }));
  const versionDir = path.join(releaseDir, VERSION);
  fs.mkdirSync(versionDir, { recursive: true });
  const payload = Buffer.from("agora-binary-payload-0123456789");
  fs.writeFileSync(path.join(versionDir, "agora-computer-darwin-arm64"), payload);
  fs.writeFileSync(path.join(versionDir, "manifest.json"), JSON.stringify({
    targets: {
      "darwin-arm64": {
        file: "agora-computer-darwin-arm64",
        sha256: "0".repeat(64),
        size: payload.length,
      },
    },
  }));
  const app = createApp({ dbPath: ":memory:", publicUrl: "http://127.0.0.1:8787", releaseDir });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    await app.close();
    fs.rmSync(releaseDir, { recursive: true, force: true });
  });
  return { base: `http://127.0.0.1:${app.server.address().port}`, payload };
}

test("release store serves root and version manifests", async (t) => {
  const { base } = await setup(t);
  const root = await fetch(`${base}/releases/computer/manifest.json`);
  assert.equal(root.status, 200);
  assert.match(root.headers.get("content-type"), /application\/json/);
  assert.deepEqual(await root.json(), { version: VERSION });

  const versioned = await fetch(`${base}/releases/computer/${VERSION}/manifest.json`);
  assert.equal(versioned.status, 200);
  const body = await versioned.json();
  assert.equal(body.targets["darwin-arm64"].file, "agora-computer-darwin-arm64");
  assert.equal(body.targets["darwin-arm64"].size, 31);
});

test("release store streams asset bytes with attested length", async (t) => {
  const { base, payload } = await setup(t);
  const res = await fetch(`${base}/releases/computer/${VERSION}/agora-computer-darwin-arm64`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/octet-stream");
  assert.equal(Number(res.headers.get("content-length")), payload.length);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), payload);

  const head = await fetch(`${base}/releases/computer/${VERSION}/agora-computer-darwin-arm64`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(Number(head.headers.get("content-length")), payload.length);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
});

test("release store rejects traversal and missing assets", async (t) => {
  const { base } = await setup(t);
  const traversal = await fetch(`${base}/releases/computer/%2e%2e/%2e%2e/secret`);
  assert.equal(traversal.status, 404);
  const missing = await fetch(`${base}/releases/computer/${VERSION}/nope`);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { code: "release_not_found", path: `/releases/computer/${VERSION}/nope` });
  const directory = await fetch(`${base}/releases/computer/${VERSION}/`);
  assert.equal(directory.status, 404);
  const post = await fetch(`${base}/releases/computer/manifest.json`, { method: "POST", body: "{}" });
  assert.equal(post.status, 404);
});