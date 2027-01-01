import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { enableRuntimeCompileCache } from "../src/shared/compile-cache.ts";

const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CLI_ENTRYPOINT = path.join(REPOSITORY_ROOT, "runtime", "src", "cli", "autodev.ts");
const HARNESS_PRELOAD = path.join(REPOSITORY_ROOT, "runtime", "tests", "support", "isolate-autodev-state.ts");

/**
Every file the compile cache wrote, in the directory the cache was given.
*/
function cacheEntries(directory: string): string[] {
    if (!existsSync(directory)) return [];
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? cacheEntries(path.join(directory, entry.name)) : [path.join(directory, entry.name)]
    );
}

test("the compile cache reports that it is in use, and enabling it twice is not a failure", () => {
    const status = enableRuntimeCompileCache();
    assert.ok(status === "enabled" || status === "already-enabled", `the cache is in use, not ${status}`);
    assert.equal(enableRuntimeCompileCache(), "already-enabled");
});

test("the command line compiles through the cache, so the cache holds what it compiled", () => {
    const cacheDirectory = mkdtempSync(path.join(tmpdir(), "autodev-compile-cache-"));
    try {
        const result = spawnSync(process.execPath, [CLI_ENTRYPOINT, "--help"], {
            cwd: REPOSITORY_ROOT,
            env: { ...process.env, NODE_COMPILE_CACHE: cacheDirectory },
            encoding: "utf8"
        });
        assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
        assert.ok(cacheEntries(cacheDirectory).length > 0, "a command line run leaves the compiled modules it produced in the cache");
    } finally {
        rmSync(cacheDirectory, { recursive: true, force: true });
    }
});

/**
What a process that imports a module loads, before it does anything.
*/
function loadedModules(modulePath: string): string[] {
    const program = `
        import { registerHooks } from "node:module";
        const loaded = [];
        registerHooks({ load(url, context, nextLoad) { loaded.push(url); return nextLoad(url, context); } });
        await import(${JSON.stringify(`./${modulePath}`)});
        process.stdout.write(JSON.stringify(loaded), () => process.exit(0));
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", program], {
        cwd: REPOSITORY_ROOT,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024
    });
    assert.equal(result.status, 0, result.stderr);
    const loaded = JSON.parse(result.stdout) as string[];
    assert.ok(
        loaded.some((url) => url.endsWith(modulePath)),
        "the load is observed"
    );
    return loaded;
}

test("commands and Router workers start without the code graph engine or the TypeScript compiler", () => {
    // The engine is over 500 files and the compiler over 9 MB. Every start would
    // read them; from a cold disk that alone can outlast the wait for it.
    for (const entry of ["runtime/src/operations/autodev.ts", "runtime/src/router/server-api.ts"]) {
        const heavy = loadedModules(entry).filter((url) => url.includes("codegraph-core") || /\/typescript\/lib\//u.test(url));
        assert.deepEqual(heavy, [], entry);
    }
});

test("the test harness gives every process it starts the same compile cache", () => {
    const cacheDirectory = process.env.NODE_COMPILE_CACHE;
    assert.ok(cacheDirectory, "the harness names the compile cache its processes share");
    const child = spawnSync(process.execPath, ["-e", "process.stdout.write(process.env.NODE_COMPILE_CACHE ?? '')"], {
        env: { ...process.env },
        encoding: "utf8"
    });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, cacheDirectory, "a process the harness starts inherits the same cache");
});

test("the test harness takes the compile cache of a finished process with it", () => {
    const environment = { ...process.env };
    delete environment.NODE_COMPILE_CACHE;
    const child = spawnSync(process.execPath, ["--import", HARNESS_PRELOAD, "-e", "process.stdout.write(process.env.NODE_COMPILE_CACHE ?? '')"], {
        env: environment,
        encoding: "utf8"
    });
    assert.equal(child.status, 0, child.stderr);
    const childCacheDirectory = path.join(tmpdir(), `autodev-test-compile-cache-${process.pid}`);
    assert.equal(child.stdout, childCacheDirectory, "the child names a cache of its own");
    assert.equal(existsSync(childCacheDirectory), false, "the child took its compile cache with it");
});
