import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const dockerImageId = `sha256:${"a".repeat(64)}`;

function gitFixture(repository: string, ...arguments_: string[]): string {
    const result = spawnSync("git", arguments_, { cwd: repository, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
}

function addFilePatch(path: string, lines: readonly string[]): string {
    return [
        `diff --git a/${path} b/${path}`,
        "new file mode 100644",
        "--- /dev/null",
        `+++ b/${path}`,
        `@@ -0,0 +1,${lines.length} @@`,
        ...lines.map((line) => `+${line}`),
        ""
    ].join("\n");
}

test("OpenLIT build rejects an applied but truncated TypeScript patch before Docker", () => {
    const fixture = mkdtempSync(join(tmpdir(), "autodev-openlit-build-syntax-"));
    const upstream = join(fixture, "upstream");
    const patches = join(fixture, "patches");
    const bin = join(fixture, "bin");
    const dockerLog = join(fixture, "docker.log");
    const lockFile = join(fixture, "image.lock");
    const patch = join(patches, "01-typescript.patch");
    const route = "src/client/src/app/api/goal/route.ts";
    const routeStart = ['import type { Request } from "./unresolved.ts";', "export function POST(request: Request) {"];
    const oldLock = "previous image metadata\n";
    try {
        for (const path of [upstream, patches, bin]) mkdirSync(path);
        gitFixture(upstream, "init", "--quiet");
        writeFileSync(join(upstream, ".gitignore"), `/${route}\n`);
        gitFixture(upstream, "add", ".gitignore");
        gitFixture(upstream, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--quiet", "-m", "Fixture");
        const pinnedCommit = gitFixture(upstream, "rev-parse", "HEAD");

        writeFileSync(
            join(bin, "docker"),
            [
                "#!/usr/bin/env bash",
                String.raw`printf "%s\n" "$1" >> "$OPENLIT_TEST_DOCKER_LOG"`,
                'case "$1:$2" in',
                "    build:* | images:*) exit 0 ;;",
                String.raw`    "inspect:--format={{.Id}}") printf '%s\n' '${dockerImageId}' ;;`,
                "    inspect:--format=*) exit 0 ;;",
                "    *) exit 73 ;;",
                "esac",
                ""
            ].join("\n"),
            { mode: 0o755 }
        );
        writeFileSync(dockerLog, "");
        writeFileSync(lockFile, oldLock);

        function build(worktree: string) {
            return spawnSync("bash", [join(repositoryRoot, "scripts/openlit/build-local.sh")], {
                cwd: repositoryRoot,
                encoding: "utf8",
                env: {
                    ...process.env,
                    PATH: `${bin}:${process.env.PATH ?? ""}`,
                    REPO_ROOT: repositoryRoot,
                    AUTODEV_OPENLIT_DOCKER_PLATFORM: "linux/amd64",
                    AUTODEV_OPENLIT_GIT_CACHE: join(upstream, ".git"),
                    AUTODEV_OPENLIT_IMAGE_TAG: "test-openlit:fixture",
                    AUTODEV_OPENLIT_LOCK_FILE: lockFile,
                    AUTODEV_OPENLIT_PATCHES_DIR: patches,
                    AUTODEV_OPENLIT_PINNED_COMMIT: pinnedCommit,
                    AUTODEV_OPENLIT_WORK_DIR: worktree,
                    OPENLIT_TEST_DOCKER_LOG: dockerLog
                }
            });
        }

        writeFileSync(patch, addFilePatch(route, routeStart));
        gitFixture(upstream, "apply", "--check", patch);
        const truncatedWorktree = join(fixture, "truncated");
        const rejected = build(truncatedWorktree);
        assert.equal(rejected.status, 2, rejected.stderr);
        assert.equal(readFileSync(join(truncatedWorktree, route), "utf8"), `${routeStart.join("\n")}\n`);
        assert.match(rejected.stderr, /src\/client\/src\/app\/api\/goal\/route\.ts:3:1: TS1005: '\}' expected\./u);
        assert.match(rejected.stderr, /patched TypeScript syntax check failed/u);
        assert.equal(readFileSync(dockerLog, "utf8"), "");
        assert.equal(readFileSync(lockFile, "utf8"), oldLock);

        writeFileSync(
            patch,
            [
                addFilePatch(route, [...routeStart, "    return request;", "}"]),
                addFilePatch("src/client/src/app/view.tsx", ["export const view = <div />;"]),
                addFilePatch("src/client/src/types.d.ts", ["export declare const valid: string;"])
            ].join("")
        );
        const accepted = build(join(fixture, "complete"));
        assert.equal(accepted.status, 0, accepted.stderr);
        assert.match(accepted.stdout, /Patched TypeScript syntax checked \(3 files\)/u);
        assert.match(readFileSync(dockerLog, "utf8"), /^build\n/u);
        assert.ok(readFileSync(lockFile, "utf8").includes(dockerImageId));
    } finally {
        rmSync(fixture, { recursive: true, force: true });
    }
});
