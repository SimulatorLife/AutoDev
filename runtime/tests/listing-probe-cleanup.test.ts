import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { discoverCopilotModels } from "../src/providers/copilot-models.ts";
import { discoverMiniMaxModels } from "../src/providers/model-discovery.ts";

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
                    if (existsSync(receipt)) rmSync(readFileSync(receipt, "utf8"), { recursive: true, force: true });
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
                    assert.equal(existsSync(readFileSync(receipt, "utf8")), true);
                } else {
                    await discovery;
                    assert.equal(existsSync(readFileSync(receipt, "utf8")), false);
                }
            }
        );
    }
}
