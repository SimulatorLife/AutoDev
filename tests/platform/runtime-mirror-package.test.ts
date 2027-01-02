import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { renderRuntimeMirrorPackage } from "@simulatorlife/autodev-runtime/platform/runtime-mirror-package";

/**
The temporary roots this file created, removed when the file's tests end.

A fixture that makes a directory owns it: nothing outside this file reads it,
and a test run leaves the temporary directory as it found it.
*/
const createdRoots: string[] = [];

test.after(() => {
    for (const root of createdRoots) rmSync(root, { recursive: true, force: true });
});

const RUNTIME_PACKAGE = {
    name: "@simulatorlife/autodev-runtime",
    version: "0.0.7",
    type: "module",
    exports: {
        ".": "./src/index.ts",
        "./router/routing": "./src/router/routing.ts",
        "./shared/output": "./src/shared/output.ts"
    }
};

test("the installed manifest keeps the package name and rewrites export targets", () => {
    const manifest = JSON.parse(
        renderRuntimeMirrorPackage({
            runtimePackage: RUNTIME_PACKAGE,
            materialized: new Set(["runtime/src/index.ts", "runtime/src/router/routing.ts", "runtime/src/shared/output.ts"])
        })
    ) as { name: string; type: string; autodevQuotaAuthority: string; exports: Record<string, string> };

    assert.equal(manifest.name, "@simulatorlife/autodev-runtime");
    assert.equal("version" in manifest, false);
    assert.equal(manifest.type, "module");
    assert.equal(manifest.autodevQuotaAuthority, "ingress-v1");
    assert.equal(manifest.exports["./router/routing"], "./router/routing.ts");
    assert.equal(manifest.exports["./shared/output"], "./shared/output.ts");
    assert.equal(manifest.exports["."], "./index.ts");
});

test("the installed manifest exports only the subpaths the installed tree owns", () => {
    const manifest = JSON.parse(
        renderRuntimeMirrorPackage({
            runtimePackage: RUNTIME_PACKAGE,
            materialized: new Set(["runtime/src/router/routing.ts"])
        })
    ) as { exports: Record<string, string> };

    assert.deepEqual(manifest.exports, {
        "./router/routing": "./router/routing.ts"
    });
});

test("the installed manifest rejects an export target outside the Runtime source tree", () => {
    assert.throws(
        () =>
            renderRuntimeMirrorPackage({
                runtimePackage: {
                    name: "@simulatorlife/autodev-runtime",
                    exports: { "./package.json": "./package.json" }
                },
                materialized: new Set<string>()
            }),
        /runtime-package-export-outside-source/
    );
});

test("the installed manifest rejects a package manifest without a name", () => {
    assert.throws(
        () =>
            renderRuntimeMirrorPackage({
                runtimePackage: { exports: {} },
                materialized: new Set<string>()
            }),
        /runtime-package-manifest-missing-name/
    );
});

/**
The failure this guards: the installed tree imported a Runtime module
through the package name while another module imported the same file
relatively. The two imports resolved to different files, the Runtime loaded
two copies of the module, and module-scoped state split across them.
*/
test("a module imported by package name and by path is one module in the installed tree", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-mirror-"));
    createdRoots.push(root);
    const installed = path.join(root, "src");
    mkdirSync(path.join(installed, "router"), { recursive: true });
    writeFileSync(path.join(installed, "router", "routing.ts"), "export const state = { loaded: 0 };\n");
    writeFileSync(
        path.join(installed, "consumer.ts"),
        'import { state as byName } from "@simulatorlife/autodev-runtime/router/routing";\n' +
            'import { state as byPath } from "./router/routing.ts";\n' +
            "export const same = byName === byPath;\n"
    );
    writeFileSync(
        path.join(installed, "package.json"),
        renderRuntimeMirrorPackage({
            runtimePackage: {
                name: "@simulatorlife/autodev-runtime",
                exports: { "./router/routing": "./src/router/routing.ts" }
            },
            materialized: new Set(["runtime/src/router/routing.ts"])
        })
    );

    const consumer = await import(pathToFileURL(path.join(installed, "consumer.ts")).href);
    assert.equal(consumer.same, true, "the installed tree loaded two copies of one Runtime module");
});
