// t5 patcher: align cloudPromptAddendum command surface with design doc 5.7,
// add PATH/chmod self-heal bullet, wire installShim into index.js runner.
import { readFileSync, writeFileSync } from "node:fs";

function patch(path, reps) {
  let src = readFileSync(path, "utf8");
  for (const [from, to] of reps) {
    const first = src.indexOf(from);
    if (first === -1) throw new Error(`anchor missing in ${path}: ${from.slice(0, 60)}`);
    if (src.indexOf(from, first + 1) !== -1) throw new Error(`anchor ambiguous in ${path}: ${from.slice(0, 60)}`);
    src = src.replace(from, to);
  }
  writeFileSync(path, src);
  console.log("patched", path);
}

const ADDENDUM = "/Users/chencheng/Documents/MAP/server/src/cloudPromptAddendum.js";
const INDEX = "/Users/chencheng/Documents/MAP/server/src/index.js";

const OLD_SURFACE = "- Supported command families in the cloud shim: \\`message check/send/read/search\\`, \\`channel list/members/join/leave\\`, \\`server info\\`, \\`attachment upload/view\\`, \\`task list/create/claim/update\\`, \\`profile show\\`, \\`auth whoami\\`, \\`inbox check\\`. Other families (integrations, reminders, action cards, wiki, apps, manual, mention actions, channel admin, task assign/amend/history/convert/delete, thread unfollow, mute, react, resolve) return \\`NOT_SUPPORTED\\` in this environment. If a command reports NOT_SUPPORTED, do not retry it or work around it by calling internal HTTP endpoints yourself; report the limitation honestly and continue with what is supported.";
const NEW_SURFACE = "- Supported command families in the cloud shim: \\`message check/send/read/search/react/resolve\\`, \\`inbox check/ack\\`, \\`channel members\\`, \\`server info\\`, \\`attachment upload/view\\`, \\`auth whoami\\`, \\`version\\`. Everything else — including the entire \\`task\\` family, channel join/leave/mute/admin, thread unfollow, profile, integrations, reminders, action cards, wiki, apps — is not supported on the Devix cloud runtime. If a command reports not supported, do not retry it or work around it by calling internal HTTP endpoints yourself; report the limitation honestly and continue with what is supported.";

const PATH_ANCHOR = "Credentials and server URL are preconfigured by the platform — never ask a human for them and never print them.";
const PATH_BULLET = "\n- PATH self-heal: the platform uploads the shim files without the executable bit. If \\`agora\\` is not found or fails with permission denied, run once: \\`export PATH=\"$HOME/.agora-cloud/bin:$PWD:$PATH\"; chmod +x \"$HOME/.agora-cloud/bin/agora\" \"$PWD/agora\" 2>/dev/null || true\\`. This chmod/PATH fix is the only permitted modification to the shim files.";

patch(ADDENDUM, [
  [OLD_SURFACE, NEW_SURFACE],
  [PATH_ANCHOR, PATH_ANCHOR + PATH_BULLET],
]);

patch(INDEX, [
  [
    'import { createCloudAgentRunner } from "./cloudAgentRunner.js";',
    'import { createCloudAgentRunner } from "./cloudAgentRunner.js";\nimport { createShimInstaller } from "./cloudCliShim.js";',
  ],
  [
    "      replay: (agentId) => hub.replayCloudAgent(agentId),\n    });",
    "      replay: (agentId) => hub.replayCloudAgent(agentId),\n      installShim: createShimInstaller(),\n    });",
  ],
]);

console.log("T5_PATCH_OK");