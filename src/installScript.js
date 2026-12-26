// 一键安装绑定脚本模板：GET /api/computers/:id/install.sh 时动态渲染。
// 版本与各平台 sha256/size 在生成那一刻从发布 manifest 快照进脚本，
// 脚本内不做任何 JSON 解析；机器名同样在生成时嵌入，改名不影响已下载脚本。
function shq(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function renderInstallScript({ publicUrl, serverSlug, machineName, machineId, version, targets }) {
  const mac = targets["darwin-arm64"];
  const linux = targets["linux-x64"];
  const arm64 = targets["linux-arm64"];
  const arm64Ready = arm64 && typeof arm64.file === "string" && /^[\w.-]+$/.test(arm64.file)
    && typeof arm64.sha256 === "string" && /^[0-9a-f]{64}$/.test(arm64.sha256)
    && Number.isInteger(arm64.size) && arm64.size > 0;
  return `#!/bin/bash
# Agora 一键安装绑定脚本（服务端动态生成，请勿手工编辑）
# 机器: ${machineName} (${machineId})
# 用法: curl -fsSL ${publicUrl}/api/computers/${machineId}/install.sh | bash
set -euo pipefail

SERVER_URL=${shq(publicUrl)}
SERVER_SLUG=${shq(serverSlug)}
MACHINE_NAME=${shq(machineName)}
MACHINE_ID=${shq(machineId)}
VERSION=${shq(version)}
DEST="\${AGORA_BIN_DIR:-$HOME/.agora/bin}"
export AGORA_HOME="\${AGORA_HOME:-$HOME/.agora}"
BIN="$DEST/agora-computer"

step() { printf '\\n==> %s\\n' "$*"; }
fail() { printf '错误: %s\\n' "$*" >&2; exit 1; }
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

command -v curl >/dev/null 2>&1 || fail "未找到 curl，请先安装 curl 后重试。"

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64)
    TARGET=darwin-arm64
    FILE=${shq(mac.file)}
    SHA=${shq(mac.sha256)}
    SIZE=${Number(mac.size)}
    ;;
  Linux-x86_64)
    TARGET=linux-x64
    FILE=${shq(linux.file)}
    SHA=${shq(linux.sha256)}
    SIZE=${Number(linux.size)}
    ;;
  Linux-aarch64|Linux-arm64)
    TARGET=linux-arm64
    ${arm64Ready ? `FILE=${shq(arm64.file)}
    SHA=${shq(arm64.sha256)}
    SIZE=${Number(arm64.size)}` : 'fail "发布版本 $VERSION 没有 Linux ARM64 安装包，请联系管理员同步支持该平台的版本。"'}
    ;;
  *)
    fail "不支持的平台 $(uname -s)-$(uname -m)，目前仅支持 macOS Apple Silicon、Linux x86_64 与 Linux ARM64。"
    ;;
esac

if [ "$(uname -s)" = "Linux" ] && command -v ldd >/dev/null 2>&1 \\
  && ldd --version 2>&1 | head -n 1 | grep -qi musl; then
  if [ "$TARGET" = "linux-arm64" ]; then
    fail "检测到 musl libc（如 Alpine），Linux ARM64 安装包仅支持 glibc 发行版（如 Debian/Ubuntu）。"
  fi
  fail "检测到 musl libc（如 Alpine），当前二进制仅支持 glibc >= 2.17 的发行版（如 CentOS 7+/Ubuntu/Debian）。"
fi

step "1/9 下载 agora-computer $VERSION ($TARGET)"
TMP="$(mktemp -d "\${TMPDIR:-/tmp}/agora-install.XXXXXX")" || fail "无法创建临时目录。"
trap 'rm -rf "$TMP"' EXIT
curl -fsSL -o "$TMP/agora-computer" "$SERVER_URL/releases/computer/$VERSION/$FILE" \\
  || fail "下载失败，请确认能访问 $SERVER_URL 后重试。"
[ "$(sha256_of "$TMP/agora-computer")" = "$SHA" ] || fail "sha256 校验不一致，下载内容可能损坏或被篡改。"
[ "$(wc -c < "$TMP/agora-computer" | tr -d '[:space:]')" = "$SIZE" ] || fail "文件大小不一致，下载内容可能不完整。"

step "2/9 安装到 $DEST"
mkdir -p "$DEST"
REPLACE=1
if [ -x "$BIN" ] && [ "$(sha256_of "$BIN")" = "$SHA" ]; then
  REPLACE=0
  echo "已安装相同版本二进制，跳过替换。"
fi
if [ "$REPLACE" = 1 ]; then
  # 替换文件前必须停进程；旧二进制若未签名此处可能 Killed: 9，容忍并抑制噪声。
  if [ -x "$BIN" ]; then ( "$BIN" stop >/dev/null 2>&1 ) 2>/dev/null || true; fi
  # 用 cp 而非 mv：TMP 里保留一份已校验二进制，供 8/9 K 升级失败时直写 stable slot 兜底。
  cp -f "$TMP/agora-computer" "$BIN"
  chmod +x "$BIN"
fi
if [ "$(uname -s)" = "Darwin" ]; then
  # 未签名/带隔离属性的注入二进制在 macOS 上会被直接 Killed: 9；
  # 跳过替换的旧装二进制也可能未签名，故清属性+重签不能放在 REPLACE 分支内。
  xattr -c "$BIN" 2>/dev/null || true
  command -v codesign >/dev/null 2>&1 || fail "未找到 codesign：请先运行 xcode-select --install 安装命令行工具后重试。"
  codesign --force --sign - "$BIN" || fail "ad-hoc 签名失败，macOS 将拒绝运行该二进制（Killed: 9）。"
fi
# 无论是否替换二进制都停一次旧 daemon：attach 会重新签发凭证，
# 运行中的旧进程持旧 key 会掉线。
if [ -x "$BIN" ]; then ( "$BIN" stop >/dev/null 2>&1 ) 2>/dev/null || true; fi

step "3/9 清理失败的升级回执（解除升级死锁）"
# 失败的 K 升级回执（outcome 非 null 但 acknowledgedAtMs=null）会被协调器视为
# 「回执未送达」，永久阻塞后续一切升级（OPERATION_RECEIPT_PENDING）；它是纯本地
# 文件，服务端删除机器也清不掉。重新绑定是可靠逃生通道：这里直接闭合失败回执。
# 只闭合终态失败，在途操作（outcome=null）绝不动。perl 为 macOS/Linux 系统自带。
OP_FILE="$AGORA_HOME/computer/k/operation.json"
if [ -f "$OP_FILE" ]; then
  if command -v perl >/dev/null 2>&1; then
    perl -0777 -i -pe 'if (/"outcome":(?!null)/ && s/"acknowledgedAtMs":null/"acknowledgedAtMs":@{[time*1000]}/) { s/"updatedAtMs":\\d+/"updatedAtMs":@{[time*1000]}/; print STDERR "已闭合失败升级回执，升级通道恢复\\n"; }' "$OP_FILE"
  else
    echo "提示: 未找到 perl，跳过失败升级回执清理；若升级被 OPERATION_RECEIPT_PENDING 阻塞，请手工闭合 $OP_FILE。"
  fi
fi

step "4/9 登录服务器 $SERVER_URL"
"$BIN" login --server-url "$SERVER_URL"

step "5/9 绑定机器 \${MACHINE_NAME}（机器 ID 保持不变）"
"$BIN" attach "/$SERVER_SLUG" --server-url "$SERVER_URL" --name "$MACHINE_NAME"

step "6/9 同步升级身份快照（防重绑后升级卡死）"
# 重绑会改变 serverMachineId，而 k/host-parked-set.json 仍是上次升级收尾时的旧身份；
# 协调器 recover() 重放 journal 时 host.resume() 比对恒 DIVERGED，事务在 begin 前被拒，
# Web 升级永卡「下发升级请求」。这里按当前绑定身份重写 parked 快照，与客户端 1.1.10
# 自愈同语义：仅上一笔操作已终态（outcome 非 null）时刷新，在途操作绝不动。
# 口径与活服务 attestation 一致：servers/<uuid>/ 下有 managed.flag 才算受管，
# identity 取 runner.state.json 的 serverMachineId（legacy attachment.json 兜底）。
PARKED_FILE="$AGORA_HOME/computer/k/host-parked-set.json"
if [ -f "$PARKED_FILE" ]; then
  if command -v perl >/dev/null 2>&1; then
    perl -e '
use strict; use warnings;
my $home = $ENV{AGORA_HOME};
exit 0 unless defined($home) && length($home);
my $k = "$home/computer/k";
my $parked = "$k/host-parked-set.json";
exit 0 unless -f $parked;
my $op = "";
if (open(my $fh, "<", "$k/operation.json")) { local $/; $op = <$fh>; close($fh); }
exit 0 unless $op =~ /"outcome":(?!null)/;
my $sdir = "$home/computer/servers";
my $dh;
opendir($dh, $sdir) or exit 0;
my @names = readdir($dh);
closedir($dh);
my @ids; my %ident;
for my $name (@names) {
  next unless $name =~ /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
  my $dir = "$sdir/$name";
  next unless -d $dir && -f "$dir/managed.flag";
  my $state = "";
  for my $f ("$dir/runner.state.json", "$dir/attachment.json") {
    if (open(my $fh, "<", $f)) { local $/; $state = <$fh>; close($fh); }
    last if $state =~ /"serverMachineId"/;
  }
  my ($mid) = $state =~ /"serverMachineId"\\s*:\\s*"([^"\\\\]+)"/;
  unless (defined($mid) && length($mid)) { print STDERR "提示: $name 缺少 serverMachineId，跳过升级身份快照同步\\n"; exit 0; }
  push(@ids, $name);
  $ident{$name} = $mid;
}
exit 0 unless @ids;
my @sorted = sort(@ids);
my $idsJson = join(",", map { "\\"$_\\"" } @sorted);
my $identJson = join(",", map { "\\"$_\\":\\"$ident{$_}\\"" } @sorted);
my $out = "{\\"formatVersion\\":1,\\"managedServerIds\\":[$idsJson],\\"managedMachineIdentities\\":{$identJson}}\\n";
my $old = "";
if (open(my $fh, "<", $parked)) { local $/; $old = <$fh>; close($fh); }
exit 0 if $old eq $out;
my $wfh;
exit 0 unless open($wfh, ">", "$parked.tmp");
print $wfh $out;
close($wfh);
rename("$parked.tmp", $parked) or exit 0;
print STDERR "已同步升级身份快照到当前绑定\\n";
' || echo "提示: 升级身份快照同步失败；若升级仍卡「下发升级请求」，请手工核对 \${PARKED_FILE}。"
  else
    echo "提示: 未找到 perl，跳过升级身份快照同步；若升级卡「下发升级请求」，请手工核对 \${PARKED_FILE}。"
  fi
fi

# K 升级源默认指向本服务器 releases 目录。resident 下载用的是服务进程自己的
# env，必须在 start 前注入才能被继承（外部已显式设置时不覆盖）。
export RAFT_COMPUTER_UPGRADE_BASE_URL="\${RAFT_COMPUTER_UPGRADE_BASE_URL:-$SERVER_URL/releases/computer}"

step "7/9 启动 daemon"
"$BIN" start

step "8/9 升级常驻服务到 $VERSION"
# 换 bin ≠ 换进程：resident 实际执行 k/slots/stable/artifact.bin，CLI 命令也会
# 转发给 resident，只替换入口 bin 时 Service/Runner 仍是旧版本。优先走 K 升级
# 回写 stable slot；upgrade 只派发不等待，这里轮询 resident 版本直到对齐
# （最长 10 分钟），K 已终态失败时立即退出轮询。
# K 下载器总超时硬编码 10 秒（无 env 可配），大包在慢链路上必然 DOWNLOAD_FAILED；
# 兜底：用第 1 步已下载并校验的二进制直写 stable slot（等价 K promote 的最终落盘
# 形态）。engine.recover() 只处置 experiment slot、从不回滚 stable，直写安全。
direct_write_stable() {
  echo "K 升级未生效，改用已校验二进制直写 stable slot 兜底。"
  ( "$BIN" stop >/dev/null 2>&1 ) 2>/dev/null || true
  # 精确按进程名兜底清理残留（-f 全命令行匹配会误伤无关进程）。
  pkill -x agora-computer 2>/dev/null || true
  pkill -x artifact.bin 2>/dev/null || true
  sleep 2
  K_DIR="$AGORA_HOME/computer/k"
  if [ -f "$OP_FILE" ] && command -v perl >/dev/null 2>&1; then
    perl -0777 -i -pe 'if (/"outcome":(?!null)/ && s/"acknowledgedAtMs":null/"acknowledgedAtMs":@{[time*1000]}/) { s/"updatedAtMs":\\d+/"updatedAtMs":@{[time*1000]}/; }' "$OP_FILE"
  fi
  STAGING="$K_DIR/slots/stable.direct"
  rm -rf "$STAGING"
  mkdir -p "$STAGING"
  cp -f "$TMP/agora-computer" "$STAGING/artifact.bin"
  chmod +x "$STAGING/artifact.bin"
  printf '%s' "$VERSION" > "$STAGING/VERSION"
  if [ "$(uname -s)" = "Darwin" ]; then
    xattr -c "$STAGING/artifact.bin" 2>/dev/null || true
    codesign --force --sign - "$STAGING/artifact.bin" 2>/dev/null || true
  fi
  rm -rf "$K_DIR/slots/stable.old"
  mv -f "$K_DIR/slots/stable" "$K_DIR/slots/stable.old" 2>/dev/null || true
  mv -f "$STAGING" "$K_DIR/slots/stable"
  rm -rf "$K_DIR/slots/stable.old" "$K_DIR/slots/experiment" "$K_DIR/slots/experiment.staging"
  rm -f "$K_DIR/upgrade.lock"
  "$BIN" start
  j=0
  while [ "$j" -lt 24 ]; do
    CURRENT="$("$BIN" -V 2>/dev/null || true)"
    [ "$CURRENT" = "$VERSION" ] && break
    sleep 5
    j=$((j + 1))
  done
  if [ "$CURRENT" = "$VERSION" ]; then
    echo "常驻服务已通过直写 stable slot 升级到 \${VERSION}。"
  else
    echo "警告: 直写兜底后版本仍未对齐（当前 \${CURRENT:-未知}），详见 \${OP_FILE} 与 service.log。"
  fi
}
if "$BIN" upgrade --target-version "$VERSION"; then
  CURRENT=""
  i=0
  while [ "$i" -lt 120 ]; do
    CURRENT="$("$BIN" -V 2>/dev/null || true)"
    [ "$CURRENT" = "$VERSION" ] && break
    # K 已终态失败（新回执 outcome 非空且未 ack）时立即退出，不干等 10 分钟。
    # 步骤 3 清理过的旧回执 ack 已置位，不会误命中；在途操作 outcome=null 也不命中。
    if [ -f "$OP_FILE" ] && grep -q '"acknowledgedAtMs":null' "$OP_FILE" \\
      && grep -Eq '"outcome":"(failed|rolled-back|held)"' "$OP_FILE"; then
      break
    fi
    sleep 5
    i=$((i + 1))
  done
  if [ "$CURRENT" = "$VERSION" ]; then
    echo "常驻服务已升级到 \${VERSION}。"
  else
    direct_write_stable
  fi
else
  direct_write_stable
fi

step "9/9 完成"
"$BIN" --version
echo "机器 $MACHINE_NAME 已绑定并启动 daemon，请回到网页确认 online 状态。"
echo "二进制位置: $BIN"
case ":$PATH:" in
  *":$DEST:"*) ;;
  *) echo "提示: 可执行 export PATH=\\"$DEST:\\$PATH\\" 以便直接使用 agora-computer 命令。" ;;
esac
`;
}