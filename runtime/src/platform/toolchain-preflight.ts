/**
Preflight of the managed Node.js/pnpm toolchain (`shared/managed-toolchain`).

Every problem names what is wrong and the one supported fix, so a missing or
incompatible executable is reported once at install and service start
rather than discovered as `command not found` inside an agent's turn.
*/

import { runCommandSync } from "@simulatorlife/autodev-data/subprocess";
import coerce from "semver/functions/coerce.js";

import { readJsonFile } from "../config/config-files.ts";
import { readNodeRuntimeRange } from "../config/node-runtime.ts";
import { type ManagedToolchainMode, resolveManagedToolchain } from "../shared/managed-toolchain.ts";

export interface ManagedToolchainReport {
    readonly node: { readonly path: string; readonly version: string; readonly required: string };
    readonly pnpm: { readonly path: string | null; readonly version: string | null; readonly required: string | null };
    readonly binDirectory: string | null;
    readonly problems: readonly string[];
}

const PNPM_PACKAGE_MANAGER = /^pnpm@(?<version>[^+]+)/u;

/**
The pnpm version the repository's `packageManager` field pins, if any.
*/
function requiredPnpmVersion(repositoryRoot: string): string | null {
    const { packageManager } = readJsonFile(`${repositoryRoot}/package.json`, "AutoDev package manifest");
    if (typeof packageManager !== "string") return null;
    const match = PNPM_PACKAGE_MANAGER.exec(packageManager);
    return match?.groups?.version ?? null;
}

function pnpmVersion(pnpm: string, binDirectory: string): string | null {
    const result = runCommandSync(pnpm, ["--version"], {
        stdio: ["ignore", "pipe", "ignore"],
        timeoutMs: 10_000,
        env: { HOME: process.env.HOME ?? "", PATH: `${binDirectory}:/usr/bin:/bin`, COREPACK_ENABLE_STRICT: "0" }
    });
    if (result.status !== 0) return null;
    return coerce(result.stdout.trim())?.version ?? null;
}

export function preflightManagedToolchain(
    repositoryRoot: string,
    environment: NodeJS.ProcessEnv,
    mode: ManagedToolchainMode
): ManagedToolchainReport {
    const toolchain = resolveManagedToolchain(environment, mode);
    const range = readNodeRuntimeRange(repositoryRoot);
    const required = requiredPnpmVersion(repositoryRoot);
    const problems: string[] = [];
    if (!range.test(process.versions.node)) {
        problems.push(
            `Runtime Node.js ${process.versions.node} at ${toolchain.node} does not satisfy ${range.raw}; provision the repository's pnpm-managed Node and rerun the installer.`
        );
    }
    let version: string | null = null;
    if (toolchain.pnpm === null) {
        problems.push("pnpm is not installed in the pnpm home ($PNPM_HOME/bin/pnpm); install pnpm and rerun the installer.");
    } else if (toolchain.binDirectory === null) {
        problems.push(
            "The managed toolchain directory is missing or does not match the current Node/pnpm links; check its ownership and run the installer."
        );
    } else {
        version = pnpmVersion(toolchain.pnpm, toolchain.binDirectory);
        if (!version) problems.push(`pnpm at ${toolchain.pnpm} did not report a version under the managed Node.`);
        else if (required && version !== required)
            problems.push(`pnpm ${version} at ${toolchain.pnpm} differs from packageManager pnpm@${required}; run \`pnpm self-update ${required}\`.`);
    }
    return {
        node: { path: toolchain.node, version: process.versions.node, required: range.raw },
        pnpm: { path: toolchain.pnpm, version, required },
        binDirectory: toolchain.binDirectory,
        problems
    };
}
