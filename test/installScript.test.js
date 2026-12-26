import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { config } from "../src/config.js";
import { createApp } from "../src/index.js";
import { renderInstallScript } from "../src/installScript.js";
import { adminToken } from "./authHelper.js";

let authToken = null;
const auth = () => ({ Authorization: `Bearer ${authToken}` });

const MAC_SHA = "a".repeat(64);
const LINUX_SHA = "b".repeat(64);
const VERSION = "9.9.9-test";
const TARGETS = {
  "darwin-arm64": { file: "agora-computer-darwin-arm64", sha256: MAC_SHA, size: 144901744 },
  "linux-x64": { file: "agora-computer-linux-x64", sha256: LINUX_SHA, size: 156576320 },
};
const ARM64 = { file: "agora-computer-linux-arm64", sha256: "c".repeat(64), size: 154738696 };
const THREE_TARGETS = { ...TARGETS, "linux-arm64": ARM64 };

// 沙箱内系统临时目录可能不可写，fixture 放工作区目录并在结束后清理。
function makeFixture(t, { withRelease = true, targets = TARGETS } = {}) {
  const dir = fs.mkdtempSync(path.join(process.cwd(), ".tmp-install-script-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (withRelease) {
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ version: VERSION }));
    fs.mkdirSync(path.join(dir, VERSION));
    fs.writeFileSync(path.join(dir, VERSION, "manifest.json"), JSON.stringify({ targets }));
  }
  return dir;
}

const PUBLIC_URL = "http://127.0.0.1:8787";

async function setup(t, { releaseDir } = {}) {
  const app = createApp({ dbPath: ":memory:", publicUrl: PUBLIC_URL, releaseDir });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  authToken = adminToken(app);
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}

function bashSyntaxOk(t, script) {
  const dir = fs.mkdtempSync(path.join(process.cwd(), ".tmp-install-bash-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "install.sh");
  fs.writeFileSync(file, script);
  const result = spawnSync("bash", ["-n", file], { encoding: "utf8" });
  assert.equal(result.status, 0, `bash -n 失败: ${result.stderr}`);
}

test("创建机器返回 one-liner，install.sh 动态生成且快照版本与校验值", async (t) => {
  const releaseDir = makeFixture(t, { targets: THREE_TARGETS });
  const { base } = await setup(t, { releaseDir });
  const created = await fetch(`${base}/api/computers`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...auth() },
    body: JSON.stringify({ name: "smoke-machine" }),
  });
  assert.equal(created.status, 201);
  const payload = await created.json();
  const id = payload.computer.id;
  assert.equal(payload.attach.installScriptUrl, `${PUBLIC_URL}/api/computers/${id}/install.sh`);
  assert.equal(payload.attach.installCommand, `curl -fsSL ${PUBLIC_URL}/api/computers/${id}/install.sh | bash`);
  assert.equal(payload.computer.installCommand, payload.attach.installCommand);

  const list = await (await fetch(`${base}/api/computers`, { headers: auth() })).json();
  const listed = list.computers.find((c) => c.id === id);
  assert.equal(listed.installCommand, payload.attach.installCommand);

  const response = await fetch(`${base}/api/computers/${id}/install.sh`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^text\/x-shellscript/);
  assert.equal(response.headers.get("content-disposition"), `attachment; filename="install-agora-${id}.sh"`);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const script = await response.text();
  assert.match(script, /^#!\/bin\/bash\n/);
  assert.ok(script.includes(`MACHINE_NAME='smoke-machine'`));
  assert.ok(script.includes(`MACHINE_ID='${id}'`));
  assert.ok(script.includes(`VERSION='${VERSION}'`));
  assert.ok(script.includes(`SERVER_SLUG='${config.serverSlug}'`));
  assert.ok(script.includes(MAC_SHA));
  assert.ok(script.includes(LINUX_SHA));
  assert.ok(script.includes("SIZE=144901744"));
  assert.ok(script.includes("SIZE=156576320"));
  assert.match(script, /Linux-aarch64\|Linux-arm64\)/);
  assert.ok(script.includes(`FILE='${ARM64.file}'\n    SHA='${ARM64.sha256}'\n    SIZE=${ARM64.size}`));
  assert.ok(script.includes(`"$SERVER_URL/releases/computer/$VERSION/$FILE"`));
  assert.ok(script.includes('DEST="${AGORA_BIN_DIR:-$HOME/.agora/bin}"'));
  assert.ok(script.includes('export AGORA_HOME="${AGORA_HOME:-$HOME/.agora}"'));
  assert.ok(script.includes('"$BIN" stop'));
  assert.ok(script.includes('"$BIN" login --server-url "$SERVER_URL"'));
  assert.ok(script.includes('"$BIN" attach "/$SERVER_SLUG" --server-url "$SERVER_URL" --name "$MACHINE_NAME"'));
  assert.ok(script.includes('"$BIN" start'));
  bashSyntaxOk(t, script);

  const head = await fetch(`${base}/api/computers/${id}/install.sh`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("安装脚本按本机架构只选择一个包，旧清单与 ARM64 缺包均有明确行为", () => {
  const run = (os, arch, targets, libc = "glibc") => {
    const script = renderInstallScript({
      publicUrl: PUBLIC_URL, serverSlug: "demo", machineName: "test-box", machineId: "id-1", version: VERSION, targets,
    });
    // 在下载处中止，不联网，不进入安装、登录或绑定步骤。
    const prelude = [
      'uname() { case "$1" in -s) echo "$TEST_OS";; -m) echo "$TEST_ARCH";; esac; }',
      'ldd() { echo "$TEST_LIBC"; }',
      'curl() { printf "download:%s\\n" "${@: -1}"; return 17; }',
    ].join("\n");
    return spawnSync("bash", [], {
      input: `${prelude}\n${script}`,
      encoding: "utf8",
      env: { ...process.env, TEST_OS: os, TEST_ARCH: arch, TEST_LIBC: libc },
    });
  };
  for (const [os, arch, target, targets] of [
    ["Linux", "aarch64", ARM64, THREE_TARGETS],
    ["Linux", "arm64", ARM64, THREE_TARGETS],
    ["Linux", "x86_64", TARGETS["linux-x64"], TARGETS],
    ["Darwin", "arm64", TARGETS["darwin-arm64"], TARGETS],
  ]) {
    const result = run(os, arch, targets);
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(result.stdout.split("\n").filter((line) => line.startsWith("download:")), [
      `download:${PUBLIC_URL}/releases/computer/${VERSION}/${target.file}`,
    ]);
    assert.match(result.stderr, /下载失败/);
  }
  for (const [targets, libc, error] of [
    [TARGETS, "glibc", /没有 Linux ARM64 安装包/],
    [{ ...THREE_TARGETS, "linux-arm64": { ...ARM64, file: "../wrong" } }, "glibc", /没有 Linux ARM64 安装包/],
    [THREE_TARGETS, "musl", /Linux ARM64 安装包仅支持 glibc/],
  ]) {
    const result = run("Linux", "aarch64", targets, libc);
    assert.equal(result.status, 1, result.stderr);
    assert.doesNotMatch(result.stdout, /download:/);
    assert.match(result.stderr, error);
  }
});

test("改名后重新生成的脚本使用新名字；未知机器与缺失发布返回 404", async (t) => {
  const releaseDir = makeFixture(t);
  const { base } = await setup(t, { releaseDir });
  const created = await (await fetch(`${base}/api/computers`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...auth() },
    body: JSON.stringify({ name: "old-name" }),
  })).json();
  const id = created.computer.id;
  const renamed = await fetch(`${base}/api/computers/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...auth() },
    body: JSON.stringify({ name: "新名字" }),
  });
  assert.equal(renamed.status, 200);
  const script = await (await fetch(`${base}/api/computers/${id}/install.sh`)).text();
  assert.ok(script.includes("MACHINE_NAME='新名字'"));
  assert.ok(!script.includes("MACHINE_NAME='old-name'"));
  bashSyntaxOk(t, script);

  const missing = await fetch(`${base}/api/computers/no-such-id/install.sh`);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, "computer_not_found");
});

test("发布目录缺失或 manifest 不完整时 install.sh 返回 release_not_found", async (t) => {
  const emptyDir = makeFixture(t, { withRelease: false });
  const { base } = await setup(t, { releaseDir: emptyDir });
  const created = await (await fetch(`${base}/api/computers`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...auth() },
    body: JSON.stringify({ name: "no-release" }),
  })).json();
  const response = await fetch(`${base}/api/computers/${created.computer.id}/install.sh`);
  assert.equal(response.status, 404);
  assert.equal((await response.json()).code, "release_not_found");
});

test("renderInstallScript 对含单引号的名字做安全转义且脚本语法合法", async (t) => {
  const script = renderInstallScript({
    publicUrl: "http://127.0.0.1:8787",
    serverSlug: "demo",
    machineName: "it's-a-box",
    machineId: "id-1",
    version: VERSION,
    targets: TARGETS,
  });
  assert.ok(script.includes(`MACHINE_NAME='it'\\''s-a-box'`));
  bashSyntaxOk(t, script);
});

test("install.sh 含失败升级回执清理步骤，perl 只闭合终态失败、不动在途与已 ack 回执", async (t) => {
  const script = renderInstallScript({
    publicUrl: "http://127.0.0.1:8787",
    serverSlug: "demo",
    machineName: "receipt-box",
    machineId: "id-1",
    version: VERSION,
    targets: TARGETS,
  });
  assert.ok(script.includes("3/9 清理失败的升级回执"));
  assert.ok(script.includes('OP_FILE="$AGORA_HOME/computer/k/operation.json"'));
  // 换 bin ≠ 换进程：脚本必须注入升级源 env（start 前）并走 K 升级回写 stable slot。
  assert.ok(script.includes('export RAFT_COMPUTER_UPGRADE_BASE_URL="${RAFT_COMPUTER_UPGRADE_BASE_URL:-$SERVER_URL/releases/computer}"'));
  assert.ok(script.includes("8/9 升级常驻服务到"));
  assert.ok(script.includes('"$BIN" upgrade --target-version "$VERSION"'));
  bashSyntaxOk(t, script);

  // 从渲染产物里取出真实 perl 行，对三种回执形态做功能验证。
  const perlLine = script.split("\n").find((line) => line.trim().startsWith("perl -0777"));
  assert.ok(perlLine, "脚本应包含 perl 清理行");
  const dir = fs.mkdtempSync(path.join(process.cwd(), ".tmp-install-receipt-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cases = [
    { name: "failed", outcome: "failed", ack: null, expectClosed: true },
    { name: "rolled-back", outcome: "rolled-back", ack: null, expectClosed: true },
    { name: "in-flight", outcome: null, ack: null, expectClosed: false },
    { name: "already-acked", outcome: "failed", ack: 1700000000000, expectClosed: false },
  ];
  for (const c of cases) {
    const file = path.join(dir, `${c.name}.json`);
    const original = {
      formatVersion: 1, id: `op-${c.name}`, startedAtMs: 1, updatedAtMs: 1,
      fromVersion: "1.1.1", targetVersion: "1.1.3", previousStableVersion: "1.1.1",
      phase: c.outcome === null ? "staged" : "failed", outcome: c.outcome,
      reason: "recovery settled at idle with stable 1.1.1", acknowledgedAtMs: c.ack,
    };
    fs.writeFileSync(file, JSON.stringify(original));
    const result = spawnSync("bash", ["-c", `${perlLine.replace('"$OP_FILE"', `"${file}"`)}`], { encoding: "utf8" });
    assert.equal(result.status, 0, `perl 清理行执行失败(${c.name}): ${result.stderr}`);
    const after = JSON.parse(fs.readFileSync(file, "utf8"));
    if (c.expectClosed) {
      assert.equal(typeof after.acknowledgedAtMs, "number", `${c.name} 应补 ack`);
      assert.ok(after.acknowledgedAtMs > 1700000000000, `${c.name} ack 应为当前毫秒时间`);
      assert.equal(after.updatedAtMs, after.acknowledgedAtMs, `${c.name} updatedAtMs 应同步`);
      assert.equal(after.outcome, c.outcome, `${c.name} outcome 不应被改动`);
      assert.equal(after.id, original.id, `${c.name} 其余字段不应被改动`);
    } else {
      assert.deepEqual(after, original, `${c.name} 回执不应被改动`);
    }
  }
});

test("6/9 升级身份快照同步：终态回执按当前绑定重写 parked，在途/缺失/不完整绝不动", async (t) => {
  const script = renderInstallScript({
    publicUrl: "http://127.0.0.1:8787",
    serverSlug: "demo",
    machineName: "parked-box",
    machineId: "id-1",
    version: VERSION,
    targets: TARGETS,
  });
  assert.ok(script.includes("6/9 同步升级身份快照"));
  assert.ok(script.includes('PARKED_FILE="$AGORA_HOME/computer/k/host-parked-set.json"'));
  bashSyntaxOk(t, script);

  // 取出 perl -e '...' 程序体（闭合引号独占一行），直接对 fixture AGORA_HOME 真跑。
  const lines = script.split("\n");
  const pStart = lines.findIndex((line) => line.trim() === "perl -e '");
  assert.ok(pStart >= 0, "脚本应包含 parked 同步 perl 程序");
  const pEnd = lines.findIndex((line, idx) => idx > pStart && line.startsWith("'"));
  assert.ok(pEnd > pStart);
  const program = lines.slice(pStart + 1, pEnd).join("\n");

  const dir = fs.mkdtempSync(path.join(process.cwd(), ".tmp-install-parked-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, "agora-home");
  const kDir = path.join(home, "computer", "k");
  const serversDir = path.join(home, "computer", "servers");
  const parkedFile = path.join(kDir, "host-parked-set.json");
  const opFile = path.join(kDir, "operation.json");
  const SRV = "11111111-1111-1111-1111-111111111111";
  const SRV2 = "22222222-2222-2222-2222-222222222222";
  const OLD_ID = "88f41493-0000-0000-0000-000000000000";
  const NEW_ID = "66271632-9b0a-4877-8e17-aa110f2da6ad";
  const NEW_ID2 = "77777777-aaaa-bbbb-cccc-000000000000";
  const parkedOf = (pairs) => ({
    formatVersion: 1,
    managedServerIds: pairs.map(([id]) => id).sort(),
    managedMachineIdentities: Object.fromEntries(pairs),
  });

  // servers: { uuid: serverMachineId | null(缺 identity) | { legacy: mid }(仅 attachment.json) }
  function seed({ op = { outcome: "promoted", acknowledgedAtMs: 1700000000000 }, parked = parkedOf([[SRV, OLD_ID]]), servers = { [SRV]: NEW_ID } } = {}) {
    fs.rmSync(home, { recursive: true, force: true });
    fs.mkdirSync(kDir, { recursive: true });
    if (op !== null) fs.writeFileSync(opFile, JSON.stringify({ formatVersion: 1, ...op }));
    if (parked !== null) fs.writeFileSync(parkedFile, `${JSON.stringify(parked)}\n`);
    for (const [id, mid] of Object.entries(servers)) {
      const d = path.join(serversDir, id);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "managed.flag"), "");
      if (mid !== null) {
        const attachment = { kind: "computer-attachment", serverId: id, serverMachineId: typeof mid === "object" ? mid.legacy : mid };
        const file = typeof mid === "object" ? "attachment.json" : "runner.state.json";
        fs.writeFileSync(path.join(d, file), JSON.stringify(attachment));
      }
    }
  }
  const runPerl = () => spawnSync("perl", ["-e", program], { encoding: "utf8", env: { ...process.env, AGORA_HOME: home } });
  const readParked = () => fs.readFileSync(parkedFile, "utf8");

  // ① 终态回执 + 身份过期 → 重写为当前绑定（与 serializeParkedSnapshot 同形态：排序 + 尾换行）
  seed({});
  let r = runPerl();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readParked(), `${JSON.stringify(parkedOf([[SRV, NEW_ID]]))}\n`);
  assert.ok(!fs.existsSync(`${parkedFile}.tmp`), "不应残留 tmp 文件");

  // ② 多 server：managedServerIds 排序、identity 一一对应
  seed({ parked: parkedOf([[SRV2, OLD_ID], [SRV, OLD_ID]]), servers: { [SRV2]: NEW_ID2, [SRV]: NEW_ID } });
  r = runPerl();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readParked(), `${JSON.stringify(parkedOf([[SRV, NEW_ID], [SRV2, NEW_ID2]]))}\n`);

  // ③ 在途操作（outcome=null）：parked 绝不动
  seed({ op: { outcome: null, acknowledgedAtMs: null } });
  let before = readParked();
  r = runPerl();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readParked(), before, "在途操作不应刷新 parked");

  // ④ 回执缺失：parked 绝不动
  seed({ op: null });
  before = readParked();
  r = runPerl();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readParked(), before, "回执缺失不应刷新 parked");

  // ⑤ parked 不存在（从未升级过）：不创建
  seed({ parked: null });
  r = runPerl();
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(parkedFile), "无 parked 时不应凭空创建");

  // ⑥ 受管 server 缺 identity：不完整快照绝不落盘，整体跳过
  seed({ servers: { [SRV]: NEW_ID, [SRV2]: null } });
  before = readParked();
  r = runPerl();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readParked(), before, "identity 不完整不应刷新 parked");

  // ⑦ 已一致：内容不变（幂等）
  seed({ parked: parkedOf([[SRV, NEW_ID]]) });
  before = readParked();
  r = runPerl();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readParked(), before);

  // ⑧ 无 managed.flag 的目录不算受管，不进快照
  seed({});
  const unmanaged = path.join(serversDir, SRV2);
  fs.mkdirSync(unmanaged, { recursive: true });
  fs.writeFileSync(path.join(unmanaged, "runner.state.json"), JSON.stringify({ serverId: SRV2, serverMachineId: NEW_ID2 }));
  r = runPerl();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readParked(), `${JSON.stringify(parkedOf([[SRV, NEW_ID]]))}\n`, "非受管 server 不应进快照");

  // ⑨ legacy attachment.json 兜底：无 runner.state.json 时从旧文件取 identity
  seed({ servers: { [SRV]: { legacy: NEW_ID } } });
  r = runPerl();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readParked(), `${JSON.stringify(parkedOf([[SRV, NEW_ID]]))}\n`);
});

test("8/9 升级等待循环：版本对齐报成功；K 失败时直写 stable slot 兜底", async (t) => {
  const script = renderInstallScript({
    publicUrl: "http://127.0.0.1:8787",
    serverSlug: "demo",
    machineName: "wait-box",
    machineId: "id-1",
    version: VERSION,
    targets: TARGETS,
  });
  // 截取兜底函数（首个顶格 } 结束）与 8/9 步的 if 块（首个顶格 fi 结束），stub 真跑。
  const lines = script.split("\n");
  const fnStart = lines.findIndex((line) => line.startsWith("direct_write_stable() {"));
  assert.ok(fnStart >= 0);
  const fnEnd = lines.findIndex((line, idx) => idx > fnStart && line === "}");
  assert.ok(fnEnd > fnStart);
  const start = lines.findIndex((line) => line.startsWith('if "$BIN" upgrade'));
  assert.ok(start > fnEnd);
  const end = lines.findIndex((line, idx) => idx > start && line === "fi");
  assert.ok(end > start);
  const block = [...lines.slice(fnStart, fnEnd + 1), ...lines.slice(start, end + 1)].join("\n");

  const dir = fs.mkdtempSync(path.join(process.cwd(), ".tmp-install-wait-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stub = path.join(dir, "agora-computer");
  const agoraHome = path.join(dir, "agora-home");
  const kDir = path.join(agoraHome, "computer", "k");
  const opFile = path.join(kDir, "operation.json");
  const tmpDir = path.join(dir, "tmp");
  fs.mkdirSync(kDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(path.join(tmpDir, "agora-computer"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
  const run = (stubBody) => {
    fs.writeFileSync(stub, stubBody, { mode: 0o755 });
    fs.rmSync(path.join(dir, "started"), { force: true });
    // 兜底函数含 pkill -x agora-computer/artifact.bin：开发机上真跑会误杀本地
    // 正在运行的 daemon。用 shell 函数遮蔽 pkill，测试内绝不触碰真实进程。
    return spawnSync("bash", ["-c", `set -euo pipefail\npkill() { :; }\nBIN='${stub}'\nVERSION='${VERSION}'\nOP_FILE='${opFile}'\nAGORA_HOME='${agoraHome}'\nTMP='${tmpDir}'\n${block}`], { encoding: "utf8", timeout: 60_000 });
  };
  const stableArtifact = path.join(kDir, "slots", "stable", "artifact.bin");
  const stableVersion = path.join(kDir, "slots", "stable", "VERSION");

  // 升级派发成功且 resident 版本已对齐：首轮即 break，输出成功，不触发兜底。
  fs.rmSync(opFile, { force: true });
  const ok = run(`#!/bin/bash\n[ "$1" = "upgrade" ] && exit 0\n[ "$1" = "-V" ] && echo '${VERSION}'\nexit 0\n`);
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(ok.stdout.includes(`常驻服务已升级到 ${VERSION}`));
  assert.ok(!fs.existsSync(stableArtifact), "K 成功时不应直写 stable slot");

  // 派发失败：触发兜底，直写 stable slot 后版本对齐，脚本整体仍成功。
  // stub 模拟真实 resident：start 之前 -V 报旧版本，start 之后才报新版本。
  const statefulStub = (upgradeExit) => `#!/bin/bash\n[ "$1" = "upgrade" ] && exit ${upgradeExit}\n[ "$1" = "start" ] && touch '${dir}/started'\nif [ "$1" = "-V" ]; then if [ -f '${dir}/started' ]; then echo '${VERSION}'; else echo '1.1.1'; fi; fi\nexit 0\n`;
  const failed = run(statefulStub(1));
  assert.equal(failed.status, 0, failed.stderr);
  assert.ok(failed.stdout.includes("直写 stable slot 兜底"));
  assert.ok(failed.stdout.includes(`常驻服务已通过直写 stable slot 升级到 ${VERSION}`));
  assert.equal(fs.readFileSync(stableVersion, "utf8"), VERSION);
  assert.equal(fs.readFileSync(stableArtifact, "utf8"), "#!/bin/bash\nexit 0\n");
  assert.ok(fs.statSync(stableArtifact).mode & 0o111, "artifact.bin 应可执行");
  assert.ok(!fs.existsSync(path.join(kDir, "slots", "stable.direct")), "staging 目录应被 rename 掉");
  assert.ok(!fs.existsSync(path.join(kDir, "upgrade.lock")), "残留升级锁应被清理");

  // K 已终态失败（新回执未 ack）：立即退出轮询并兜底，同时闭合失败回执。
  fs.writeFileSync(opFile, JSON.stringify({ id: "op-new", outcome: "rolled-back", acknowledgedAtMs: null, updatedAtMs: 1 }));
  const t0 = Date.now();
  const dead = run(statefulStub(0));
  assert.equal(dead.status, 0, dead.stderr);
  assert.ok(Date.now() - t0 < 15_000, "失败回执应在首轮即退出轮询");
  assert.ok(dead.stdout.includes(`常驻服务已通过直写 stable slot 升级到 ${VERSION}`));
  const closed = JSON.parse(fs.readFileSync(opFile, "utf8"));
  assert.equal(typeof closed.acknowledgedAtMs, "number", "兜底应闭合失败回执");

  // 已清理的旧失败回执（ack 已置位）不误命中：仍正常等待版本对齐。
  fs.writeFileSync(opFile, JSON.stringify({ id: "op-old", outcome: "failed", acknowledgedAtMs: 1700000000000 }));
  const noFalsePositive = run(`#!/bin/bash\n[ "$1" = "upgrade" ] && exit 0\n[ "$1" = "-V" ] && echo '${VERSION}'\nexit 0\n`);
  assert.equal(noFalsePositive.status, 0, noFalsePositive.stderr);
  assert.ok(noFalsePositive.stdout.includes(`常驻服务已升级到 ${VERSION}`));
});

test("提示行变量与中文相邻时在 set -u 下可实际执行（多字节变量名回归）", async (t) => {
  const script = renderInstallScript({
    publicUrl: "http://127.0.0.1:8787",
    serverSlug: "demo",
    machineName: "冒烟机",
    machineId: "id-1",
    version: VERSION,
    targets: TARGETS,
  });
  // bash -n 查不出 $VAR 紧邻全角字符被吞入变量名的问题，这里在 set -u 下真跑提示行。
  const promptLines = script.split("\n").filter((line) => /^(step|echo) "/.test(line));
  assert.ok(promptLines.length > 0);
  const harness = [
    "set -euo pipefail",
    'step() { printf "%s\\n" "$*"; }',
    "MACHINE_NAME='冒烟机'",
    "MACHINE_ID='id-1'",
    "VERSION='9.9.9-test'",
    "SERVER_URL='http://127.0.0.1:8787'",
    "DEST='/tmp/agora-bin'",
    "BIN='/tmp/agora-bin/agora-computer'",
    "OP_FILE='/tmp/agora-home/computer/k/operation.json'",
    "TARGET=darwin-arm64",
    ...promptLines,
  ].join("\n");
  const result = spawnSync("bash", ["-c", harness], { encoding: "utf8" });
  assert.equal(result.status, 0, `提示行执行失败: ${result.stderr}`);
});