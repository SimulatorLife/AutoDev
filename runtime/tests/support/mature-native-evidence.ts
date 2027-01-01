import { writeFile } from "node:fs/promises";

import { RouterPersistence } from "../../src/router/persistence/index.ts";

/**
Fixtures testing admission limits rather than cold-start recovery begin with a
fresh, complete, empty predecessor observation. The actual ingress restores
that evidence from disk, without bypassing its startup horizon.
*/
export async function seedMatureNativeEvidence(stateFile: string): Promise<void> {
    const now = Date.now();
    const snapshot = new RouterPersistence().serialize({
        nativeEvidence: { savedAt: now, unseenSessionsUntil: now, observedTurns: [], codexSessions: [], followedTurns: [] }
    });
    await writeFile(stateFile, snapshot, { mode: 0o600 });
}
