import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const RUNTIME_SOURCE = path.resolve(import.meta.dirname, "../src");

/**
Every module a process loads when it starts from `entry`, Node's own excluded.
*/
function loadedModules(entry: string): string[] {
    const listing = `
        import { registerHooks } from "node:module";
        const loaded = new Set();
        registerHooks({ resolve(specifier, context, next) { const found = next(specifier, context); loaded.add(found.url); return found; } });
        await import(${JSON.stringify(pathToFileURL(path.join(RUNTIME_SOURCE, entry)).href)});
        process.stdout.write(JSON.stringify([...loaded].filter((url) => !url.startsWith("node:"))));
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", listing], { cwd: RUNTIME_SOURCE, encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as string[];
}

// Two processes start for every command, so what they import is latency every
// command pays, however small its own work is.
test("the executor gate loads nothing but itself and the entry-point check", () => {
    assert.deepEqual(
        loadedModules("mcp/executor-gate.ts").map((url) => path.basename(url)),
        ["executor-gate.ts", "entry-point.ts"]
    );
});

test("the command supervisor loads no schema library, Core or file-configuration module", () => {
    const loaded = loadedModules("mcp/command-supervisor.ts");
    assert.ok(loaded.some((url) => url.endsWith("/command-process-tree.ts")));
    assert.deepEqual(
        loaded.filter((url) => /\/node_modules\/zod\/|\/core\/src\/|\/data\/src\/files\//u.test(url)),
        []
    );
});

// A session's first call to an AutoDev tool waits for this whole import.
test("the AutoDev operation tree starts without the browser library", () => {
    const loaded = loadedModules("operations/autodev.ts");
    assert.ok(loaded.some((url) => url.endsWith("/visual-browser-driver.ts")));
    assert.deepEqual(
        loaded.filter((url) => url.includes("/node_modules/playwright-core/")),
        []
    );
});
