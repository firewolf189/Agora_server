// 产品文档运维（/api/admin/docs*）：种子化、权限、CRUD、发布/下架与文档站重建。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/index.js";
import { adminToken } from "./authHelper.js";

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-docs-"));
  const docsSourceDir = path.join(dir, "source");
  const docsPublicDir = path.join(dir, "public");
  const app = createApp({ dbPath: ":memory:", docsSourceDir, docsPublicDir });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    app,
    docsSourceDir,
    docsPublicDir,
    admin: adminToken(app),
    base: `http://127.0.0.1:${app.server.address().port}`,
  };
}

async function request(base, path, { method = "GET", body, token = null } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...body !== undefined ? { "Content-Type": "application/json" } : {},
      ...token ? { Authorization: `Bearer ${token}` } : {},
    },
    ...body !== undefined ? { body: JSON.stringify(body) } : {},
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

test("first access seeds the whitelist as published docs with source files", async (t) => {
  const { base, admin, docsSourceDir } = await setup(t);
  const list = await request(base, "/api/admin/docs", { token: admin });
  assert.equal(list.status, 200);
  assert.equal(list.body.docs.length, 8);
  assert.ok(list.body.docs.every((d) => d.published === true));
  assert.ok(list.body.kinds.includes("使用指南"));
  assert.ok(fs.existsSync(path.join(docsSourceDir, "manifest.json")));
  for (const doc of list.body.docs) {
    assert.ok(fs.existsSync(path.join(docsSourceDir, `${doc.id}.md`)));
  }
  const single = await request(base, `/api/admin/docs/${list.body.docs[0].id}`, { token: admin });
  assert.equal(single.status, 200);
  assert.ok(single.body.doc.content.length > 0);
});

test("docs admin endpoints require an admin session", async (t) => {
  const { base, admin } = await setup(t);
  const anonymous = await request(base, "/api/admin/docs");
  assert.equal(anonymous.status, 401);

  const registered = await request(base, "/api/auth/register", {
    method: "POST",
    body: { email: "member@example.com", password: "password123", displayName: "Member", acceptedTerms: true },
  });
  assert.equal(registered.status, 201);
  const member = registered.body.token;
  for (const [method, path] of [
    ["GET", "/api/admin/docs"],
    ["POST", "/api/admin/docs"],
    ["POST", "/api/admin/docs/rebuild"],
    ["PATCH", "/api/admin/docs/whatever"],
    ["DELETE", "/api/admin/docs/whatever"],
  ]) {
    const result = await request(base, path, { method, token: member, body: method === "GET" ? undefined : {} });
    assert.equal(result.status, 403, `${method} ${path}`);
    assert.equal(result.body.code, "admin_required");
  }
  // admin 正常通行（对照组）。
  const ok = await request(base, "/api/admin/docs", { token: admin });
  assert.equal(ok.status, 200);
});

test("create stays a draft until published; publish/unpublish drive the static site", async (t) => {
  const { base, admin, docsPublicDir } = await setup(t);
  const created = await request(base, "/api/admin/docs", {
    method: "POST",
    token: admin,
    body: { name: "运维手册", kind: "使用指南", desc: "测试文档", content: "# 运维手册\n\n第一段。" },
  });
  assert.equal(created.status, 201);
  const doc = created.body.doc;
  assert.equal(doc.published, false);
  // 草稿不触发重建：文档站尚未产出。
  assert.equal(fs.existsSync(path.join(docsPublicDir, "运维手册.html")), false);

  const published = await request(base, `/api/admin/docs/${doc.id}`, {
    method: "PATCH", token: admin, body: { published: true },
  });
  assert.equal(published.status, 200);
  assert.equal(published.body.doc.published, true);
  const page = fs.readFileSync(path.join(docsPublicDir, "运维手册.html"), "utf8");
  assert.ok(page.includes("第一段。"));
  assert.ok(fs.existsSync(path.join(docsPublicDir, "index.html")));
  // 种子 6 篇 + 新发布 1 篇。
  const htmlCount = fs.readdirSync(docsPublicDir).filter((f) => f.endsWith(".html") && f !== "index.html").length;
  assert.equal(htmlCount, 9);

  const unpublished = await request(base, `/api/admin/docs/${doc.id}`, {
    method: "PATCH", token: admin, body: { published: false },
  });
  assert.equal(unpublished.status, 200);
  assert.equal(fs.existsSync(path.join(docsPublicDir, "运维手册.html")), false);
});

test("editing a published doc refreshes its page; delete removes source and page", async (t) => {
  const { base, admin, docsSourceDir, docsPublicDir } = await setup(t);
  const list = await request(base, "/api/admin/docs", { token: admin });
  const doc = list.body.docs[0];
  const patched = await request(base, `/api/admin/docs/${doc.id}`, {
    method: "PATCH", token: admin, body: { content: "# 全新正文\n\n改过的内容。" },
  });
  assert.equal(patched.status, 200);
  const page = fs.readFileSync(path.join(docsPublicDir, `${doc.name}.html`), "utf8");
  assert.ok(page.includes("改过的内容。"));

  const deleted = await request(base, `/api/admin/docs/${doc.id}`, { method: "DELETE", token: admin });
  assert.equal(deleted.status, 200);
  assert.equal(fs.existsSync(path.join(docsSourceDir, `${doc.id}.md`)), false);
  assert.equal(fs.existsSync(path.join(docsPublicDir, `${doc.name}.html`)), false);
  const after = await request(base, `/api/admin/docs/${doc.id}`, { token: admin });
  assert.equal(after.status, 404);
  assert.equal(after.body.code, "doc_not_found");
});

// 1x1 透明 PNG（最小合法位图）。
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

async function uploadImage(base, token, { bytes = PNG_BYTES, type = "image/png", filename = "截图.png" } = {}) {
  const form = new FormData();
  form.append("file", new Blob([bytes], { type }), filename);
  const response = await fetch(`${base}/api/admin/docs/assets`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

test("image upload publishes assets and markdown img renders on the docs site", async (t) => {
  const { base, admin, docsSourceDir, docsPublicDir } = await setup(t);

  const registered = await request(base, "/api/auth/register", {
    method: "POST",
    body: { email: "member2@example.com", password: "password123", displayName: "Member2", acceptedTerms: true },
  });
  const forbidden = await uploadImage(base, registered.body.token);
  assert.equal(forbidden.status, 403);

  const badType = await uploadImage(base, admin, { bytes: Buffer.from("hello"), type: "text/plain", filename: "a.txt" });
  assert.equal(badType.status, 400);
  assert.equal(badType.body.code, "unsupported_image_type");

  const uploaded = await uploadImage(base, admin);
  assert.equal(uploaded.status, 201);
  assert.match(uploaded.body.url, /^assets\/img-[0-9a-f]+\.png$/);
  const filename = uploaded.body.filename;
  assert.ok(fs.existsSync(path.join(docsSourceDir, "assets", filename)));

  const created = await request(base, "/api/admin/docs", {
    method: "POST", token: admin,
    body: { name: "带图文档", kind: "使用指南", content: `# 带图文档\n\n![截图](${uploaded.body.url})`, published: true },
  });
  assert.equal(created.status, 201);
  // 发布重建后图片随 assets 目录进入文档站，页面渲染出 img 引用。
  assert.ok(fs.existsSync(path.join(docsPublicDir, "assets", filename)));
  const page = fs.readFileSync(path.join(docsPublicDir, "带图文档.html"), "utf8");
  assert.ok(page.includes(`<img src="${uploaded.body.url}"`));

  // 再次全量重建不丢图。
  const rebuilt = await request(base, "/api/admin/docs/rebuild", { method: "POST", token: admin });
  assert.equal(rebuilt.status, 200);
  assert.ok(fs.existsSync(path.join(docsPublicDir, "assets", filename)));
});

test("name validation rejects path characters and duplicates; rebuild reports count", async (t) => {
  const { base, admin } = await setup(t);
  const list = await request(base, "/api/admin/docs", { token: admin });
  const existing = list.body.docs[0].name;

  const traversal = await request(base, "/api/admin/docs", {
    method: "POST", token: admin, body: { name: "../evil", kind: "使用指南", content: "x" },
  });
  assert.equal(traversal.status, 400);
  assert.equal(traversal.body.code, "invalid_name");

  const duplicate = await request(base, "/api/admin/docs", {
    method: "POST", token: admin, body: { name: existing, kind: "使用指南", content: "x" },
  });
  assert.equal(duplicate.status, 400);
  assert.equal(duplicate.body.code, "name_conflict");

  const emptyKind = await request(base, "/api/admin/docs", {
    method: "POST", token: admin, body: { name: "合法名称", kind: " ", content: "x" },
  });
  assert.equal(emptyKind.status, 400);
  assert.equal(emptyKind.body.code, "invalid_kind");

  const rebuilt = await request(base, "/api/admin/docs/rebuild", { method: "POST", token: admin });
  assert.equal(rebuilt.status, 200);
  assert.equal(rebuilt.body.ok, true);
  assert.equal(rebuilt.body.count, 8);
});