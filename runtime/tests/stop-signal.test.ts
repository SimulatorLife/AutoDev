import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";

const dataModule = new URL("../../data/src/subprocess.ts", import.meta.url).href;
const stopModule = new URL("../src/shared/stop-signal.ts", import.meta.url).href;

test("a service stopped while it runs a child finishes its own close, however often it is asked", { timeout: 30_000 }, async (t) => {
    const service = spawn(
        process.execPath,
        [
            "--input-type=module",
            "--eval",
            `import { startCommand } from ${JSON.stringify(dataModule)};
            import { onStopSignal } from ${JSON.stringify(stopModule)};
            const child = startCommand(process.execPath, ["--eval", "setInterval(() => {}, 1000)"]);
            const settled = child.wait().catch(() => {});
            onStopSignal(() => {
                process.stdout.write("closing;");
                setTimeout(async () => {
                    child.kill("SIGKILL");
                    await settled;
                    process.stdout.write("closed", () => process.exit(0));
                }, 200);
            });
            process.stdout.write("ready;");`
        ],
        { stdio: ["ignore", "pipe", "inherit"] }
    );
    t.after(() => service.kill("SIGKILL"));
    let output = "";
    service.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString();
        if (["ready;", "ready;closing;"].includes(output)) service.kill("SIGTERM");
    });
    assert.deepEqual(await once(service, "close"), [0, null]);
    assert.equal(output, "ready;closing;closed");
});
