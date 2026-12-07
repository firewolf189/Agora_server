// Fix: POST /workspaces expects {name}, not {path} (probe-verified against the
// live sandbox). The wrong field made workspace creation 400 silently, so
// session creation failed on a missing project dir. Also surface the cloud
// error message in CloudAgentApiError for diagnosable lifecycle errors.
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
    "//   POST /sessions/:id/stop | /clear-context; POST /workspaces; POST /files/upload",
    "//   POST /sessions/:id/stop | /clear-context; POST /workspaces {name}; POST /files/upload",
  ],
  [
    'createWorkspace: (path) => request("POST", "/workspaces", { body: { path } }),',
    'createWorkspace: (path) => request("POST", "/workspaces", { body: { name: path } }),',
  ],
  [
    '      throw new CloudAgentApiError(`cloud agent HTTP ${response.status}`, {',
    '      const detail = parsed?.message || parsed?.error || "";\n      throw new CloudAgentApiError(`cloud agent HTTP ${response.status}${detail ? `: ${detail}` : ""}`, {',
  ],
]);

patch(`${TEST}/cloudAgent.test.js`, [
  [
    '  assert.equal(seen[1].url, "http://cloud.test/open-api/sessions/s-1/events?after=7");\n});',
    `  assert.equal(seen[1].url, "http://cloud.test/open-api/sessions/s-1/events?after=7");
  await client.createWorkspace("workspace/agora-x");
  assert.equal(seen[2].url, "http://cloud.test/open-api/workspaces");
  assert.deepEqual(JSON.parse(seen[2].init.body), { name: "workspace/agora-x" });
});`,
  ],
]);

console.log("FIX_WORKSPACE_OK");