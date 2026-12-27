/**
One Runtime-process Playtesting run owner shared by Control API routes.
*/
import { ConfigRepository } from "@simulatorlife/autodev-data";
import { PlaytestRepository } from "@simulatorlife/autodev-data/playtesting";
import { WorkspacePlaytestingGrantRepository } from "@simulatorlife/autodev-data/workspaces";

import { setPlaytestingShutdown } from "../router/playtesting-shutdown.ts";
import { launchPlaytestAnalystProcess } from "./analyst-process.ts";
import { PlaytestArtifactStore } from "./artifact-store.ts";
import { PlaytestEpisodeToolRegistry } from "./episode-tools/episode-tool-registry.ts";
import { GameSessionSandbox } from "./game-session/index.ts";
import { createPlaytestPlayerLauncher, type PlaytestPlayerLauncher } from "./player-process.ts";
import { createPlaytestRunControl, type PlaytestRunOwner } from "./run-control.ts";

/**
The lazily-created default run owner. The state lives in an object so that
creating the owner is a property write rather than a module-level rebinding.
*/
const runControlHolder: { owner: PlaytestRunOwner | null } = { owner: null };

/**
The episodes whose tools are open in this Runtime process. The run owner
opens and closes them; the Control API resolves a playtester's calls here.
*/
const episodeTools = new PlaytestEpisodeToolRegistry();

export function getDefaultPlaytestEpisodeToolRegistry(): PlaytestEpisodeToolRegistry {
    return episodeTools;
}

/**
The playtester launcher, or none when this Runtime cannot read the role and
skill the player plays with; the capabilities then say no player is
available.
*/
function defaultPlayerLauncher(): PlaytestPlayerLauncher | undefined {
    let launcher: PlaytestPlayerLauncher | undefined;
    try {
        launcher = createPlaytestPlayerLauncher();
    } catch {
        // The capabilities report the player as unavailable.
    }
    return launcher;
}

/**
The authenticated Control API and any in-process Runtime facade share this
exact manager. It owns run IDs, cancellation, episode reservations and
terminal status.
*/
export function getDefaultPlaytestRunControl(): PlaytestRunOwner {
    if (runControlHolder.owner !== null) return runControlHolder.owner;
    const configRepository = new ConfigRepository();
    const grantRepository = new WorkspacePlaytestingGrantRepository();
    const playtestRepository = new PlaytestRepository();
    const artifactStores = new Map<string, PlaytestArtifactStore>();
    runControlHolder.owner = createPlaytestRunControl({
        artifactStoreForWorkspace(workspaceId, retentionMs) {
            const key = workspaceId + "\0" + String(retentionMs);
            let store = artifactStores.get(key);
            if (!store) {
                store = new PlaytestArtifactStore({ workspaceId, ...(retentionMs !== undefined && { retentionMs }) });
                artifactStores.set(key, store);
            }
            return store;
        },
        grantRepository,
        playtestRepository,
        launchIntentRepository: playtestRepository,
        readWorkspaceCatalog: () => configRepository.readWorkspaceCatalog(),
        launchAnalystProcess: launchPlaytestAnalystProcess,
        player: defaultPlayerLauncher(),
        gameSandbox: new GameSessionSandbox(),
        episodeTools
    });
    // The Router ends this process, and the run control is in-process state that
    // must not outlive it. The Router layer may not depend on the playtesting
    // layer, so the playtesting layer registers its shutdown with the Router.
    setPlaytestingShutdown(() => shutdownDefaultPlaytestRunControl());
    return runControlHolder.owner;
}

/**
Cancel live runs before the Runtime process exits.
*/
export async function shutdownDefaultPlaytestRunControl(): Promise<void> {
    await runControlHolder.owner?.shutdown();
}
