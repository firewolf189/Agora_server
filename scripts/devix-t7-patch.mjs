// t7 patcher: deploy.sh preserves/passes through CLOUD_AGENT_* env lines,
// same pattern as SERVER_SLUG (explicit env > existing raft.env > unset).
import { readFileSync, writeFileSync } from "node:fs";

const path = "/Users/chencheng/Documents/MAP/deploy/a-full/raft-server/deploy.sh";
let src = readFileSync(path, "utf8");

function rep(from, to) {
  const first = src.indexOf(from);
  if (first === -1) throw new Error(`anchor missing: ${from.slice(0, 70)}`);
  if (src.indexOf(from, first + 1) !== -1) throw new Error(`anchor ambiguous: ${from.slice(0, 70)}`);
  src = src.replace(from, to);
}

const KEYS = "CLOUD_AGENT_BASE_URL CLOUD_AGENT_TOKEN CLOUD_AGENT_MODEL CLOUD_AGENT_PROVIDER CLOUD_AGENT_WORKSPACE CLOUD_AGENT_POLL_MS CLOUD_AGENT_TURN_TIMEOUT_MS CLOUD_AGENT_REQUEST_TIMEOUT_MS";

rep(
  'SERVER_SLUG="${SERVER_SLUG:-demo}"',
  `SERVER_SLUG="\${SERVER_SLUG:-demo}"
# CLOUD_AGENT_*（Devix 云沙箱）取值优先级: 显式环境变量 > 已有 raft.env 中的值 > 不设置（不启用）
# 重跑 deploy.sh 不会丢失已配置的云沙箱 env；baseUrl+token 齐备才启用 cloudagent runtime
for key in ${KEYS}; do
  if [ -z "\${!key:-}" ] && [ -f "$BASE/raft.env" ]; then
    val="$(sed -n "s/^$key=//p" "$BASE/raft.env" | head -n1)"
    if [ -n "$val" ]; then export "$key=$val"; fi
  fi
done`,
);

rep(
  'EOF\ncat "$BASE/raft.env"',
  `EOF
for key in ${KEYS}; do
  if [ -n "\${!key:-}" ]; then echo "$key=\${!key}" >> "$BASE/raft.env"; fi
done
cat "$BASE/raft.env"`,
);

writeFileSync(path, src);
console.log("T7_PATCH_OK");