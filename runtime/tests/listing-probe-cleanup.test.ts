import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { discoverCopilotModels } from "../src/providers/copilot-models.ts";
import { startListingProbe } from "../src/providers/listing-probe.ts";
import { discoverMiniMaxModels } from "../src/providers/model-discovery.ts";
import { didWaitForProbe } from "../src/shared/bounded-wait.ts";
import { temporaryDirectory } from "./support/temporary-directory.ts";

/**
A listing whose CLI ends at once.
*/
function startTrueProbe() {
    return startListingProbe("fixture", { program: "/usr/bin/true", programArgs: [] }, [], {});
}

async function assertNextListingRemoves(scratch: string): Promise<void> {
    const didRemove = async (): Promise<boolean> => {
        await startTrueProbe().end();
        return !existsSync(scratch);
    };
    assert.ok(await didWaitForProbe({ probe: didRemove, sleep: delay, intervalMs: 20 }, 5000), "the next listing removes the scratch directory");
}

for (const provider of ["copilot", "minimax"] as const) {
    for (const retainChild of [false, true]) {
        test(
            `${provider} listing ${retainChild ? "retains its directory when a group descendant survives" : "removes its directory after clean exit"}`,
            { skip: process.platform === "win32" },
            async (t) => {
                const fixture = mkdtempSync(join(tmpdir(), "autodev-listing-cleanup-test-"));
                const receipt = join(fixture, "cwd");
                const release = join(fixture, "release");
                const finished = join(fixture, "finished");
                const executable = join(fixture, "provider.mjs");
                t.after(async () => {
                    writeFileSync(release, "");
                    if (retainChild && existsSync(receipt)) {
                        for (let attempt = 0; attempt < 100 && !existsSync(finished); attempt++) {
                            await delay(20);
                        }
                    }
                    if (existsSync(receipt)) rmSync(dirname(readFileSync(receipt, "utf8")), { recursive: true, force: true });
                    rmSync(fixture, { recursive: true, force: true });
                });
                const childScript = `const fs=require("node:fs"); const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(timer);fs.writeFileSync(${JSON.stringify(finished)},"");}},20);setTimeout(()=>process.exit(0),5000).unref();`;
                writeFileSync(
                    executable,
                    String.raw`#!/usr/bin/env node
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(${JSON.stringify(receipt)}, process.cwd());
const keepChild = () => {
    if (${retainChild}) spawn(process.execPath, ["-e", ${JSON.stringify(childScript)}], { stdio:"ignore" }).unref();
};
if (${provider === "copilot"}) {
    let input = "";
    process.stdin.on("data", chunk => {
        input += chunk;
        const end = input.indexOf("\r\n\r\n");
        if (end === -1) return;
        const size = Number(/Content-Length: (\d+)/.exec(input.slice(0,end))[1]);
        if (input.length < end+4+size) return;
        const req = JSON.parse(input.slice(end+4,end+4+size));
        input = input.slice(end+4+size);
        keepChild();
        const body = JSON.stringify({jsonrpc:"2.0", id:req.id, result:{isAuthenticated:false}});
        process.stdout.write("Content-Length: "+Buffer.byteLength(body)+"\r\n\r\n"+body, ()=>process.exit(0));
    });
} else {
    const rl=createInterface({input:process.stdin});
    rl.on("line", line=>{
        const req=JSON.parse(line);
        if(req.method==="initialize") {
            process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:req.id,result:{protocolVersion:1,agentCapabilities:{}}})+"\n");
        } else {
            keepChild();
            const result={sessionId:"probe",configOptions:[{id:"model",name:"Model",category:"model",type:"select",currentValue:"minimax/MiniMax-M3",options:[{value:"minimax/MiniMax-M3",name:"M3"}]}]};
            process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:req.id,result})+"\n",()=>process.exit(0));
        }
    });
}
`,
                    { mode: 0o755 }
                );
                const environment = {
                    HOME: fixture,
                    AUTODEV_HOME: join(fixture, ".autodev"),
                    PATH: "/usr/bin:/bin",
                    COPILOT_BIN: executable,
                    MCODE_BIN: executable
                };
                const discovery = provider === "copilot" ? discoverCopilotModels(environment) : discoverMiniMaxModels(environment);
                if (retainChild) {
                    await assert.rejects(discovery, /model-discovery process group.*not.*exit/iu);
                    const scratch = dirname(readFileSync(receipt, "utf8"));
                    assert.equal(existsSync(scratch), true);
                    // The next listing leaves it while the group is there, and
                    // removes it once the group is gone.
                    await startTrueProbe().end();
                    assert.equal(existsSync(scratch), true);
                    writeFileSync(release, "");
                    await assertNextListingRemoves(scratch);
                } else {
                    await discovery;
                    const workspace = readFileSync(receipt, "utf8");
                    assert.equal(existsSync(dirname(workspace)), false);
                }
            }
        );
    }
}

test("a listing removes what a host that died mid-listing left, once its CLI is gone", { skip: process.platform === "win32" }, async (t) => {
    const fixture = temporaryDirectory(t, "autodev-listing-host-test-");
    const release = join(fixture, "release");
    // The CLI outlives its input, as one that ignores a closed pipe does.
    const cli = `const fs=require("node:fs");console.log(process.cwd());setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)}))process.exit(0);},20);setTimeout(()=>process.exit(0),10000);`;
    const host = `
import { startListingProbe } from ${JSON.stringify(new URL("../src/providers/listing-probe.ts", import.meta.url).href)};
const { child } = startListingProbe("fixture", { program: process.execPath, programArgs: ["-e", ${JSON.stringify(cli)}] }, [], {});
child.stdout.once("data", (line) => process.stdout.write(line, () => process.exit(0)));
`;
    const ended = spawnSync(process.execPath, ["--input-type=module", "-e", host], { encoding: "utf8", timeout: 20_000 });
    assert.equal(ended.status, 0, ended.stderr);
    const scratch = dirname(ended.stdout.trim());
    assert.ok(existsSync(join(scratch, "owner.json")));

    await startTrueProbe().end();
    assert.equal(existsSync(scratch), true, "the CLI is still in it");

    writeFileSync(release, "");
    await assertNextListingRemoves(scratch);
});

test("a listing leaves a running listing's directory and one without a record", { skip: process.platform === "win32" }, async (t) => {
    const unrecorded = temporaryDirectory(t, "autodev-model-listing-");
    const running = startListingProbe("fixture", { program: "/bin/cat", programArgs: [] }, [], {});
    // Its CLI is gone, but its own host has not finished with it.
    const exited = startTrueProbe();
    await once(exited.child, "exit");
    await startTrueProbe().end();
    for (const directory of [unrecorded, running.directory, exited.directory]) assert.equal(existsSync(directory), true);
    await Promise.all([running.end(), exited.end()]);
    for (const { directory } of [running, exited]) assert.equal(existsSync(dirname(directory)), false);
});

test("a CLI that cannot start leaves no scratch directory", async () => {
    const probe = startListingProbe("fixture", { program: "/nonexistent/autodev-cli", programArgs: [] }, [], {});
    await once(probe.child, "error");
    await probe.end();
    assert.equal(existsSync(dirname(probe.directory)), false);
});
