import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverEngine } from "../lib/engines.js";
import { readDoubaoUsage } from "../lib/usage.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agenthost-launcher-"));
const savedLocal = process.env.LOCALAPPDATA;
const savedEntry = process.env.DSH_AGENTHOST_DOUBAO_ENTRY;

try {
  delete process.env.DSH_AGENTHOST_DOUBAO_ENTRY;

  // A real-looking @bytedance/doubao-cli package with a fake native binary.
  // This exercises the Windows native-launch branch without contacting Doubao.
  const pkg = path.join(tmp, "node_modules", "@bytedance", "doubao-cli");
  const run = path.join(pkg, "scripts", "run.cjs");
  fs.mkdirSync(path.dirname(run), { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@bytedance/doubao-cli" }));
  fs.writeFileSync(run, "");
  const realPkg = fs.realpathSync(pkg);

  const local = path.join(tmp, "local");
  const native = path.join(local, "doubao_cli", "app", "current", "doubao.exe");
  fs.mkdirSync(path.dirname(native), { recursive: true });
  fs.writeFileSync(native, "");
  process.env.LOCALAPPDATA = local;

  const found = discoverEngine("doubao", { doubaoEntry: run });
  if (process.platform === "win32") {
    assert.equal(path.resolve(found.command), path.resolve(native));
    assert.deepEqual(found.args, ["acp", "serve"]);
    assert.equal(found.env.DOUBAO_CLI_NPM_PACKAGE, realPkg);
    assert.equal(
      found.env.DOUBAO_CLI_NPM_INSTALLATION,
      crypto.createHash("sha256").update(realPkg).digest("hex"),
    );
    assert.ok(found.env.DOUBAO_CLI_NPM_NODE);
    assert.ok(found.env.npm_execpath);
    assert.equal(found.meta.native, native);
    console.log("PASS genuine package launches hidden native binary");

    let nativeCall;
    const nativeUsage = await readDoubaoUsage(
      { id: "agenthost-doubao", kind: "doubao" },
      {
        config: { doubaoEntry: run },
        execFileImpl: async (command, args, options) => {
          nativeCall = { command, args, options };
          return { stdout: "登录成功，账号已通过验证\n用户 ID：1234567890\n", stderr: "" };
        },
      },
    );
    assert.ok(nativeCall, "native usage check must invoke the CLI");
    assert.equal(path.resolve(nativeCall.command), path.resolve(native));
    assert.deepEqual(nativeCall.args, ["auth", "status"]);
    assert.equal(nativeCall.options.env.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(nativeUsage.available, true);
    assert.equal(nativeUsage.signedIn, true);
    assert.equal(nativeUsage.accounts[0].accountMasked, "123****90");
    console.log("PASS native usage check runs auth status without run.cjs");
  } else {
    console.log("SKIP native assertion on non-Windows");
  }

  // Custom override (including the fake ACP engines used by smoke tests) must
  // keep the wrapper path even if a real Doubao install exists on this host.
  const custom = path.join(tmp, "fake-acp.mjs");
  fs.writeFileSync(custom, "");
  const fallback = discoverEngine("doubao", { doubaoEntry: custom });
  assert.equal(fallback.command, process.env.DSH_NODE_EXECUTABLE || process.execPath);
  assert.deepEqual(fallback.args, [custom, "acp", "serve"]);
  assert.equal(fallback.meta.native, undefined);
  console.log("PASS custom/fake override keeps wrapper launcher");

  let wrapperCall;
  const wrapperUsage = await readDoubaoUsage(
    { id: "agenthost-doubao", kind: "doubao" },
    {
      config: { doubaoEntry: custom },
      execFileImpl: async (command, args, options) => {
        wrapperCall = { command, args, options };
        return { stdout: "", stderr: "未登录，请先登录" };
      },
    },
  );
  assert.ok(wrapperCall, "wrapper usage check must invoke the CLI");
  assert.deepEqual(wrapperCall.args, [custom, "auth", "status"]);
  assert.equal(wrapperCall.options.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(wrapperUsage.available, true);
  assert.equal(wrapperUsage.signedIn, false);
  assert.equal(wrapperUsage.reason, "not-signed-in");
  console.log("PASS wrapper usage check keeps run.cjs and ELECTRON_RUN_AS_NODE");
} finally {
  if (savedLocal === undefined) delete process.env.LOCALAPPDATA;
  else process.env.LOCALAPPDATA = savedLocal;
  if (savedEntry === undefined) delete process.env.DSH_AGENTHOST_DOUBAO_ENTRY;
  else process.env.DSH_AGENTHOST_DOUBAO_ENTRY = savedEntry;
  fs.rmSync(tmp, { recursive: true, force: true });
}
