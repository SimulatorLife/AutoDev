import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runInstallCheck } from "@simulatorlife/autodev-runtime/platform/install-check";
import { installCommandOptionsSchema, runInstallCommand } from "@simulatorlife/autodev-runtime/platform/install-command";

import { readNodeRuntimeRange } from "../../runtime/src/config/node-runtime.ts";
import { withTemporaryDirectory } from "../support/test-helpers.ts";

test("installer preflights read the repository range before touching installation state", async () => {
    const repositoryRoot = mkdtempSync(join(tmpdir(), "autodev-node-preflight-"));
    try {
        writeFileSync(join(repositoryRoot, "package.json"), JSON.stringify({ engines: { node: ">=100.0.0 <101" } }));
        const home = join(repositoryRoot, "home");
        const options = { repositoryRoot, home, codexHome: join(home, ".codex") };
        for (const run of [
            () => runInstallCommand(installCommandOptionsSchema.parse({ materializeOnly: true }), options),
            () => runInstallCheck(options)
        ]) {
            await assert.rejects(async () => run(), /requires Node\.js >=100\.0\.0 <101 \(package\.json engines\.node\)/u);
            assert.equal(existsSync(home), false);
        }
    } finally {
        rmSync(repositoryRoot, { recursive: true, force: true });
    }
});

test("the supported Node range rejects malformed policy and honors prereleases", () =>
    withTemporaryDirectory((repositoryRoot) => {
        const manifest = join(repositoryRoot, "package.json");
        for (const node of [undefined, "", "not a version range"]) {
            writeFileSync(manifest, JSON.stringify({ engines: { node } }));
            assert.throws(() => readNodeRuntimeRange(repositoryRoot), /engines\.node/u);
        }
        writeFileSync(manifest, JSON.stringify({ engines: { node: ">=26.13.1 <27" } }));
        const range = readNodeRuntimeRange(repositoryRoot);
        assert.equal(range.test("26.13.0"), false);
        assert.equal(range.test("26.13.1"), true);
        assert.equal(range.test("26.14.0-rc.1"), false);
        assert.equal(range.test("26.14.0"), true);
        assert.equal(range.test("27.0.0"), false);
    }));
