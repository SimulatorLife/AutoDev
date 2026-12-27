import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { generateRepositoryRulesync } from "../src/platform/install-materializer.ts";
import { readRepositoryInstallCache } from "../src/platform/runtime-files.ts";

function repositoryFixture(t: TestContext): string {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-rulesync-check-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(path.join(root, ".git"));
    mkdirSync(path.join(root, ".rulesync", "commands"), { recursive: true });
    const pinnedModules = path.resolve(import.meta.dirname, "../../node_modules");
    const modules = path.join(root, "node_modules");
    mkdirSync(path.join(modules, ".bin"), { recursive: true });
    symlinkSync(path.join(pinnedModules, "rulesync"), path.join(modules, "rulesync"), "junction");
    symlinkSync(path.join(pinnedModules, ".bin", "rulesync"), path.join(modules, ".bin", "rulesync"));
    writeFileSync(
        path.join(root, "rulesync.jsonc"),
        JSON.stringify({ targets: { claudecode: ["commands"] }, outputRoots: { claudecode: ["."] }, global: false })
    );
    writeFileSync(path.join(root, ".rulesync", "commands", "fixture.md"), '---\ntargets: ["*"]\n---\n\nFixture.\n');
    generateRepositoryRulesync(root);
    return root;
}

test("a successful repository projection check does not publish or refresh an installation receipt", (t) => {
    const root = repositoryFixture(t);
    const cache = path.join(root, ".git", "autodev-install-cache.json");
    const output = path.join(root, ".claude", "commands", "fixture.md");
    const lock = path.join(root, "rulesync.lock");
    const expectedOutput = readFileSync(output);
    const expectedLock = '{"lockfileVersion":1,"sources":{}}\n';
    writeFileSync(lock, expectedLock);
    rmSync(cache);
    generateRepositoryRulesync(root, { check: true });
    assert.equal(existsSync(cache), false);
    const priorReceipt = '{"schema":"autodev-install-cache-v1","rulesyncGenerate":"prior"}\n';
    writeFileSync(cache, priorReceipt);
    generateRepositoryRulesync(root, { check: true });
    assert.equal(readFileSync(cache, "utf8"), priorReceipt);
    assert.equal(readFileSync(lock, "utf8"), expectedLock);
    assert.deepEqual(readFileSync(output), expectedOutput);
    writeFileSync(output, "stale output\n");
    assert.throws(() => generateRepositoryRulesync(root, { check: true }), /not up to date/u);
    assert.equal(readFileSync(cache, "utf8"), priorReceipt);
    assert.equal(readFileSync(lock, "utf8"), expectedLock);
    assert.equal(readFileSync(output, "utf8"), "stale output\n");
});

test("a matching generation receipt never substitutes for frozen source installation evidence", (t) => {
    const root = repositoryFixture(t);
    const cache = path.join(root, ".git", "autodev-install-cache.json");
    const fixtureCli = path.join(root, "node_modules", ".bin", "rulesync");
    const calls = path.join(root, "frozen-calls.log");
    const refuse = path.join(root, "refuse-frozen");
    // The projection is still produced by the actual pinned Rulesync package.
    // Only install is intercepted by this fixture, so it cannot fetch sources.
    rmSync(fixtureCli);
    writeFileSync(
        fixtureCli,
        `#!/bin/sh
printf '%s\n' "$*" >> "$PWD/frozen-calls.log"
test "$*" = "install --frozen --silent" || exit 88
test ! -e "$PWD/refuse-frozen" || exit 77
`,
        { mode: 0o700 }
    );
    writeFileSync(path.join(root, "rulesync.lock"), '{"lockfileVersion":1,"sources":{}}\n');
    generateRepositoryRulesync(root);
    assert.equal(readFileSync(calls, "utf8"), "install --frozen --silent\n");
    const full = readRepositoryInstallCache(root);
    assert.ok(full.rulesyncInstallFingerprint);
    assert.ok(full.rulesyncGenerate);

    // A generation-only cache entry mirrors the old poisoned check receipt.
    // A valid generation fingerprint still must not skip the frozen owner.
    const generationOnly = { schema: full.schema, rulesyncGenerate: full.rulesyncGenerate };
    writeFileSync(cache, JSON.stringify(generationOnly));
    generateRepositoryRulesync(root);
    assert.equal(readFileSync(calls, "utf8"), "install --frozen --silent\ninstall --frozen --silent\n");
    assert.ok(readRepositoryInstallCache(root).rulesyncInstallFingerprint);
    generateRepositoryRulesync(root);
    assert.equal(readFileSync(calls, "utf8"), "install --frozen --silent\n".repeat(2));

    writeFileSync(cache, JSON.stringify(generationOnly));
    writeFileSync(refuse, "");
    assert.throws(() => generateRepositoryRulesync(root));
    assert.deepEqual(readRepositoryInstallCache(root), generationOnly);
    assert.equal(readFileSync(calls, "utf8"), "install --frozen --silent\n".repeat(3));
});
