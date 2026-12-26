/**
The episodes whose tools are open now, each reachable only by the capability
Runtime minted when it opened the episode.

A capability names one session and nothing else: the workspace, the batch,
the episode and the role are the session's, never the caller's. Runtime
keeps only a digest of each capability, so a capability cannot be read back
out of the registry.
*/
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import type { PlaytestEpisodeToolSession } from "./episode-tool-session.ts";

/**
The header a playtester's MCP server presents its capability in.
*/
export const PLAYTEST_EPISODE_CAPABILITY_HEADER = "x-autodev-playtest-episode";
/**
Where the playtester's MCP server reaches its episode's tools.
*/
export const PLAYTEST_EPISODE_TOOLS_PATH = "/control/playtesting-episode/tools";

const CAPABILITY_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

function digest(capability: string): Buffer {
    return createHash("sha256").update(capability, "utf8").digest();
}

export interface PlaytestEpisodeToolGrant {
    /**
  The capability, handed to the playtester's MCP server through a private
  file and never through its environment or arguments.
  */
    readonly capability: string;
    readonly revoke: () => void;
}

export class PlaytestEpisodeToolRegistry {
    private readonly sessions = new Map<string, { readonly digest: Buffer; readonly session: PlaytestEpisodeToolSession }>();

    register(session: PlaytestEpisodeToolSession): PlaytestEpisodeToolGrant {
        const capability = randomBytes(32).toString("base64url");
        const key = digest(capability);
        const id = key.toString("hex");
        this.sessions.set(id, { digest: key, session });
        return {
            capability,
            revoke: () => {
                this.sessions.delete(id);
            }
        };
    }

    /**
  The session a capability opens, or null.
  */
    resolve(capability: string | null | undefined): PlaytestEpisodeToolSession | null {
        if (typeof capability !== "string" || !CAPABILITY_PATTERN.test(capability)) return null;
        const key = digest(capability);
        const entry = this.sessions.get(key.toString("hex"));
        if (entry === undefined || !timingSafeEqual(entry.digest, key)) return null;
        return entry.session;
    }

    get size(): number {
        return this.sessions.size;
    }
}
