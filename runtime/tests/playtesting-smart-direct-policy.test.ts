import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";

import {
    admitPlaytestVisualAction,
    type PlaytestDecisionBudget,
    type PlaytestPersona,
    PLAYTESTS_VISUAL_PROGRESS_VERSION,
    PLAYTESTS_VISUAL_STUCK_POLICY,
    type PlaytestVisualDecisionProgress,
    type PlaytestVisualObservation,
    type PlaytestVisualScope
} from "@simulatorlife/autodev-core";

import {
    CodexDecisionError,
    type CodexDecisionRequest,
    type CodexDecisionResult,
    type CodexDecisionRunner
} from "../src/playtesting/codex-decision.ts";
import { isSmartDirectVisualPolicyAvailable, SmartDirectPolicyError, SmartDirectVisualPolicy } from "../src/playtesting/smart-direct-policy.ts";
import { COOLDOWNS } from "../src/router/cooldown/index.ts";
import { QuotaPoll } from "../src/router/quota-poll.ts";
import { RoutingPolicy } from "../src/router/routing.ts";
import { ROUTING_POLICY } from "../src/router/routing-state.ts";

ROUTING_POLICY.setDiscoveredProviderModels("codex", [{ id: "gpt-6-sol", displayName: "GPT-6 Sol", routeability: { status: "supported" } }], {
    status: "observed"
});

const WORKSPACE_ID = "fixture/racing-game";
const ORIGIN = "http://127.0.0.1:5173";
const FRAME_BYTES = new TextEncoder().encode("bounded fixture frame bytes");

// Every decision turn runs in a private, source-empty directory. The fixture
// uses a real empty directory for the same reason.
const POLICY_WORKSPACE_ROOT = mkdtempSync(path.join(tmpdir(), "autodev-smart-direct-policy-test-"));
const POLICY_WORKSPACE = path.join(POLICY_WORKSPACE_ROOT, "workspace");
mkdirSync(POLICY_WORKSPACE, { mode: 0o700 });
test.after(() => {
    rmSync(POLICY_WORKSPACE_ROOT, { recursive: true, force: true });
});

const SCOPE: PlaytestVisualScope = {
    workspaceId: WORKSPACE_ID,
    origin: ORIGIN,
    inputKinds: ["keyboard", "pointer"],
    wallTimeMs: 60_000,
    artifactBytes: 8 * 1024 * 1024
};
const BUDGET: PlaytestDecisionBudget = { requestsPerEpisode: 8, tokensPerEpisode: 4000, screenshotsPerEpisode: 20 };

/**
The parts of a decision request that are the same for every decision of an
episode.
*/
const EPISODE = { scope: SCOPE, persona: "first-time-player", signal: new AbortController().signal } as const;

/**
The progress reading a decision request carries.

A request that says the game advanced is the ordinary one; the tests that
care about the reading pass their own.
*/
function progressReading(): PlaytestVisualDecisionProgress {
    return {
        version: PLAYTESTS_VISUAL_PROGRESS_VERSION,
        advanced: true,
        loading: false,
        unchangedSteps: 0,
        unchangedMs: 0,
        policy: PLAYTESTS_VISUAL_STUCK_POLICY
    };
}

function observation(overrides: Partial<PlaytestVisualObservation> = {}): PlaytestVisualObservation {
    return {
        schema: "autodev-playtest-visual-observation-v2",
        observationId: "observation-1",
        workspaceId: WORKSPACE_ID,
        episodeId: "episode-1",
        origin: ORIGIN,
        capturedAt: "2026-10-17T12:00:00.000Z",
        viewport: { width: 640, height: 480, deviceScaleFactor: 1 },
        frame: {
            artifactId: "frame-1",
            sha256: createHash("sha256").update(FRAME_BYTES).digest("hex"),
            bytes: FRAME_BYTES.byteLength,
            mediaType: "image/png"
        },
        privacyState: "redacted",
        controls: [
            {
                controlId: "control-start",
                role: "button",
                name: "Start race",
                enabled: true,
                focused: false,
                inputKind: "none",
                bounds: { x: 20, y: 20, width: 100, height: 40 }
            }
        ],
        visibleWarnings: [],
        phaseEvidence: null,
        progressEvidence: null,
        ...overrides
    };
}

function response(decision: unknown, usage?: CodexDecisionResult["usage"]): CodexDecisionResult {
    return {
        text: JSON.stringify(decision),
        usage: usage === undefined ? { inputTokens: 300, outputTokens: 40 } : usage
    };
}

function actDecision(action?: unknown) {
    const selectedAction = action ?? {
        kind: "activate-control",
        controlId: "control-start"
    };
    return {
        decision: "act",
        intention: "Start a race to inspect the first player-visible decision.",
        prediction: "The race screen will replace the title screen.",
        reasonCode: "begin-play",
        action: selectedAction,
        stopReason: null,
        focusReport: null
    };
}

function stopDecision(focusReport: Record<string, unknown>) {
    return {
        decision: "stop",
        intention: "The setup menu is visible.",
        prediction: "No further visible state change is expected.",
        reasonCode: "focus-observed",
        action: null,
        stopReason: "objective-achieved",
        focusReport
    };
}

function createPolicy(options: {
    readonly runDecision: CodexDecisionRunner;
    readonly budget?: Partial<PlaytestDecisionBudget>;
    readonly now?: () => number;
    readonly workspacePath?: string | null;
}): SmartDirectVisualPolicy {
    return new SmartDirectVisualPolicy(
        SCOPE,
        { ...BUDGET, ...options.budget },
        {
            model: "gpt-6-sol",
            runDecision: options.runDecision,
            workspacePath: options.workspacePath === undefined ? POLICY_WORKSPACE : options.workspacePath,
            ...(options.now !== undefined && { now: options.now })
        }
    );
}

test("Smart-direct sends only the redacted observation to its Codex turn and binds a grounded action", async () => {
    const requests: CodexDecisionRequest[] = [];
    const policy = createPolicy({
        runDecision: async (request) => {
            requests.push(request);
            return response(actDecision());
        }
    });
    const observed = observation({
        controls: [
            {
                controlId: "control-start",
                role: "button",
                name: "Contact race@example.test",
                enabled: true,
                focused: false,
                inputKind: "none",
                bounds: { x: 20, y: 20, width: 100, height: 40 }
            }
        ]
    });

    const decision = await policy.decide({
        ...EPISODE,
        observation: observed,
        frameBytes: FRAME_BYTES,
        areasOfFocus: "Explore the first race screen.",
        history: [],
        candidates: [],
        deadlineMonotonicMs: performance.now() + 5000,
        progress: progressReading()
    });

    assert.equal(decision.status, "act");
    if (decision.status !== "act") return;
    assert.equal(decision.selfReport, null);
    assert.deepEqual(decision.action, {
        schema: "autodev-playtest-visual-action-v2",
        workspaceId: WORKSPACE_ID,
        episodeId: "episode-1",
        observationId: "observation-1",
        kind: "activate-control",
        controlId: "control-start"
    });
    assert.equal(decision.modelId, "gpt-6-sol");
    assert.equal(decision.totalTokens, 340);
    assert.equal(requests.length, 1);
    const request = requests[0]!;
    assert.equal(request.model, "gpt-6-sol");
    assert.equal(request.workspacePath, POLICY_WORKSPACE);
    assert.match(request.prompt, /\[redacted\]/u);
    assert.doesNotMatch(request.prompt, /race@example\.test/u);
    // The verified frame travels as the turn's image, byte for byte.
    assert.deepEqual(request.image, FRAME_BYTES);
    // The answer is held to the decision's own shape.
    assert.deepEqual((request.outputSchema as { readonly required: readonly string[] }).required, [
        "decision",
        "intention",
        "prediction",
        "reasonCode",
        "action",
        "stopReason",
        "focusReport"
    ]);
    assert.equal(policy.usage().requestsAttempted, 1);
    assert.equal(policy.usage().decisionsReturned, 1);
    assert.equal(policy.usage().tokensUsed, 340);
    assert.equal(policy.usage().tokenUsageComplete, true);
    assert.ok((policy.usage().lastLatencyMs ?? -1) >= 0);
});

test("Smart-direct refuses to decide without a private workspace instead of running a turn anywhere", async () => {
    let requestCount = 0;
    const policy = createPolicy({
        workspacePath: null,
        runDecision: async () => {
            requestCount += 1;
            return response(actDecision());
        }
    });

    await assert.rejects(
        policy.decide({
            ...EPISODE,
            observation: observation(),
            frameBytes: FRAME_BYTES,
            areasOfFocus: "Explore the first race screen.",
            history: [],
            candidates: [],
            deadlineMonotonicMs: performance.now() + 5000,
            progress: progressReading()
        }),
        (error: unknown) => {
            assert.ok(error instanceof SmartDirectPolicyError);
            assert.equal(error.code, "workspace-unavailable");
            return true;
        }
    );
    assert.equal(requestCount, 0);
});

test("Smart-direct states the action vocabulary the Runtime parses", async () => {
    const requests: CodexDecisionRequest[] = [];
    const policy = createPolicy({
        runDecision: async (request) => {
            requests.push(request);
            return response(actDecision());
        }
    });

    await policy.decide({
        ...EPISODE,
        observation: observation(),
        frameBytes: FRAME_BYTES,
        areasOfFocus: "Explore the first race screen.",
        history: [],
        candidates: [],
        deadlineMonotonicMs: performance.now() + 5000,
        progress: progressReading()
    });

    const body = requests[0]!;
    // A model that invents its own action name produces a decision the Runtime
    // cannot execute, so the prompt must carry the accepted values.
    assert.match(body.instructions, /activate-control/u);
    assert.match(body.instructions, /pointer-click/u);
    assert.match(body.instructions, /key-press/u);
});

test("Smart-direct stop returns a bounded self-report in the existing request and cites visible steps", async () => {
    const focusReport = {
        objective: "Inspect the setup menu.",
        inScope: ["Visible setup controls"],
        forbiddenScope: ["Starting a race"],
        stopCriteria: ["Stop when the setup menu is visible."],
        outcome: "achieved",
        summary: "The setup menu is visible; I did not start a race.",
        evidenceSteps: [0]
    };
    let requestCount = 0;
    const policy = createPolicy({
        runDecision: async (body) => {
            requestCount += 1;
            const visibleState = JSON.parse(body.prompt) as {
                readonly currentStep: number;
            };
            assert.equal(visibleState.currentStep, 0);
            assert.match(body.instructions, /self-reported assessment, never a verified game outcome/u);
            return response(stopDecision(focusReport));
        }
    });

    const decision = await policy.decide({
        ...EPISODE,
        observation: observation(),
        frameBytes: FRAME_BYTES,
        areasOfFocus: "Inspect the setup menu and stop before starting a race.",
        history: [],
        candidates: [],
        deadlineMonotonicMs: performance.now() + 5000,
        progress: progressReading()
    });

    assert.equal(decision.status, "stop");
    if (decision.status !== "stop") return;
    assert.deepEqual(decision.selfReport, focusReport);
    assert.equal(policy.usage().requestsAttempted, 1);
    assert.equal(requestCount, 1);
});

test("Smart-direct no-focus stop remains unattempted and cites only the current observation", async () => {
    const policy = createPolicy({
        runDecision: async () =>
            response(
                stopDecision({
                    objective: null,
                    inScope: [],
                    forbiddenScope: [],
                    stopCriteria: [],
                    outcome: "unattempted",
                    summary: "No operator focus was requested.",
                    evidenceSteps: [0]
                })
            )
    });
    const decision = await policy.decide({
        ...EPISODE,
        observation: observation(),
        frameBytes: FRAME_BYTES,
        areasOfFocus: null,
        history: [],
        candidates: [],
        deadlineMonotonicMs: performance.now() + 5000,
        progress: progressReading()
    });
    assert.equal(decision.status, "stop");
    if (decision.status !== "stop") return;
    assert.equal(decision.selfReport.outcome, "unattempted");
    assert.deepEqual(decision.selfReport.evidenceSteps, [0]);
});

test("Smart-direct rejects a focus report that cites a step outside the visible history", async () => {
    const policy = createPolicy({
        runDecision: async () =>
            response(
                stopDecision({
                    objective: "Inspect the setup menu.",
                    inScope: [],
                    forbiddenScope: [],
                    stopCriteria: [],
                    outcome: "achieved",
                    summary: "The menu is visible.",
                    evidenceSteps: [4]
                })
            )
    });

    await assert.rejects(
        policy.decide({
            ...EPISODE,
            observation: observation(),
            frameBytes: FRAME_BYTES,
            areasOfFocus: "Inspect the setup menu.",
            history: [],
            candidates: [],
            deadlineMonotonicMs: performance.now() + 5000,
            progress: progressReading()
        }),
        (error: unknown) => error instanceof SmartDirectPolicyError && error.code === "response-invalid"
    );
    assert.equal(policy.usage().requestsAttempted, 1);
});

test("Smart-direct rejects ungrounded and sensitive controls; ActionAdmission rejects stale coordinates", async () => {
    const visibleButton = observation().controls[0]!;
    const rejectedCandidates = [
        {
            proposedControlId: "not-visible",
            control: visibleButton
        },
        {
            proposedControlId: "control-disabled",
            control: {
                ...visibleButton,
                controlId: "control-disabled",
                enabled: false
            }
        },
        {
            proposedControlId: "control-text",
            control: {
                ...visibleButton,
                controlId: "control-text",
                role: "textbox" as const,
                inputKind: "text-entry" as const
            }
        }
    ];
    for (const candidate of rejectedCandidates) {
        const policy = createPolicy({
            runDecision: async () =>
                response(
                    actDecision({
                        kind: "activate-control",
                        controlId: candidate.proposedControlId
                    })
                )
        });
        await assert.rejects(
            policy.decide({
                ...EPISODE,
                observation: observation({ controls: [candidate.control] }),
                frameBytes: FRAME_BYTES,
                areasOfFocus: null,
                history: [],
                candidates: [],
                deadlineMonotonicMs: performance.now() + 5000,
                progress: progressReading()
            }),
            SmartDirectPolicyError
        );
        assert.equal(policy.usage().requestsAttempted, 1);
        assert.equal(policy.usage().tokensUsed, 340);
        assert.equal(policy.usage().decisionsReturned, 1);
        // The refusal the policy already made is now counted, and nothing else.
        assert.equal(policy.usage().groundingRejections, 1);
    }
    const coordinatePolicy = createPolicy({
        runDecision: async () => response(actDecision({ kind: "pointer-click", x: 640, y: 200 }))
    });
    const currentObservation = observation();
    const proposal = await coordinatePolicy.decide({
        ...EPISODE,
        observation: currentObservation,
        frameBytes: FRAME_BYTES,
        areasOfFocus: null,
        history: [],
        candidates: [],
        deadlineMonotonicMs: performance.now() + 5000,
        progress: progressReading()
    });
    assert.equal(proposal.status, "act");
    if (proposal.status !== "act") return;
    const admitted = admitPlaytestVisualAction({
        scope: SCOPE,
        observation: currentObservation,
        action: proposal.action,
        runtimeSupportedInputs: ["keyboard", "pointer"],
        currentOrigin: ORIGIN,
        currentViewport: currentObservation.viewport,
        nowMs: Date.parse(currentObservation.capturedAt),
        maxObservationAgeMs: 1000
    });
    assert.deepEqual(admitted, {
        admitted: false,
        reason: "coordinate-out-of-bounds"
    });
});

test("Smart-direct enforces request/token/deadline budgets without silent fallback", async () => {
    const policy = createPolicy({
        budget: { requestsPerEpisode: 1, tokensPerEpisode: 300 },
        runDecision: async () => response(actDecision())
    });
    await assert.rejects(
        policy.decide({
            ...EPISODE,
            observation: observation(),
            frameBytes: FRAME_BYTES,
            areasOfFocus: null,
            history: [],
            candidates: [],
            deadlineMonotonicMs: performance.now() + 5000,
            progress: progressReading()
        }),
        (error: unknown) => error instanceof SmartDirectPolicyError && error.code === "response-usage-exceeds-budget"
    );
    assert.equal(policy.usage().requestsAttempted, 1);
    assert.equal(policy.usage().tokensUsed, 340);
    assert.equal(policy.usage().decisionsReturned, 0);

    const noCall = createPolicy({
        budget: { requestsPerEpisode: 0 },
        runDecision: async () => {
            throw new Error("must not call provider");
        }
    });
    await assert.rejects(
        noCall.decide({
            ...EPISODE,
            observation: observation(),
            frameBytes: FRAME_BYTES,
            areasOfFocus: null,
            history: [],
            candidates: [],
            deadlineMonotonicMs: performance.now() + 5000,
            progress: progressReading()
        }),
        (error: unknown) => error instanceof SmartDirectPolicyError && error.code === "request-budget-exhausted"
    );
    assert.equal(noCall.usage().requestsAttempted, 0);
});

test("Smart-direct fails closed when usage is absent or scope/frame identity changed", async () => {
    const missingUsage = createPolicy({
        runDecision: async () => response(actDecision(), null)
    });
    await assert.rejects(
        missingUsage.decide({
            ...EPISODE,
            observation: observation(),
            frameBytes: FRAME_BYTES,
            areasOfFocus: null,
            history: [],
            candidates: [],
            deadlineMonotonicMs: performance.now() + 5000,
            progress: progressReading()
        }),
        (error: unknown) => error instanceof SmartDirectPolicyError && error.code === "response-usage-unavailable"
    );
    assert.equal(missingUsage.usage().tokenUsageComplete, false);

    const policy = createPolicy({
        runDecision: async () => response(actDecision())
    });
    await assert.rejects(
        policy.decide({
            ...EPISODE,
            scope: { ...SCOPE, origin: "http://127.0.0.1:5174" },
            observation: observation(),
            frameBytes: FRAME_BYTES,
            areasOfFocus: null,
            history: [],
            candidates: [],
            deadlineMonotonicMs: performance.now() + 5000,
            progress: progressReading()
        }),
        (error: unknown) => error instanceof SmartDirectPolicyError && error.code === "scope-changed"
    );
    await assert.rejects(
        policy.decide({
            ...EPISODE,
            observation: observation(),
            frameBytes: new TextEncoder().encode("wrong frame bytes"),
            areasOfFocus: null,
            history: [],
            candidates: [],
            deadlineMonotonicMs: performance.now() + 5000,
            progress: progressReading()
        }),
        (error: unknown) => error instanceof SmartDirectPolicyError && error.code === "frame-unavailable"
    );
});

test("Smart-direct reports the decision contract: its backend, no fallback, no confidence, honest counters", async () => {
    const policy = createPolicy({
        runDecision: async () => response(actDecision())
    });

    const decision = await policy.decide({
        ...EPISODE,
        observation: observation(),
        frameBytes: FRAME_BYTES,
        areasOfFocus: "Explore the first race screen.",
        history: [],
        candidates: [],
        deadlineMonotonicMs: performance.now() + 5000,
        progress: progressReading()
    });

    assert.equal(decision.backendId, "smart-direct");
    assert.equal(decision.fallback, false);
    assert.equal(decision.fallbackReason, null);
    // Codex reports no calibrated confidence, so the decision reports none.
    assert.equal(decision.confidence, null);
    assert.deepEqual(decision.capabilities, {
        emitsIntent: true,
        emitsPrediction: true,
        reflective: true,
        reportsConfidence: false
    });
    assert.deepEqual(decision.counters, {
        logicalRequests: 1,
        providerAttempts: 1,
        decisionsReturned: 1,
        tokensUsed: 340,
        tokenUsageComplete: true,
        groundingRejections: 0
    });
    const usage = policy.usage();
    assert.equal(usage.requestsAttempted, 1);
    assert.equal(usage.logicalRequests, 1);
    assert.equal(usage.providerAttempts, 1);
    assert.equal(usage.decisionsReturned, 1);
    assert.equal(usage.tokensUsed, 340);
    assert.equal(usage.tokenUsageComplete, true);
    assert.equal(usage.groundingRejections, 0);
});

test("Smart-direct tells the backend which refusals continue the episode and which end it", async () => {
    const requests: CodexDecisionRequest[] = [];
    const policy = createPolicy({
        runDecision: async (request) => {
            requests.push(request);
            return response(actDecision());
        }
    });

    await policy.decide({
        ...EPISODE,
        observation: observation(),
        frameBytes: FRAME_BYTES,
        areasOfFocus: null,
        history: [],
        candidates: [],
        deadlineMonotonicMs: performance.now() + 5000,
        progress: progressReading()
    });

    const body = requests[0]!;
    // The Runtime continues the episode after a refusal that says the page
    // moved, and ends it on every other refusal. The prompt must say which is
    // which: promising a retry the Runtime does not grant spends the backend's
    // next turn planning a continuation that never comes.
    assert.match(body.instructions, /control-changed/u);
    assert.match(body.instructions, /stale-observation/u);
    assert.match(body.instructions, /ends the episode there/u);
    assert.doesNotMatch(body.instructions, /an entry whose outcome starts with refused never reached the game: the page changed under it/u);
});

test("Smart-direct reports each way its Codex turn can fail under its own code", async () => {
    const cases: ReadonlyArray<readonly [CodexDecisionError["failure"], string]> = [
        ["unavailable", "codex-unavailable"],
        ["failed", "codex-turn-failed"],
        ["too-large", "response-too-large"],
        ["aborted", "decision-deadline-exceeded"]
    ];
    for (const [failure, code] of cases) {
        const policy = createPolicy({
            runDecision: async () => {
                throw new CodexDecisionError(failure, failure, true);
            }
        });
        await assert.rejects(
            policy.decide({
                ...EPISODE,
                observation: observation(),
                frameBytes: FRAME_BYTES,
                areasOfFocus: null,
                history: [],
                candidates: [],
                deadlineMonotonicMs: performance.now() + 5000,
                progress: progressReading()
            }),
            (error: unknown) => error instanceof SmartDirectPolicyError && error.code === code,
            failure
        );
        // No usage came back, so the token count cannot claim to be complete.
        assert.equal(policy.usage().tokenUsageComplete, false, failure);
        assert.equal(policy.usage().providerAttempts, 1, failure);
    }
});

test("Smart-direct is available only with the Codex CLI and the operator's Codex login", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-smart-direct-ready-"));
    const ambient = {
        CODEX_HOME: process.env.CODEX_HOME,
        CODEX_BIN: process.env.CODEX_BIN
    };
    try {
        const codexHome = path.join(root, ".codex");
        mkdirSync(codexHome);
        const codex = path.join(root, "codex");
        writeFileSync(codex, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        process.env.CODEX_HOME = codexHome;
        process.env.CODEX_BIN = codex;
        assert.equal(isSmartDirectVisualPolicyAvailable(), false);
        writeFileSync(path.join(codexHome, "auth.json"), "{}\n", { mode: 0o600 });
        assert.equal(isSmartDirectVisualPolicyAvailable(), true);
    } finally {
        for (const [name, value] of Object.entries(ambient)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
        rmSync(root, { recursive: true, force: true });
    }
});

test("an unspecified Router effort leaves the decision turn's own default alone", async () => {
    const routingPolicy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} });
    // The Router names the model and leaves the effort unspecified. The
    // decision turn must then run with the model's own default: an effort
    // chosen here would be a second policy, and one the Console cannot
    // explain when the turn runs harder or softer than the operator set.
    routingPolicy.setProviderAssignment("codex", "subagent", {
        priority: 1,
        model: "gpt-6-sol"
    });
    const requests: CodexDecisionRequest[] = [];
    const policy = new SmartDirectVisualPolicy(SCOPE, BUDGET, {
        routingPolicy,
        workspacePath: POLICY_WORKSPACE,
        runDecision: async (request) => {
            requests.push(request);
            return response(actDecision());
        }
    });
    COOLDOWNS.clear("codex");
    try {
        const decision = await policy.decide({
            ...EPISODE,
            observation: observation(),
            frameBytes: FRAME_BYTES,
            areasOfFocus: null,
            history: [],
            candidates: [],
            deadlineMonotonicMs: performance.now() + 60_000,
            progress: progressReading()
        });
        assert.equal(decision.modelId, "gpt-6-sol");
        assert.equal(requests.length, 1);
        assert.equal(requests[0]?.reasoningEffort, null);
    } finally {
        COOLDOWNS.clear("codex");
    }
});

test("Smart-direct consumes canonical allocation, quota/cooldown, and capacity decisions", async () => {
    // The quota evidence is bound to the credential that answered the read, so
    // the regression reads a poll of its own: the shared poll answers for the
    // credential the host holds, not for a fixture.
    const credential = {
        accountId: "fixture-account",
        generation: "a".repeat(64)
    };
    const quotaPoll = new QuotaPoll({ credentials: { codex: () => credential } });
    const routingPolicy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, {
        environment: {},
        runtime: { quotaExclusion: (candidate, now) => quotaPoll.exclusion(candidate, now) }
    });
    routingPolicy.setDiscoveredProviderModels("codex", [{ id: "gpt-6-sol", displayName: "GPT-6 Sol", routeability: { status: "supported" } }], {
        status: "observed"
    });
    routingPolicy.setProviderAssignment("codex", "subagent", {
        priority: 1,
        model: "gpt-6-sol",
        reasoningEffort: "high"
    });
    routingPolicy.setProviderLimits("codex", {
        acrossSessions: 1,
        perSession: null
    });
    const requests: CodexDecisionRequest[] = [];
    const makePolicy = (model?: string) =>
        new SmartDirectVisualPolicy(SCOPE, BUDGET, {
            routingPolicy,
            ...(model !== undefined && { model }),
            workspacePath: POLICY_WORKSPACE,
            runDecision: async (request) => {
                requests.push(request);
                return response(actDecision());
            }
        });
    const input = {
        ...EPISODE,
        observation: observation(),
        frameBytes: FRAME_BYTES,
        areasOfFocus: null,
        history: [],
        candidates: [],
        deadlineMonotonicMs: performance.now() + 60_000,
        progress: progressReading()
    };
    const denied = async (policy: SmartDirectVisualPolicy, reason: RegExp) => {
        await assert.rejects(
            policy.decide(input),
            (error: unknown) => error instanceof SmartDirectPolicyError && error.code === "codex-unavailable" && reason.test(error.message)
        );
        assert.equal(policy.usage().providerAttempts, 0);
        assert.equal(policy.usage().tokenUsageComplete, true);
        assert.equal(requests.length, 0);
    };
    COOLDOWNS.clear("codex");
    try {
        routingPolicy.setProviderEnabled("codex", false);
        await denied(makePolicy(), /execution constraints/u);
        routingPolicy.setProviderEnabled("codex", true);
        routingPolicy.setModelEnabled("codex", "gpt-6-sol", false);
        await denied(makePolicy(), /execution constraints/u);
        routingPolicy.setModelEnabled("codex", "gpt-6-sol", true);
        await denied(makePolicy("gpt-6-luna"), /execution constraints/u);
        const now = Date.now();
        quotaPoll.beginRead(now)!.accept(
            {
                schemaVersion: 5,
                generatedAt: new Date(now).toISOString(),
                providers: [
                    {
                        provider: "codex",
                        source: "oauth",
                        accountKeys: ["codex-home"],
                        account: { accountId: credential.accountId },
                        windows: [
                            {
                                id: "weekly",
                                label: "Weekly",
                                kind: "weekly",
                                resetsAt: new Date(now + 60_000).toISOString()
                            }
                        ],
                        state: { status: "fresh", stale: false },
                        quotaSemantics: {
                            status: "known",
                            effectiveAvailability: [
                                {
                                    scope: "all_models",
                                    status: "known",
                                    boundedBy: ["weekly"],
                                    runway: {
                                        status: "exhausted_now",
                                        limitingWindowId: "weekly"
                                    }
                                }
                            ]
                        }
                    }
                ]
            },
            now
        );
        await denied(makePolicy(), /quota exhausted/u);
        quotaPoll.restore(null);
        COOLDOWNS.cooldownProvider("codex", { failureClass: "quota_exhausted" });
        await denied(makePolicy(), /cooling down/u);
        COOLDOWNS.clear("codex");
        const release = await routingPolicy.reserveManagedTurn({ provider: "codex", model: "gpt-6-sol" }, "existing-turn", "another-episode");
        try {
            await denied(makePolicy(), /agent_limit_across_sessions/u);
        } finally {
            await release.release(true);
        }
        const decision = await makePolicy().decide(input);
        assert.equal(decision.modelId, "gpt-6-sol");
        assert.equal(requests.length, 1);
        assert.equal(requests[0]?.reasoningEffort, "high");
        // A completed tool-less decision releases the same provider slot.
        await (await routingPolicy.reserveManagedTurn({ provider: "codex", model: "gpt-6-sol" }, "next-turn", "another-episode")).release(true);

        const uncertain = new SmartDirectVisualPolicy(SCOPE, BUDGET, {
            routingPolicy,
            workspacePath: POLICY_WORKSPACE,
            runDecision: async () => {
                throw new CodexDecisionError("aborted", "cleanup not observed");
            }
        });
        await assert.rejects(uncertain.decide(input), /deadline/u);
        await assert.rejects(makePolicy().decide(input), /session_turn_in_progress|agent_limit_across_sessions/u);
        assert.equal(requests.length, 1);
    } finally {
        COOLDOWNS.clear("codex");
    }
});

test("Smart-direct plays the persona it was given and stops waiting when the episode is cancelled", async () => {
    const requests: CodexDecisionRequest[] = [];
    const decide = (persona: PlaytestPersona) =>
        createPolicy({
            runDecision: async (request) => {
                requests.push(request);
                return response(actDecision());
            }
        }).decide({
            ...EPISODE,
            persona,
            observation: observation(),
            frameBytes: FRAME_BYTES,
            areasOfFocus: null,
            history: [],
            candidates: [],
            deadlineMonotonicMs: performance.now() + 5000,
            progress: progressReading()
        });
    await decide("first-time-player");
    await decide("exploratory-stress-tester");
    assert.notEqual(requests[0]?.instructions, requests[1]?.instructions);

    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const held = createPolicy({
        runDecision: (request) => {
            started.resolve();
            return new Promise((_resolve, reject) => {
                request.signal.addEventListener("abort", () => reject(new CodexDecisionError("aborted", "aborted")), { once: true });
            });
        }
    }).decide({
        ...EPISODE,
        signal: controller.signal,
        observation: observation(),
        frameBytes: FRAME_BYTES,
        areasOfFocus: null,
        history: [],
        candidates: [],
        deadlineMonotonicMs: performance.now() + 60_000,
        progress: progressReading()
    });
    await started.promise;
    controller.abort();
    await assert.rejects(held, SmartDirectPolicyError);
});
