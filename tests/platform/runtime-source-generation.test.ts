import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
    chmodSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    rmSync,
    symlinkSync,
    unlinkSync,
    utimesSync,
    writeFileSync
} from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { compareStrings } from "@simulatorlife/autodev-core";
import { checkRuntimeSourceGeneration } from "@simulatorlife/autodev-runtime/platform/install-check";
import {
    ensureIngressControlSecret,
    ingressGenerationsStateFile,
    ingressSocketDirectory,
    readIngressControlSecret
} from "@simulatorlife/autodev-runtime/platform/install-state";
import {
    currentRuntimeSourceGeneration,
    GENERATION_RETENTION_MS,
    materializeRuntimeSourceGeneration,
    resolveProtectedRuntimeGenerations
} from "@simulatorlife/autodev-runtime/platform/runtime-source-generation";

import {
    isRuntimeSourceGenerationName,
    isRuntimeSourceGenerationNameMatchingTree,
    readVerifiedRuntimeRelease,
    resolveRuntimeWorkerRelease,
    runtimeSourceGenerationName,
    type RuntimeSourceTree
} from "../../runtime/src/shared/runtime-source-release.ts";
import { createRouterIngressTemporaryDirectory } from "../support/test-helpers.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

function codexHome(): string {
    return createRouterIngressTemporaryDirectory("gen-");
}

function makeCodexHomeWritable(directory: string): void {
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
        if (entry.isDirectory()) makeCodexHomeWritable(path.join(directory, entry.name));
    }
    chmodSync(directory, 0o755);
}

function removeCodexHome(home: string): void {
    makeCodexHomeWritable(home);
    rmSync(home, { recursive: true, force: true });
}

function tree(files: Record<string, string>, nodeModules = "/nonexistent/node_modules"): RuntimeSourceTree {
    return { files: new Map(Object.entries(files)), nodeModules };
}

function generations(home: string): string[] {
    return readdirSync(home)
        .filter((name) => name.startsWith(".src-"))
        .sort(compareStrings);
}

test("an install publishes the tree as a generation and points src at it", () => {
    const home = codexHome();
    const result = materializeRuntimeSourceGeneration(
        home,
        tree({
            "router/server.ts": "export const v = 1;\n",
            "package.json": "{}\n"
        }),
        1000
    );

    assert.equal(result.swapped, true);
    assert.equal(readlinkSync(path.join(home, "src")), result.generation);
    assert.equal(currentRuntimeSourceGeneration(home), result.generation);
    assert.equal(readFileSync(path.join(home, "src", "router", "server.ts"), "utf8"), "export const v = 1;\n");
    assert.equal(readlinkSync(path.join(home, "src", "node_modules")), "/nonexistent/node_modules");
    assert.equal(lstatSync(path.join(home, "src", "package.json")).mode & 0o777, 0o444);
    assert.deepEqual(generations(home), [result.generation]);
});

test("an install of the tree that is already current changes nothing", () => {
    const home = codexHome();
    const files = { "a.ts": "export const a = 1;\n" };
    const first = materializeRuntimeSourceGeneration(home, tree(files), 1000);
    const linkBefore = lstatSync(path.join(home, "src"));

    const second = materializeRuntimeSourceGeneration(home, tree(files), 2000);

    assert.equal(second.generation, first.generation);
    assert.equal(second.swapped, false);
    assert.equal(lstatSync(path.join(home, "src")).ino, linkBefore.ino);
    assert.deepEqual(generations(home), [first.generation]);
});

test("a corrupt current generation is preserved while a verified incarnation is published", async () => {
    const home = codexHome();
    const dependencies = path.join(home, ".deps-0123456789abcdef", "node_modules");
    mkdirSync(dependencies, { recursive: true });
    const source = tree(
        {
            "router/ingress-main.ts": "export const ingress = true;\n",
            "router/server.ts": "export const v = 1;\n",
            "package.json": JSON.stringify({ name: "@simulatorlife/autodev-runtime", type: "module" }) + "\n"
        },
        dependencies
    );
    const published = materializeRuntimeSourceGeneration(home, source, 1000);
    const serverFile = path.join(home, published.generation, "router", "server.ts");
    assert.equal(lstatSync(serverFile).mode & 0o777, 0o444);
    assert.equal(lstatSync(path.join(home, published.generation)).mode & 0o777, 0o555);
    chmodSync(serverFile, 0o644);
    writeFileSync(serverFile, "tampered\n");

    const repaired = materializeRuntimeSourceGeneration(home, source, 2000);
    assert.notEqual(repaired.generation, published.generation);
    assert.match(repaired.generation, new RegExp("^" + published.generation + "-[a-f0-9]{16}$", "u"));
    assert.equal(readFileSync(serverFile, "utf8"), "tampered\n");
    assert.equal(readlinkSync(path.join(home, "src")), repaired.generation);
    assert.equal(isRuntimeSourceGenerationName(repaired.generation), true);
    assert.equal(isRuntimeSourceGenerationNameMatchingTree(repaired.generation, source), true);
    const wrongContentName = published.generation.slice(0, -1) + (published.generation.endsWith("0") ? "1" : "0");
    assert.equal(isRuntimeSourceGenerationNameMatchingTree(wrongContentName + "-0123456789abcdef", source), false);
    const repeated = materializeRuntimeSourceGeneration(home, source, 3000);
    assert.equal(repeated.generation, repaired.generation);
    assert.equal(repeated.swapped, false);
    assert.equal(checkRuntimeSourceGeneration(home, source).generation, true);

    const release = await resolveRuntimeWorkerRelease(home, path.join(home, "src", "router", "server.ts"));
    assert.equal(release.name, repaired.generation);
    const verified = await readVerifiedRuntimeRelease(release);
    assert.equal(runtimeSourceGenerationName(verified), published.generation);
    assert.equal(verified.files.get("router/server.ts")?.toString(), "export const v = 1;\n");
});

test("an invalid unprotected generation is rebuilt under its content address", () => {
    const home = codexHome();
    const originalTree = tree({ "router/server.ts": "export const v = 1;\n", "package.json": "{}\n" });
    const original = materializeRuntimeSourceGeneration(home, originalTree, 1000);
    const current = materializeRuntimeSourceGeneration(home, tree({ "router/server.ts": "export const v = 2;\n", "package.json": "{}\n" }), 2000);
    const serverFile = path.join(home, original.generation, "router", "server.ts");
    chmodSync(serverFile, 0o644);
    writeFileSync(serverFile, "tampered\n");

    const repaired = materializeRuntimeSourceGeneration(home, originalTree, 3000, new Set([current.generation]));

    assert.equal(repaired.generation, original.generation);
    assert.equal(repaired.swapped, true);
    assert.equal(readFileSync(path.join(home, "src", "router", "server.ts"), "utf8"), "export const v = 1;\n");
});

test("the generation name covers file paths, contents and the node_modules link", () => {
    const base = runtimeSourceGenerationName(tree({ "a.ts": "1" }));
    assert.notEqual(runtimeSourceGenerationName(tree({ "a.ts": "2" })), base);
    assert.notEqual(runtimeSourceGenerationName(tree({ "b.ts": "1" })), base);
    assert.notEqual(runtimeSourceGenerationName(tree({ "a.ts": "1" }, "/other/node_modules")), base);
    assert.equal(runtimeSourceGenerationName(tree({ "a.ts": "1" })), base);
});

test("changed content swaps src to a new generation and keeps the replaced one", () => {
    const home = codexHome();
    const first = materializeRuntimeSourceGeneration(home, tree({ "a.ts": "export const v = 1;\n" }), 1000);
    const second = materializeRuntimeSourceGeneration(home, tree({ "a.ts": "export const v = 2;\n" }), 2000);

    assert.notEqual(second.generation, first.generation);
    assert.equal(second.swapped, true);
    assert.equal(readlinkSync(path.join(home, "src")), second.generation);
    assert.deepEqual(generations(home), [first.generation, second.generation].sort(compareStrings));
    // The replaced generation's mtime is when it stopped being current.
    assert.equal(lstatSync(path.join(home, first.generation)).mtimeMs, 2000);
});

test("a plain src directory from an earlier install is moved aside as a generation", () => {
    const home = codexHome();
    mkdirSync(path.join(home, "src", "router"), { recursive: true });
    writeFileSync(path.join(home, "src", "router", "old.ts"), "old\n");

    const result = materializeRuntimeSourceGeneration(home, tree({ "router/new.ts": "new\n" }), 5000);

    assert.equal(lstatSync(path.join(home, "src")).isSymbolicLink(), true);
    assert.equal(readlinkSync(path.join(home, "src")), result.generation);
    const retired = generations(home).filter((name) => name !== result.generation);
    assert.deepEqual(retired, [".src-directory-5000"]);
    assert.equal(readFileSync(path.join(home, retired[0]!, "router", "old.ts"), "utf8"), "old\n");
});

test("generations past their retention, and abandoned builds, are collected", () => {
    const home = codexHome();
    const old = materializeRuntimeSourceGeneration(home, tree({ "a.ts": "1" }), 0);
    const recent = materializeRuntimeSourceGeneration(home, tree({ "a.ts": "2" }), 10 * DAY_MS);
    // Abandoned by a process that no longer exists.
    const deadPid = 2_147_483_646;
    mkdirSync(path.join(home, `.src-feedface.tmp-${deadPid}`));
    writeFileSync(path.join(home, `src.swap-${deadPid}`), "");
    // In progress in a live process.
    mkdirSync(path.join(home, `.src-cafef00d.tmp-${process.pid}`));

    const now = 10 * DAY_MS + GENERATION_RETENTION_MS - 1;
    const current = materializeRuntimeSourceGeneration(home, tree({ "a.ts": "3" }), now);

    // `old` was replaced on day 10, within the retention; nothing replaced is
    // old enough yet.
    assert.deepEqual([...current.collected].sort(compareStrings), [`.src-feedface.tmp-${deadPid}`, `src.swap-${deadPid}`]);
    assert.ok(generations(home).includes(old.generation));
    assert.ok(generations(home).includes(recent.generation));
    assert.ok(generations(home).includes(`.src-cafef00d.tmp-${process.pid}`));

    const later = materializeRuntimeSourceGeneration(home, tree({ "a.ts": "3" }), 10 * DAY_MS + GENERATION_RETENTION_MS + 1);
    assert.deepEqual(later.collected, [old.generation]);
    assert.ok(generations(home).includes(current.generation));
    assert.ok(generations(home).includes(recent.generation));
});

test("the current generation is never collected, however old", () => {
    const home = codexHome();
    const only = materializeRuntimeSourceGeneration(home, tree({ "a.ts": "1" }), 0);
    utimesSync(path.join(home, only.generation), new Date(0), new Date(0));

    const result = materializeRuntimeSourceGeneration(home, tree({ "a.ts": "1" }), 100 * DAY_MS);

    assert.deepEqual(result.collected, []);
    assert.deepEqual(generations(home), [only.generation]);
});

/**
The failure this guards: an install rewrote the installed tree file by file,
and a bridge that started mid-install loaded an updated module beside an old
one -- `ERR_PACKAGE_PATH_NOT_EXPORTED` or a missing export. A process started
through `src` must keep importing from the generation it started on, even
when an install swaps `src` before its next import.
*/
test("a process started before a swap keeps importing from its own generation", async () => {
    const home = codexHome();
    const entry = [
        String.raw`process.stdout.write('ready\n');`,
        "process.stdin.once('data', async () => {",
        "  const { version } = await import('./lazy.ts');",
        "  process.stdout.write(`${version}\\n`);",
        "});"
    ].join("\n");
    materializeRuntimeSourceGeneration(home, tree({ "main.ts": entry, "lazy.ts": "export const version = 'one';\n" }), 1000);

    const child = spawn(process.execPath, [path.join(home, "src", "main.ts")], {
        stdio: ["pipe", "pipe", "inherit"]
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
        output += chunk;
    });
    while (!output.includes("ready")) await once(child.stdout, "data");

    materializeRuntimeSourceGeneration(
        home,
        tree({
            "main.ts": entry,
            "lazy.ts": "export const version = 'two';\n"
        }),
        2000
    );
    child.stdin.end("go\n");
    await once(child, "exit");

    assert.equal(output, "ready\none\n");
    // A process started after the swap gets the new generation.
    const fresh = execFileSync(
        process.execPath,
        [
            "--input-type=module",
            "-e",
            `const m = await import(${JSON.stringify(path.join(home, "src", "lazy.ts"))}); process.stdout.write(m.version);`
        ],
        { encoding: "utf8" }
    );
    assert.equal(fresh, "two");
});

test("install-check verifies the generation symlink, package.json and node_modules link", () => {
    const home = codexHome();
    const closure = path.join(home, ".deps-0123456789abcdef", "node_modules");
    mkdirSync(closure, { recursive: true });
    const expected = tree(
        {
            "router/server.ts": "export const v = 1;\n",
            "package.json": '{\n  "name": "x"\n}\n'
        },
        closure
    );
    const published = materializeRuntimeSourceGeneration(home, expected, 1000);

    assert.deepEqual(checkRuntimeSourceGeneration(home, expected), {
        generation: true,
        manifest: true,
        nodeModules: true
    });

    // Drifted package.json inside the current generation fails the manifest check.
    const packagePath = path.join(home, "src", "package.json");
    chmodSync(packagePath, 0o644);
    writeFileSync(packagePath, "{}\n");
    assert.deepEqual(checkRuntimeSourceGeneration(home, expected), {
        generation: true,
        manifest: false,
        nodeModules: true
    });

    // Drifted node_modules link inside the current generation fails the link check.
    writeFileSync(packagePath, '{\n  "name": "x"\n}\n');
    chmodSync(path.join(home, published.generation), 0o755);
    unlinkSync(path.join(home, "src", "node_modules"));
    symlinkSync("/wrong/node_modules", path.join(home, "src", "node_modules"));
    assert.deepEqual(checkRuntimeSourceGeneration(home, expected), {
        generation: true,
        manifest: true,
        nodeModules: false
    });

    // Pointing src at a different generation fails the generation check.
    unlinkSync(path.join(home, "src"));
    symlinkSync(".src-deadbeefcafef00d", path.join(home, "src"));
    assert.deepEqual(checkRuntimeSourceGeneration(home, expected), {
        generation: false,
        manifest: false,
        nodeModules: false
    });
});

test("a process started through the generation symlink satisfies isEntryPoint", () => {
    const home = codexHome();
    try {
        const entryPointUrl = pathToFileURL(path.resolve(import.meta.dirname, "../../runtime/src/shared/entry-point.ts")).href;
        const entrySource = [
            `import { isEntryPoint } from ${JSON.stringify(entryPointUrl)};`,
            `process.stdout.write(String(isEntryPoint(import.meta.url)));`
        ].join("\n");
        materializeRuntimeSourceGeneration(home, tree({ "router/server.ts": entrySource }), 1000);

        const output = execFileSync(process.execPath, [path.join(home, "src", "router", "server.ts")], { encoding: "utf8" });
        assert.equal(output, "true");
    } finally {
        removeCodexHome(home);
    }
});

test("protected live and rollback generations are never garbage-collected regardless of age", () => {
    const home = codexHome();
    try {
        const oldest = materializeRuntimeSourceGeneration(home, tree({ "router/server.ts": "export const v = 1;\n" }), 1000);
        const second = materializeRuntimeSourceGeneration(home, tree({ "router/server.ts": "export const v = 2;\n" }), 2000);
        const stateFile = ingressGenerationsStateFile(home);
        mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
        writeFileSync(stateFile, JSON.stringify({ protectedReleases: [oldest.generation] }), { mode: 0o600 });
        assert.ok(resolveProtectedRuntimeGenerations(home).has(oldest.generation));

        const thirdTree = tree({ "router/server.ts": "export const v = 3;\n" });
        const third = materializeRuntimeSourceGeneration(home, thirdTree, 3000 + GENERATION_RETENTION_MS * 2);
        // `second` was replaced just now, so its retention starts here; the
        // protected `oldest` is long past its retention and still kept.
        assert.deepEqual(third.collected, []);

        const later = materializeRuntimeSourceGeneration(
            home,
            thirdTree,
            3000 + GENERATION_RETENTION_MS * 4,
            new Set() // An install may have read its initial protection snapshot before cutover.
        );
        assert.deepEqual(later.collected, [second.generation]);
        assert.ok(readdirSync(home).includes(oldest.generation));
    } finally {
        removeCodexHome(home);
    }
});

test("generation collection fails closed on an unreadable protection snapshot", () => {
    const home = codexHome();
    try {
        const old = materializeRuntimeSourceGeneration(home, tree({ "a.ts": "1" }), 0);
        const currentTree = tree({ "a.ts": "2" });
        const current = materializeRuntimeSourceGeneration(home, currentTree, 1000);
        const stateFile = ingressGenerationsStateFile(home);
        mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
        const now = 1000 + GENERATION_RETENTION_MS * 2;
        for (const invalid of ["{", "{}", JSON.stringify({ protectedReleases: [old.generation, null] })]) {
            writeFileSync(stateFile, invalid, { mode: 0o600 });
            assert.ok(resolveProtectedRuntimeGenerations(home).has(old.generation));
            const result = materializeRuntimeSourceGeneration(home, currentTree, now, new Set());
            assert.deepEqual(result.collected, []);
            assert.ok(generations(home).includes(old.generation));
        }
        writeFileSync(stateFile, JSON.stringify({ protectedReleases: [current.generation] }), { mode: 0o600 });
        assert.deepEqual(materializeRuntimeSourceGeneration(home, currentTree, now).collected, [old.generation]);
    } finally {
        removeCodexHome(home);
    }
});

test("ensureIngressControlSecret provisions mode 0700 dir, 0600 secret, and supports rotation", async () => {
    const home = codexHome();
    try {
        const first = await ensureIngressControlSecret(home);
        assert.equal(first.created, true);
        assert.equal(first.rotated, false);
        assert.ok(first.token.length >= 64);
        assert.equal(readIngressControlSecret(home), first.token);

        const idempotent = await ensureIngressControlSecret(home);
        assert.equal(idempotent.created, false);
        assert.equal(idempotent.rotated, false);
        assert.equal(idempotent.token, first.token);

        const rotated = await ensureIngressControlSecret(home, { rotate: true });
        assert.equal(rotated.rotated, true);
        assert.notEqual(rotated.token, first.token);
        assert.equal(readIngressControlSecret(home), rotated.token);
        assert.equal(lstatSync(path.dirname(rotated.tokenFile)).mode & 0o777, 0o700);
        assert.equal(lstatSync(rotated.tokenFile).mode & 0o777, 0o600);
    } finally {
        rmSync(ingressSocketDirectory(home), { recursive: true, force: true });
        removeCodexHome(home);
    }
});

test("ingress credential reads and rotation refuse a linked token file", async () => {
    const home = codexHome();
    try {
        const { token, tokenFile } = await ensureIngressControlSecret(home);
        const external = path.join(home, "external-token");
        writeFileSync(external, token, { mode: 0o600 });
        unlinkSync(tokenFile);
        symlinkSync(external, tokenFile);

        assert.equal(readIngressControlSecret(home), null);
        await assert.rejects(ensureIngressControlSecret(home, { rotate: true }), /private regular file/u);
        assert.equal(readFileSync(external, "utf8"), token);
        assert.equal(readlinkSync(tokenFile), external);
    } finally {
        rmSync(ingressSocketDirectory(home), { recursive: true, force: true });
        removeCodexHome(home);
    }
});
