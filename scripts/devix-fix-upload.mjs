// Fix 2: files/upload is multipart (directory + files), not JSON {path,content}.
// Also: the cloud API does not expand "~", so derive the sandbox HOME from the
// createWorkspace response and only upload the shared bin copy when known.
import { readFileSync, writeFileSync } from "node:fs";

function patch(path, reps) {
  let src = readFileSync(path, "utf8");
  for (const [from, to] of reps) {
    const first = src.indexOf(from);
    if (first === -1) throw new Error(`anchor missing in ${path}: ${from.slice(0, 70)}`);
    if (src.indexOf(from, first + 1) !== -1) throw new Error(`anchor ambiguous in ${path}: ${from.slice(0, 70)}`);
    src = src.replace(from, to);
  }
  writeFileSync(path, src);
  console.log("patched", path);
}

const SRC = "/Users/chencheng/Documents/MAP/server/src";
const TEST = "/Users/chencheng/Documents/MAP/server/test";

patch(`${SRC}/cloudAgentClient.js`, [
  [
    "//   POST /sessions/:id/stop | /clear-context; POST /workspaces {name}; POST /files/upload",
    "//   POST /sessions/:id/stop | /clear-context; POST /workspaces {name};\n//   POST /files/upload (multipart: directory + files)",
  ],
  [
    '    const url = new URL(baseUrl + path);',
    '    const isForm = typeof FormData !== "undefined" && body instanceof FormData;\n    const url = new URL(baseUrl + path);',
  ],
  [
    '          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),',
    '          ...(body !== undefined && !isForm ? { "Content-Type": "application/json" } : {}),',
  ],
  [
    '        body: body !== undefined ? JSON.stringify(body) : undefined,',
    '        body: body !== undefined ? (isForm ? body : JSON.stringify(body)) : undefined,',
  ],
  [
    '    uploadFile: ({ path, content }) => request("POST", "/files/upload", { body: { path, content } }),',
    `    uploadFile: ({ path, content }) => {
      const slash = path.lastIndexOf("/");
      const directory = slash === -1 ? "" : path.slice(0, slash);
      const filename = slash === -1 ? path : path.slice(slash + 1);
      const form = new FormData();
      form.append("directory", directory);
      form.append("files", new Blob([content]), filename);
      return request("POST", "/files/upload", { body: form });
    },`,
  ],
]);

patch(`${SRC}/cloudAgentRunner.js`, [
  [
    `      // Idempotent in practice: an existing workspace may answer 4xx; the
      // session creation below is the real gate.
      await client.createWorkspace(st.workspacePath).catch(() => {});
      if (installShim) {
        await installShim({ client, member, workspacePath: st.workspacePath, serverUrl: publicUrl });
      }`,
    `      // Idempotent in practice: an existing workspace may answer 4xx; the
      // session creation below is the real gate. The response carries the
      // absolute sandbox path, from which we derive HOME (the upload API does
      // not expand "~").
      const ws = await client.createWorkspace(st.workspacePath).catch(() => null);
      let homeDir = null;
      if (ws?.path && ws.path.endsWith(st.workspacePath)) {
        homeDir = ws.path.slice(0, ws.path.length - st.workspacePath.length).replace(/\\/+$/, "") || "/";
      }
      if (installShim) {
        await installShim({ client, member, workspacePath: st.workspacePath, serverUrl: publicUrl, homeDir });
      }`,
  ],
]);

patch(`${SRC}/cloudCliShim.js`, [
  [
    `// installShim({client, member, workspacePath, serverUrl}) — called by
// cloudAgentRunner.startAgent before session creation. Uploads are idempotent
// overwrites; failures propagate so start fails with a clear reason.
export function createShimInstaller() {
  return async function installShim({ client, member, workspacePath, serverUrl }) {`,
    `// installShim({client, member, workspacePath, serverUrl, homeDir}) — called by
// cloudAgentRunner.startAgent before session creation. Uploads are idempotent
// overwrites; failures propagate so start fails with a clear reason. homeDir
// is the absolute sandbox HOME (the upload API does not expand "~"); when it
// is unknown the shared bin copy is skipped and the workspace-local shim plus
// the addendum PATH self-heal cover the agent.
export function createShimInstaller() {
  return async function installShim({ client, member, workspacePath, serverUrl, homeDir = null }) {`,
  ],
  [
    `      // Shared bin copy: survives cwd changes; config.json stays per-workspace.
      { path: "~/.agora-cloud/bin/agora", content: SHIM_WRAPPER },
      { path: "~/.agora-cloud/bin/agora-shim.mjs", content: RUNTIME_SOURCE },
    ];`,
    `    ];
    if (homeDir) {
      // Shared bin copy: survives cwd changes; config.json stays per-workspace.
      files.push(
        { path: \`\${homeDir}/.agora-cloud/bin/agora\`, content: SHIM_WRAPPER },
        { path: \`\${homeDir}/.agora-cloud/bin/agora-shim.mjs\`, content: RUNTIME_SOURCE },
      );
    }`,
  ],
]);

patch(`${TEST}/cloudCliShim.test.js`, [
  [
    '  await createShimInstaller()({ client, member, workspacePath: "/ws/agora-alice", serverUrl: "http://server.test" });',
    '  await createShimInstaller()({ client, member, workspacePath: "/ws/agora-alice", serverUrl: "http://server.test", homeDir: "/home/admin" });',
  ],
  [
    `    "~/.agora-cloud/bin/agora",
    "~/.agora-cloud/bin/agora-shim.mjs",`,
    `    "/home/admin/.agora-cloud/bin/agora",
    "/home/admin/.agora-cloud/bin/agora-shim.mjs",`,
  ],
]);

console.log("FIX_UPLOAD_OK");