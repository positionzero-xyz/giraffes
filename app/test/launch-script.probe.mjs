import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("launch sets the removal secret when Wrangler reports an indented new-Worker hint", async () => {
  const app = fileURLToPath(new URL("../", import.meta.url));
  const launch = await readFile(join(app, "scripts", "launch.sh"), "utf8");
  const helpers = launch.slice(launch.indexOf("say()"), launch.indexOf("privacy_secrets()"));
  const secretStep = launch.slice(launch.indexOf('say "Removal mark secret"'), launch.indexOf('\nif [ $dry = 0 ]; then\n  say "Privacy notice'));
  const commands = [];
  const scriptPath = "/client/v4/accounts/" + "a".repeat(32) + "/workers/scripts/giraffes";
  const secretsPath = scriptPath + "/secrets";
  let draft = false;
  const api = createServer((req, res) => {
    req.resume();
    const path = new URL(req.url, "http://localhost").pathname;
    commands.push([req.method, path]);
    if (req.method === "PUT" && path === scriptPath) draft = true;
    const success = (req.method === "PUT" && path === scriptPath) || (path === secretsPath && draft);
    res.writeHead(success ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(success
      ? { success: true, errors: [], messages: [], result: {} }
      : { success: false, errors: [{ code: 10007, message: "This Worker does not exist on your account." }], messages: [], result: null }));
  }).listen(0, "127.0.0.1");
  try {
    await once(api, "listening");
    const endpoint = `http://127.0.0.1:${api.address().port}`;
    const bash = process.platform === "win32" ? join(process.env.ProgramFiles, "Git", "bin", "bash.exe") : "bash";
    const { stdout } = await promisify(execFile)(bash, ["-c", `
set -euo pipefail
export MSYS_NO_PATHCONV=1
dry=0
npx() { test "$1" = wrangler; shift; "$NODE_EXE" node_modules/wrangler/bin/wrangler.js "$@"; }
${helpers}
${secretStep}
`], {
      cwd: app,
      timeout: 20_000,
      env: {
        ...process.env,
        NODE_EXE: process.execPath,
        CLOUDFLARE_API_BASE_URL: endpoint + "/client/v4",
        CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
        CLOUDFLARE_API_TOKEN: "local-test",
        WRANGLER_SEND_METRICS: "false",
        WRANGLER_WRITE_LOGS: "false",
      },
    });
    assert.match(stdout, /^   set REMOVAL_MARK_SECRET$/m);
    assert.deepEqual(commands, [
      ["GET", secretsPath], ["PUT", secretsPath], ["PUT", scriptPath], ["PUT", secretsPath],
    ]);
  } finally {
    api.close();
  }
});

test("launch asks Telegram for every update kind Giraffe handles, including reactions", async () => {
  const app = fileURLToPath(new URL("../", import.meta.url));
  const launch = await readFile(join(app, "scripts", "launch.sh"), "utf8");
  const call = launch.split("\n").find((line) => line.includes("setWebhook")) ?? "";
  for (const kind of ["message", "edited_message", "callback_query", "my_chat_member", "message_reaction"]) {
    assert.ok(call.includes(`\"${kind}\"`), `${kind} is missing from setWebhook allowed_updates`);
  }
});
