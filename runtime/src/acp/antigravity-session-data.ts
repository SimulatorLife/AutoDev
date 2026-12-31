/**
The app-data directory of a managed Antigravity session.

`agy` keeps a session's conversations, artifacts and logs in a directory below
`~/.gemini`. AutoDev gives every managed session one of its own.
*/
import { createHash } from "node:crypto";

export const ANTIGRAVITY_SESSION_DIRECTORY_PATTERN = /^autodev-acp-[0-9a-f]{64}$/u;

/**
`agy` takes a name below its own data root, not a path. A digest keeps a
session id supplied from outside from choosing another directory.
*/
export function antigravitySessionDirectoryName(autodevHome: string | undefined, sessionId: string): string {
    const digest = createHash("sha256")
        .update(JSON.stringify([autodevHome, sessionId]))
        .digest("hex");
    return `autodev-acp-${digest}`;
}
