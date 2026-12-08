/**
One Runtime-process Playtesting run owner shared by Control API routes.
*/
import { ConfigRepository } from "@simulatorlife/autodev-data";
import { PlaytestRepository } from "@simulatorlife/autodev-data/playtesting";
import { WorkspacePlaytestApprovalRepository, WorkspaceVisualPlaytestTargetRepository } from "@simulatorlife/autodev-data/workspaces";

import { setPlaytestingShutdown } from "../router/playtesting-shutdown.ts";
import { launchPlaytestAnalystProcess } from "./analyst-process.ts";
import { PlaytestArtifactStore } from "./artifact-store.ts";
import { createPlaytestRunControl, type PlaytestRunOwner } from "./run-control.ts";

/**
The lazily-created default run owner. The state lives in an object so that
creating the owner is a property write rather than a module-level rebinding.
*/
const runControlHolder: { owner: PlaytestRunOwner | null } = { owner: null };

/**
The authenticated Control API and any in-process Runtime facade share this
exact manager. It owns run IDs, cancellation, worker/episode reservations,
approval revocation monitoring and terminal status.
*/
export function getDefaultPlaytestRunControl(): PlaytestRunOwner {
    if (runControlHolder.owner !== null) return runControlHolder.owner;
    const configRepository = new ConfigRepository();
    const approvalRepository = new WorkspacePlaytestApprovalRepository();
    const visualTargetRepository = new WorkspaceVisualPlaytestTargetRepository();
    const playtestRepository = new PlaytestRepository();
    const artifactStores = new Map<string, PlaytestArtifactStore>();
    runControlHolder.owner = createPlaytestRunControl({
        artifactStoreForWorkspace(workspaceId) {
            let store = artifactStores.get(workspaceId);
            if (!store) {
                store = new PlaytestArtifactStore({ workspaceId });
                artifactStores.set(workspaceId, store);
            }
            return store;
        },
        approvalRepository,
        visualTargetRepository,
        playtestRepository,
        launchIntentRepository: playtestRepository,
        readWorkspaceCatalog: () => configRepository.readWorkspaceCatalog(),
        launchAnalystProcess: launchPlaytestAnalystProcess
    });
    // The Router ends this process, and the run control is in-process state that
    // must not outlive it. The Router layer may not depend on the playtesting
    // layer, so the playtesting layer registers its shutdown with the Router.
    setPlaytestingShutdown(() => shutdownDefaultPlaytestRunControl());
    return runControlHolder.owner;
}

/**
Cancel live adapter containers before the Runtime process exits.
*/
export async function shutdownDefaultPlaytestRunControl(): Promise<void> {
    await runControlHolder.owner?.shutdown();
}
