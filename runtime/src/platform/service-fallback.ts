import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, fchmodSync, openSync } from "node:fs";
import path from "node:path";

import { ensurePrivateDirectory } from "../shared/private-service-files.ts";

/**
Start a service's detached fallback launcher with private, append-only logs.
The child inherits the log descriptor; the calling process does not retain it.
*/
export function startServiceFallback(launcher: string, logPath: string, environment?: NodeJS.ProcessEnv): ChildProcess {
    ensurePrivateDirectory(path.dirname(logPath));
    const fd = openSync(logPath, "a", 0o600);
    try {
        fchmodSync(fd, 0o600);
        const child = spawn("/bin/bash", [launcher], {
            detached: true,
            stdio: ["ignore", fd, fd],
            ...(environment !== undefined && { env: environment })
        });
        child.unref();
        return child;
    } finally {
        closeSync(fd);
    }
}
