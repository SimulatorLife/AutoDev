/**
Every way a launch, an input or a session can reach a game it was not
permitted to play, and what the run owner answers.
*/
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
    type PlaytestLaunchRequest,
    WORKSPACE_PLAYTESTING_LIMITS,
    WORKSPACE_PLAYTESTING_LIMITS_BOUNDS,
    type WorkspacePlaytestingGrant
} from "@simulatorlife/autodev-core";

import { resolvePlaytestingSessionContext } from "../src/control-api/playtesting-session-context.ts";
import { PlaytestArtifactStore } from "../src/playtesting/artifact-store.ts";
import { PlaytestEpisodeToolRegistry } from "../src/playtesting/episode-tools/episode-tool-registry.ts";
import { type PlaytestLaunchRefusal, PlaytestLaunchRefusedError, type PlaytestMcpSession } from "../src/playtesting/run-control.ts";
import { playtestingGrant, playtestingLimits, revokedPlaytestingGrant } from "./support/playtesting-grant.ts";
import { inMemoryPlaytestLaunchIntentRepository } from "./support/playtesting-launch-intents.ts";
import { consoleOperatorSession, hostReadyRunControl, urlLaunchRequest } from "./support/playtesting-run-control.ts";
import { callOrNull, standInPlayer } from "./support/playtesting-stand-in-player.ts";
import { runAgentEpisode, visualEpisodeFixture } from "./support/playtesting-visual-episode.ts";

function temporaryDirectory(prefix: string): string {
    const directory = mkdtempSync(path.join(tmpdir(), prefix));
    return realpathSync(directory);
}

const WORKSPACE_ID = "fixture/launch-admission";
const OPERATOR = consoleOperatorSession(WORKSPACE_ID);

/**
A run owner that fails the test if a refused launch reaches the store or a browser.
*/
function refusingRunControl(t: { after(callback: () => void): void }, read: () => WorkspacePlaytestingGrant | null) {
    const root = temporaryDirectory("playtest-launch-admission-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const fixture = visualEpisodeFixture({ workspaceId: WORKSPACE_ID, limits: {} });
    const unreachable = async (): Promise<never> => {
        throw new Error("a refused launch must not get this far");
    };
    return hostReadyRunControl({
        artifactStoreForWorkspace: () => new PlaytestArtifactStore({ workspaceId: WORKSPACE_ID, rootDirectory: root }),
        playtestRepository: { ...fixture.repository([]), insertBatch: unreachable, insertEpisode: unreachable },
        launchIntentRepository: inMemoryPlaytestLaunchIntentRepository(),
        grantRepository: { read },
        readWorkspaceCatalog: fixture.workspaceCatalog,
        openVisualDriver: unreachable
    });
}

const GRANT = playtestingGrant(WORKSPACE_ID);

const REFUSALS: readonly {
    readonly name: string;
    readonly code: PlaytestLaunchRefusal;
    readonly grant?: WorkspacePlaytestingGrant | null;
    readonly session?: PlaytestMcpSession;
    readonly request?: Partial<PlaytestLaunchRequest>;
}[] = [
    { name: "a workspace with no grant", code: "autodev_control_playtesting_grant_required", grant: null },
    { name: "a revoked grant", code: "autodev_control_playtesting_grant_required", grant: revokedPlaytestingGrant(GRANT) },
    {
        name: "stale capabilities",
        code: "autodev_control_playtesting_capability_revision_changed",
        request: { capabilityRevision: "0".repeat(64) }
    },
    {
        name: "the current commit on a host that cannot confine a game",
        code: "autodev_control_playtesting_launch_source_unavailable",
        request: { launchSource: { kind: "commit" } }
    },
    {
        name: "the working tree on a host that cannot confine a game",
        code: "autodev_control_playtesting_launch_source_unavailable",
        request: { launchSource: { kind: "working-tree" } }
    },
    {
        name: "a URL from an agent",
        code: "autodev_control_playtesting_url_operator_required",
        session: { workspaceId: WORKSPACE_ID, role: "playtester", actor: "agent-1" }
    },
    {
        name: "a URL from a caller that only names the operator role",
        code: "autodev_control_playtesting_url_operator_required",
        session: { workspaceId: WORKSPACE_ID, role: "operator", actor: "operator-1" }
    },
    {
        name: "a URL the grant does not permit",
        code: "autodev_control_playtesting_url_not_granted",
        grant: playtestingGrant(WORKSPACE_ID, { allowRunningUrl: false })
    },
    {
        name: "a README-informed player of a URL",
        code: "autodev_control_playtesting_persona_unavailable",
        request: { persona: "readme-informed-player" }
    }
];

for (const refusal of REFUSALS) {
    test(`a launch is refused for ${refusal.name}`, async (t) => {
        const grant = refusal.grant === undefined ? GRANT : refusal.grant;
        const session = refusal.session ?? OPERATOR;
        const control = refusingRunControl(t, () => grant);
        const request = await urlLaunchRequest(control, session, refusal.request);
        await assert.rejects(
            async () => control.startRun(session, request),
            (error: unknown) => error instanceof PlaytestLaunchRefusedError && error.code === refusal.code
        );
    });
}

test("a launch is refused when it raises any one limit above the grant, and is never lowered to it", async (t) => {
    const control = refusingRunControl(t, () => GRANT);
    for (const limit of WORKSPACE_PLAYTESTING_LIMITS) {
        assert.ok(GRANT.limits[limit] < WORKSPACE_PLAYTESTING_LIMITS_BOUNDS[limit][1], limit);
        const request = await urlLaunchRequest(control, OPERATOR, { limits: { ...GRANT.limits, [limit]: GRANT.limits[limit] + 1 } });
        await assert.rejects(
            async () => control.startRun(OPERATOR, request),
            (error: unknown) =>
                error instanceof PlaytestLaunchRefusedError &&
                error.code === "autodev_control_playtesting_limits_above_grant" &&
                error.message.includes(limit)
        );
    }
});

test("a launch is refused while the grant cannot be read", async (t) => {
    let isStoreReadable = true;
    const control = refusingRunControl(t, () => {
        if (isStoreReadable) return GRANT;
        throw new Error("synthetic storage failure");
    });
    const request = await urlLaunchRequest(control, OPERATOR);
    isStoreReadable = false;
    await assert.rejects(
        async () => control.startRun(OPERATOR, request),
        (error: unknown) => error instanceof PlaytestLaunchRefusedError && error.code === "autodev_control_playtesting_grant_store_unavailable"
    );
});

test("a launch prepared under one grant is refused under the next, whatever its terms", async (t) => {
    let grant = GRANT;
    const control = refusingRunControl(t, () => grant);
    const request = await urlLaunchRequest(control, OPERATOR);
    grant = { ...GRANT, grantId: "grant-fixture-2", revision: 3 };
    await assert.rejects(
        async () => control.startRun(OPERATOR, request),
        (error: unknown) => error instanceof PlaytestLaunchRefusedError && error.code === "autodev_control_playtesting_capability_revision_changed"
    );
});

test("capabilities say what each caller may launch and why not", async (t) => {
    let grant: WorkspacePlaytestingGrant | null = GRANT;
    const control = refusingRunControl(t, () => grant);
    const codes = (readiness: { readonly reasons: readonly { readonly code: string }[] }) => readiness.reasons.map((reason) => reason.code);

    const operator = await control.getCapabilities(OPERATOR, WORKSPACE_ID);
    assert.equal(operator.readiness.status, "ready");
    assert.equal(operator.launchSources.url.status, "ready");
    assert.deepEqual(operator.grant, GRANT);
    for (const kind of ["commit", "working-tree"] as const) {
        assert.equal(operator.launchSources[kind].status, "unavailable");
        assert.deepEqual(codes(operator.launchSources[kind]), ["launch-sandbox-unavailable", "workspace-checkout-unavailable"]);
    }

    const agent = await control.getCapabilities({ workspaceId: WORKSPACE_ID, role: "playtester", actor: "agent-1" }, WORKSPACE_ID);
    assert.deepEqual(codes(agent.launchSources.url), ["url-operator-required"]);
    assert.notEqual(agent.capabilityRevision, operator.capabilityRevision);

    grant = revokedPlaytestingGrant(GRANT);
    const revoked = await control.getCapabilities(OPERATOR, WORKSPACE_ID);
    assert.equal(revoked.grant, null, "a revoked grant is not offered as one in force");
    assert.deepEqual(codes(revoked.readiness), ["playtesting-grant-required"]);
});

test("a repeated launch request returns its first receipt even after the grant is gone", async (t) => {
    const root = temporaryDirectory("playtest-launch-retry-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const fixture = visualEpisodeFixture({ workspaceId: WORKSPACE_ID, limits: {} });
    const batches: never[] = [];
    const episodeTools = new PlaytestEpisodeToolRegistry();
    const player = standInPlayer(episodeTools, async () => 0);
    const control = hostReadyRunControl({
        artifactStoreForWorkspace: () => new PlaytestArtifactStore({ workspaceId: WORKSPACE_ID, rootDirectory: root }),
        playtestRepository: fixture.repository([], batches),
        launchIntentRepository: inMemoryPlaytestLaunchIntentRepository(),
        grantRepository: fixture.grants,
        readWorkspaceCatalog: fixture.workspaceCatalog,
        episodeTools,
        player
    });
    const request = await urlLaunchRequest(control, OPERATOR);
    const first = await control.startRun(OPERATOR, request);
    await control.waitForRun(OPERATOR, WORKSPACE_ID, first.batchId, 10_000);
    fixture.grants.grant = null;
    const second = await control.startRun(OPERATOR, request);
    assert.equal(second.batchId, first.batchId);
    assert.equal(player.launches.length, 1, "the retry must not start a second run");
});

test("revoking the grant ends the episode in play, refuses its next call and cancels the queued episodes", async () => {
    const { promise: playing, resolve: hasStarted } = Promise.withResolvers<void>();
    const afterRevocation: boolean[] = [];
    const run = await runAgentEpisode({
        limits: { episodeCount: 2 },
        script: async (turn) => {
            await turn.call("playtest.launchGame", { kind: "url" });
            hasStarted();
            await new Promise<void>((resolve) => {
                turn.signal.addEventListener("abort", () => resolve(), { once: true });
            });
            afterRevocation.push((await callOrNull(turn, "playtest.pressKey", { key: "Space" }))?.isError ?? true);
        },
        whileRunning: async (grants) => {
            await playing;
            assert.ok(grants.grant);
            grants.grant = revokedPlaytestingGrant(grants.grant);
        }
    });
    assert.equal(run.player.launches.length, 1, "the second episode never dispatched a player");
    assert.deepEqual(afterRevocation, [true], "no input followed the revocation");
    assert.equal(run.episode.status, "cancelled");
    assert.equal(run.batch.status, "cancelled");
    assert.equal(run.batch.cancellationReason, "approval-revoked");
    assert.equal(run.batch.counts.started, 1);
    assert.equal(run.batch.unobservedAssignments?.length, 1);
});

test("only an operator the Control API authenticated itself carries operator authority", () => {
    const direct = (actor: Parameters<typeof resolvePlaytestingSessionContext>[0]["actor"]) =>
        resolvePlaytestingSessionContext({ rawHeader: null, actor, workspaceId: WORKSPACE_ID, requiresSessionHeader: false });
    assert.equal(direct({ actor: "person", role: "operator" }).operatorAuthenticated, true);
    assert.equal(direct({ actor: "person", role: "viewer" }).operatorAuthenticated, undefined);
    assert.equal(direct({ actor: "service", role: "operator", playtestingService: true }).operatorAuthenticated, undefined);

    const forwarded = (session: Record<string, unknown>) =>
        resolvePlaytestingSessionContext({
            rawHeader: Buffer.from(JSON.stringify(session)).toString("base64url"),
            actor: { actor: "service", role: "operator" },
            workspaceId: WORKSPACE_ID,
            requiresSessionHeader: false
        });
    assert.equal(forwarded({ workspaceId: WORKSPACE_ID, role: "operator", actor: "agent-1" }).operatorAuthenticated, undefined);
    assert.throws(
        () => forwarded({ workspaceId: WORKSPACE_ID, role: "operator", actor: "agent-1", operatorAuthenticated: true }),
        /session context is invalid/u
    );
});

test("a grant limits a request that asks for less without changing what was asked", async (t) => {
    const control = refusingRunControl(t, () => playtestingGrant(WORKSPACE_ID, { limits: playtestingLimits({ episodeCount: 5 }) }));
    const request = await urlLaunchRequest(control, OPERATOR, { limits: playtestingLimits({ episodeCount: 2 }) });
    // The store refuses the write, so an admitted launch is recognised by getting that far.
    await assert.rejects(
        async () => control.startRun(OPERATOR, request),
        (error: unknown) => !(error instanceof PlaytestLaunchRefusedError)
    );
});
