#!/usr/bin/env bash
# Agora 服务端一键部署（在目标机上执行，仓库自足：git clone 后可直接部署）
# 用法:
#   git clone git@gitlab.alibaba-inc.com:finai/agora.git && cd agora
#   bash deploy.sh                       # 默认 HOST_IP=11.161.48.120 PORT=8787 WEB_PORT=5174
#   HOST_IP=x.x.x.x bash deploy.sh       # 如机器 IP 与默认不同
#   也兼容更新包: tar xzf xxx.tar.gz 后 bash deploy.sh
# 说明:
#   - env 文件为 agora.env（旧 raft.env 自动原地迁移，配置不丢）
#   - SERVER_SLUG / CLOUD_AGENT_* / NODE_TLS_REJECT_UNAUTHORIZED 取值优先级: 显式环境变量 > 已有 agora.env 中的值 > 默认/不设置
#   - 鉴权三件套 ADMIN_USERNAME/ADMIN_PASSWORD/AUTH_SECRET 同样保留已有值；
#     AUTH_SECRET 缺失时生成并持久化（不持久化则重启后所有登录态失效）
#   - 数据: 已有活库(data/agora.sqlite)与附件目录(data/attachments)部署一律不覆盖；
#     DATA_DIR/DB_PATH/ATTACHMENT_DIR 保留已有 agora.env 中的值（换目录部署也不丢数据指向）；
#     全新安装自动创建空库（启动时按 schema.sql 建表）
#   - web/dist 缺失时自动 npm ci + npm run build 构建前端
#   - 兼容两种布局: server/ 子目录（全包）或根级 src/（仓库/更新包）
#   - 进程守护优先 pm2；无 pm2 时自动降级 nohup（pid 记录在 logs/）
#   - 重复执行: 先停旧实例释放端口，再预检、再启动
set -euo pipefail

BASE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# 兼容旧部署：raft.env 已更名为 agora.env；存量配置原地迁移，不丢 slug/云沙箱 env
if [ -f "$BASE/raft.env" ] && [ ! -f "$BASE/agora.env" ]; then
  mv "$BASE/raft.env" "$BASE/agora.env"
  echo "已将旧 raft.env 迁移为 agora.env"
fi
# 目录布局自适应：全包为 $BASE/server/src，更新包为 $BASE/src
if [ -f "$BASE/server/src/index.js" ]; then
  SERVER_DIR="$BASE/server"
elif [ -f "$BASE/src/index.js" ]; then
  SERVER_DIR="$BASE"
else
  echo "FAIL: 找不到 src/index.js（server/ 子目录或根级均不存在）"; exit 1
fi
HOST_IP="${HOST_IP:-11.161.48.120}"
PORT="${PORT:-8787}"
WEB_PORT="${WEB_PORT:-5174}"
# 下发端口 PUBLIC_PORT 取值优先级: 显式环境变量 > 已有 agora.env 中的值 > 缺省 =$PORT（监听端口）
# 反代部署（nginx 80 → 本机 8787）时设 PUBLIC_PORT=80，daemon/CLI 即经 域名:80 回连
if [ -z "${PUBLIC_PORT:-}" ] && [ -f "$BASE/agora.env" ]; then
  PUBLIC_PORT="$(sed -n 's/^PUBLIC_PORT=//p' "$BASE/agora.env" | head -n1)"
fi
PUBLIC_PORT="${PUBLIC_PORT:-$PORT}"
# WEB_URL（/device 授权页「去控制台批准」跳转目标）: 显式环境变量 > 已有 agora.env 中的值 > 缺省
# 反代部署时应为域名 origin（如 http://ai-town.cn）；必须在重写 agora.env 之前提取旧值
if [ -z "${WEB_URL:-}" ] && [ -f "$BASE/agora.env" ]; then
  WEB_URL="$(sed -n 's/^WEB_URL=//p' "$BASE/agora.env" | head -n1)"
fi
WEB_URL="${WEB_URL:-http://$HOST_IP:$WEB_PORT}"
# SERVER_SLUG 取值优先级: 显式环境变量 > 已有 agora.env 中的值 > 默认 agora
if [ -z "${SERVER_SLUG:-}" ] && [ -f "$BASE/agora.env" ]; then
  SERVER_SLUG="$(sed -n 's/^SERVER_SLUG=//p' "$BASE/agora.env" | head -n1)"
fi
SERVER_SLUG="${SERVER_SLUG:-agora}"
# CLOUD_AGENT_*（Devix 云沙箱）取值优先级: 显式环境变量 > 已有 agora.env 中的值 > 不设置（不启用）
# baseUrl+token 齐备才启用 cloudagent runtime
for key in CLOUD_AGENT_BASE_URL CLOUD_AGENT_TOKEN CLOUD_AGENT_MODEL CLOUD_AGENT_PROVIDER CLOUD_AGENT_WORKSPACE CLOUD_AGENT_POLL_MS CLOUD_AGENT_TURN_TIMEOUT_MS CLOUD_AGENT_REQUEST_TIMEOUT_MS; do
  if [ -z "${!key:-}" ] && [ -f "$BASE/agora.env" ]; then
    val="$(sed -n "s/^$key=//p" "$BASE/agora.env" | head -n1)"
    if [ -n "$val" ]; then export "$key=$val"; fi
  fi
done
# JEV_*（路由分类服务）取值优先级: 显式环境变量 > 已有 agora.env 中的值 > 模板缺省（内网 kev）
# B 机公网形态用百炼 decision-model（JEV_BASE_URL/JEV_MODEL/JEV_API_KEY/JEV_TIMEOUT_MS
# 均与缺省不同），重跑部署不得打回内网 kev。
for key in JEV_BASE_URL JEV_MODEL JEV_API_KEY JEV_TIMEOUT_MS JEV_MIN_PROBABILITY JEV_MIN_MARGIN JEV_BREAKER_FAILURES JEV_BREAKER_OPEN_MS; do
  if [ -z "${!key:-}" ] && [ -f "$BASE/agora.env" ]; then
    val="$(sed -n "s/^$key=//p" "$BASE/agora.env" | head -n1)"
    if [ -n "$val" ]; then export "$key=$val"; fi
  fi
done
# 鉴权三件套: 显式环境变量 > 已有 agora.env 中的值 > 首部署生成并持久化
for key in ADMIN_USERNAME ADMIN_PASSWORD AUTH_SECRET; do
  if [ -z "${!key:-}" ] && [ -f "$BASE/agora.env" ]; then
    val="$(sed -n "s/^$key=//p" "$BASE/agora.env" | head -n1)"
    if [ -n "$val" ]; then export "$key=$val"; fi
  fi
done
# NODE_TLS_REJECT_UNAUTHORIZED: 显式环境变量 > 已有 agora.env 中的值 > 默认 0
# A 机访问 FAM 等内网域名证书需放宽校验；如改用 NODE_EXTRA_CA_CERTS 可显式置 1
if [ -z "${NODE_TLS_REJECT_UNAUTHORIZED:-}" ] && [ -f "$BASE/agora.env" ]; then
  val="$(sed -n 's/^NODE_TLS_REJECT_UNAUTHORIZED=//p' "$BASE/agora.env" | head -n1)"
  if [ -n "$val" ]; then export NODE_TLS_REJECT_UNAUTHORIZED="$val"; fi
fi
NODE_TLS_REJECT_UNAUTHORIZED="${NODE_TLS_REJECT_UNAUTHORIZED:-0}"
# DOCS_*（产品文档运维）: 显式环境变量 > 已有 agora.env 中的值 > 不设置（用代码缺省）。
# B 机 nginx /docs/ 指向 /var/www/agora-docs，部署时须设 DOCS_PUBLIC_DIR 且重跑不丢。
for key in DOCS_SOURCE_DIR DOCS_PUBLIC_DIR; do
  if [ -z "${!key:-}" ] && [ -f "$BASE/agora.env" ]; then
    val="$(sed -n "s/^$key=//p" "$BASE/agora.env" | head -n1)"
    if [ -n "$val" ]; then export "$key=$val"; fi
  fi
done
ADMIN_USERNAME="${ADMIN_USERNAME:-admin}"
if [ -z "${AUTH_SECRET:-}" ]; then
  AUTH_SECRET="$(node -p 'require("crypto").randomBytes(32).toString("hex")')"
  export AUTH_SECRET
  echo "已生成 AUTH_SECRET 并将持久化到 agora.env"
fi
if [ -z "${ADMIN_PASSWORD:-}" ]; then
  ADMIN_PASSWORD="$(node -p 'require("crypto").randomBytes(9).toString("base64url")')"
  export ADMIN_PASSWORD
  echo "已生成初始 admin 密码并将持久化到 agora.env（仅 DB 首次创建 admin 时生效）"
fi
# 数据目录取值优先级: 显式环境变量 > 已有 agora.env 中的值 > 默认 $BASE/data
# 附件文件与数据库同等待遇：部署绝不覆盖；换目录重部署时沿用旧数据指向，避免"库在文件丢"
DATA_DIR="${DATA_DIR:-}"
DB_PATH="${DB_PATH:-}"
ATTACHMENT_DIR="${ATTACHMENT_DIR:-}"
if [ -f "$BASE/agora.env" ]; then
  [ -z "$DATA_DIR" ] && DATA_DIR="$(sed -n 's/^DATA_DIR=//p' "$BASE/agora.env" | head -n1)"
  [ -z "$DB_PATH" ] && DB_PATH="$(sed -n 's/^DB_PATH=//p' "$BASE/agora.env" | head -n1)"
  [ -z "$ATTACHMENT_DIR" ] && ATTACHMENT_DIR="$(sed -n 's/^ATTACHMENT_DIR=//p' "$BASE/agora.env" | head -n1)"
fi
DATA_DIR="${DATA_DIR:-$BASE/data}"
DB_PATH="${DB_PATH:-$DATA_DIR/agora.sqlite}"
ATTACHMENT_DIR="${ATTACHMENT_DIR:-$DATA_DIR/attachments}"
LOG_DIR="$BASE/logs"
mkdir -p "$LOG_DIR"

echo "== [0/6] 停止旧实例（释放端口）=="
if command -v pm2 >/dev/null 2>&1; then
  pm2 delete raft-server raft-web >/dev/null 2>&1 || true
fi
for name in server web; do
  if [ -f "$LOG_DIR/$name.pid" ] && kill -0 "$(cat "$LOG_DIR/$name.pid")" 2>/dev/null; then
    echo "停止旧 $name 进程(pid=$(cat "$LOG_DIR/$name.pid"))"
    kill "$(cat "$LOG_DIR/$name.pid")" 2>/dev/null || true
  fi
done
sleep 1

echo "== [1/6] 预检 =="
node -v
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
NODE_MINOR="$(node -p 'process.versions.node.split(".")[1]')"
if [ "$NODE_MAJOR" -lt 22 ] || { [ "$NODE_MAJOR" -eq 22 ] && [ "$NODE_MINOR" -lt 13 ]; }; then
  echo "FAIL: 需要 Node >= 22.13（node:sqlite 硬依赖）"; exit 1
fi
for p in "$PORT" "$WEB_PORT"; do
  if command -v ss >/dev/null 2>&1; then
    if ss -ltn 2>/dev/null | awk '{print $4}' | grep -q ":$p\$"; then
      echo "FAIL: 端口 $p 已被占用"; exit 1
    fi
  elif command -v lsof >/dev/null 2>&1; then
    if lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1; then
      echo "FAIL: 端口 $p 已被占用"; exit 1
    fi
  fi
done
# JEV 可达性探针只对缺省内网端点做；外部端点（如百炼）由运行期熔断兜底，不在此探测
if [ "${JEV_BASE_URL:-http://127.0.0.1:8009}" = "http://127.0.0.1:8009" ]; then
  if (exec 3<>"/dev/tcp/127.0.0.1/8009") 2>/dev/null; then
    echo "JEV 127.0.0.1:8009 可达"
  else
    echo "WARN: JEV 127.0.0.1:8009 不可达，路由将走熔断兜底（不影响部署）"
  fi
else
  echo "JEV 使用外部端点 $JEV_BASE_URL（model=${JEV_MODEL:-kev-latest}），跳过本机 8009 探针"
fi
# 数据: 已有活库与附件目录直接沿用不覆盖；全新安装自动创建空库（server 启动时 migrate 按 schema.sql 建表）
mkdir -p "$ATTACHMENT_DIR"
if [ -f "$DB_PATH" ]; then
  echo "沿用已有数据库 $DB_PATH（不覆盖）"
else
  echo "全新安装: 首次启动将自动创建空库 $DB_PATH（频道/Agent/凭证后续在 WebUI 创建）"
fi
echo "附件目录: $ATTACHMENT_DIR（现有文件 $(ls -1 "$ATTACHMENT_DIR" 2>/dev/null | wc -l | tr -d ' ') 个，部署不覆盖）"
echo "预检通过: BASE=$BASE SERVER_DIR=$SERVER_DIR"

echo "== [2/6] 生成 agora.env =="
cat > "$BASE/agora.env" <<EOF
HOST=$HOST_IP
SERVER_SLUG=$SERVER_SLUG
LISTEN_HOST=${LISTEN_HOST:-0.0.0.0}
PORT=$PORT
PUBLIC_PORT=$PUBLIC_PORT
DATA_DIR=$DATA_DIR
DB_PATH=$DB_PATH
ATTACHMENT_DIR=$ATTACHMENT_DIR
ROUTER_MODE=jev
MAX_AGENT_HOPS=8
JEV_BASE_URL=${JEV_BASE_URL:-http://127.0.0.1:8009}
JEV_MODEL=${JEV_MODEL:-kev-latest}
JEV_TIMEOUT_MS=${JEV_TIMEOUT_MS:-1500}
JEV_MIN_PROBABILITY=${JEV_MIN_PROBABILITY:-0.80}
JEV_MIN_MARGIN=${JEV_MIN_MARGIN:-0.40}
JEV_BREAKER_FAILURES=${JEV_BREAKER_FAILURES:-3}
JEV_BREAKER_OPEN_MS=${JEV_BREAKER_OPEN_MS:-30000}
EOF
for key in JEV_API_KEY CLOUD_AGENT_BASE_URL CLOUD_AGENT_TOKEN CLOUD_AGENT_MODEL CLOUD_AGENT_PROVIDER CLOUD_AGENT_WORKSPACE CLOUD_AGENT_POLL_MS CLOUD_AGENT_TURN_TIMEOUT_MS CLOUD_AGENT_REQUEST_TIMEOUT_MS DOCS_SOURCE_DIR DOCS_PUBLIC_DIR; do
  if [ -n "${!key:-}" ]; then echo "$key=${!key}" >> "$BASE/agora.env"; fi
done
{
  echo "ADMIN_USERNAME=$ADMIN_USERNAME"
  echo "ADMIN_PASSWORD=$ADMIN_PASSWORD"
  echo "AUTH_SECRET=$AUTH_SECRET"
  echo "NODE_TLS_REJECT_UNAUTHORIZED=$NODE_TLS_REJECT_UNAUTHORIZED"
  # /device 授权页「去控制台批准」跳转目标（免二次登录）
  echo "WEB_URL=$WEB_URL"
} >> "$BASE/agora.env"
cat "$BASE/agora.env"
# web 独立 env：显式固定 API_PORT，避免 pm2/nohup 内联 env 丢失导致 /api 自环
cat > "$BASE/web.env" <<EOF
PORT=$WEB_PORT
HOST=${WEB_HOST:-0.0.0.0}
API_PORT=$PORT
API_HOST=127.0.0.1
EOF
cat "$BASE/web.env"

echo "== [3/6] 依赖检查 =="
if [ -d "$SERVER_DIR/node_modules/busboy" ]; then
  echo "server 依赖已随包自带，跳过 npm ci"
else
  (cd "$SERVER_DIR" && npm ci --omit=dev --no-audit --no-fund)
fi
# web: dist 已随包自带则零依赖托管(serve.mjs)；仓库 clone 无 dist 时自动构建
if [ -f "$BASE/web/dist/index.html" ]; then
  echo "web/dist 已存在，零依赖托管(serve.mjs)，无需构建"
else
  echo "web/dist 缺失，开始构建前端（npm ci + npm run build）"
  (cd "$BASE/web" && npm ci --no-audit --no-fund && npm run build)
fi

echo "== [4/6] 启动服务 =="
if command -v pm2 >/dev/null 2>&1; then
  pm2 delete raft-server raft-web >/dev/null 2>&1 || true
  pm2 start "$SERVER_DIR/src/index.js" --name raft-server \
    --node-args="--env-file=$BASE/agora.env" --time >> "$LOG_DIR/pm2.log" 2>&1
  (cd "$BASE/web" && pm2 start serve.mjs --name raft-web \
    --node-args="--env-file=$BASE/web.env" --time) >> "$LOG_DIR/pm2.log" 2>&1
  pm2 save >/dev/null 2>&1 || true
  echo "守护方式: pm2（pm2 ls 查看; pm2 logs raft-server 看日志）"
else
  for name in server web; do
    if [ -f "$LOG_DIR/$name.pid" ] && kill -0 "$(cat "$LOG_DIR/$name.pid")" 2>/dev/null; then
      echo "停止上次 nohup $name 进程(pid=$(cat "$LOG_DIR/$name.pid"))"
      kill "$(cat "$LOG_DIR/$name.pid")" 2>/dev/null || true
      sleep 1
    fi
  done
  (cd "$SERVER_DIR" && nohup node --env-file="$BASE/agora.env" src/index.js \
    >> "$LOG_DIR/server.log" 2>&1 & echo $! > "$LOG_DIR/server.pid")
  (cd "$BASE/web" && nohup node --env-file="$BASE/web.env" serve.mjs \
    >> "$LOG_DIR/web.log" 2>&1 & echo $! > "$LOG_DIR/web.pid")
  echo "守护方式: nohup（停止: kill \$(cat logs/server.pid) \$(cat logs/web.pid)）"
fi

echo "== [5/6] 自检 =="
sleep 3
curl -fsS -m 5 "http://127.0.0.1:$PORT/healthz" && echo
# 启用鉴权后 /api/channels 无 token 应返回 401，以此证明服务与鉴权均生效
API_CODE="$(curl -s -o /dev/null -w '%{http_code}' -m 5 "http://127.0.0.1:$PORT/api/channels")"
echo "api /api/channels (no token) -> $API_CODE (expect 401)"
[ "$API_CODE" = "401" ] || { echo "FAIL: 期望 401，实际 $API_CODE"; exit 1; }
curl -fsS -m 5 -o /dev/null -w "web / -> %{http_code}\n" "http://127.0.0.1:$WEB_PORT/"
PROXY_CODE="$(curl -s -o /dev/null -w '%{http_code}' -m 5 "http://127.0.0.1:$WEB_PORT/api/channels")"
echo "web proxy /api/channels (no token) -> $PROXY_CODE (expect 401)"
[ "$PROXY_CODE" = "401" ] || { echo "FAIL: web 代理异常，实际 $PROXY_CODE"; exit 1; }

echo "== [6/6] 完成 =="
echo "API : http://$HOST_IP:$PORT  (healthz / WS / SSE)"
echo "WebUI: http://$HOST_IP:$WEB_PORT"
echo "数据: $DB_PATH （已有活库沿用；全新安装自动建空库）"
echo "附件: $ATTACHMENT_DIR （部署不覆盖）"
echo "管理员: $ADMIN_USERNAME / $ADMIN_PASSWORD （仅 DB 首次创建 admin 时生效；已有 admin 用原密码，可在用户管理改密）"
echo "日志: $LOG_DIR/"