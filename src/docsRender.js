// 文档站共享渲染：Markdown → 与首页同风格的静态 HTML。
// 构建脚本（scripts/build-docs.mjs）与 admin 文档运维（docsAdmin.js）共用，
// 保证两条产出链路的页面模板逐字节一致。
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

// 已知分类（侧边栏/索引页的展示顺序）；之外的自定义分类按出现顺序追加。
export const DOC_KINDS = ["使用指南", "机制设计", "功能设计", "部署与账号", "合规与条款"];

// micromark 是 ESM-only：优先用服务端自身依赖，回落 web/node_modules
// （react-markdown 的底层，本地开发时服务端可能未装）。
let renderPromise = null;
function loadRenderer(rootDir) {
  if (!renderPromise) {
    renderPromise = (async () => {
      let base = path.join(rootDir, "package.json");
      try {
        createRequire(base).resolve("micromark");
      } catch {
        base = path.join(rootDir, "web", "package.json");
      }
      const req = createRequire(base);
      const { micromark } = await import(pathToFileURL(req.resolve("micromark")).href);
      const { gfm, gfmHtml } = await import(pathToFileURL(req.resolve("micromark-extension-gfm")).href);
      return (md) => micromark(md, { extensions: [gfm()], htmlExtensions: [gfmHtml()] });
    })();
  }
  return renderPromise;
}

function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const CSS = `
  :root {
    --paper:#faf8f3; --paper-deep:#f2eee4; --ink:#21201c; --ink-soft:#5c594f; --ink-faint:#8a867a;
    --clay:#c15f3c; --clay-deep:#a34d2e; --clay-wash:#f6e8e0; --olive:#6b7052; --olive-wash:#e9eadf; --line:#e4dfd2;
    --serif:"Source Han Serif SC","Noto Serif CJK SC","Songti SC","SimSun",Georgia,serif;
    --sans:-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Helvetica Neue",Arial,sans-serif;
    --mono:"SF Mono",ui-monospace,"JetBrains Mono",Menlo,Consolas,monospace;
  }
  *{margin:0;padding:0;box-sizing:border-box}
  body{font-family:var(--sans);background:var(--paper);color:var(--ink);line-height:1.8;-webkit-font-smoothing:antialiased}
  ::selection{background:var(--clay-wash);color:var(--clay-deep)}
  a{color:var(--clay-deep);text-decoration:none}
  a:hover{text-decoration:underline}
  header{position:sticky;top:0;z-index:50;background:color-mix(in srgb,var(--paper) 88%,transparent);backdrop-filter:blur(12px);border-bottom:1px solid var(--line)}
  .nav{max-width:1240px;margin:0 auto;padding:0 28px;height:62px;display:flex;align-items:center;justify-content:space-between}
  .brand{display:flex;align-items:center;gap:10px;color:var(--ink)}
  .brand img{width:28px;height:28px;border-radius:7px}
  .brand b{font-family:var(--serif);font-size:19px}
  .brand span{font-size:13px;color:var(--ink-faint);margin-left:2px}
  .nav-links{display:flex;gap:22px;font-size:14px;color:var(--ink-soft)}
  .nav-links a{color:var(--ink-soft)}
  .layout{max-width:1240px;margin:0 auto;padding:36px 28px 80px;display:grid;grid-template-columns:250px minmax(0,1fr);gap:44px}
  aside{position:sticky;top:94px;align-self:start;max-height:calc(100vh - 120px);overflow:auto}
  aside .kind{font-size:11.5px;letter-spacing:2px;color:var(--ink-faint);font-weight:600;margin:20px 0 8px}
  aside .kind:first-child{margin-top:0}
  aside a{display:block;font-size:13.5px;color:var(--ink-soft);padding:6px 12px;border-radius:8px;border-left:2px solid transparent;line-height:1.5}
  aside a:hover{background:var(--paper-deep);text-decoration:none;color:var(--ink)}
  aside a.on{background:var(--clay-wash);color:var(--clay-deep);border-left-color:var(--clay);font-weight:600}
  article{min-width:0}
  .crumb{font-size:13px;color:var(--ink-faint);margin-bottom:18px}
  .doc-head{border-bottom:1px solid var(--line);padding-bottom:22px;margin-bottom:30px}
  .doc-head .kind{display:inline-block;font-size:12px;letter-spacing:2px;color:var(--olive);font-weight:600;margin-bottom:10px}
  .doc-head h1{font-family:var(--serif);font-size:30px;line-height:1.4;letter-spacing:.5px}
  .doc-head p{color:var(--ink-soft);font-size:14.5px;margin-top:8px}
  .md h1,.md h2,.md h3,.md h4{font-family:var(--serif);letter-spacing:.3px;line-height:1.5;margin:34px 0 14px}
  .md h1{font-size:26px}.md h2{font-size:22px;border-bottom:1px solid var(--line);padding-bottom:8px}.md h3{font-size:18px}.md h4{font-size:16px}
  .md h1:first-child,.md h2:first-child{margin-top:0}
  .md p{margin:12px 0;font-size:15px;color:#33312b}
  .md ul,.md ol{margin:12px 0 12px 26px;font-size:15px;color:#33312b}
  .md li{margin:5px 0}
  .md code{font-family:var(--mono);font-size:12.8px;background:var(--paper-deep);padding:2px 6px;border-radius:5px;color:var(--clay-deep)}
  .md pre{background:#2a2925;color:#ece8dd;border-radius:12px;padding:18px 20px;overflow:auto;margin:16px 0;line-height:1.65}
  .md pre code{background:none;color:inherit;padding:0;font-size:12.8px}
  .md blockquote{border-left:3px solid var(--clay);background:var(--clay-wash);padding:10px 18px;border-radius:0 10px 10px 0;margin:16px 0;color:var(--ink-soft);font-size:14.5px}
  .md table{border-collapse:collapse;width:100%;margin:18px 0;font-size:13.5px;display:block;overflow:auto}
  .md th,.md td{border:1px solid var(--line);padding:8px 13px;text-align:left}
  .md th{background:var(--paper-deep);font-weight:600;white-space:nowrap}
  .md tr:nth-child(even) td{background:color-mix(in srgb,var(--paper-deep) 40%,transparent)}
  .md hr{border:none;border-top:1px solid var(--line);margin:30px 0}
  .md img{max-width:100%;border-radius:10px}
  .md a{color:var(--clay-deep)}
  .pager{display:flex;justify-content:space-between;gap:16px;margin-top:52px;border-top:1px solid var(--line);padding-top:22px;font-size:14px}
  .pager a{color:var(--ink-soft)}
  .pager a:hover{color:var(--clay-deep)}
  /* 索引页 */
  .index-hero{padding:26px 0 8px}
  .index-hero h1{font-family:var(--serif);font-size:34px;margin-bottom:10px}
  .index-hero p{color:var(--ink-soft);font-size:15.5px;max-width:620px}
  .idx-kind{font-size:12.5px;letter-spacing:2.5px;color:var(--ink-faint);font-weight:600;margin:38px 0 14px}
  .idx-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:16px}
  .idx-card{display:block;background:var(--paper);border:1px solid var(--line);border-radius:14px;padding:22px;transition:all .18s ease}
  .idx-card:hover{border-color:var(--clay);transform:translateY(-2px);box-shadow:0 10px 26px rgba(33,32,28,.07);text-decoration:none}
  .idx-card h3{font-size:16px;color:var(--ink);margin-bottom:7px;line-height:1.5}
  .idx-card p{font-size:13px;color:var(--ink-soft);line-height:1.7}
  footer{border-top:1px solid var(--line);background:var(--paper-deep);padding:26px 0;font-size:13px;color:var(--ink-faint)}
  footer .nav{height:auto}
  @media (max-width:900px){
    .layout{grid-template-columns:1fr;gap:24px}
    aside{position:static;max-height:none;border-bottom:1px solid var(--line);padding-bottom:18px}
    .idx-grid{grid-template-columns:1fr}
  }
`;

function kindsOf(docs) {
  const extra = [];
  for (const doc of docs) {
    if (!DOC_KINDS.includes(doc.kind) && !extra.includes(doc.kind)) extra.push(doc.kind);
  }
  return [...DOC_KINDS, ...extra];
}

function docHref(doc) {
  return encodeURI(`${doc.name}.html`);
}

function pageShell({ title, body, docs, current = null, crumb = "" }) {
  const sidebar = kindsOf(docs).map((kind) => {
    const items = docs.filter((d) => d.kind === kind);
    if (!items.length) return "";
    return `<div class="kind">${esc(kind)}</div>` + items.map((d) => {
      const on = current === d.name ? " class=\"on\"" : "";
      return `<a${on} href="${docHref(d)}">${esc(d.name)}</a>`;
    }).join("");
  }).join("");
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${esc(title)} · Agora 文档</title>
<link rel="icon" type="image/svg+xml" sizes="any" href="/app/favicon.svg?v=tab-ink">
<style>${CSS}</style>
</head>
<body>
<header><div class="nav">
  <a class="brand" href="/"><img src="assets/logo.png?v=triquetra-ink" alt=""><b>Agora</b><span>文档</span></a>
  <div class="nav-links"><a href="/">首页</a><a href="./">文档目录</a><a href="/app/">控制台</a></div>
</div></header>
<div class="layout">
  <aside>${sidebar}</aside>
  <article>${crumb}${body}</article>
</div>
<footer><div class="nav"><span>Agora · 自托管多 Agent 协作平台</span><span>© 2026 Agora · <a href="/docs/隐私政策.html">隐私政策</a> · <a href="/docs/服务条款.html">服务条款</a> · <a href="/">返回首页</a></span></div></footer>
</body>
</html>`;
}

// 全量重建文档站到 outDir（清空后重写）。docs: [{name, kind, desc, content}]，
// 顺序即侧边栏/翻页顺序。assetsSource 为插图目录（整目录拷入 assets/）；
// logoSource 不存在时跳过（页面图标降级 404，不影响正文）。
export async function buildDocsSite({ rootDir, docs, outDir, logoSource, assetsSource }) {
  const render = await loadRenderer(rootDir);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(outDir, "assets"), { recursive: true });
  if (assetsSource && fs.existsSync(assetsSource)) {
    fs.cpSync(assetsSource, path.join(outDir, "assets"), { recursive: true });
  }
  if (logoSource && fs.existsSync(logoSource)) {
    fs.cpSync(logoSource, path.join(outDir, "assets", "logo.png"));
  }
  for (const doc of docs) {
    const html = render(doc.content || "");
    const idx = docs.indexOf(doc);
    const prev = docs[idx - 1];
    const next = docs[idx + 1];
    const pager = `<div class="pager">
    <span>${prev ? `<a href="${docHref(prev)}">← ${esc(prev.name)}</a>` : ""}</span>
    <span>${next ? `<a href="${docHref(next)}">${esc(next.name)} →</a>` : ""}</span>
  </div>`;
    const body = `<div class="crumb"><a href="./">文档目录</a> / ${esc(doc.kind)}</div>
    <div class="doc-head"><span class="kind">${esc(doc.kind)}</span><h1>${esc(doc.name)}</h1><p>${esc(doc.desc || "")}</p></div>
    <div class="md">${html}</div>${pager}`;
    fs.writeFileSync(path.join(outDir, `${doc.name}.html`), pageShell({ title: doc.name, body, docs, current: doc.name }));
  }
  const indexBody = `<div class="index-hero"><h1>产品文档</h1></div>`
    + kindsOf(docs).map((kind) => {
      const items = docs.filter((d) => d.kind === kind);
      if (!items.length) return "";
      return `<div class="idx-kind">${esc(kind)}</div><div class="idx-grid">` + items.map((d) =>
        `<a class="idx-card" href="${docHref(d)}"><h3>${esc(d.name)}</h3><p>${esc(d.desc || "")}</p></a>`
      ).join("") + `</div>`;
    }).join("");
  fs.writeFileSync(path.join(outDir, "index.html"), pageShell({ title: "文档目录", body: indexBody, docs }));
  return { count: docs.length };
}