import assert from "node:assert/strict";
import { test } from "node:test";

import { createAgentActivityTracker } from "@simulatorlife/autodev-runtime/agents";
import {
    doesMatchProjectedAgent,
    emptyUsageBucket,
    extractWorkspaceIdWithAmbiguity,
    formatWorkspaceSkills,
    getDefaultUsageTracker,
    MAX_UNKNOWN_WORKSPACE_IDS,
    readNamedAttribute,
    safeAgentIdentity,
    safePrivacyWorkspace,
    safeWorkspaceId,
    toolKey,
    toolNameAttribute,
    toolServerAttribute,
    UNATTRIBUTED_DIMENSION,
    usageKey,
    usageOrigin,
    usageSnapshot,
    UsageTracker
} from "@simulatorlife/autodev-runtime/router/usage";

test("emptyUsageBucket produces standard zeroed telemetry counters", () => {
    const bucket = emptyUsageBucket();
    assert.deepEqual(bucket, {
        attempts: 0,
        successes: 0,
        failures: 0,
        skipped: 0,
        active: 0,
        durationMs: 0,
        maxDurationMs: 0,
        toolCalls: 0,
        lastUsedAt: null,
        lastFailure: null
    });
});

test("usageOrigin derives origin from the role alone", () => {
    assert.equal(usageOrigin("orchestrator"), "orchestrator");
    assert.equal(usageOrigin("explorer"), "subagent");
    assert.equal(usageOrigin("worker"), "subagent");
    // No role is a direct request whichever provider served it; a caller that
    // knows the request's place in the agent tree passes its origin explicitly.
    assert.equal(usageOrigin(null), "direct");
    assert.equal(usageOrigin(undefined), "direct");
});

test("usageKey formats null-delimited composite key", () => {
    assert.equal(usageKey("req-1", "openai", "gpt-4o"), "req-1\0openai\0gpt-4o");
});

test("safeWorkspaceId and privacy helpers hash local paths and sanitize metric labels", () => {
    assert.equal(safeWorkspaceId(""), "unknown");
    assert.equal(safeWorkspaceId(null), "unknown");
    assert.equal(safeWorkspaceId("  "), "unknown");

    // Absolute paths, home paths, and windows paths must be SHA-256 hashed
    const pathId = safeWorkspaceId("/Users/developer/project");
    assert.match(pathId, /^ws_[0-9a-f]{12}$/);
    assert.equal(pathId.includes("/Users/developer"), false);

    const homeId = safeWorkspaceId("~/workspace/app");
    assert.match(homeId, /^ws_[0-9a-f]{12}$/);

    const winId = safeWorkspaceId(String.raw`C:\Users\dev\project`);
    assert.match(winId, /^ws_[0-9a-f]{12}$/);

    // Safe names pass through sanitized
    assert.equal(safeWorkspaceId("owner/repo"), "owner/repo");
    assert.equal(safeWorkspaceId("my-clean-workspace_1"), "my-clean-workspace_1");

    // safeAgentIdentity
    assert.equal(safeAgentIdentity(null), UNATTRIBUTED_DIMENSION);
    assert.equal(safeAgentIdentity("/home/user/custom-agent"), `agent_${safeWorkspaceId("/home/user/custom-agent").slice(3)}`);
    assert.equal(safeAgentIdentity("custom-agent"), "custom-agent");

    // safePrivacyWorkspace
    assert.equal(safePrivacyWorkspace(null), UNATTRIBUTED_DIMENSION);
    assert.match(safePrivacyWorkspace("/Users/someone/repo"), /^ws_[0-9a-f]{12}$/);
    assert.equal(safePrivacyWorkspace("repo-name"), "repo-name");
});

test("extractWorkspaceIdWithAmbiguity extracts workspace IDs and detects ambiguity", () => {
    assert.deepEqual(extractWorkspaceIdWithAmbiguity(null), {
        id: null,
        ambiguous: false
    });
    assert.deepEqual(extractWorkspaceIdWithAmbiguity({}), {
        id: null,
        ambiguous: false
    });
    assert.deepEqual(extractWorkspaceIdWithAmbiguity({ workspace_id: "ws-1" }), {
        id: "ws-1",
        ambiguous: false
    });
    assert.deepEqual(extractWorkspaceIdWithAmbiguity({ "workspace.id": "ws-2" }), { id: "ws-2", ambiguous: false });
    assert.deepEqual(extractWorkspaceIdWithAmbiguity({ workspaceId: "ws-3" }), {
        id: "ws-3",
        ambiguous: false
    });

    // Matching values across keys
    assert.deepEqual(
        extractWorkspaceIdWithAmbiguity({
            workspace_id: "ws-same",
            workspaceId: "ws-same"
        }),
        {
            id: "ws-same",
            ambiguous: false
        }
    );

    // Conflicting values
    assert.deepEqual(
        extractWorkspaceIdWithAmbiguity({
            workspace_id: "ws-1",
            workspaceId: "ws-2"
        }),
        {
            id: null,
            ambiguous: true
        }
    );
});

test("readNamedAttribute, toolServerAttribute, and toolKey extract tool attributes", () => {
    const attributes = {
        tool_name: "read_file",
        source: "builtin",
        mcp_server: "filesystem"
    };
    assert.equal(readNamedAttribute(attributes, "fallback", "nonexistent", "tool_name"), "read_file");
    assert.equal(readNamedAttribute(attributes, "fallback", "nonexistent"), "fallback");

    assert.equal(toolServerAttribute(attributes), "filesystem");
    assert.equal(toolNameAttribute(attributes), "read_file");
    assert.equal(toolKey(attributes), "read_file::builtin::filesystem");
});

test("Workspace registry registers, handles duplicates, and fails on conflict", () => {
    const tracker = new UsageTracker();

    assert.equal(tracker.registerWorkspaceId("", "RepoA"), false);
    assert.equal(tracker.registerWorkspaceId("ws-1", ""), false);

    assert.equal(tracker.registerWorkspaceId("ws-1", "RepoA"), true);
    assert.equal(tracker.workspaceIdRegistry.get(safeWorkspaceId("ws-1")), "RepoA");

    // Same key re-registration succeeds
    assert.equal(tracker.registerWorkspaceId("ws-1", "RepoA"), true);

    // Conflicting key fails closed, purges mapping, and marks conflict
    assert.equal(tracker.registerWorkspaceId("ws-1", "RepoB"), false);
    assert.equal(tracker.workspaceIdRegistry.has(safeWorkspaceId("ws-1")), false);
    assert.equal(tracker.workspaceIdConflicts.has(safeWorkspaceId("ws-1")), true);

    // Subsequent registration on conflicted ID still returns false
    assert.equal(tracker.registerWorkspaceId("ws-1", "RepoA"), false);
});

test("Attribution diagnostics tracks counts, reason breakdowns, and caps unknown workspace IDs", () => {
    const tracker = new UsageTracker();

    assert.deepEqual(tracker.attributionDiagnosticsStatus(), {
        total: 0,
        attributed: 0,
        unattributed: 0,
        byReason: {
            missing_workspace: 0,
            unknown_workspace_id: 0
        },
        unknownWorkspaceIds: []
    });

    tracker.recordAttributionDiagnostic({ attributed: true });
    tracker.recordAttributionDiagnostic({ attributed: true });
    tracker.recordAttributionDiagnostic({
        attributed: false,
        reason: "missing_workspace"
    });
    tracker.recordAttributionDiagnostic({
        attributed: false,
        reason: "unknown_workspace_id",
        unknownWorkspaceId: "ws-bad"
    });

    const status = tracker.attributionDiagnosticsStatus();
    assert.equal(status.total, 4);
    assert.equal(status.attributed, 2);
    assert.equal(status.unattributed, 2);
    assert.equal(status.byReason.missing_workspace, 1);
    assert.equal(status.byReason.unknown_workspace_id, 1);
    assert.deepEqual(status.unknownWorkspaceIds, ["ws-bad"]);

    // Add 120 unique unknown workspace IDs to test eviction cap
    for (let index = 0; index < 120; index++) {
        tracker.recordAttributionDiagnostic({
            attributed: false,
            reason: "unknown_workspace_id",
            unknownWorkspaceId: `ws-unknown-${index}`
        });
    }
    const cappedStatus = tracker.attributionDiagnosticsStatus();
    assert.equal(cappedStatus.unknownWorkspaceIds.length, MAX_UNKNOWN_WORKSPACE_IDS);
    assert.equal(cappedStatus.unknownWorkspaceIds[0], "ws-unknown-20");
    assert.equal(cappedStatus.unknownWorkspaceIds.includes("ws-bad"), false);
    assert.equal(cappedStatus.unknownWorkspaceIds.includes("ws-unknown-119"), true);

    tracker.recordAttributionDiagnostic({
        attributed: false,
        reason: "unknown_workspace_id",
        unknownWorkspaceId: "ws-unknown-20"
    });
    const refreshedStatus = tracker.attributionDiagnosticsStatus();
    assert.equal(refreshedStatus.unknownWorkspaceIds.length, MAX_UNKNOWN_WORKSPACE_IDS);
    assert.equal(refreshedStatus.unknownWorkspaceIds[0], "ws-unknown-21");
    assert.equal(refreshedStatus.unknownWorkspaceIds.at(-1), "ws-unknown-20");

    tracker.resetAttributionDiagnostics();
    assert.equal(tracker.attributionDiagnosticsStatus().total, 0);
    assert.equal(tracker.attributionDiagnosticsStatus().unknownWorkspaceIds.length, 0);
});

test("Workspace bucket management and formatting", () => {
    const tracker = new UsageTracker();
    const wsBucket = tracker.workspaceBucket("test-repo", "test-cwd");
    assert.equal(wsBucket.cwd, "test-cwd");

    const skill = tracker.workspaceSkillBucket(wsBucket, "git-commit");
    skill.total = 3;
    skill.uses = 2;
    skill.byStatus = { success: 2 };
    const formattedSkills = formatWorkspaceSkills(wsBucket.skills);
    assert.equal(formattedSkills.length, 1);
    assert.equal(formattedSkills[0]!.skill, "git-commit");
});

test("recordUsageEvent updates counters across phase transitions", () => {
    const tracker = new UsageTracker();

    // Phase selected
    tracker.recordUsageEvent({
        phase: "selected",
        requestId: "req-1",
        role: "explorer",
        provider: "anthropic",
        model: "claude-3-5-sonnet",
        workspace: { key: "AutoDev", cwd: "AutoDev" },
        timestamp: "2026-09-16T12:00:00Z"
    });

    assert.equal(tracker.usageTelemetry.totals.attempts, 1);
    assert.equal(tracker.usageTelemetry.totals.lastUsedAt, "2026-09-16T12:00:00Z");
    assert.equal(tracker.usageTelemetry.byRole.explorer!.attempts, 1);
    assert.equal(tracker.usageTelemetry.byModel["anthropic/claude-3-5-sonnet"]!.attempts, 1);
    assert.equal(tracker.usageTelemetry.byOrigin.subagent!.attempts, 1);
    assert.equal(tracker.usageTelemetry.byWorkspace.AutoDev!.attempts, 1);

    // Phase result - success
    tracker.recordUsageEvent({
        phase: "result",
        requestId: "req-1",
        role: "explorer",
        provider: "anthropic",
        model: "claude-3-5-sonnet",
        workspace: { key: "AutoDev", cwd: "AutoDev" },
        outcome: "success",
        elapsedMs: 250,
        toolCalls: 3,
        timestamp: "2026-09-16T12:00:01Z"
    });

    assert.equal(tracker.usageTelemetry.totals.successes, 1);
    assert.equal(tracker.usageTelemetry.totals.durationMs, 250);
    assert.equal(tracker.usageTelemetry.totals.maxDurationMs, 250);
    assert.equal(tracker.usageTelemetry.totals.toolCalls, 3);
    assert.equal(tracker.inFlightUsage.size, 0);

    // Phase skipped
    tracker.recordUsageEvent({
        phase: "skipped",
        requestId: "req-2",
        role: "orchestrator",
        provider: "codex",
        model: "codex-model",
        timestamp: "2026-09-16T12:00:02Z"
    });
    assert.equal(tracker.usageTelemetry.totals.skipped, 1);

    // Phase result - failure
    tracker.recordUsageEvent({
        phase: "selected",
        requestId: "req-3",
        role: "validator",
        provider: "openai",
        model: "gpt-4o",
        timestamp: "2026-09-16T12:00:03Z"
    });
    tracker.recordUsageEvent({
        phase: "result",
        requestId: "req-3",
        role: "validator",
        provider: "openai",
        model: "gpt-4o",
        outcome: "failure",
        failureClass: "rate_limit",
        status: 429,
        elapsedMs: 50,
        timestamp: "2026-09-16T12:00:04Z"
    });

    assert.equal(tracker.usageTelemetry.totals.failures, 1);
    assert.deepEqual(tracker.usageTelemetry.totals.lastFailure, {
        timestamp: "2026-09-16T12:00:04Z",
        class: "rate_limit",
        status: 429
    });
});

test("projectLiveAgents and usageStatus reflect live agent activity", () => {
    const activityTracker = createAgentActivityTracker({
        ttlMs: 60_000,
        now: () => 1000
    });
    const tracker = new UsageTracker({ activityTracker });

    activityTracker.beginRequest("req-agent-1", {
        requestId: "req-agent-1",
        provider: "anthropic",
        model: "claude-3-5-sonnet",
        role: "explorer",
        origin: "subagent",
        workspace: "RepoX"
    });

    const projection = tracker.projectLiveAgents(1000);
    assert.equal(projection.canonicalTotal, 1);
    assert.equal(projection.byProvider.anthropic, 1);
    assert.equal(projection.byModel["anthropic/claude-3-5-sonnet"], 1);
    assert.equal(projection.byRole.explorer, 1);
    assert.equal(projection.byWorkspace.RepoX, 1);

    const status = tracker.usageStatus(1000, projection);
    assert.equal(status.totals.active, 1);
    assert.equal((status.byWorkspace.RepoX as Record<string, unknown>)?.active, 1);
    assert.equal(status.byRole.explorer!.active, 1);
});

test("usagePersistenceSnapshot and restoreUsagePersistenceSnapshot preserve full telemetry state", () => {
    const tracker = new UsageTracker();

    tracker.registerWorkspaceId("ws-pers", "RepoPersistence");
    tracker.recordUsageEvent({
        phase: "selected",
        requestId: "req-p1",
        role: "default",
        provider: "anthropic",
        model: "sonnet",
        workspace: {
            key: "RepoPersistence",
            cwd: "RepoPersistence",
            workspace_id: "ws-pers"
        },
        timestamp: "2026-09-16T10:00:00Z"
    });
    tracker.recordUsageEvent({
        phase: "result",
        requestId: "req-p1",
        role: "default",
        provider: "anthropic",
        model: "sonnet",
        workspace: { key: "RepoPersistence", cwd: "RepoPersistence" },
        outcome: "success",
        elapsedMs: 120,
        toolCalls: 2,
        timestamp: "2026-09-16T10:00:01Z"
    });

    const wsBucket = tracker.workspaceBucket("RepoPersistence");
    wsBucket.skillUses = 5;
    wsBucket.skillsCapable = true;

    const snapshot = tracker.usagePersistenceSnapshot();
    assert.equal(snapshot.schemaVersion, 8);
    assert.equal(snapshot.totals.attempts, 1);
    assert.equal(snapshot.totals.successes, 1);
    assert.equal(snapshot.totals.toolCalls, 2);
    assert.equal(snapshot.workspaceRegistry.length, 1);
    const persistedWorkspace = snapshot.byWorkspace.RepoPersistence;
    assert.ok(persistedWorkspace && typeof persistedWorkspace === "object" && "skillUses" in persistedWorkspace);
    for (const transientMapField of ["skills", "bridgeObservations", "skillsExposed"])
        assert.equal(Object.hasOwn(persistedWorkspace, transientMapField), false);
    assert.equal(persistedWorkspace.skillUses, 5);

    // Restore into a clean tracker
    const cleanTracker = new UsageTracker();
    cleanTracker.restoreUsagePersistenceSnapshot(snapshot);

    assert.equal(cleanTracker.usageTelemetry.totals.attempts, 1);
    assert.equal(cleanTracker.usageTelemetry.totals.successes, 1);
    assert.equal(cleanTracker.usageTelemetry.totals.durationMs, 120);
    assert.equal(cleanTracker.usageTelemetry.totals.toolCalls, 2);

    const restoredWs = cleanTracker.workspaceBucket("RepoPersistence");
    assert.equal(restoredWs.attempts, 1);
    assert.equal(restoredWs.skillUses, 5);
    assert.equal(restoredWs.skillsCapable, true);
    assert.equal(cleanTracker.workspaceIdRegistry.get(safeWorkspaceId("ws-pers")), "RepoPersistence");

    // Verify unsupported schema versions fail closed (do not alter state)
    const emptyStateTracker = new UsageTracker();
    emptyStateTracker.restoreUsagePersistenceSnapshot({
        schemaVersion: 6,
        totals: { attempts: 999 }
    });
    assert.equal(emptyStateTracker.usageTelemetry.totals.attempts, 0);

    const malformedFailureTracker = new UsageTracker();
    malformedFailureTracker.restoreUsagePersistenceSnapshot({
        schemaVersion: 8,
        totals: { lastFailure: { timestamp: 42, class: true } }
    });
    assert.equal(malformedFailureTracker.usageTelemetry.totals.lastFailure, null);

    const nullFailureClassTracker = new UsageTracker();
    nullFailureClassTracker.restoreUsagePersistenceSnapshot({
        schemaVersion: 8,
        totals: {
            lastFailure: {
                timestamp: "2026-10-03T00:00:00.000Z",
                class: null,
                status: null
            }
        }
    });
    assert.deepEqual(nullFailureClassTracker.usageTelemetry.totals.lastFailure, {
        timestamp: "2026-10-03T00:00:00.000Z",
        class: null,
        status: null
    });
});

test("default instance convenience exports delegate correctly", () => {
    getDefaultUsageTracker().resetUsageTelemetry();
    getDefaultUsageTracker().resetAttributionDiagnostics();

    assert.equal(getDefaultUsageTracker().registerWorkspaceId("ws-default", "DefaultRepo"), true);
    getDefaultUsageTracker().recordUsageEvent({
        phase: "selected",
        requestId: "req-def",
        role: "worker",
        provider: "anthropic",
        model: "sonnet",
        workspace: { key: "DefaultRepo", cwd: "DefaultRepo" },
        timestamp: "2026-09-16T15:00:00Z"
    });

    const snapshot = getDefaultUsageTracker().usagePersistenceSnapshot();
    assert.equal(snapshot.totals.attempts, 1);

    const status = getDefaultUsageTracker().usageStatus();
    assert.equal(status.totals.attempts, 1);

    getDefaultUsageTracker().resetUsageTelemetry();
    assert.equal(getDefaultUsageTracker().usageStatus().totals.attempts, 0);
});

test("a skill read counts once under its workspace, and a read with none is unattributed", () => {
    const tracker = new UsageTracker();
    const read = {
        eventId: `read:${"b".repeat(64)}`,
        skill: "orchestration",
        outcome: "read" as const,
        workspace: "AutoDev"
    };
    assert.equal(tracker.recordSkillRead(read), true);
    // A retried post carries the same identity and is the same read.
    assert.equal(tracker.recordSkillRead(read), false);
    assert.equal(
        tracker.recordSkillRead({
            eventId: `read:${"c".repeat(64)}`,
            skill: "orchestration",
            outcome: "read",
            workspace: null
        }),
        true
    );

    const bucket = tracker.usageTelemetry.byWorkspace.AutoDev;
    assert.equal(bucket?.skillUses, 1);
    assert.equal(bucket?.skillsCapable, true);
    assert.equal(bucket?.skills.get("orchestration")?.uses, 1);
    const diagnostics = tracker.attributionDiagnosticsStatus();
    assert.equal(diagnostics.attributed, 1);
    assert.equal(diagnostics.byReason.missing_workspace, 1);

    // A reset forgets the identities with the counts they produced.
    tracker.resetUsageTelemetry();
    assert.equal(tracker.recordSkillRead(read), true);
});

test("a failed skill read is a skill error, not a use", () => {
    const tracker = new UsageTracker();
    assert.equal(
        tracker.recordSkillRead({ eventId: `read:${"d".repeat(64)}`, skill: "orchestration", outcome: "error", workspace: "AutoDev" }),
        true
    );
    const bucket = tracker.usageTelemetry.byWorkspace.AutoDev;
    assert.equal(bucket?.skillUses, 0);
    assert.equal(bucket?.skills.get("orchestration")?.uses, 0);
    assert.equal(bucket?.skills.get("orchestration")?.errors, 1);
});
test("usageSnapshot counts live agents per dimension key and scopes them by workspace", () => {
    const activityTracker = createAgentActivityTracker({
        ttlMs: 60_000,
        now: () => 1000
    });
    const tracker = new UsageTracker({ activityTracker });

    activityTracker.beginRequest("req-snapshot-1", {
        requestId: "req-snapshot-1",
        provider: "openai",
        model: "gpt-4o",
        role: "explorer",
        workspace: "RepoX"
    });
    activityTracker.beginRequest("req-snapshot-2", {
        requestId: "req-snapshot-2",
        provider: "openai",
        model: "openai/gpt-4o",
        role: "explorer",
        workspace: "RepoX"
    });
    activityTracker.beginRequest("req-snapshot-3", {
        requestId: "req-snapshot-3",
        provider: "anthropic",
        model: "claude-3-5-sonnet",
        role: "worker",
        workspace: "RepoY"
    });
    activityTracker.beginRequest("req-snapshot-4", {
        requestId: "req-snapshot-4",
        provider: null,
        model: null,
        role: null,
        workspace: "RepoY"
    });

    const projection = tracker.projectLiveAgents(1000);

    const roleSnapshot = usageSnapshot({ explorer: emptyUsageBucket() }, "role", projection);
    assert.equal(roleSnapshot.explorer!.active, 2);
    assert.equal(roleSnapshot.worker!.active, 1);
    assert.equal(roleSnapshot.unattributed!.active, 1);
    // The role dimension always reports the orchestrator, live or not.
    assert.equal(roleSnapshot.orchestrator!.active, 0);

    // A model bucket is keyed by provider and model, and a model that already
    // carries its provider prefix is not prefixed twice.
    const modelSnapshot = usageSnapshot({ "openai/gpt-4o": emptyUsageBucket(), unattributed: emptyUsageBucket() }, "model", projection);
    assert.equal(modelSnapshot["openai/gpt-4o"]!.active, 2);
    assert.equal(modelSnapshot["anthropic/claude-3-5-sonnet"]!.active, 1);
    // An agent without a provider contributes to no model bucket, and the
    // unattributed model bucket is never reported.
    assert.equal(modelSnapshot.unattributed, undefined);

    const providerSnapshot = usageSnapshot({ openai: emptyUsageBucket() }, "provider", projection);
    assert.equal(providerSnapshot.openai!.active, 2);
    assert.equal(providerSnapshot.anthropic!.active, 1);

    // The workspace filter scopes the snapshot to a single workspace.
    const repositoryX = usageSnapshot({ explorer: emptyUsageBucket() }, "role", projection, { workspace: "RepoX" });
    assert.equal(repositoryX.explorer!.active, 2);
    assert.equal(repositoryX.worker, undefined);

    const repositoryY = usageSnapshot({}, "role", projection, { workspace: "RepoY" });
    assert.equal(repositoryY.worker!.active, 1);
    assert.equal(repositoryY.unattributed!.active, 1);

    // The matcher answers for one agent and one bucket key at a time.
    const explorer = projection.allLiveAgents.find((agent) => agent.role === "explorer")!;
    assert.equal(doesMatchProjectedAgent(explorer, "role", "explorer"), true);
    assert.equal(doesMatchProjectedAgent(explorer, "role", "worker"), false);
    assert.equal(doesMatchProjectedAgent(explorer, "provider", "openai"), true);
    assert.equal(doesMatchProjectedAgent(explorer, "model", "openai/gpt-4o"), true);
    assert.equal(doesMatchProjectedAgent(explorer, "model", "gpt-4o"), false);
    assert.equal(doesMatchProjectedAgent(explorer, "workspace", "RepoX"), true);
    assert.equal(doesMatchProjectedAgent(explorer, "workspace", "RepoY"), false);
    assert.equal(doesMatchProjectedAgent(explorer, "role", "explorer", { workspace: "RepoY" }), false);
});
