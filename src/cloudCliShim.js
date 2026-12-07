// Devix cloud CLI shim installer. Generates the three per-workspace files
// (agora wrapper, agora-shim.mjs runtime, config.json) and uploads them via
// the CloudAgent files/upload API. Also provisions the shared ~/.agora-cloud/bin
// copy so the shim is reachable from any cwd inside the sandbox.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const RUNTIME_SOURCE = readFileSync(join(here, "cloudCliShimRuntime.mjs"), "utf8");

export const SHIM_WRAPPER = [
  "#!/bin/sh",
  '# agora cloud shim wrapper (Devix runtime). Executes the pure-JS shim with node.',
  'exec node "$(dirname "$0")/agora-shim.mjs" "$@"',
  "",
].join("\n");

export function buildShimConfig({ serverUrl, credentialKey, agentName, displayName }) {
  return `${JSON.stringify({ serverUrl, credentialKey, agentName, displayName: displayName || agentName }, null, 2)}\n`;
}

// 三文件内容（文件名 → 文本）。Devix 推送与 FAM 沙箱自举下载共用同一产物，
// 见 cliShimApi.js（GET /internal/cli-shim/:agentName/:file）。
export function buildShimFiles({ serverUrl, credentialKey, agentName, displayName }) {
  return {
    agora: SHIM_WRAPPER,
    "agora-shim.mjs": RUNTIME_SOURCE,
    "config.json": buildShimConfig({ serverUrl, credentialKey, agentName, displayName }),
  };
}

// installShim({client, member, workspacePath, serverUrl, homeDir}) — called by
// cloudAgentRunner.startAgent before session creation. Uploads are idempotent
// overwrites; failures propagate so start fails with a clear reason. homeDir
// is the absolute sandbox HOME (the upload API does not expand "~"); when it
// is unknown the shared bin copy is skipped and the workspace-local shim plus
// the addendum PATH self-heal cover the agent.
export function createShimInstaller() {
  return async function installShim({ client, member, workspacePath, serverUrl, homeDir = null }) {
    const contents = buildShimFiles({
      serverUrl,
      credentialKey: member.credential_key,
      agentName: member.name,
      displayName: member.display_name,
    });
    const files = [
      { path: join(workspacePath, "agora"), content: contents.agora },
      { path: join(workspacePath, "agora-shim.mjs"), content: contents["agora-shim.mjs"] },
      { path: join(workspacePath, "config.json"), content: contents["config.json"] },
    ];
    if (homeDir) {
      // Shared bin copy: survives cwd changes; config.json stays per-workspace.
      files.push(
        { path: `${homeDir}/.agora-cloud/bin/agora`, content: SHIM_WRAPPER },
        { path: `${homeDir}/.agora-cloud/bin/agora-shim.mjs`, content: RUNTIME_SOURCE },
      );
    }
    for (const file of files) {
      await client.uploadFile(file);
    }
  };
}