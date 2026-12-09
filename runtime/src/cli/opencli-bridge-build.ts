/**
Build the pinned upstream Browser Bridge into a new operator-loadable release.
This command never touches Chrome, an installed extension or running services.
The source commit is pinned in the versioned patch; the dependency graph comes
from upstream's committed extension lockfile.
*/
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";
import { runCommandSync } from "@simulatorlife/autodev-runtime/shared/subprocess";

import { ensurePrivateDirectory } from "../shared/private-service-files.ts";
import { pinnedOpencliVersion } from "./opencli-version.ts";

const UPSTREAM_COMMIT = /^# Upstream commit: ([a-f0-9]{40})$/mu;
const PNPM_PIN = /^pnpm@12\.\d+\.\d+$/u;

export function opencliBridgeSource(repositoryRoot: string) {
    const version = pinnedOpencliVersion(readFileSync(path.join(repositoryRoot, "runtime/package.json"), "utf8"));
    if (!version) throw new Error("The Runtime must pin an exact OpenCLI version.");
    const patchFile = path.join(repositoryRoot, "patches", `opencli-browser-bridge-v${version}.patch`);
    const patch = readFileSync(patchFile, "utf8");
    const commit = UPSTREAM_COMMIT.exec(patch)?.[1];
    if (!commit) throw new Error("The Browser Bridge patch must pin an immutable upstream source commit.");
    const patchSha256 = createHash("sha256").update(patch).digest("hex");
    return { version, patchFile, commit, patchSha256 };
}

type Run = typeof runCommandSync;

export function buildOpencliBridge(repositoryRoot: string, releaseRoot: string, run: Run = runCommandSync): string {
    const source = opencliBridgeSource(repositoryRoot);
    ensurePrivateDirectory(releaseRoot);
    const release = path.join(releaseRoot, `opencli-${source.version}-${source.patchSha256.slice(0, 16)}`);
    if (existsSync(release)) throw new Error(`Release already exists: ${release}. Do not overwrite an extension Chrome may have loaded.`);
    const checkout = mkdtempSync(path.join(tmpdir(), "autodev-opencli-source-"));
    const staging = mkdtempSync(path.join(releaseRoot, ".build-"));
    const invoke = (cwd: string, command: string, arguments_: string[]) => {
        const result = run(command, arguments_, { cwd, timeoutMs: 300_000, stdio: "pipe", maxOutput: 8 * 1024 * 1024 });
        if (result.status !== 0) throw result.error ?? new Error(`${command} ${arguments_[0]} failed: ${result.stderr || result.stdout}`);
        return result.stdout.trim();
    };
    try {
        invoke(checkout, "git", ["init", "--quiet"]);
        invoke(checkout, "git", ["fetch", "--no-tags", "--depth=1", "https://github.com/jackwener/opencli.git", source.commit]);
        invoke(checkout, "git", ["checkout", "--detach", "FETCH_HEAD"]);
        if (invoke(checkout, "git", ["rev-parse", "HEAD"]) !== source.commit) throw new Error("Upstream source commit mismatch.");
        const manifest = JSON.parse(readFileSync(path.join(checkout, "package.json"), "utf8")) as { version?: string };
        if (manifest.version !== source.version) throw new Error("Upstream source version mismatch.");
        const patch = readFileSync(source.patchFile);
        if (createHash("sha256").update(patch).digest("hex") !== source.patchSha256) throw new Error("Browser Bridge patch changed during build.");
        const patchSnapshot = path.join(checkout, "autodev-bridge.patch");
        writeFileSync(patchSnapshot, patch);
        invoke(checkout, "git", ["apply", "--check", patchSnapshot]);
        invoke(checkout, "git", ["apply", patchSnapshot]);
        const extension = path.join(checkout, "extension");
        const lockfile = readFileSync(path.join(extension, "package-lock.json"));
        const lockSha256 = createHash("sha256").update(lockfile).digest("hex");
        // pnpm 12 imports the pinned foreign lockfile graph. No arbitrary
        // install-time lifecycle scripts run; esbuild uses its optional binary.
        const packageManager = JSON.parse(readFileSync(path.join(repositoryRoot, "package.json"), "utf8")) as { packageManager?: string };
        if (!PNPM_PIN.test(packageManager.packageManager ?? "")) throw new Error("An exact pnpm 12 toolchain pin is required.");
        const extensionManifestFile = path.join(extension, "package.json");
        const extensionManifest = JSON.parse(readFileSync(extensionManifestFile, "utf8")) as Record<string, unknown>;
        writeFileSync(extensionManifestFile, JSON.stringify({ ...extensionManifest, packageManager: packageManager.packageManager }, null, 2) + "\n");
        // Explicit workspace root confines import/install to the extension, not
        // the upstream CLI or this AutoDev checkout.
        writeFileSync(path.join(extension, "pnpm-workspace.yaml"), "packages: []\n");
        if (`pnpm@${invoke(extension, "pnpm", ["--version"])}` !== packageManager.packageManager) {
            throw new Error("Browser Bridge build is using a different pnpm version than AutoDev pins.");
        }
        invoke(extension, "pnpm", ["import"]);
        invoke(extension, "pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"]);
        invoke(extension, "pnpm", ["run", "typecheck"]);
        invoke(extension, "pnpm", ["run", "build"]);
        const packageDirectory = path.join(staging, "extension");
        invoke(extension, "pnpm", ["run", "package:release", "--out", packageDirectory]);
        const packaged = JSON.parse(readFileSync(path.join(packageDirectory, "manifest.json"), "utf8")) as {
            manifest_version?: number;
            background?: { service_worker?: string };
            permissions?: string[];
            externally_connectable?: { matches?: string[] };
        };
        if (
            packaged.manifest_version !== 3 ||
            packaged.background?.service_worker !== "dist/background.js" ||
            !packaged.permissions?.includes("webNavigation") ||
            !packaged.externally_connectable?.matches?.includes("https://*.web-sandbox.oaiusercontent.com/*") ||
            !existsSync(path.join(packageDirectory, "dist/background.js"))
        ) {
            throw new Error("The packaged extension lacks the expected explicit proof capability.");
        }
        const importedLock = readFileSync(path.join(extension, "pnpm-lock.yaml"));
        const background = readFileSync(path.join(packageDirectory, "dist/background.js"));
        const pnpmLockSha256 = createHash("sha256").update(importedLock).digest("hex");
        const backgroundSha256 = createHash("sha256").update(background).digest("hex");
        writeFileSync(
            path.join(staging, "build-receipt.json"),
            JSON.stringify(
                {
                    upstreamVersion: source.version,
                    upstreamCommit: source.commit,
                    patchSha256: source.patchSha256,
                    upstreamLockSha256: lockSha256,
                    pnpmLockSha256,
                    packageManager: packageManager.packageManager,
                    backgroundSha256
                },
                null,
                2
            ) + "\n"
        );
        // Publish only a fully built, checked package. Existing releases and
        // browser state are deliberately untouched.
        if (existsSync(release)) throw new Error("Another build already published this release.");
        renameSync(staging, release);
        return path.join(release, "extension");
    } finally {
        rmSync(checkout, { recursive: true, force: true });
        rmSync(staging, { recursive: true, force: true });
    }
}

if (isEntryPoint(import.meta.url)) {
    const repositoryRoot = resolveRuntimeSourceRoot(import.meta.dirname);
    const home = process.env.AUTODEV_HOME?.trim() || path.join(homedir(), ".autodev");
    const extension = buildOpencliBridge(repositoryRoot, path.join(home, "browser-bridge"));
    writeLine(`Browser Bridge built: ${extension}`);
    writeLine(
        "No Chrome changes were made. Follow the operator-approved installation and qualification instructions in docs/chatgpt-secure-mcp-tunnel.md."
    );
}
