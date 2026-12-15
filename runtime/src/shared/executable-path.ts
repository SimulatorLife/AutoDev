import { accessSync, constants, existsSync, statSync } from "node:fs";
import path from "node:path";

export function isExecutable(file: string): boolean {
    try {
        accessSync(file, constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

export function findExecutable(name: string, pathValue = process.env.PATH ?? ""): string | null {
    for (const directory of pathValue.split(path.delimiter)) {
        if (!directory) continue;
        const candidate = path.join(directory, name);
        if (isExecutable(candidate)) return candidate;
    }
    return null;
}

/**
Resolve an explicit command path or find a regular executable file on PATH.
An empty entry in a nonempty PATH names the working directory.
*/
export function resolveCommandOnPath(command: string, environmentOrPath: string | NodeJS.ProcessEnv | undefined = process.env.PATH): string | null {
    if (!command) return null;
    if (command.includes(path.sep)) {
        try {
            accessSync(command, constants.X_OK);
            return statSync(command).isFile() ? command : null;
        } catch {
            return null;
        }
    }
    const environmentPath = typeof environmentOrPath === "string" ? environmentOrPath : environmentOrPath?.PATH;
    if (!environmentPath) return null;
    for (const entry of environmentPath.split(path.delimiter)) {
        const candidate = path.join(entry || ".", command);
        try {
            accessSync(candidate, constants.X_OK);
            if (statSync(candidate).isFile()) return candidate;
        } catch {
            /*
      continue searching PATH
      */
        }
    }
    return null;
}

/**
Command and argument vector to spawn Supergateway directly without a shell.
On Windows, pnpm's `.bin/supergateway` is a POSIX shell shim that `spawn` cannot
execute; run the package's Node entrypoint directly through `process.execPath`.
*/
export function supergatewaySpawnCommand(executable: string, arguments_: readonly string[]): { readonly command: string; readonly args: string[] } {
    if (process.platform === "win32") {
        const entrypoint = path.resolve(path.dirname(executable), "..", "supergateway", "dist", "index.js");
        if (existsSync(entrypoint)) {
            return { command: process.execPath, args: [entrypoint, ...arguments_] };
        }
    }
    return { command: executable, args: [...arguments_] };
}
