// 文档站构建：把 DOC/ 白名单内的 Markdown 预渲染为与首页同风格的静态 HTML。
// 渲染模板与 admin 文档运维共用 src/docsRender.js；白名单种子见 src/docsAdmin.js。
// 用法: node scripts/build-docs.mjs   产出: docs-dist/（nginx 托管到 /docs/）
// 白名单之外的设计文档（Devix/FAM/云端凭证等内部方案）不发布。
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildDocsSite } from "../src/docsRender.js";
import { DOC_SEED } from "../src/docsAdmin.js";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DOC_DIR = path.join(ROOT, "DOC");
const OUT = path.join(ROOT, "docs-dist");

const docs = DOC_SEED.map((seed) => {
  const src = path.join(DOC_DIR, `${seed.name}.md`);
  if (!existsSync(src)) throw new Error(`白名单文档缺失: ${seed.name}.md`);
  return { ...seed, content: readFileSync(src, "utf8") };
});

const { count } = await buildDocsSite({
  rootDir: ROOT,
  docs,
  outDir: OUT,
  logoSource: path.join(ROOT, "landing", "assets", "logo.png"),
  assetsSource: path.join(ROOT, "DOC", "assets"),
});
console.log(`[docs] index.html + ${count} 篇文档已产出到 docs-dist/`);