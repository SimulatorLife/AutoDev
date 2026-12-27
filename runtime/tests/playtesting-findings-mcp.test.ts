/**
`playtest.createFinding` and `playtest.draftIssue`, driven through the real MCP
server: a finding comes only from a reproduction episode that showed its
symptom again, and Runtime derives everything about it from that episode's
record; an issue draft is written only under a grant that reports for review.

The repository and the grant store are the only substituted seams.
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
    type PlaytestIssueDraft,
    type PlaytestReproduction,
    type WorkspacePlaytestingGrant
} from "@simulatorlife/autodev-core";
import { PlaytestRevisionConflictError } from "@simulatorlife/autodev-data/playtesting";

import { PlaytestArtifactStore } from "../src/playtesting/artifact-store.ts";
import { createPlaytestRunControl, type PlaytestingRepositoryOps, type PlaytestMcpSession } from "../src/playtesting/run-control.ts";
import { playtestingGrant, revokedPlaytestingGrant } from "./support/playtesting-grant.ts";
import { createPlaytestMcpServer } from "./support/playtesting-mcp.ts";

const WORKSPACE_ID = "owner/finding-fixture";
const SYMPTOM = { kind: "page-error", text: "lantern is undefined" } as const;

function reproductionEpisode(episodeId: string, outcome: PlaytestReproduction["outcome"] | null): PlaytestEpisode {
    return {
        episodeId,
        identity: { workspaceId: WORKSPACE_ID },
        launchSource: { kind: "commit" },
        launchReceipt: null,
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

/**
Hold every fingerprint read until `readers` of them have arrived, so that many
concurrent requests all read the finding before any of them writes.
*/
function readBarrier(readers: number): () => Promise<void> {
    let arrived = 0;
    const { promise, resolve } = Promise.withResolvers<void>();
    return () => {
        arrived += 1;
        if (arrived >= readers) resolve();
        return promise;
    };
}

async function harness(
    role: PlaytestMcpSession["role"] = "operator",
    readGrant: () => WorkspacePlaytestingGrant | null = () => null,
    beforeFingerprintRead: () => Promise<void> = () => Promise.resolve()
) {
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
        async getFinding(workspaceId: string, findingId: string) {
            return workspaceId === WORKSPACE_ID ? (stored.findLast((finding) => finding.findingId === findingId) ?? null) : null;
        },
        async getLatestFindingByFingerprint(_workspaceId: string, fingerprint: string) {
            await beforeFingerprintRead();
            return stored.findLast((finding) => finding.fingerprint === fingerprint) ?? null;
        },
        // As Data stores a finding: one row per finding revision, the first writer's.
        async insertFinding(_workspaceId: string, finding: PlaytestFinding) {
            const existing = stored.find((row) => row.findingId === finding.findingId && row.version === finding.version);
            if (existing === undefined) stored.push(finding);
            else if (JSON.stringify(existing) !== JSON.stringify(finding)) {
                throw new PlaytestRevisionConflictError("playtest_findings", finding.findingId, finding.version);
            }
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
        grantRepository: { read: readGrant },
        readWorkspaceCatalog
    });
    const tools = (server as unknown as { _registeredTools: Record<string, { handler: (a: unknown) => Promise<unknown> }> })._registeredTools;
    const call = async (episodeId: string) =>
        (await tools["playtest.createFinding"]!.handler({ workspaceId: WORKSPACE_ID, episodeId })) as {
            isError?: boolean;
            content: { type: string; text?: string }[];
        };
    const draft = async (findingId: string) =>
        (await tools["playtest.draftIssue"]!.handler({ workspaceId: WORKSPACE_ID, findingId })) as {
            isError?: boolean;
            content: { type: string; text?: string }[];
        };
    return {
        stored,
        draft: async (findingId: string): Promise<PlaytestIssueDraft> => {
            const result = await draft(findingId);
            assert.equal(result.isError, undefined, result.content[0]?.text);
            return JSON.parse(result.content.find((part) => part.text)?.text ?? "{}") as PlaytestIssueDraft;
        },
        refuseDraft: async (findingId: string): Promise<string> => {
            const result = await draft(findingId);
            assert.equal(result.isError, true);
            return result.content.find((part) => part.text)?.text ?? "";
        },
        create: async (episodeId: string): Promise<PlaytestFinding> => {
            const result = await call(episodeId);
            assert.equal(result.isError, undefined, result.content[0]?.text);
            return JSON.parse(result.content.find((part) => part.text)?.text ?? "{}") as PlaytestFinding;
        },
        createOrRefuse: async (episodeId: string): Promise<{ readonly finding?: PlaytestFinding; readonly refusal?: string }> => {
            const result = await call(episodeId);
            const text = result.content.find((part) => part.text)?.text ?? "";
            return result.isError === true ? { refusal: text } : { finding: JSON.parse(text) as PlaytestFinding };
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

test("of concurrent requests that would write one finding revision, one is stored and the rest are refused", async () => {
    const api = await harness("operator", () => null, readBarrier(2));
    try {
        const outcomes = await Promise.allSettled([api.createOrRefuse("episode-replay"), api.createOrRefuse("episode-replay-2")]);
        const results = outcomes.map((outcome) => (outcome.status === "fulfilled" ? outcome.value : null));
        const created = results.filter((result) => result?.finding !== undefined);
        const refused = results.filter((result) => result?.refusal !== undefined);
        assert.equal(created.length, 1, "exactly one request stores revision 1");
        assert.equal(refused.length, 1);
        assert.match(refused[0]!.refusal!, /autodev_control_playtesting_finding_refused.*revision 1 of this finding first/su);
        assert.equal(api.stored.length, 1);
        assert.deepEqual(api.stored[0], created[0]!.finding);
    } finally {
        api.cleanup();
    }
});

test("requests racing with the same reproduction store it once and all succeed", async () => {
    const api = await harness("operator", () => null, readBarrier(3));
    try {
        const findings = await Promise.all([api.create("episode-replay"), api.create("episode-replay"), api.create("episode-replay")]);
        assert.equal(api.stored.length, 1);
        for (const finding of findings) assert.deepEqual(finding, api.stored[0]);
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

test("a finding is drafted as an issue only while the grant is in force and reports for review", async () => {
    let grant: WorkspacePlaytestingGrant | null = playtestingGrant(WORKSPACE_ID, { issueReporting: "review" });
    const api = await harness("operator", () => grant);
    try {
        const finding = await api.create("episode-replay");
        const draft = await api.draft(finding.findingId);
        assert.equal(draft.schema, "autodev-playtest-issue-draft-v1");
        assert.equal(draft.findingId, finding.findingId);
        assert.equal(draft.title, finding.title);
        assert.match(draft.body, /Episode `episode-replay`/u);
        assert.equal(api.stored.length, 1, "a draft is not stored and changes no finding");

        grant = playtestingGrant(WORKSPACE_ID, { issueReporting: "off" });
        assert.match(await api.refuseDraft(finding.findingId), /autodev_control_playtesting_issue_draft_refused.*Issue reporting is off/su);
        grant = revokedPlaytestingGrant(playtestingGrant(WORKSPACE_ID, { issueReporting: "review" }));
        assert.match(await api.refuseDraft(finding.findingId), /autodev_control_playtesting_issue_draft_refused.*revoked/su);
        grant = null;
        assert.match(await api.refuseDraft(finding.findingId), /autodev_control_playtesting_issue_draft_refused.*no Playtesting grant/su);
        assert.match(await api.refuseDraft("finding-" + "0".repeat(64)), /autodev_control_playtesting_finding_not_found/u);
    } finally {
        api.cleanup();
    }
});

test("a grant that cannot be read refuses the draft rather than reading as review", async () => {
    const api = await harness("operator", () => {
        throw new Error("unreadable");
    });
    try {
        const finding = await api.create("episode-replay");
        assert.match(await api.refuseDraft(finding.findingId), /autodev_control_playtesting_grant_unreadable/u);
    } finally {
        api.cleanup();
    }
});

test("only root and the operator draft issues", async () => {
    const api = await harness("validator", () => playtestingGrant(WORKSPACE_ID, { issueReporting: "review" }));
    try {
        assert.match(await api.refuseDraft("finding-" + "0".repeat(64)), /playtest_forbidden/u);
    } finally {
        api.cleanup();
    }
});
