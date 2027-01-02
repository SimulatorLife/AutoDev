import assert from "node:assert/strict";
import {
    chmodSync,
    copyFileSync,
    existsSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
    installCommandCatalogue,
    installedCommandCatalogueDigest,
    installedCommandCataloguePath
} from "@simulatorlife/autodev-runtime/platform/command-catalogue-install";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

/**
A disposable checkout holding the real catalogue, and two empty Runtime homes.
*/
function fixture(): { checkout: string; home: string; codexHome: string; cleanup: () => void } {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-catalogue-install-"));
    const checkout = path.join(root, "checkout");
    const home = path.join(root, "home");
    const codexHome = path.join(root, "codex");
    mkdirSync(path.join(checkout, "config"), { recursive: true });
    mkdirSync(home);
    mkdirSync(codexHome);
    copyFileSync(path.join(repositoryRoot, "config", "commands.json"), path.join(checkout, "config", "commands.json"));
    return {
        checkout,
        home,
        codexHome,
        cleanup: () => rmSync(root, { recursive: true, force: true })
    };
}

/**
A development edit: add a command to the checkout's catalogue.
*/
function addCommand(checkout: string): void {
    const file = path.join(checkout, "config", "commands.json");
    const catalogue = JSON.parse(readFileSync(file, "utf8")) as {
        commands: Record<string, Record<string, unknown>>;
    };
    const { selectors: _selectors, ...status } = catalogue.commands.git_status ?? {};
    catalogue.commands.git_status_short = { ...status, description: "Inspect working tree status briefly.", args: ["status", "--short"] };
    writeFileSync(file, JSON.stringify(catalogue, null, 2));
}

test("an install installs the checkout's catalogue in every Runtime home", () => {
    const { checkout, home, codexHome, cleanup } = fixture();
    try {
        const installed = installCommandCatalogue(checkout, [codexHome, home, codexHome]);
        assert.equal(installed.length, 2);
        const checkoutBytes = readFileSync(path.join(checkout, "config", "commands.json"));
        for (const runtimeHome of [home, codexHome]) {
            const target = installedCommandCataloguePath(runtimeHome);
            assert.deepEqual(readFileSync(target), checkoutBytes);
            assert.equal(installedCommandCatalogueDigest(runtimeHome), installed[0]?.digest);
            if (process.platform !== "win32") assert.equal(statSync(path.dirname(target)).mode & 0o077, 0);
        }
    } finally {
        cleanup();
    }
});

test("a changed checkout catalogue is installed by the next install, and an unchanged one is left alone", () => {
    const { checkout, home, cleanup } = fixture();
    try {
        const [first] = installCommandCatalogue(checkout, [home]);
        const target = installedCommandCataloguePath(home);
        const inode = statSync(target).ino;
        // Reinstalling the same revision does not rewrite the file, so it
        // never revokes a session admitted under it.
        installCommandCatalogue(checkout, [home]);
        assert.equal(statSync(target).ino, inode);

        addCommand(checkout);
        const [second] = installCommandCatalogue(checkout, [home]);
        assert.notEqual(second?.digest, first?.digest);
        assert.equal(installedCommandCatalogueDigest(home), second?.digest);
        assert.match(readFileSync(target, "utf8"), /git_status_short/u);
    } finally {
        cleanup();
    }
});

test("the installed digest uses the backend's protected-file requirements, and an install repairs it", () => {
    const { checkout, home, cleanup } = fixture();
    try {
        const [installed] = installCommandCatalogue(checkout, [home]);
        const target = installedCommandCataloguePath(home);
        chmodSync(target, 0o666);
        assert.equal(installedCommandCatalogueDigest(home), null);
        installCommandCatalogue(checkout, [home]);
        assert.equal(installedCommandCatalogueDigest(home), installed?.digest);
        const alias = path.join(home, "alias.json");
        linkSync(target, alias);
        assert.equal(installedCommandCatalogueDigest(home), null);
        rmSync(alias);
        assert.equal(installedCommandCatalogueDigest(home), installed?.digest);
    } finally {
        cleanup();
    }
});

test("an install never writes the catalogue through a symbolic link", () => {
    const { checkout, home, cleanup } = fixture();
    try {
        const target = installedCommandCataloguePath(home);
        const outside = path.join(checkout, "unrelated.json");
        writeFileSync(outside, "untouched");
        mkdirSync(path.dirname(target));
        symlinkSync(outside, target);
        assert.equal(installedCommandCatalogueDigest(home), null);
        assert.throws(() => installCommandCatalogue(checkout, [home]), /symbolic link/u);
        assert.equal(readFileSync(outside, "utf8"), "untouched");
        rmSync(path.dirname(target), { recursive: true, force: true });
        symlinkSync(path.join(checkout, "config"), path.dirname(target));
        // Even matching bytes through a redirected parent are not an
        // installed revision.
        assert.equal(installedCommandCatalogueDigest(home), null);
        assert.throws(() => installCommandCatalogue(checkout, [home]), /symbolic link/u);
    } finally {
        cleanup();
    }
});

test("a refused second Runtime catalogue destination leaves the first revision untouched", () => {
    const { checkout, home, codexHome, cleanup } = fixture();
    try {
        installCommandCatalogue(checkout, [home]);
        const firstTarget = installedCommandCataloguePath(home);
        const firstBytes = readFileSync(firstTarget);
        const firstInode = statSync(firstTarget).ino;
        const secondTarget = installedCommandCataloguePath(codexHome);
        const outside = path.join(checkout, "unrelated.json");
        writeFileSync(outside, "untouched");
        mkdirSync(path.dirname(secondTarget));
        symlinkSync(outside, secondTarget);
        addCommand(checkout);

        const assertFirstUnchanged = (): void => {
            assert.deepEqual(readFileSync(firstTarget), firstBytes);
            assert.equal(statSync(firstTarget).ino, firstInode);
        };
        assert.throws(() => installCommandCatalogue(checkout, [home, codexHome]), /symbolic link/u);
        assert.equal(readFileSync(outside, "utf8"), "untouched");
        assertFirstUnchanged();

        rmSync(secondTarget);
        mkdirSync(secondTarget);
        assert.throws(() => installCommandCatalogue(checkout, [home, codexHome]), /invalid destination/u);
        assertFirstUnchanged();

        rmSync(path.dirname(secondTarget), { recursive: true });
        symlinkSync(path.join(checkout, "config"), path.dirname(secondTarget));
        assert.throws(() => installCommandCatalogue(checkout, [home, codexHome]), /symbolic link/u);
        assertFirstUnchanged();
    } finally {
        cleanup();
    }
});

test("a writable catalogue directory cannot serve a grant or mutate another installed home", { skip: process.platform === "win32" }, () => {
    const { checkout, home, codexHome, cleanup } = fixture();
    try {
        const [previous] = installCommandCatalogue(checkout, [home, codexHome]);
        const first = installedCommandCataloguePath(home);
        const second = installedCommandCataloguePath(codexHome);
        const firstBytes = readFileSync(first);
        const firstInode = statSync(first).ino;
        const secondDirectory = path.dirname(second);
        chmodSync(secondDirectory, 0o777);
        addCommand(checkout);
        assert.equal(installedCommandCatalogueDigest(codexHome), null);
        assert.throws(() => installCommandCatalogue(checkout, [home, codexHome]), /protected directory/u);
        assert.deepEqual(readFileSync(first), firstBytes);
        assert.equal(statSync(first).ino, firstInode);
        assert.deepEqual(readFileSync(second), firstBytes);
        assert.equal(installedCommandCatalogueDigest(home), previous?.digest);
        chmodSync(secondDirectory, 0o700);
        assert.equal(installedCommandCatalogueDigest(codexHome), previous?.digest);
    } finally {
        cleanup();
    }
});

test("an oversized but valid checkout catalogue cannot revoke either installed revision", () => {
    const { checkout, home, codexHome, cleanup } = fixture();
    try {
        const [previous] = installCommandCatalogue(checkout, [home, codexHome]);
        const first = installedCommandCataloguePath(home);
        const second = installedCommandCataloguePath(codexHome);
        const previousBytes = readFileSync(first);
        const inodes = [statSync(first).ino, statSync(second).ino];
        const source = path.join(checkout, "config", "commands.json");
        const content = readFileSync(source, "utf8");
        // Valid JSON at the installed reader's exact byte limit is still accepted.
        const limit = 1024 * 1024;
        const padded = content + " ".repeat(limit - Buffer.byteLength(content));
        writeFileSync(source, padded + " ");
        assert.throws(() => installCommandCatalogue(checkout, [home, codexHome]), /size limit/u);
        assert.deepEqual(readFileSync(first), previousBytes);
        assert.deepEqual(readFileSync(second), previousBytes);
        assert.deepEqual([statSync(first).ino, statSync(second).ino], inodes);
        assert.equal(installedCommandCatalogueDigest(home), previous?.digest);
        assert.equal(installedCommandCatalogueDigest(codexHome), previous?.digest);
        writeFileSync(source, padded);
        const [next] = installCommandCatalogue(checkout, [home, codexHome]);
        assert.equal(installedCommandCatalogueDigest(home), next?.digest);
        assert.equal(installedCommandCatalogueDigest(codexHome), next?.digest);
    } finally {
        cleanup();
    }
});

test("an invalid checkout catalogue is never installed", () => {
    const { checkout, home, cleanup } = fixture();
    try {
        writeFileSync(
            path.join(checkout, "config", "commands.json"),
            JSON.stringify({
                version: 1,
                commands: { x: { executable: "sh", shell: true } }
            })
        );
        assert.throws(() => installCommandCatalogue(checkout, [home]));
        assert.equal(existsSync(installedCommandCataloguePath(home)), false);
    } finally {
        cleanup();
    }
});

test("a checkout catalogue that declares a command twice is never installed", () => {
    const { checkout, home, cleanup } = fixture();
    try {
        const file = path.join(checkout, "config", "commands.json");
        // A reader of the text sees the first `git_status`; JSON.parse alone
        // would grant the second.
        writeFileSync(
            file,
            readFileSync(file, "utf8").replace(
                '"commands": {',
                () =>
                    `"commands": {\n    "git_status": ${JSON.stringify({
                        description: "Inspect working tree status.",
                        executable: "git",
                        args: ["status"],
                        timeoutMs: 15_000,
                        executionClass: "validation",
                        concurrency: "exclusive"
                    })},`
            )
        );
        assert.throws(() => installCommandCatalogue(checkout, [home]), /more than once/u);
        assert.equal(existsSync(installedCommandCataloguePath(home)), false);
    } finally {
        cleanup();
    }
});
