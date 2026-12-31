import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildConsole, type ConsoleBuildDependencies } from "../src/platform/console-build.ts";

const CONSOLE_BUILD_CLI = fileURLToPath(new URL("../src/platform/console-build.ts", import.meta.url));

function withTemporaryRepository<T>(run: (repositoryRoot: string) => T): T {
    const repositoryRoot = mkdtempSync(path.join(tmpdir(), "autodev-console-build-"));
    try {
        return run(repositoryRoot);
    } finally {
        rmSync(repositoryRoot, { recursive: true, force: true });
    }
}

function dependencies(overrides: Partial<ConsoleBuildDependencies> = {}): ConsoleBuildDependencies {
    return {
        fileExists: existsSync,
        remove: (filePath) => rmSync(filePath, { recursive: true, force: true }),
        rename: renameSync,
        readFile: (filePath) => readFileSync(filePath, "utf8"),
        writeFile: (filePath, content) => writeFileSync(filePath, content, "utf8"),
        run: () => {},
        ...overrides
    };
}

function createConsoleLayout(repositoryRoot: string): string {
    const consoleRoot = path.join(repositoryRoot, "console");
    const nextCli = path.join(consoleRoot, "node_modules", "next", "dist", "bin", "next");
    mkdirSync(path.dirname(nextCli), { recursive: true });
    writeFileSync(nextCli, "fixture Next CLI\n");
    return consoleRoot;
}

test("Console build publishes a complete staged build after preserving the old artifact", () =>
    withTemporaryRepository((repositoryRoot) => {
        const consoleRoot = createConsoleLayout(repositoryRoot);
        const current = path.join(consoleRoot, ".next");
        mkdirSync(current);
        writeFileSync(path.join(current, "BUILD_ID"), "old-build\n");

        const commands: {
            executable: string;
            args: readonly string[];
            cwd: string;
            env: NodeJS.ProcessEnv;
        }[] = [];
        buildConsole(
            { repositoryRoot, nodeBin: "/fixture/node" },
            dependencies({
                run: (executable, arguments_, cwd, environment) => {
                    commands.push({
                        executable,
                        args: arguments_,
                        cwd,
                        env: environment
                    });
                    const staging = environment.AUTODEV_CONSOLE_BUILD_DIST_DIR;
                    assert.match(staging ?? "", /^\.next-staging-\d+$/u);
                    const stagingRoot = path.join(consoleRoot, staging ?? "");
                    mkdirSync(path.join(stagingRoot, "types"), { recursive: true });
                    writeFileSync(path.join(stagingRoot, "BUILD_ID"), "new-build\n");
                    writeFileSync(path.join(consoleRoot, "next-env.d.ts"), `/// <reference path="./${staging}/types/routes.d.ts" />\n`);
                }
            })
        );

        const command = commands[0];
        assert.ok(command, "the installer invokes Next exactly once");
        assert.deepEqual(
            {
                executable: command.executable,
                args: command.args,
                cwd: command.cwd
            },
            {
                executable: "/fixture/node",
                args: [path.join(consoleRoot, "node_modules", "next", "dist", "bin", "next"), "build"],
                cwd: consoleRoot
            }
        );
        assert.equal(command?.env.AUTODEV_CONSOLE_BUILD_DIST_DIR?.startsWith(".next-staging-"), true);
        assert.equal(readFileSync(path.join(current, "BUILD_ID"), "utf8"), "new-build\n");
        assert.equal(existsSync(path.join(consoleRoot, ".next-previous")), false);
        assert.equal(existsSync(path.join(consoleRoot, command?.env.AUTODEV_CONSOLE_BUILD_DIST_DIR ?? "")), false);
        assert.match(readFileSync(path.join(consoleRoot, "next-env.d.ts"), "utf8"), /\.next\/types\/routes\.d\.ts/u);
    }));

test("a failed Next build leaves the serving artifact intact and removes its staging output", () =>
    withTemporaryRepository((repositoryRoot) => {
        const consoleRoot = createConsoleLayout(repositoryRoot);
        const current = path.join(consoleRoot, ".next");
        mkdirSync(current);
        writeFileSync(path.join(current, "BUILD_ID"), "known-good\n");
        const originalTypeReference = '/// <reference path="./.next/types/routes.d.ts" />\n';
        writeFileSync(path.join(consoleRoot, "next-env.d.ts"), originalTypeReference);

        assert.throws(
            () =>
                buildConsole(
                    { repositoryRoot },
                    dependencies({
                        run: (_executable, _arguments, cwd, environment) => {
                            const staging = environment.AUTODEV_CONSOLE_BUILD_DIST_DIR ?? "";
                            mkdirSync(path.join(cwd, staging), { recursive: true });
                            writeFileSync(path.join(cwd, "next-env.d.ts"), `/// <reference path="./${staging}/types/routes.d.ts" />\n`);
                            throw new Error("synthetic build failure");
                        }
                    })
                ),
            /synthetic build failure/u
        );

        assert.equal(readFileSync(path.join(current, "BUILD_ID"), "utf8"), "known-good\n");
        assert.equal(existsSync(path.join(consoleRoot, ".next-previous")), false);
        assert.equal(readFileSync(path.join(consoleRoot, "next-env.d.ts"), "utf8"), originalTypeReference);
        assert.equal(existsSync(path.join(consoleRoot, `.next-staging-${process.pid}`)), false);
    }));

function captureBuildStamp(repositoryRoot: string): string {
    const consoleRoot = path.join(repositoryRoot, "console");
    let captured: string | undefined;
    buildConsole(
        { repositoryRoot, forceRebuild: true },
        dependencies({
            run: (_executable, _arguments, cwd, environment) => {
                const stagingRoot = path.join(cwd, environment.AUTODEV_CONSOLE_BUILD_DIST_DIR ?? "");
                mkdirSync(stagingRoot, { recursive: true });
                writeFileSync(path.join(stagingRoot, "BUILD_ID"), "stamp-probe\n");
            },
            writeFile: (filePath, content) => {
                if (path.basename(filePath) === ".autodev-build-stamp") captured = content.trim();
                writeFileSync(filePath, content, "utf8");
            }
        })
    );
    rmSync(path.join(consoleRoot, ".next"), { recursive: true, force: true });
    assert.ok(captured, "buildConsole must write a build stamp");
    return captured;
}

test("real failed Next stderr is retained privately, redacted as complete input, while the served artifact survives", () =>
    withTemporaryRepository((repositoryRoot) => {
        const consoleRoot = createConsoleLayout(repositoryRoot);
        const fingerprint = captureBuildStamp(repositoryRoot);
        const current = path.join(consoleRoot, ".next");
        mkdirSync(current);
        writeFileSync(path.join(current, "BUILD_ID"), "known-good\n");
        const nextCli = path.join(consoleRoot, "node_modules", "next", "dist", "bin", "next");
        writeFileSync(
            nextCli,
            String.raw`
process.stderr.write('First diagnostic\nTOKEN=synthetic-test-token\nPASSWORD="synthetic-line-one\nsynthetic-line-two"\n');
process.stderr.write('ordinary diagnostic line\n'.repeat(3000));
process.stderr.write('Last diagnostic: Type error TS2322\n');
process.exitCode = 1;
`
        );
        assert.throws(
            () => buildConsole({ repositoryRoot }),
            (error: unknown) => {
                assert.ok(error instanceof Error);
                assert.match(error.message, /exit 1/u);
                assert.match(error.message, /First diagnostic/u);
                assert.match(error.message, /Last diagnostic: Type error TS2322/u);
                assert.doesNotMatch(error.message, /synthetic-test-token|synthetic-line-one|synthetic-line-two/u);
                return true;
            }
        );
        const file = path.join(consoleRoot, ".next-build-last-failure.log");
        const report = readFileSync(file, "utf8");
        assert.ok(report.length < 34 * 1024);
        assert.match(report, /Phase: next build/u);
        assert.ok(report.includes(`Build-start input fingerprint: ${fingerprint}`));
        assert.match(report, /TOKEN=\[redacted\]/u);
        assert.match(report, /PASSWORD=\[redacted\]/u);
        assert.match(report, /Console diagnostic shortened after redaction/u);
        assert.match(report, /Last diagnostic: Type error TS2322/u);
        assert.doesNotMatch(report, /synthetic-test-token|synthetic-line-one|synthetic-line-two/u);
        if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
        assert.equal(readFileSync(path.join(current, "BUILD_ID"), "utf8"), "known-good\n");
        assert.equal(existsSync(path.join(consoleRoot, `.next-staging-${process.pid}`)), false);
    }));

test("oversize stderr does not kill a valid build or persist partial secret-bearing content", () =>
    withTemporaryRepository((repositoryRoot) => {
        const consoleRoot = createConsoleLayout(repositoryRoot);
        const nextCli = path.join(consoleRoot, "node_modules", "next", "dist", "bin", "next");
        writeFileSync(
            nextCli,
            String.raw`
const fs = require('node:fs');
const path = require('node:path');
process.stderr.write('PASSWORD="synthetic-oversize-credential' + 'x'.repeat(2 * 1024 * 1024) + '"\n');
const staging = process.env.AUTODEV_CONSOLE_BUILD_DIST_DIR;
fs.mkdirSync(staging, { recursive: true });
fs.writeFileSync(path.join(staging, 'BUILD_ID'), 'verbose-good\n');
`
        );
        buildConsole({ repositoryRoot });
        assert.equal(readFileSync(path.join(consoleRoot, ".next", "BUILD_ID"), "utf8"), "verbose-good\n");
        assert.equal(existsSync(path.join(consoleRoot, ".next-build-last-failure.log")), false);
        writeFileSync(nextCli, readFileSync(nextCli, "utf8") + "\nprocess.exitCode = 3;\n");
        assert.throws(
            () => buildConsole({ repositoryRoot, forceRebuild: true }),
            (error: unknown) => {
                assert.ok(error instanceof Error);
                assert.match(error.message, /exit 3/u);
                assert.match(error.message, /stderr omitted: \d+ bytes exceeded the safe complete-redaction capacity/u);
                assert.doesNotMatch(error.message, /synthetic-oversize-credential/u);
                return true;
            }
        );
        const report = readFileSync(path.join(consoleRoot, ".next-build-last-failure.log"), "utf8");
        assert.match(report, /exit 3/u);
        assert.doesNotMatch(report, /synthetic-oversize-credential/u);
        assert.equal(readFileSync(path.join(consoleRoot, ".next", "BUILD_ID"), "utf8"), "verbose-good\n");
        assert.equal(existsSync(path.join(consoleRoot, `.next-staging-${process.pid}`)), false);
    }));

test("diagnostic retention errors cannot mask a failed build or skip its cleanup", () =>
    withTemporaryRepository((repositoryRoot) => {
        const consoleRoot = createConsoleLayout(repositoryRoot);
        const current = path.join(consoleRoot, ".next");
        mkdirSync(current);
        writeFileSync(path.join(current, "BUILD_ID"), "known-good\n");
        assert.throws(
            () =>
                buildConsole(
                    { repositoryRoot },
                    dependencies({
                        run: () => {
                            mkdirSync(path.join(consoleRoot, `.next-staging-${process.pid}`));
                            throw new Error("original build error");
                        },
                        recordFailure: () => {
                            throw new Error("diagnostic storage error");
                        }
                    })
                ),
            /original build error/u
        );
        assert.equal(readFileSync(path.join(current, "BUILD_ID"), "utf8"), "known-good\n");
        assert.equal(existsSync(path.join(consoleRoot, `.next-staging-${process.pid}`)), false);
    }));

test("Next must emit a BUILD_ID before the staged artifact can replace production", () =>
    withTemporaryRepository((repositoryRoot) => {
        const consoleRoot = createConsoleLayout(repositoryRoot);
        const current = path.join(consoleRoot, ".next");
        mkdirSync(current);
        writeFileSync(path.join(current, "BUILD_ID"), "known-good\n");

        assert.throws(() => buildConsole({ repositoryRoot }, dependencies()), /without producing the staged Console BUILD_ID/u);
        assert.equal(readFileSync(path.join(current, "BUILD_ID"), "utf8"), "known-good\n");
    }));

test("Console build leaves project configuration unchanged, cleans dead staging dirs, and seeds caches", () =>
    withTemporaryRepository((repositoryRoot) => {
        const consoleRoot = createConsoleLayout(repositoryRoot);
        const current = path.join(consoleRoot, ".next");
        mkdirSync(path.join(current, "cache", "webpack"), { recursive: true });
        mkdirSync(path.join(current, "cache", "swc"), { recursive: true });
        writeFileSync(path.join(current, "BUILD_ID"), "old-build\n");
        writeFileSync(path.join(current, "cache", "webpack", "pack.gz"), "webpack-cache\n");
        writeFileSync(path.join(current, "cache", "swc", " plugin"), "swc-cache\n");
        writeFileSync(path.join(current, "cache", ".tsbuildinfo"), "tsbuildinfo-cache\n");
        writeFileSync(path.join(current, "cache", ".rscinfo"), "rscinfo-cache\n");

        // Dead PID staging directory should be cleaned before build
        const deadStaging = path.join(consoleRoot, ".next-staging-99999999");
        mkdirSync(deadStaging, { recursive: true });
        writeFileSync(path.join(deadStaging, "stale"), "stale\n");

        const tsconfigPath = path.join(consoleRoot, "tsconfig.json");
        const tsconfig = '{"extends":"../tsconfig.json","include":["next-env.d.ts"]}\n';
        writeFileSync(tsconfigPath, tsconfig);

        let isObservedSeededWebpackCache = false;
        let isObservedSeededTsbuildinfo = false;
        let isObservedSeededRscinfo = false;

        buildConsole(
            { repositoryRoot, nodeBin: "/fixture/node" },
            dependencies({
                run: (_executable, _arguments, cwd, environment) => {
                    assert.equal(readFileSync(tsconfigPath, "utf8"), tsconfig);
                    const staging = environment.AUTODEV_CONSOLE_BUILD_DIST_DIR ?? "";
                    const stagingRoot = path.join(cwd, staging);
                    isObservedSeededWebpackCache = existsSync(path.join(stagingRoot, "cache", "webpack", "pack.gz"));
                    isObservedSeededTsbuildinfo = existsSync(path.join(stagingRoot, "cache", ".tsbuildinfo"));
                    isObservedSeededRscinfo = existsSync(path.join(stagingRoot, "cache", ".rscinfo"));
                    mkdirSync(path.join(stagingRoot, "types"), { recursive: true });
                    writeFileSync(path.join(stagingRoot, "BUILD_ID"), "new-build\n");
                }
            })
        );

        assert.equal(existsSync(deadStaging), false, "stale staging directory from a dead PID must be removed");
        assert.equal(isObservedSeededWebpackCache, true);
        assert.equal(isObservedSeededTsbuildinfo, true);
        assert.equal(isObservedSeededRscinfo, true);
        assert.equal(readFileSync(tsconfigPath, "utf8"), tsconfig);
        assert.equal(existsSync(path.join(current, "cache", "webpack", "pack.gz")), true);
    }));

test("a failed Next build restores seeded caches for the serving artifact", () =>
    withTemporaryRepository((repositoryRoot) => {
        const consoleRoot = createConsoleLayout(repositoryRoot);
        const current = path.join(consoleRoot, ".next");
        mkdirSync(path.join(current, "cache", "webpack"), { recursive: true });
        writeFileSync(path.join(current, "BUILD_ID"), "known-good\n");
        writeFileSync(path.join(current, "cache", "webpack", "pack.gz"), "webpack-cache\n");
        writeFileSync(path.join(current, "cache", ".tsbuildinfo"), "tsbuildinfo-cache\n");
        const tsconfigPath = path.join(consoleRoot, "tsconfig.json");
        const originalTsconfig = '{"extends":"../tsconfig.json","include":["next-env.d.ts"]}\n';
        writeFileSync(tsconfigPath, originalTsconfig);

        assert.throws(
            () =>
                buildConsole(
                    { repositoryRoot },
                    dependencies({
                        run: (_executable, _arguments, cwd, environment) => {
                            const staging = environment.AUTODEV_CONSOLE_BUILD_DIST_DIR ?? "";
                            assert.equal(readFileSync(tsconfigPath, "utf8"), originalTsconfig);
                            mkdirSync(path.join(cwd, staging), { recursive: true });
                            throw new Error("synthetic build failure");
                        }
                    })
                ),
            /synthetic build failure/u
        );

        assert.equal(readFileSync(tsconfigPath, "utf8"), originalTsconfig);
        assert.equal(readFileSync(path.join(current, "cache", "webpack", "pack.gz"), "utf8"), "webpack-cache\n");
        assert.equal(readFileSync(path.join(current, "cache", ".tsbuildinfo"), "utf8"), "tsbuildinfo-cache\n");
    }));

test("Console build skips Next compilation when tracked inputs and stamp are unchanged, and rebuilds on change or force", () =>
    withTemporaryRepository((repositoryRoot) => {
        const consoleRoot = createConsoleLayout(repositoryRoot);
        const consoleSource = path.join(consoleRoot, "src");
        mkdirSync(consoleSource, { recursive: true });
        const entryFile = path.join(consoleSource, "index.ts");
        writeFileSync(entryFile, "export const consoleVersion = 1;\n");

        let buildCount = 0;
        const dependencies_ = dependencies({
            run: (_executable, _arguments, cwd, environment) => {
                buildCount += 1;
                const stagingRoot = path.join(cwd, environment.AUTODEV_CONSOLE_BUILD_DIST_DIR ?? "");
                mkdirSync(stagingRoot, { recursive: true });
                writeFileSync(path.join(stagingRoot, "BUILD_ID"), `build-${buildCount}\n`);
            }
        });

        buildConsole({ repositoryRoot }, dependencies_);
        assert.equal(buildCount, 1);
        const stampPath = path.join(consoleRoot, ".next", ".autodev-build-stamp");
        assert.equal(existsSync(stampPath), true);
        const firstStamp = readFileSync(stampPath, "utf8");

        buildConsole({ repositoryRoot }, dependencies_);
        assert.equal(buildCount, 1, "unchanged inputs must skip rebuilding the Console");

        writeFileSync(entryFile, "export const consoleVersion = 2;\n");
        buildConsole({ repositoryRoot }, dependencies_);
        assert.equal(buildCount, 2, "modifying a Console source file must invalidate the build stamp");
        assert.notEqual(readFileSync(stampPath, "utf8"), firstStamp);

        const localEnvironment = path.join(consoleRoot, ".env.local");
        writeFileSync(localEnvironment, "AUTODEV_CONTROL_API_TOKEN=fixture\n", { mode: 0o000 });
        buildConsole({ repositoryRoot }, dependencies_);
        assert.equal(buildCount, 2, "a server-only secret the build may not read is not a build input");

        writeFileSync(path.join(repositoryRoot, "tsconfig.json"), "{}\n");
        buildConsole({ repositoryRoot }, dependencies_);
        assert.equal(buildCount, 3, "an inherited TypeScript config change must invalidate the build stamp");

        buildConsole({ repositoryRoot, forceRebuild: true }, dependencies_);
        assert.equal(buildCount, 4, "forceRebuild must bypass the build stamp");
    }));

test("Console build clears a stale build lock from a dead process and releases the lock", () =>
    withTemporaryRepository((repositoryRoot) => {
        const consoleRoot = createConsoleLayout(repositoryRoot);
        const lockDirectory = path.join(consoleRoot, ".next-build.lock");
        mkdirSync(lockDirectory, { recursive: true });
        writeFileSync(path.join(lockDirectory, "pid"), "99999999\n");

        let buildCount = 0;
        buildConsole(
            { repositoryRoot },
            dependencies({
                isProcessAlive: () => false,
                run: (_executable, _arguments, cwd, environment) => {
                    buildCount += 1;
                    const stagingRoot = path.join(cwd, environment.AUTODEV_CONSOLE_BUILD_DIST_DIR ?? "");
                    mkdirSync(stagingRoot, { recursive: true });
                    writeFileSync(path.join(stagingRoot, "BUILD_ID"), "recovered-build\n");
                }
            })
        );

        assert.equal(buildCount, 1);
        assert.equal(existsSync(lockDirectory), false, "lock directory must be released");
        assert.equal(readFileSync(path.join(consoleRoot, ".next", "BUILD_ID"), "utf8"), "recovered-build\n");
    }));

test("Console build waits for an active lock and reuses the published stamp", () =>
    withTemporaryRepository((repositoryRoot) => {
        const consoleRoot = createConsoleLayout(repositoryRoot);
        const expectedStamp = captureBuildStamp(repositoryRoot);
        const lockDirectory = path.join(consoleRoot, ".next-build.lock");
        mkdirSync(lockDirectory, { recursive: true });
        writeFileSync(path.join(lockDirectory, "pid"), "424242\n");

        let polls = 0;
        let buildCount = 0;
        buildConsole(
            { repositoryRoot },
            dependencies({
                isProcessAlive: (pid) => pid === 424_242 && polls < 2,
                sleepSync: () => {
                    polls += 1;
                    if (polls !== 2) return;
                    const current = path.join(consoleRoot, ".next");
                    mkdirSync(current, { recursive: true });
                    writeFileSync(path.join(current, "BUILD_ID"), "concurrent-build\n");
                    writeFileSync(path.join(current, ".autodev-build-stamp"), `${expectedStamp}\n`);
                    rmSync(lockDirectory, { recursive: true, force: true });
                },
                run: () => {
                    buildCount += 1;
                }
            })
        );

        assert.equal(polls, 2);
        assert.equal(buildCount, 0, "must skip rebuilding once the active builder publishes a matching stamp");
        assert.equal(existsSync(lockDirectory), false);
    }));

test("console package build routes through the staged runtime builder unless a custom distDir is set", () => {
    const repositoryRoot = path.resolve(import.meta.dirname, "..", "..");
    const consolePackage = JSON.parse(readFileSync(path.join(repositoryRoot, "console", "package.json"), "utf8")) as { scripts: { build: string } };
    assert.equal(consolePackage.scripts.build, "node ../runtime/src/platform/console-build.ts");

    withTemporaryRepository((temporaryRepositoryRoot) => {
        const consoleRoot = createConsoleLayout(temporaryRepositoryRoot);
        const nextCli = path.join(consoleRoot, "node_modules", "next", "dist", "bin", "next");
        writeFileSync(
            nextCli,
            String.raw`
const fs = require('node:fs');
const path = require('node:path');
const distDir = process.env.AUTODEV_CONSOLE_BUILD_DIST_DIR;
fs.mkdirSync(distDir, { recursive: true });
fs.writeFileSync(path.join(distDir, 'BUILD_ID'), distDir + '\n');
`
        );

        const staged = spawnSync(process.execPath, [CONSOLE_BUILD_CLI], {
            env: { ...process.env, AUTODEV_REPO_ROOT: temporaryRepositoryRoot },
            encoding: "utf8"
        });
        assert.equal(staged.status, 0, staged.stderr);
        assert.match(readFileSync(path.join(consoleRoot, ".next", "BUILD_ID"), "utf8"), /^\.next-staging-\d+\n$/u);

        const custom = spawnSync(process.execPath, [CONSOLE_BUILD_CLI], {
            env: { ...process.env, AUTODEV_REPO_ROOT: temporaryRepositoryRoot, AUTODEV_CONSOLE_BUILD_DIST_DIR: ".next-custom" },
            encoding: "utf8"
        });
        assert.equal(custom.status, 0, custom.stderr);
        assert.equal(readFileSync(path.join(consoleRoot, ".next-custom", "BUILD_ID"), "utf8"), ".next-custom\n");
    });
});
