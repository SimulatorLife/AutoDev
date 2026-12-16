import { existsSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";

export interface CodeGraphContextInstallation {
    readonly binaryPath: string;
    readonly python: string;
    readonly packageDirectory: string;
    readonly venvDirectory: string;
}

/**
Resolve the Python package imported by an installed CodeGraphContext executable.
pipx can have installations under more than one home; following the executable
keeps integration attached to the package that actually runs.
*/
export function resolveCodeGraphContextInstallation(binaryPath: string): CodeGraphContextInstallation | null {
    let resolvedBinary: string;
    try {
        resolvedBinary = realpathSync(binaryPath);
    } catch {
        return null;
    }

    const scriptsDirectory = path.dirname(resolvedBinary);
    const scriptsName = path.basename(scriptsDirectory);
    if (scriptsName !== "bin" && scriptsName !== "Scripts") return null;

    const venvDirectory = path.dirname(scriptsDirectory);
    const isWindowsVenv = scriptsName === "Scripts";
    const python = path.join(scriptsDirectory, isWindowsVenv ? "python.exe" : "python");
    if (!existsSync(python)) return null;

    const libraryDirectory = path.join(venvDirectory, "lib");
    if (!isWindowsVenv && !existsSync(libraryDirectory)) return null;
    const packageCandidates = isWindowsVenv
        ? [path.join(venvDirectory, "Lib", "site-packages", "codegraphcontext")]
        : readdirSync(libraryDirectory)
              .filter((entry) => entry.startsWith("python"))
              .map((entry) => path.join(libraryDirectory, entry, "site-packages", "codegraphcontext"));
    const packageDirectory = packageCandidates.find(existsSync);
    if (!packageDirectory) return null;

    return { binaryPath: resolvedBinary, python, packageDirectory, venvDirectory };
}
