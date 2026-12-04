import assert from "node:assert/strict";
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { doesRunNatively, executableArch, hostArch, resolveServiceNode } from "@simulatorlife/autodev-runtime/platform/host-arch";

import { withTemporaryDirectory } from "../support/test-helpers.ts";
import { executableHeader } from "./executable-header.ts";

function writeExecutable(directory: string, name: string, header: Buffer): string {
    const file = join(directory, name);
    writeFileSync(file, header);
    chmodSync(file, 0o755);
    return file;
}

test("a Rosetta process on Apple Silicon still reports the machine as arm64", () => {
    assert.equal(
        hostArch("darwin", "x64", () => true),
        "arm64",
        "process.arch is x64 under Rosetta; choosing binaries by it picks Intel builds"
    );
    assert.equal(
        hostArch("darwin", "x64", () => false),
        "amd64"
    );
    assert.equal(
        hostArch("linux", "arm64", () => false),
        "arm64"
    );
    assert.equal(
        hostArch("linux", "x64", () => false),
        "amd64"
    );
    assert.throws(() => hostArch("linux", "ia32", () => false), /unsupported/);
});

test("executable architecture is read from the Mach-O or ELF header", () =>
    withTemporaryDirectory((directory) => {
        for (const [arch, expected] of [
            ["arm64", "arm64"],
            ["amd64", "amd64"],
            ["universal", "universal"],
            ["elf-arm64", "arm64"],
            ["elf-amd64", "amd64"]
        ] as const) {
            const header = executableHeader(arch);
            const executable = writeExecutable(directory, arch, header);
            assert.equal(executableArch(executable), expected, arch);
        }
        const script = writeExecutable(directory, "script", Buffer.from("#!/bin/sh\n"));
        assert.equal(executableArch(script), null);
        assert.equal(executableArch(join(directory, "missing")), null);
    }));

test("a universal binary runs natively on either architecture", () =>
    withTemporaryDirectory((directory) => {
        const universal = writeExecutable(directory, "universal", executableHeader("universal"));
        assert.equal(doesRunNatively(universal, "arm64"), true);
        assert.equal(doesRunNatively(universal, "amd64"), true);
        const intel = writeExecutable(directory, "intel", executableHeader("amd64"));
        assert.equal(doesRunNatively(intel, "arm64"), false);
    }));

function writeNodeProbe(directory: string, name: string, executable: string, version: string): string {
    const probe = writeExecutable(directory, name, Buffer.from('#!/bin/sh\nexec /bin/cat "$0.json"\n'));
    writeFileSync(probe + ".json", JSON.stringify({ executable, version }));
    return probe;
}

test("service Node pins a supported binary and prefers native architecture", () =>
    withTemporaryDirectory((directory) => {
        writeFileSync(join(directory, "package.json"), JSON.stringify({ engines: { node: ">=26.13.1 <27" } }));
        const intel = writeExecutable(directory, "intel-binary", executableHeader("amd64"));
        const native = writeExecutable(directory, "native-binary", executableHeader("arm64"));
        const emulated = writeNodeProbe(directory, "emulated", intel, "26.13.1");
        const supported = writeNodeProbe(directory, "supported", native, "26.14.0");
        const outdated = writeNodeProbe(directory, "outdated", native, "26.12.0");
        const tooNew = writeNodeProbe(directory, "too-new", native, "27.0.0");
        const invalid = writeNodeProbe(directory, "invalid", directory, "26.14.0");
        const paths = {
            repositoryRoot: directory,
            home: directory,
            host: "arm64" as const
        };

        assert.equal(
            resolveServiceNode({
                ...paths,
                candidates: [outdated, emulated, tooNew, supported]
            }),
            realpathSync(native),
            "resolve the shim to its real native executable"
        );
        assert.equal(
            resolveServiceNode({ ...paths, candidates: [outdated, emulated] }),
            realpathSync(intel),
            "a supported emulated binary is usable when native Node is incompatible"
        );
        assert.throws(
            () =>
                resolveServiceNode({
                    ...paths,
                    candidates: [outdated, tooNew, invalid]
                }),
            /No service Node.js binary satisfies >=26\.13\.1 <27/u
        );
    }));

test("the managed shim resolves from the repository with a toolchain-only environment", () =>
    withTemporaryDirectory((directory) => {
        const pnpmHome = join(directory, "pnpm");
        const binDirectory = join(pnpmHome, "bin");
        const nativeArchitecture = process.arch === "arm64" ? "amd64" : "arm64";
        mkdirSync(binDirectory, { recursive: true });
        const native = writeExecutable(directory, "native-binary", executableHeader(nativeArchitecture));
        writeFileSync(join(directory, "package.json"), JSON.stringify({ engines: { node: ">=26.13.1 <27" } }));
        writeFileSync(join(directory, "node-runtime.json"), JSON.stringify({ executable: native, version: "26.13.1" }));
        writeExecutable(
            binDirectory,
            "node",
            Buffer.from('#!/bin/sh\ntest -z "$AUTODEV_CONTROL_API_TOKEN" || exit 1\nexec /bin/cat ./node-runtime.json\n')
        );

        assert.equal(
            resolveServiceNode({
                repositoryRoot: directory,
                home: directory,
                host: nativeArchitecture,
                environment: {
                    PNPM_HOME: pnpmHome,
                    PATH: "/usr/bin:/bin",
                    AUTODEV_CONTROL_API_TOKEN: "fixture-token"
                }
            }),
            realpathSync(native)
        );
    }));
