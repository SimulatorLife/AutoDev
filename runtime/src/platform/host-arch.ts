import { accessSync, closeSync, constants, openSync, readSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import { runCommandSync } from "@simulatorlife/autodev-data/subprocess";

import { readNodeRuntimeRange } from "../config/node-runtime.ts";
import { pnpmHome } from "../shared/managed-toolchain.ts";

export type HostArch = "arm64" | "amd64";
export type ExecutableArch = HostArch | "universal";

const MACH_O_64_MAGIC = 0xfe_ed_fa_cf;
const MACH_O_FAT_MAGIC = 0xca_fe_ba_be;
const MACH_O_CPU_ARM64 = 0x01_00_00_0c;
const MACH_O_CPU_X86_64 = 0x01_00_00_07;
const ELF_MAGIC = 0x7f_45_4c_46;
const ELF_MACHINE_X86_64 = 0x3e;
const ELF_MACHINE_AARCH64 = 0xb7;

/**
The machine's architecture, not this process's: a Node running under
Rosetta reports `x64` on Apple Silicon, and choosing binaries by that picks
Intel builds that Rosetta must translate on every cold start.
*/
export function hostArch(
    platform: NodeJS.Platform = process.platform,
    arch: string = process.arch,
    isAppleSilicon: () => boolean = doesSysctlReportArm64
): HostArch {
    if (arch === "arm64" || (platform === "darwin" && isAppleSilicon())) return "arm64";
    if (arch === "x64") return "amd64";
    throw new Error(`unsupported host architecture: ${platform}/${arch}`);
}

function doesSysctlReportArm64(): boolean {
    const result = runCommandSync("/usr/sbin/sysctl", ["-n", "hw.optional.arm64"], { stdio: ["ignore", "pipe", "ignore"] });
    return result.status === 0 && result.stdout.trim() === "1";
}

/**
The architecture a Mach-O or ELF executable was built for, from its header.
*/
export function executableArch(filePath: string): ExecutableArch | null {
    const header = Buffer.alloc(20);
    let fd: number | null = null;
    try {
        fd = openSync(filePath, "r");
        if (readSync(fd, header, 0, header.length, 0) < header.length) return null;
    } catch {
        return null;
    } finally {
        if (fd !== null) closeSync(fd);
    }
    if (header.readUInt32BE(0) === MACH_O_FAT_MAGIC) return "universal";
    if (header.readUInt32LE(0) === MACH_O_64_MAGIC) {
        const cpu = header.readUInt32LE(4);
        if (cpu === MACH_O_CPU_ARM64) return "arm64";
        if (cpu === MACH_O_CPU_X86_64) return "amd64";
        return null;
    }
    if (header.readUInt32BE(0) === ELF_MAGIC) {
        const machine = header.readUInt16LE(18);
        if (machine === ELF_MACHINE_AARCH64) return "arm64";
        if (machine === ELF_MACHINE_X86_64) return "amd64";
    }
    return null;
}

export function doesRunNatively(filePath: string, host: HostArch = hostArch()): boolean {
    const arch = executableArch(filePath);
    return arch === "universal" || arch === host;
}

function isExecutable(filePath: string): boolean {
    try {
        accessSync(filePath, constants.X_OK);
        return statSync(filePath).isFile();
    } catch {
        return false;
    }
}

interface ServiceNodeOptions {
    readonly repositoryRoot: string;
    readonly home: string;
    readonly environment?: NodeJS.ProcessEnv;
    readonly host?: HostArch;
    readonly candidates?: readonly string[];
}

const NODE_IDENTITY_PROBE = "process.stdout.write(JSON.stringify({ executable: process.execPath, version: process.versions.node }))";

function probeNode(candidate: string, cwd: string, environment: NodeJS.ProcessEnv): { executable: string; version: string } | null {
    try {
        let identity: unknown;
        if (candidate === process.execPath) {
            identity = {
                executable: process.execPath,
                version: process.versions.node
            };
        } else {
            const result = runCommandSync(candidate, ["--eval", NODE_IDENTITY_PROBE], {
                cwd,
                env: environment,
                stdio: ["ignore", "pipe", "ignore"],
                timeoutMs: 5000
            });
            if (result.status !== 0) return null;
            identity = JSON.parse(result.stdout);
        }
        if (
            identity === null ||
            typeof identity !== "object" ||
            !("executable" in identity) ||
            !("version" in identity) ||
            typeof identity.executable !== "string" ||
            !path.isAbsolute(identity.executable) ||
            typeof identity.version !== "string" ||
            !isExecutable(identity.executable)
        ) {
            return null;
        }
        return {
            executable: realpathSync(identity.executable),
            version: identity.version
        };
    } catch {
        return null;
    }
}

/**
Pin the actual supported Node binary to the LaunchAgent. The pnpm shim
resolves its runtime in the repository before launchd takes over.
*/
export function resolveServiceNode({ repositoryRoot, home, environment = process.env, host = hostArch(), candidates }: ServiceNodeOptions): string {
    const range = readNodeRuntimeRange(repositoryRoot);
    const pnpmHomeDirectory = pnpmHome(environment, home);
    const probeEnvironment = {
        HOME: home,
        PATH: environment.PATH,
        PNPM_HOME: pnpmHomeDirectory
    };
    const binaries = candidates ?? [process.execPath, path.join(pnpmHomeDirectory, "bin", "node")];
    let fallback: string | null = null;
    for (const candidate of binaries) {
        const identity = probeNode(candidate, repositoryRoot, probeEnvironment);
        if (!identity || !range.test(identity.version)) continue;
        if (doesRunNatively(identity.executable, host)) return identity.executable;
        fallback ??= identity.executable;
    }
    if (fallback !== null) return fallback;
    throw new Error(
        `No service Node.js binary satisfies ${range.raw} (package.json engines.node). Provision the repository's pnpm-managed Node and rerun install.`
    );
}
