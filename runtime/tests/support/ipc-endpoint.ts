/**
The endpoint a test serves a local IPC server on.

Node binds only named pipes on Windows: `listen()` on a filesystem path there
fails with `EACCES`, so a test that stands up an orchestration or Router
fixture serves it in the pipe namespace. Everywhere else the endpoint is a
Unix socket in the caller's directory, which the caller keeps short enough
for `sun_path` and removes when the test ends.
*/
import { randomUUID } from "node:crypto";
import path from "node:path";

export function localIpcEndpoint(directory: string, name: string): string {
    return process.platform === "win32" ? String.raw`\\.\pipe\autodev-test-` + `${name}-${randomUUID()}` : path.join(directory, name);
}
