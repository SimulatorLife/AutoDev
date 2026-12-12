import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { PLAYTESTS_GENERIC_ADAPTER_COMMAND } from "@simulatorlife/autodev-core";

import {
    assertAdapterBundleStartsCleanly,
    bundlePlaytestAdapter,
    PLAYTEST_ADAPTER_BASE_IMAGE,
    playtestAdapterDockerfile
} from "../src/cli/playtest-adapter-image.ts";

function temporaryDirectory(t: test.TestContext): string {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-adapter-image-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    return directory;
}

test("the image puts the bundle at the command every approval names, on a digest-pinned base", () => {
    const dockerfile = playtestAdapterDockerfile();
    assert.match(PLAYTEST_ADAPTER_BASE_IMAGE, /^node:[\w.-]+@sha256:[0-9a-f]{64}$/u);
    assert.ok(dockerfile.startsWith(`FROM ${PLAYTEST_ADAPTER_BASE_IMAGE}\n`));
    assert.ok(dockerfile.split("\n").includes(`COPY --chmod=0755 main.js ${PLAYTESTS_GENERIC_ADAPTER_COMMAND[0]!}`));
    assert.match(dockerfile, /^WORKDIR \/workspace$/mu);
});

test("the adapter bundles into one executable module that starts as the adapter alone", async (t) => {
    const bundle = path.join(temporaryDirectory(t), "main.js");
    await bundlePlaytestAdapter(bundle);
    const source = readFileSync(bundle, "utf8");
    assert.ok(source.startsWith("#!/usr/bin/env node\n"));
    // Only Node built-ins stay outside the bundle.
    for (const [, specifier] of source.matchAll(/require\("([^"]+)"\)/gu)) {
        assert.ok(["fs", "path", "util", "worker_threads"].includes(specifier!) || specifier!.startsWith("node:"), specifier);
    }
    assert.doesNotThrow(() => assertAdapterBundleStartsCleanly(bundle));
});

test("a bundle in which another module also runs at startup is refused before it is ever tagged", (t) => {
    const bundle = path.join(temporaryDirectory(t), "main.js");
    writeFileSync(
        bundle,
        'process.stderr.write("Unknown command: \\n");\nprocess.stderr.write("autodev-playtest-adapter: no binding\\n");\nprocess.exitCode = 1;\n'
    );
    assert.throws(() => assertAdapterBundleStartsCleanly(bundle), /did not start as the adapter alone/u);
});
