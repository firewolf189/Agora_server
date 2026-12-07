// 产品文档运维（/api/admin/docs*，仅 admin）：文档源文件 + manifest 落盘在
// DATA_DIR/docs，发布态全量重建到 docsPublicDir（nginx /docs/ 静态托管）。
// 首次访问时从仓库 DOC 白名单种子化（published=true）；此后以 manifest 为准，
// 仓库 DOC 只是初始来源。渲染模板与 scripts/build-docs.mjs 共用 docsRender.js。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { json, parseJson } from "./http.js";
import { buildDocsSite, DOC_KINDS } from "./docsRender.js";

// 发布白名单种子（顺序即侧边栏顺序）；内部方案（Devix/FAM/凭证等）不发布。
export const DOC_SEED = [
  { name: "群聊与Thread回复落点及Agent可见性说明", kind: "使用指南", desc: "什么时候在话题里回、什么时候在群里回；其他 Agent 能看到什么。" },
  { name: "群聊消息路由与对话归属设计", kind: "机制设计", desc: "mention 扇出、JEV 裁决、Conversation Owner 与确定性兜底。" },
  { name: "消息路由暂停与回执结算设计", kind: "机制设计", desc: "等人闸门、挂起队列与回执结算：人类主导权落到每条消息。" },
  { name: "Agent生成文档群聊附件分享第一期设计", kind: "功能设计", desc: "Agent 产物以附件形式分享到群聊的端到端链路。" },
  { name: "定时任务ReminderWeb管理设计", kind: "功能设计", desc: "定时任务的 Web 管理面：创建、暂停、触发与回执。" },
  { name: "多用户登录升级方案", kind: "部署与账号", desc: "多用户账号体系、登录会话与权限边界。" },
  { name: "隐私政策", kind: "合规与条款", desc: "个人信息收集范围、使用目的、存储与用户权利。" },
  { name: "服务条款", kind: "合规与条款", desc: "账号规范、使用约定、责任边界与争议解决。" },
];

const ITEM_RE = /^\/api\/admin\/docs\/([A-Za-z0-9_-]+)$/;

// 文档插图：仅位图（SVG 可携带脚本，文档站是公开静态页，不收）。
const IMAGE_EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

function badRequest(res, code, message) {
  json(res, 400, { code, message });
}

// 名称即输出文件名（<name>.html）：禁路径/保留字符，防目录穿越与覆盖。
function validateName(raw) {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name || name.length > 80) return { code: "invalid_name", message: "文档名称须为 1-80 个字符" };
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(name) || name === "." || name === "..") {
    return { code: "invalid_name", message: "文档名称不能包含路径或保留字符" };
  }
  return { name };
}

export function createDocsAdminApi({ sourceDir, publicDir, rootDir, seedDocDir, receiveUpload, discardUpload }) {
  const manifestPath = path.join(sourceDir, "manifest.json");
  let docs = null;

  function saveManifest() {
    fs.writeFileSync(manifestPath, `${JSON.stringify(docs, null, 2)}\n`);
  }

  function contentPath(id) {
    return path.join(sourceDir, `${id}.md`);
  }

  function readContent(id) {
    try {
      return fs.readFileSync(contentPath(id), "utf8");
    } catch {
      return "";
    }
  }

  // 懒初始化：不碰文档 API 的进程（含大多数测试）零副作用。
  function ensureLoaded() {
    if (docs) return;
    fs.mkdirSync(sourceDir, { recursive: true });
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (Array.isArray(parsed)) {
        docs = parsed;
        return;
      }
    } catch { /* 首次运行：走种子 */ }
    docs = [];
    for (const seed of DOC_SEED) {
      const src = path.join(seedDocDir, `${seed.name}.md`);
      if (!fs.existsSync(src)) continue;
      const id = crypto.randomBytes(8).toString("hex");
      fs.cpSync(src, contentPath(id));
      docs.push({ id, ...seed, published: true, updatedAt: Date.now() });
    }
    saveManifest();
  }

  function logoSource() {
    const landing = path.join(rootDir, "landing", "assets", "logo.png");
    if (fs.existsSync(landing)) return landing;
    const favicon = path.join(rootDir, "web", "public", "favicon.png");
    return fs.existsSync(favicon) ? favicon : null;
  }

  async function rebuild() {
    const published = docs.filter((d) => d.published)
      .map((d) => ({ name: d.name, kind: d.kind, desc: d.desc, content: readContent(d.id) }));
    return buildDocsSite({
      rootDir, docs: published, outDir: publicDir,
      logoSource: logoSource(), assetsSource: path.join(sourceDir, "assets"),
    });
  }

  function findDoc(id) {
    return docs.find((d) => d.id === id) || null;
  }

  function nameTaken(name, excludeId) {
    return docs.some((d) => d.name === name && d.id !== excludeId);
  }

  function kinds() {
    const extra = [];
    for (const d of docs) {
      if (!DOC_KINDS.includes(d.kind) && !extra.includes(d.kind)) extra.push(d.kind);
    }
    return [...DOC_KINDS, ...extra];
  }

  return async function handleDocsAdminApi(req, res, url, rawBody) {
    if (!url.pathname.startsWith("/api/admin/docs")) return false;
    if (req.ctx?.role !== "admin") {
      json(res, 403, { code: "admin_required" });
      return true;
    }
    ensureLoaded();

    if (url.pathname === "/api/admin/docs" && req.method === "GET") {
      json(res, 200, { docs, kinds: kinds() });
      return true;
    }

    if (url.pathname === "/api/admin/docs" && req.method === "POST") {
      const body = parseJson(rawBody);
      const validated = validateName(body.name);
      if (validated.code) {
        badRequest(res, validated.code, validated.message);
        return true;
      }
      if (nameTaken(validated.name)) {
        badRequest(res, "name_conflict", "已存在同名文档");
        return true;
      }
      const kind = typeof body.kind === "string" ? body.kind.trim() : "";
      if (!kind || kind.length > 40) {
        badRequest(res, "invalid_kind", "分类须为 1-40 个字符");
        return true;
      }
      const doc = {
        id: crypto.randomBytes(8).toString("hex"),
        name: validated.name,
        kind,
        desc: typeof body.desc === "string" ? body.desc.trim().slice(0, 200) : "",
        published: body.published === true,
        updatedAt: Date.now(),
      };
      fs.writeFileSync(contentPath(doc.id), typeof body.content === "string" ? body.content : "");
      docs.push(doc);
      saveManifest();
      if (doc.published) await rebuild();
      json(res, 201, { doc });
      return true;
    }

    // rebuild 须先于 item 路由匹配。
    if (url.pathname === "/api/admin/docs/rebuild" && req.method === "POST") {
      const { count } = await rebuild();
      json(res, 200, { ok: true, count });
      return true;
    }

    // 插图上传（multipart，字段名 file）：落 sourceDir/assets，随重建发布；
    // 已建过文档站时同步拷一份，保证上传后无需重建即可引用。
    if (url.pathname === "/api/admin/docs/assets" && req.method === "POST") {
      const received = await receiveUpload(req);
      try {
        const file = received.file;
        if (file.sizeBytes > MAX_IMAGE_BYTES) {
          json(res, 413, { code: "image_too_large", message: "图片不能超过 10MB" });
          return true;
        }
        const ext = IMAGE_EXTENSIONS[file.mimeType];
        if (!ext) {
          json(res, 400, { code: "unsupported_image_type", message: "仅支持 PNG/JPEG/GIF/WebP 图片" });
          return true;
        }
        const filename = `img-${crypto.randomBytes(6).toString("hex")}.${ext}`;
        const assetsDir = path.join(sourceDir, "assets");
        fs.mkdirSync(assetsDir, { recursive: true });
        fs.cpSync(file.tempPath, path.join(assetsDir, filename));
        if (fs.existsSync(publicDir)) {
          const publicAssets = path.join(publicDir, "assets");
          fs.mkdirSync(publicAssets, { recursive: true });
          fs.cpSync(file.tempPath, path.join(publicAssets, filename));
        }
        json(res, 201, { url: `assets/${filename}`, filename, sizeBytes: file.sizeBytes });
      } finally {
        await discardUpload(received.file);
      }
      return true;
    }

    const itemMatch = url.pathname.match(ITEM_RE);
    if (itemMatch) {
      const doc = findDoc(itemMatch[1]);
      if (!doc) {
        json(res, 404, { code: "doc_not_found" });
        return true;
      }
      if (req.method === "GET") {
        json(res, 200, { doc: { ...doc, content: readContent(doc.id) } });
        return true;
      }
      if (req.method === "PATCH") {
        const body = parseJson(rawBody);
        const wasPublished = doc.published;
        if (body.name !== undefined) {
          const validated = validateName(body.name);
          if (validated.code) {
            badRequest(res, validated.code, validated.message);
            return true;
          }
          if (nameTaken(validated.name, doc.id)) {
            badRequest(res, "name_conflict", "已存在同名文档");
            return true;
          }
          doc.name = validated.name;
        }
        if (body.kind !== undefined) {
          const kind = typeof body.kind === "string" ? body.kind.trim() : "";
          if (!kind || kind.length > 40) {
            badRequest(res, "invalid_kind", "分类须为 1-40 个字符");
            return true;
          }
          doc.kind = kind;
        }
        if (body.desc !== undefined) {
          doc.desc = typeof body.desc === "string" ? body.desc.trim().slice(0, 200) : "";
        }
        if (body.content !== undefined) {
          if (typeof body.content !== "string") {
            badRequest(res, "invalid_content", "content 须为字符串");
            return true;
          }
          fs.writeFileSync(contentPath(doc.id), body.content);
        }
        if (body.published !== undefined) doc.published = body.published === true;
        doc.updatedAt = Date.now();
        saveManifest();
        // 已发布文档的任何变更（含下架）都即时反映到文档站。
        if (wasPublished || doc.published) await rebuild();
        json(res, 200, { doc });
        return true;
      }
      if (req.method === "DELETE") {
        docs = docs.filter((d) => d.id !== doc.id);
        saveManifest();
        fs.rmSync(contentPath(doc.id), { force: true });
        if (doc.published) await rebuild();
        json(res, 200, { ok: true });
        return true;
      }
    }

    json(res, 404, { code: "not_found", path: url.pathname });
    return true;
  };
}