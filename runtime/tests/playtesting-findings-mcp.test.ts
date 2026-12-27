/**
`playtest.createFinding`, driven through the real MCP server: a finding comes
only from a reproduction episode that showed its symptom again, and Runtime
derives everything about it from that episode's record.

The repository is the only substituted seam.
*/
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
    type PlaytestEpisode,
    type PlaytestFinding,
    playtestFindingIdentity,
    playtestFindingIdentityHashInput,
    type PlaytestReproduction
} from "@simulatorlife/autodev-core";

import { PlaytestArtifactStore } from "../src/playtesting/artifact-store.ts";
import { createPlaytestRunControl, type PlaytestingRepositoryOps, type PlaytestMcpSession } from "../src/playtesting/run-control.ts";
import { createPlaytestMcpServer } from "./support/playtesting-mcp.ts";

const WORKSPACE_ID = "owner/finding-fixture";
const SYMPTOM = { kind: "page-error", text: "lantern is undefined" } as const;

function reproductionEpisode(episodeId: string, outcome: PlaytestReproduction["outcome"] | null): PlaytestEpisode {
    return {
        episodeId,
        identity: { workspaceId: WORKSPACE_ID },
        reproduction:
            outcome === null
                ? null
                : {
                      schema: "autodev-playtest-reproduction-v1",
                      source: { batchId: "batch-source", episodeId: "episode-source" },
                      symptom: SYMPTOM,
                      conditions: outcome === "not-comparable" ? "changed" : "matched",
                      outcome,
                      replayedCalls: 5,
                      admittedCalls: 5
                  }
    } as unknown as PlaytestEpisode;
}

const EPISODES = new Map<string, PlaytestEpisode>([
    ["episode-replay", reproductionEpisode("episode-replay", "reproduced")],
    ["episode-replay-2", reproductionEpisode("episode-replay-2", "reproduced")],
    ["episode-missed", reproductionEpisode("episode-missed", "not-reproduced")],
    ["episode-play", reproductionEpisode("episode-play", null)]
]);

async function harness(role: PlaytestMcpSession["role"] = "operator") {
    const temporaryPrefix = path.join(tmpdir(), "playtest-findings-");
    const temporaryRoot = realpathSync(mkdtempSync(temporaryPrefix));
    const artifactsDirectory = path.join(temporaryRoot, "artifacts");
    mkdirSync(artifactsDirectory, { recursive: true });
    const artifacts = new PlaytestArtifactStore({ workspaceId: WORKSPACE_ID, rootDirectory: artifactsDirectory });
    const stored: PlaytestFinding[] = [];
    const repository = {
        async getEpisode(workspaceId: string, episodeId: string) {
            return workspaceId === WORKSPACE_ID ? (EPISODES.get(episodeId) ?? null) : null;
        },
        async getLatestFindingByFingerprint(_workspaceId: string, fingerprint: string) {
            return stored.findLast((finding) => finding.fingerprint === fingerprint) ?? null;
        },
        async insertFinding(_workspaceId: string, finding: PlaytestFinding) {
            stored.push(finding);
        }
    } as unknown as PlaytestingRepositoryOps;
    const readWorkspaceCatalog = () => ({
        status: "valid" as const,
        workspaces: [{ id: WORKSPACE_ID, baseBranch: "main", enabled: true, agentRoles: null }]
    });
    const playtestRunControl = createPlaytestRunControl({
        artifactStoreForWorkspace: () => artifacts,
        playtestRepository: repository,
        readWorkspaceCatalog
    });
    const session: PlaytestMcpSession = { workspaceId: WORKSPACE_ID, role, actor: `${role}-1` };
    const server = createPlaytestMcpServer({
        sessionProvider: { current: () => session },
        artifactStoreForWorkspace: () => artifacts,
        playtestRepository: repository,
        playtestRunControl,
        readWorkspaceCatalog
    });
    const tools = (server as unknown as { _registeredTools: Record<string, { handler: (a: unknown) => Promise<unknown> }> })._registeredTools;
    const call = async (episodeId: string) =>
        (await tools["playtest.createFinding"]!.handler({ workspaceId: WORKSPACE_ID, episodeId })) as {
            isError?: boolean;
            content: { type: string; text?: string }[];
        };
    return {
        stored,
        create: async (episodeId: string): Promise<PlaytestFinding> => {
            const result = await call(episodeId);
            assert.equal(result.isError, undefined, result.content[0]?.text);
            return JSON.parse(result.content.find((part) => part.text)?.text ?? "{}") as PlaytestFinding;
        },
        refuse: async (episodeId: string): Promise<string> => {
            const result = await call(episodeId);
            assert.equal(result.isError, true);
            return result.content.find((part) => part.text)?.text ?? "";
        },
        cleanup: () => rmSync(temporaryRoot, { recursive: true, force: true })
    };
}

test("a reproduced episode becomes a reproducible finding whose identity Runtime derived", async () => {
    const api = await harness();
    try {
        const finding = await api.create("episode-replay");
        const fingerprint = createHash("sha256")
            .update(playtestFindingIdentityHashInput(playtestFindingIdentity(WORKSPACE_ID, SYMPTOM)))
            .digest("hex");
        assert.equal(finding.findingId, `finding-${fingerprint}`);
        assert.equal(finding.evidenceStatus, "reproducible");
        assert.equal(finding.investigationStatus, "new");
        assert.equal(finding.severity, "major");
        assert.deepEqual(
            finding.evidenceRefs.map((reference) => reference.id),
            ["episode-source", "episode-replay"]
        );
        assert.equal(api.stored.length, 1);

        assert.deepEqual(await api.create("episode-replay"), finding, "asking again for the same episode writes nothing");
        assert.equal(api.stored.length, 1);

        const extended = await api.create("episode-replay-2");
        assert.equal(extended.findingId, finding.findingId);
        assert.equal(extended.version, 2);
        assert.deepEqual(
            extended.evidenceRefs.map((reference) => reference.id),
            ["episode-source", "episode-replay", "episode-replay-2"]
        );
        assert.equal(api.stored.length, 2);
    } finally {
        api.cleanup();
    }
});

test("an episode that did not reproduce its symptom, or is no reproduction, is refused", async () => {
    const api = await harness();
    try {
        assert.match(await api.refuse("episode-missed"), /autodev_control_playtesting_finding_refused.*not-reproduced/su);
        assert.match(await api.refuse("episode-play"), /autodev_control_playtesting_finding_refused.*reproduction episode/su);
        assert.match(await api.refuse("episode-unknown"), /autodev_control_playtesting_episode_not_found/u);
        assert.equal(api.stored.length, 0);
    } finally {
        api.cleanup();
    }
});

test("only root and the operator create findings", async () => {
    const api = await harness("validator");
    try {
        assert.match(await api.refuse("episode-replay"), /playtest_forbidden/u);
        assert.equal(api.stored.length, 0);
    } finally {
        api.cleanup();
    }
});
