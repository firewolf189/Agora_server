import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/index.js";

// releases 静态服务 Range/206 断点续传：客户端 K 升级下载超时后凭
// incoming/*.part 发 bytes=N- 续传；恒 200 会迫使客户端删 part 从零重下。
const PAYLOAD = crypto.randomBytes(2_000_000);
const FILE_REL = "1.1.5/agora-computer-darwin-arm64";

async function setup(t) {
  const releaseDir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-releases-range-"));
  fs.mkdirSync(path.join(releaseDir, "1.1.5"), { recursive: true });
  fs.writeFileSync(path.join(releaseDir, FILE_REL), PAYLOAD);
  fs.writeFileSync(path.join(releaseDir, "manifest.json"), JSON.stringify({ version: "1.1.5" }));
  const app = createApp({ dbPath: ":memory:", publicUrl: "http://127.0.0.1:8787", releaseDir });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    await app.close();
    fs.rmSync(releaseDir, { recursive: true, force: true });
  });
  return `http://127.0.0.1:${app.server.address().port}/releases/computer/${FILE_REL}`;
}

const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

test("无 Range：200 全量 + Accept-Ranges 声明", async (t) => {
  const url = await setup(t);
  const res = await fetch(url);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("accept-ranges"), "bytes");
  assert.equal(res.headers.get("content-length"), String(PAYLOAD.length));
  assert.equal(sha(Buffer.from(await res.arrayBuffer())), sha(PAYLOAD));
});

test("bytes=N- 续传：206 + Content-Range，头尾拼接与全量一致", async (t) => {
  const url = await setup(t);
  const split = 1_234_567;
  const head = await fetch(url, { headers: { Range: `bytes=0-${split - 1}` } });
  assert.equal(head.status, 206);
  assert.equal(head.headers.get("content-range"), `bytes 0-${split - 1}/${PAYLOAD.length}`);
  const headBytes = Buffer.from(await head.arrayBuffer());
  assert.equal(headBytes.length, split);
  const tail = await fetch(url, { headers: { Range: `bytes=${split}-` } });
  assert.equal(tail.status, 206);
  assert.equal(tail.headers.get("content-range"), `bytes ${split}-${PAYLOAD.length - 1}/${PAYLOAD.length}`);
  assert.equal(tail.headers.get("content-length"), String(PAYLOAD.length - split));
  const tailBytes = Buffer.from(await tail.arrayBuffer());
  assert.equal(sha(Buffer.concat([headBytes, tailBytes])), sha(PAYLOAD));
});

test("suffix Range bytes=-K：返回末尾 K 字节", async (t) => {
  const url = await setup(t);
  const res = await fetch(url, { headers: { Range: "bytes=-5000" } });
  assert.equal(res.status, 206);
  const body = Buffer.from(await res.arrayBuffer());
  assert.deepEqual(body, PAYLOAD.subarray(PAYLOAD.length - 5000));
});

test("end 越界自动钳制到文件末尾", async (t) => {
  const url = await setup(t);
  const res = await fetch(url, { headers: { Range: `bytes=1999990-${PAYLOAD.length + 999}` } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("content-range"), `bytes 1999990-${PAYLOAD.length - 1}/${PAYLOAD.length}`);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), PAYLOAD.subarray(1999990));
});

test("start 越界：416 + Content-Range */size", async (t) => {
  const url = await setup(t);
  const res = await fetch(url, { headers: { Range: `bytes=${PAYLOAD.length}-` } });
  assert.equal(res.status, 416);
  assert.equal(res.headers.get("content-range"), `bytes */${PAYLOAD.length}`);
});

test("多段与非法 Range：按 RFC 忽略，回退 200 全量", async (t) => {
  const url = await setup(t);
  for (const range of ["bytes=0-99,200-299", "bytes=-", "items=0-10", "bytes=abc-def"]) {
    const res = await fetch(url, { headers: { Range: range } });
    assert.equal(res.status, 200, `Range: ${range}`);
    assert.equal(sha(Buffer.from(await res.arrayBuffer())), sha(PAYLOAD));
  }
});

test("HEAD + Range：206 头部与 GET 一致，无响应体", async (t) => {
  const url = await setup(t);
  const res = await fetch(url, { method: "HEAD", headers: { Range: "bytes=100-" } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("content-range"), `bytes 100-${PAYLOAD.length - 1}/${PAYLOAD.length}`);
  assert.equal((await res.arrayBuffer()).byteLength, 0);
});

test("manifest.json 同样支持 Range（协议一致性）", async (t) => {
  const url = await setup(t);
  const manifestUrl = url.replace(FILE_REL, "manifest.json");
  const res = await fetch(manifestUrl, { headers: { Range: "bytes=0-3" } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(Buffer.from(await res.arrayBuffer()).toString(), '{"ve');
});