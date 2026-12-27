import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import test from "node:test";

import {
    computePlaytestObservationalMeasures,
    type ControlApiPlaytestingEpisodeDetailResponse,
    type ControlApiPlaytestingHumanValidationResponse,
    type PlaytestDiscoverySessionReview,
    type PlaytestEpisode,
    type PlaytestFinding,
    playtestFindingIdentity,
    playtestFindingIdentityHashInput,
    type PlaytestingReadWindowOutput,
    type PlaytestJsonValue,
    PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MEDIA_TYPE,
    PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA,
    type WorkspaceEntry
} from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { visualBatchRecord, visualEpisodeRecord } from "../../runtime/tests/support/playtesting-visual-records.ts";
import { parsePlaytestingScope } from "../src/features/playtesting/playtesting-url.ts";
import type { PlaytestingRunSetup } from "../src/features/playtesting/PlaytestingRunControls.ts";
import { PlaytestingSessionsWorkspace } from "../src/features/playtesting/PlaytestingSessionsWorkspace.ts";
import { PlaytestingSessionView } from "../src/features/playtesting/PlaytestingSessionView.ts";
import { PlaytestingView } from "../src/features/playtesting/PlaytestingView.ts";

/**
Session detail as a workspace without launch capabilities renders it: the
reproduce offer states why it cannot start.
*/
const NO_RUN_SETUP: PlaytestingRunSetup = {
    kind: "unavailable",
    code: "autodev_control_playtesting_capabilities_unavailable",
    message: "Fixture: launch capabilities were not read."
};
const WORKSPACE = "owner/game";
const workspace: WorkspaceEntry = {
    id: WORKSPACE,
    baseBranch: "main",
    enabled: false,
    agentRoles: null
};

/**
A finished visual session with a recorded trace and a terminal game outcome.
*/
function episode(): PlaytestEpisode {
    return visualEpisodeRecord({
        workspaceId: WORKSPACE,
        batchId: "batch-1",
        assignmentId: "a-0017",
        overrides: {
            episodeId: "episode-17",
            revision: 2,
            playerDebrief: {
                schema: "autodev-playtest-player-debrief-v2",
                status: "absent",
                reason: "legacy-no-report"
            },
            status: "completed",
            termination: { reason: "game-terminal", step: 2 },
            outcome: "loss",
            replayStatus: "trace-replayable",
            trace: { kind: "replay-segment", id: "trace-window-1" },
            stepCount: 3,
            logicalTicks: 3,
            completeness: "complete",
            missingReasons: []
        }
    });
}

function detail(record = episode()): ControlApiPlaytestingEpisodeDetailResponse {
    return {
        schema: "autodev-control-playtesting-detail-v6",
        workspaceId: WORKSPACE,
        resource: "episode",
        readOnly: true,
        record,
        latestDiscoveryReview: null,
        launch: { source: record.launchSource, grant: record.grant, persona: record.persona, areasOfFocus: null }
    };
}

function scope(input: Record<string, string | readonly string[] | undefined> = {}) {
    return parsePlaytestingScope({ workspaceId: WORKSPACE, ...input });
}

/**
The recorded trace lines a window reads when a test names none.
*/
const DEFAULT_TRACE_ENTRIES: readonly PlaytestJsonValue[] = [
    {
        type: "event",
        event: {
            step: 1,
            eventId: "event-1",
            type: "choice-applied",
            tick: 7,
            severity: "info"
        },
        action: { actionId: "advance" },
        phase: { phaseId: "tutorial" }
    },
    {
        type: "event",
        event: { step: 2, eventId: "event-2", type: "legal-action-rejected" }
    }
];

/**
Builds a canonical operation response from recorded trace lines.
*/
function traceWindow(
    entries: readonly PlaytestJsonValue[],
    options: {
        readonly artifactId?: string;
        readonly fromStep?: number;
        readonly toStep?: number;
        readonly sourceSha256?: string;
    } = {}
): PlaytestingReadWindowOutput {
    const content = entries.map((entry) => JSON.stringify(entry)).join("\n");
    const bytes = Buffer.from(content.length === 0 ? "" : content + "\n", "utf8");
    return {
        artifactId: options.artifactId ?? "trace-window-1",
        sourceSha256: options.sourceSha256 ?? "b".repeat(64),
        contentSha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.byteLength,
        fromStep: options.fromStep ?? 1,
        toStep: options.toStep ?? 2,
        lineCount: entries.length,
        bytesBase64: bytes.toString("base64")
    };
}

test("overview renders visual batches without fabricating a source commit", () => {
    const current = visualBatchRecord({ workspaceId: WORKSPACE, batchId: "visual-batch-1", assignmentIds: ["v-0001"] });
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingView, {
            scope: scope({ view: "overview" }),
            workspaces: [workspace],
            overview: {
                batches: [current],
                batchCount: 1,
                episodeCount: 1,
                findingCount: 0,
                reviewCount: 0,
                latestReviews: [],
                latestEpisodes: [],
                humanValidation: null
            }
        })
    );
    assert.match(html, /Game at a URL · http:\/\/127\.0\.0\.1:5173 · /u);
    assert.match(html, /0 of 1 sessions completed/u);
    assert.doesNotMatch(html, /Human validation/u);
});

test("the player is named as the dispatched agent, never as a raw digest", () => {
    const played = episode();
    const player = { agentRole: "playtester" as const, skillVersion: "c".repeat(64), toolSurfaceVersion: "d".repeat(64) };
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: detail({ ...played, identity: { ...played.identity, player } }),
            scope: scope({ view: "sessions" }),
            window: null
        })
    );
    assert.match(html, /Playtester agent · skill cccccccc/u);
    assert.doesNotMatch(html, /c{64}/u);
    const migrated = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: detail({ ...played, identity: { ...played.identity, player: null } }),
            scope: scope({ view: "sessions" }),
            window: null
        })
    );
    assert.match(migrated, /No dispatched player recorded/u);
});

test("Playtesting list view uses accessible links and explicit empty/unavailable distinctions", () => {
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingView, {
            scope: scope({ view: "sessions" }),
            workspaces: [workspace],
            list: {
                resource: "episodes",
                rows: [],
                total: 0,
                nextCursor: null
            },
            sessionsWorkspace: React.createElement("p", null, "No sessions match these filters.")
        })
    );
    assert.match(html, /aria-label="Playtesting views"/u);
    assert.match(html, /aria-current="page"/u);
    // The header says what the page is about and whether the workspace can be
    // played, in one sentence each. The workspace's name opens the workspace's
    // own page, so the sentence carries a link rather than a bare name.
    assert.match(html, /Playtests recorded for <a\b[^>]*>owner\/game<\/a>/u);
    assert.match(html, /href="\/workspaces\/owner\/game"/u);
    assert.match(html, /the workspace is disabled, so its history is read-only/u);
    // Each view says what it answers, so the tabs are not four bare nouns.
    assert.match(html, /data-view-summary="sessions"/u);
    assert.match(html, /Every playtest in this workspace/u);
    assert.match(html, /No sessions match these filters/u);
    assert.match(html, /name="workspaceId"/u);
    assert.match(html, /name="limit"/u);
});

test("session rows own analyst selection and link directly to diagnosis", () => {
    const current = episode();
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionsWorkspace, {
            scope: scope({ view: "sessions" }),
            rows: [current],
            total: 1,
            nextCursor: null
        })
    );
    assert.match(html, /data-playtesting-session-select="episode-17"/u);
    assert.match(html, /Include session episode-17 in analyst review/u);
    assert.match(html, /data-playtest-episode-link="episode-17"/u);
    assert.match(html, /Open session/u);
    assert.match(html, /Autonomous visual/u);
    assert.match(html, /Commit not applicable/u);
    assert.match(html, /http:\/\/127\.0\.0\.1:5173/u);
    assert.doesNotMatch(html, /playtesting-selection-option/u);
    assert.match(html, /0 of 4 selected/u);
    assert.match(html, /aria-label="List view" aria-pressed="true"/u);
    assert.match(html, /aria-label="Grid view" aria-pressed="false"/u);

    const gridHtml = renderToStaticMarkup(
        React.createElement(PlaytestingSessionsWorkspace, {
            scope: scope({ view: "sessions", layout: "grid" }),
            rows: [current],
            total: 1,
            nextCursor: null
        })
    );
    assert.match(gridHtml, /sm:grid-cols-2 xl:grid-cols-3/u);
    assert.match(gridHtml, /aria-label="Grid view" aria-pressed="true"/u);

    // The row leads with the outcome; the exact stored token stays in the
    // session page's own disclosure rather than in every list row.
    assert.match(gridHtml, />Loss</u);
});

test("finding witness links open the exact cited step while execution and outcome remain distinct", () => {
    const symptom = { kind: "page-error", text: "Uncaught TypeError: advance is not a function" } as const;
    const identity = playtestFindingIdentity(WORKSPACE, symptom);
    const fingerprint = createHash("sha256").update(playtestFindingIdentityHashInput(identity)).digest("hex");
    const finding: PlaytestFinding = {
        identity,
        fingerprint,
        findingId: "finding-" + fingerprint,
        version: 1,
        title: "A legal choice is rejected",
        description: "Synthetic fixture only.",
        symptom,
        severity: "major",
        investigationStatus: "new",
        verificationStage: "not-yet-validated",
        evidenceStatus: "reproducible",
        affectedEpisodes: 1,
        totalEligibleEpisodes: 4,
        affectedOpportunities: 1,
        totalEligibleOpportunities: 8,
        affectedCohorts: ["novice"],
        evidenceRefs: [{ kind: "episode", id: "episode-17", step: 2 }],
        issueRefs: [],
        lastVerifiedBuild: null,
        nextReviewAt: null
    };
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingView, {
            scope: scope({ view: "findings", severity: "major" }),
            workspaces: [workspace],
            list: {
                resource: "findings",
                rows: [finding],
                total: 1,
                nextCursor: null
            }
        })
    );
    assert.match(html, /episode-17/iu);
    assert.match(html, /step=2/u);
    assert.match(html, /Episodes affected/u);
    const unknownFrequencyHtml = renderToStaticMarkup(
        React.createElement(PlaytestingView, {
            scope: scope({ view: "findings", severity: "major" }),
            workspaces: [workspace],
            list: {
                resource: "findings",
                rows: [
                    {
                        ...finding,
                        affectedEpisodes: null,
                        totalEligibleEpisodes: null,
                        affectedOpportunities: null,
                        totalEligibleOpportunities: null
                    }
                ],
                total: 1,
                nextCursor: null
            }
        })
    );
    assert.match(unknownFrequencyHtml, /Not observed/u);
    assert.doesNotMatch(unknownFrequencyHtml, /null \/ null/u);
});

test("inspector renders only recorded structured evidence and labels missing frames and review", () => {
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: detail(),
            scope: scope({ view: "sessions", cursor: "page-2", step: "1" }),
            window: null
        })
    );
    assert.match(html, /Execution status/u);
    assert.match(html, /Game outcome/u);
    assert.match(html, /Autonomous visual/u);
    assert.match(html, /Commit not applicable/u);
    assert.match(html, /Completed/u);
    assert.match(html, /Loss/u);
    assert.match(html, /No frame was recorded/u);
    assert.match(html, /No analyst review is recorded/u);
    assert.match(html, /Back to sessions/u);
    assert.match(html, /cursor=page-2/u);
    assert.doesNotMatch(html, /<video|<img/u);
    assert.match(html, /data-testid="visual-player-debrief"/u);
});

test("inspector step window shows an exact recorded event and preserves episode source", () => {
    const window = traceWindow([{ type: "event", event: { step: 1, eventId: "event-1", type: "choice-applied" } }], { fromStep: 1, toStep: 1 });
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: detail(),
            scope: scope({ view: "sessions", step: "1" }),
            window
        })
    );
    assert.match(html, /event-1/u);
    assert.match(html, /aria-current="step"/u);
    assert.match(html, /step=1/u);
    assert.match(html, /SHA-256/u);
});

test("recorded frame references render lazy same-origin authorized image routes", () => {
    const record = {
        ...episode(),
        frames: [{ kind: "frame", id: "frame-1", frameIndex: 0, step: 1 }]
    } as PlaytestEpisode;
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: detail(record),
            scope: scope({ view: "sessions", step: "1" }),
            window: null
        })
    );
    assert.match(html, /<img/u);
    assert.match(html, /\/api\/playtesting\/episodes\/episode-17\/media\/frame-1\?workspaceId=owner%2Fgame/u);
    assert.match(html, /Recorded game frame 1 at step 1/u);
    assert.match(html, /loading="lazy"/u);
});

test("inspector renders each recorded step as a summary of the fields that line records", () => {
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: detail(),
            scope: scope({ view: "sessions", step: "1" }),
            window: traceWindow(DEFAULT_TRACE_ENTRIES)
        })
    );
    assert.match(html, /Event choice-applied · event event-1 · Selected action advance · Phase tutorial · Tick 7 · Severity info/u);
    assert.match(html, /Event legal-action-rejected · event event-2<\/p>/u);
    assert.match(html, /data-trace-fact="action"/u);
    assert.match(html, /data-trace-fact="phase"/u);
    // The line type names the line, so it is reported as its own dimension
    // rather than being read as the event's name.
    assert.match(html, /data-trace-fact="line-type"/u);
    // A dimension a line does not record stays unrecorded: step 2 records no
    // action or phase, and neither fact is carried over from step 1.
    const stepTwoMarker = 'data-playtest-step="2"';
    const stepTwoIndex = html.indexOf(stepTwoMarker);
    const stepTwo = stepTwoIndex === -1 ? "" : html.slice(stepTwoIndex);
    assert.match(stepTwo, /data-trace-fact="action"[^]*?data-trace-fact-state="unrecorded"/u);
    assert.match(stepTwo, /data-trace-fact="phase"[^]*?data-trace-fact-state="unrecorded"/u);
});

test("a loop-guard stop explains the repeated decision and opens its stop step by default", () => {
    const partialEpisode: PlaytestEpisode = {
        ...episode(),
        status: "budget-truncated",
        termination: { reason: "loop-guard", step: 2 },
        outcome: "unknown",
        completeness: "partial",
        missingReasons: ["budget-truncated"]
    };
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: detail(partialEpisode),
            scope: scope({ view: "sessions" }),
            window: traceWindow(DEFAULT_TRACE_ENTRIES)
        })
    );
    const explanation = /data-testid="playtesting-truncation-explanation"[^>]*>([^<]*)/u.exec(html)?.[1] ?? "";
    assert.match(explanation, /No terminal game outcome was observed/u);
    assert.match(explanation, /no win or loss is inferred/u);
    assert.match(explanation, /loop guard stopped at step 2/u);
    assert.match(explanation, /action was not executed/u);
    assert.match(html, /data-playtesting-stop-step="2"/u);
    assert.match(html, /href="[^"]*step=2"[^>]*>Inspect stop at step 2/u);
    assert.match(html, /<details(?=[^>]*data-playtest-step-details="2")(?=[^>]*open="")[^>]*>/u);
    assert.match(html, /Game outcome<\/dt>[^]*?No game outcome[^]*?unknown/u);
    assert.doesNotMatch(explanation, /Game lost|Player lost/u);
    // A missing reason is named in the operator's words, not as its wire code.
    assert.match(html, /Recorded missing reasons: A limit cut the episode short/u);
    assert.doesNotMatch(html, /Recorded missing reasons: budget-truncated/u);
});

test("a no-progress stop says the game stopped advancing and opens its stop step", () => {
    const partialEpisode: PlaytestEpisode = {
        ...episode(),
        status: "budget-truncated",
        termination: { reason: "no-progress", step: 2 },
        outcome: "unknown",
        completeness: "partial",
        missingReasons: ["budget-truncated"]
    };
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: detail(partialEpisode),
            scope: scope({ view: "sessions" }),
            window: traceWindow(DEFAULT_TRACE_ENTRIES)
        })
    );
    const explanation = /data-testid="playtesting-truncation-explanation"[^>]*>([^<]*)/u.exec(html)?.[1] ?? "";
    // The reader is told the game stopped advancing, not that a budget ran out.
    assert.match(explanation, /game showed the player nothing new/u);
    assert.match(explanation, /no win or loss is inferred/u);
    assert.doesNotMatch(explanation, /Token budget reached/u);
    // The step the game was showing when it stopped is one click away.
    assert.match(html, /data-playtesting-stop-step="2"/u);
    assert.match(html, /href="[^"]*step=2"[^>]*>Inspect stop at step 2/u);
});

test("a step-limit stop says how many decisions ran without inventing a game outcome", () => {
    const partialEpisode: PlaytestEpisode = {
        ...episode(),
        status: "budget-truncated",
        termination: { reason: "step-limit", step: null },
        outcome: "unknown",
        stepCount: 1200,
        completeness: "partial",
        missingReasons: ["budget-truncated"]
    };
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: detail(partialEpisode),
            scope: scope({ view: "sessions" }),
            window: traceWindow(DEFAULT_TRACE_ENTRIES)
        })
    );
    assert.match(html, /Runtime reached the episode step limit after 1200 executed decisions/u);
    assert.doesNotMatch(html, /Inspect stop at step/u);
});

test("a usage-budget stop says the approved budget ran out, not that the step cap was reached", () => {
    const partialEpisode: PlaytestEpisode = {
        ...episode(),
        status: "budget-truncated",
        termination: { reason: "usage-budget", step: 3 },
        outcome: "unknown",
        stepCount: 4,
        completeness: "partial",
        missingReasons: ["budget-truncated"]
    };
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: detail(partialEpisode),
            scope: scope({ view: "sessions" }),
            window: traceWindow(DEFAULT_TRACE_ENTRIES)
        })
    );
    assert.match(html, /The approved per-episode usage budget ran out after 4 executed decisions, before the step cap was reached/u);
    assert.doesNotMatch(html, /reached the episode step limit/u);
});

test("step details open only for the addressed step and raw trace JSON stays collapsed", () => {
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: detail(),
            scope: scope({ view: "sessions", step: "1" }),
            window: traceWindow(DEFAULT_TRACE_ENTRIES)
        })
    );
    const stepDetails = html.match(/<details\b[^>]*data-playtest-step-details[^>]*>/gu) ?? [];
    const rawJsonDetails = html.match(/<details\b[^>]*data-playtest-json="true"[^>]*>/gu) ?? [];
    assert.equal(stepDetails.length, 2);
    assert.equal(stepDetails.filter((tag) => /\sopen=""/u.test(tag)).length, 1);
    assert.equal(rawJsonDetails.length, 2);
    assert.equal(rawJsonDetails.filter((tag) => /\sopen=""/u.test(tag)).length, 0);
    assert.match(html, /aria-label="Recorded data for step 1"/u);
    assert.match(html, /aria-label="Recorded data for step 2"/u);
    // The disclosure hides nothing: the recorded line itself is still rendered
    // verbatim behind the collapsed summary.
    assert.match(html, /&quot;eventId&quot;: &quot;event-2&quot;/u);
    assert.match(html, /Recorded JSON/u);
    // And it says that it is quoting rather than rendering, so a check that
    // reads the page's text knows to leave the machine's own words alone. A
    // recorded frame carries its moments in the wire's spelling, and the
    // Console's instant sweep would otherwise read them as a second voice for
    // the same question.
    assert.equal(rawJsonDetails.filter((tag) => /data-verbatim="true"/u.test(tag)).length, 2);
});

test("RacingGame-shaped trace lines summarize recorded events and keep JSON closed by default", () => {
    const racingWindow = traceWindow(
        [
            {
                step: 0,
                selectedActionId: "select-ticket:ticket_bottom3_team_apex",
                visibleObservation: { phaseId: "read_and_bet" },
                events: [
                    {
                        eventId: "evt-1",
                        type: "decision_applied",
                        phaseId: "read_and_bet"
                    }
                ]
            }
        ],
        { fromStep: 0, toStep: 0 }
    );
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: detail(),
            scope: scope({ view: "sessions" }),
            window: racingWindow
        })
    );
    assert.match(html, /Event decision_applied/u);
    assert.match(html, /event evt-1/u);
    assert.match(html, /Selected action select-ticket:ticket_bottom3_team_apex/u);
    assert.match(html, /Phase read_and_bet/u);
    assert.doesNotMatch(html, /No event, selected action or phase is recorded/u);
    assert.doesNotMatch(html, /data-trace-fact="tick"/u);
    assert.doesNotMatch(html, /data-trace-fact="severity"/u);
    assert.doesNotMatch(html, /data-trace-fact="line-type"/u);
    assert.match(html, /<details[^>]*data-playtest-json="true"/u);
    assert.doesNotMatch(html, /<details[^>]*open=""[^>]*data-playtest-json/u);
});

test("step navigation moves within the fetched window and preserves list state", () => {
    const selected = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: detail(),
            scope: scope({ view: "sessions", cursor: "page-2", step: "1" }),
            window: traceWindow(DEFAULT_TRACE_ENTRIES)
        })
    );
    // Step 1 is the first indexed step this window holds, so there is nothing
    // before it; the next step is a link that keeps workspace and cursor state.
    assert.match(selected, /data-playtest-step-prev="disabled"/u);
    assert.match(selected, /data-playtest-step-next="2"/u);
    assert.match(selected, /href="\/playtesting\/sessions\/episode-17\?view=sessions&amp;workspaceId=owner%2Fgame&amp;cursor=page-2&amp;step=2"/u);
    const last = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: detail(),
            scope: scope({ view: "sessions", step: "2" }),
            window: traceWindow(DEFAULT_TRACE_ENTRIES)
        })
    );
    assert.match(last, /data-playtest-step-next="disabled"/u);
    assert.match(last, /data-playtest-step-prev="1"/u);
    // Navigation never leaves the fetched window, so it cannot address a step
    // this page has no evidence for.
    assert.doesNotMatch(last, /step=3/u);
});

test("session status strip stays scannable and keeps exact tokens in a disclosure", () => {
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: detail(),
            scope: scope({ view: "sessions", step: "1" }),
            window: traceWindow(DEFAULT_TRACE_ENTRIES)
        })
    );
    for (const dimension of ["game-outcome", "execution-status", "replay-integrity", "evidence-completeness"]) {
        assert.match(html, new RegExp(`data-status-dimension="${dimension}"`, "u"));
    }
    assert.match(html, /aria-label="Independent session status dimensions"/u);
    assert.match(html, /data-playtesting-analyze-session="episode-17"/u);
    assert.match(html, /sessions=episode-17/u);
    // The first scan is human-readable; exact stored values remain available in
    // one collapsed disclosure rather than being repeated beside every badge.
    assert.match(html, /Game outcome<\/dt>[^]*?Loss/u);
    assert.match(html, /Execution status<\/dt>[^]*?Completed/u);
    assert.match(html, /Replay integrity<\/dt>[^]*?Trace replayable/u);
    assert.match(html, /Evidence completeness<\/dt>[^]*?Complete/u);
    assert.match(html, /data-recorded-session-status="true"/u);
    assert.match(html, /Game outcome token<\/dt>[^]*?<dd[^>]*>loss<\/dd>/u);
    assert.match(html, /Execution status token<\/dt>[^]*?<dd[^>]*>completed<\/dd>/u);
});

test("the overview shows native human outcomes and never reconstructs suppressed cells", () => {
    const humanValidation: ControlApiPlaytestingHumanValidationResponse = {
        schema: "autodev-control-playtesting-human-validation-v1",
        workspaceId: WORKSPACE,
        studyId: "study-1",
        buildSha: "b".repeat(40),
        preference: {
            analysisPlanRef: "paired-preference-plan-v1",
            suppressionState: "unsuppressed",
            incompleteExposurePairs: 0,
            counts: {
                eligibleParticipants: 10,
                preferA: 1,
                preferB: 5,
                ties: 1,
                unableToJudge: 1,
                missing: 2
            },
            interval: {
                lower: 0.65,
                upper: 0.95,
                method: "scipy-binomial-exact",
                libraryVersion: "scipy-1.17.0/numpy-2.3.5/statsmodels-0.14.6",
                confidenceLevel: 0.95,
                resamples: null,
                seed: null
            },
            decision: "supports-b-preference",
            reasons: []
        },
        summary: {
            revision: 2,
            instrument: "miniPXI",
            measurementVersion: "playtesting-measurement-v2",
            suppressionState: "suppressed",
            retainedParticipants: null,
            items: [
                {
                    itemId: "ENJ",
                    suppressionState: "suppressed",
                    mean: null,
                    respondentCount: null,
                    missingCount: null,
                    categoryCounts: null,
                    unit: "native-Likert-minus3-plus3"
                }
            ],
            constructs: [],
            pairedDifferences: []
        }
    };
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingView, {
            scope: scope({ view: "overview" }),
            workspaces: [workspace],
            overview: {
                batches: [],
                batchCount: 0,
                episodeCount: 0,
                findingCount: 0,
                reviewCount: 0,
                latestReviews: [],
                latestEpisodes: [],
                humanValidation: { kind: "available", studyId: "study-1", data: humanValidation }
            }
        })
    );
    assert.match(html, /Human validation/u);
    assert.match(html, /miniPXI/u);
    assert.match(html, /Suppressed to protect small cells/u);
    assert.match(html, /Paired-build preference \(separate from PXI\)/u);
    assert.match(html, /Eligible completed pairs 10 · A 1 · B 5/u);
    assert.match(html, /Evidence supports a preference for build B beyond the registered margin/u);
    assert.match(html, /Pr\(B preferred \| decisive response\)/u);
    assert.match(html, /exact interval \[0.650, 0.950\]/u);
    assert.doesNotMatch(html, /participantId|responseId|pseudonymousParticipantId/u);
});

test("the overview labels a study without responses as not collected rather than zero", () => {
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingView, {
            scope: scope({ view: "overview" }),
            workspaces: [workspace],
            overview: {
                batches: [],
                batchCount: 0,
                episodeCount: 0,
                findingCount: 0,
                reviewCount: 0,
                latestReviews: [],
                latestEpisodes: [],
                humanValidation: { kind: "not-collected", reason: "No retained responses are available for this build and study." }
            }
        })
    );
    assert.match(html, /Human validation/u);
    assert.match(html, /Not collected/u);
    assert.doesNotMatch(html, /ENJ: 0/u);
});

test("visualGameSpectatorStage renders live game screen, AI intentions, scrubber, and 1-click analyst button when visual frames exist", () => {
    const visualEpisode: PlaytestEpisode = {
        ...episode(),
        frames: [
            { id: "frame-step-0", kind: "frame", step: 0, frameIndex: 0 },
            { id: "frame-step-1", kind: "frame", step: 1, frameIndex: 1 }
        ],
        stepCount: 2
    };

    const window = traceWindow(
        [
            {
                step: 0,
                phase: "GreenFlag",
                selectedActionId: "ArrowUp",
                preActionPrediction: {
                    intention: "Accelerate down the straightaway and align for upcoming chicane",
                    predictedVisibleEffect: "Vehicle speed increases to 120 km/h, car stays in center lane",
                    reasonCode: "optimal_racing_line"
                },
                visibleObservation: {
                    controls: [{ controlId: "pedal", name: "Throttle" }],
                    warnings: [],
                    phase: "GreenFlag",
                    progress: "Lap 1"
                },
                frameRefs: [{ id: "frame-step-0", kind: "frame" }]
            },
            { step: 1 }
        ],
        { artifactId: "trace-window-visual", fromStep: 0, toStep: 1, sourceSha256: "e".repeat(64) }
    );

    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: { ...detail(), record: visualEpisode },
            scope: scope({ view: "sessions", step: "0" }),
            window
        })
    );

    assert.match(html, /data-testid="visual-spectator-stage"/u);
    assert.match(html, /Game Spectator Cockpit/u);
    assert.match(html, /Execution Duration/u);
    assert.doesNotMatch(html, /Execution Speed/u);
    assert.doesNotMatch(html, /tutorial · Step/u);
    assert.match(html, /Autonomous Visual AI Player/u);
    assert.match(html, /data-testid="spectator-game-screen"/u);
    assert.match(html, /frame-step-0/u);
    assert.match(html, /data-testid="spectator-step-scrubber"/u);
    assert.match(html, /data-testid="ai-intention-callout"/u);
    assert.match(html, /Accelerate down the straightaway and align for upcoming chicane/u);
    assert.match(html, /Vehicle speed increases to 120 km\/h/u);
    assert.match(html, /optimal_racing_line/u);
    assert.match(html, /data-playtesting-spectator-analyze="episode-17"/u);
    assert.match(html, /Analyze with Playtest Analyst/u);
});

test("a step that recorded no intention, prediction or action says so instead of narrating one", () => {
    const visualEpisode: PlaytestEpisode = {
        ...episode()
    };
    const window = traceWindow(
        [
            {
                step: 0,
                // The step recorded the screen and nothing else: no intention, no
                // prediction, no executed action, no control list.
                visibleObservation: {
                    controls: [],
                    warnings: [],
                    phase: "RacingGame Prototype",
                    progress: null
                },
                frameRefs: [{ id: "frame-step-0", kind: "frame" }]
            }
        ],
        { artifactId: "trace-window-visual", fromStep: 0, toStep: 0, sourceSha256: "e".repeat(64) }
    );

    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: { ...detail(), record: visualEpisode },
            scope: scope({ view: "sessions", step: "0" }),
            window
        })
    );

    // Every fact the step did not record is reported as unrecorded, and the
    // cockpit invents nothing: a plausible sentence about a racing car is not
    // evidence that the run observed one.
    assert.match(html, /Not recorded/u);
    assert.doesNotMatch(html, /Advancing vehicle along track curve/u);
    assert.doesNotMatch(html, /Vehicle maintains road heading/u);
    assert.doesNotMatch(html, /Steering &amp; Throttle Controls/u);
    assert.doesNotMatch(html, /tactical_progression/u);
    // The frame's own action chip says that no action was executed rather than
    // naming the policy as if it were one.
    assert.match(html, /NO ACTION RECORDED/u);
    // The player is still named, and the phase the screen showed is still
    // shown.
    assert.match(html, /Player: Playtester agent · skill aaaaaaaa/u);
    assert.match(html, /RacingGame Prototype/u);
});

test("the cockpit says how much of the screen the decision was made from", () => {
    const visualEpisode: PlaytestEpisode = {
        ...episode(),
        frames: [{ id: "frame-step-0", kind: "frame", step: 0, frameIndex: 0 }],
        stepCount: 1
    };

    const window = traceWindow(
        [
            {
                step: 0,
                visibleObservation: {
                    controls: [{ controlId: "pedal", name: "Throttle" }],
                    warnings: [],
                    phase: "GreenFlag",
                    progress: "Lap 1"
                },
                // The choice contract carries sixteen options, so a screen with
                // nineteen actionable controls left three of them out of the question.
                authoritativeOutcome: {
                    offer: {
                        candidatesOffered: 16,
                        actionableControls: 19,
                        controlsNotOffered: 3
                    }
                },
                frameRefs: [{ id: "frame-step-0", kind: "frame" }]
            }
        ],
        { artifactId: "trace-window-visual", fromStep: 0, toStep: 0, sourceSha256: "e".repeat(64) }
    );

    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: { ...detail(), record: visualEpisode },
            scope: scope({ view: "sessions", step: "0" }),
            window
        })
    );

    assert.match(html, /data-testid="playtesting-offer-summary"/u);
    assert.match(html, /Asked about 16 of 19 actionable controls; 3 were not offered\./u);
});

test("the cockpit says nothing about the offer when the whole screen was offered", () => {
    const visualEpisode: PlaytestEpisode = {
        ...episode(),
        frames: [{ id: "frame-step-0", kind: "frame", step: 0, frameIndex: 0 }],
        stepCount: 1
    };

    const window = traceWindow(
        [
            {
                step: 0,
                visibleObservation: {
                    controls: [{ controlId: "pedal", name: "Throttle" }],
                    warnings: [],
                    phase: "GreenFlag",
                    progress: "Lap 1"
                },
                authoritativeOutcome: {
                    offer: {
                        candidatesOffered: 2,
                        actionableControls: 2,
                        controlsNotOffered: 0
                    }
                },
                frameRefs: [{ id: "frame-step-0", kind: "frame" }]
            }
        ],
        { artifactId: "trace-window-visual", fromStep: 0, toStep: 0, sourceSha256: "e".repeat(64) }
    );

    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: { ...detail(), record: visualEpisode },
            scope: scope({ view: "sessions", step: "0" }),
            window
        })
    );

    assert.doesNotMatch(html, /data-testid="playtesting-offer-summary"/u);
});

test("a run the runtime ended says which failure it recorded, not only that it failed", () => {
    const failedEpisode: PlaytestEpisode = {
        ...episode(),
        status: "infrastructure-failed",
        termination: { reason: "runtime-failure", step: 0 },
        stepCount: 1,
        missingReasons: ["infrastructure-failed"],
        outcome: "unknown"
    };
    const window = traceWindow(
        [
            {
                step: 0,
                visibleObservation: {
                    controls: [],
                    warnings: [],
                    phase: "RacingGame Prototype",
                    progress: null
                },
                // The Runtime writes the cause it ended the run with onto the step it
                // ended on. That code is the only record of what went wrong.
                authoritativeOutcome: {
                    runtimeFailureCode: "smart-direct:response-invalid"
                },
                frameRefs: [{ id: "frame-step-0", kind: "frame" }]
            }
        ],
        { artifactId: "trace-window-failed", fromStep: 0, toStep: 0, sourceSha256: "a".repeat(64) }
    );

    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: { ...detail(), record: failedEpisode },
            scope: scope({ view: "sessions", step: "0" }),
            window
        })
    );

    // The page names the failure the Runtime recorded, so an operator whose run
    // dies knows whether the game, the decision backend or the budget was at
    // fault.
    assert.match(html, /could not be read as a decision, so no action was taken/u);
    // And it points at the step the cause was recorded on.
    assert.match(html, /Inspect the failed step 0/u);
    // The episode's own state is still what it is: the cause does not replace it.
    assert.match(html, /Failed \(infrastructure\)/u);
});

test("a recorded failure the Console does not recognise is shown as it was recorded", () => {
    const failedEpisode: PlaytestEpisode = {
        ...episode(),
        status: "infrastructure-failed",
        termination: { reason: "runtime-failure", step: 0 },
        stepCount: 1,
        missingReasons: ["infrastructure-failed"],
        outcome: "unknown"
    };
    const window = traceWindow(
        [
            {
                step: 0,
                authoritativeOutcome: {
                    runtimeFailureCode: "smart-direct:a-failure-nobody-has-named"
                }
            }
        ],
        { artifactId: "trace-window-failed-unknown", fromStep: 0, toStep: 0, sourceSha256: "c".repeat(64) }
    );

    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: { ...detail(), record: failedEpisode },
            scope: scope({ view: "sessions", step: "0" }),
            window
        })
    );

    // A cause that is not guessed at: the recorded code is shown as it is.
    assert.match(html, /smart-direct:a-failure-nobody-has-named/u);
    assert.match(html, /No terminal game outcome was observed/u);
});

test("the visible controls are listed one name per line and the overflow is counted", () => {
    const visualEpisode: PlaytestEpisode = {
        ...episode()
    };
    // A game whose controls carry whole sentences as their accessible names:
    // nine of them is more than the preview names, and each one is long.
    const controls = Array.from({ length: 9 }, (_, index) => ({
        controlId: `control-${String(index)}`,
        name: `Control ${String(index)} - Lap 4, 65% of the lap - Delta +7.6 seconds`
    }));
    const window = traceWindow(
        [
            {
                step: 0,
                visibleObservation: {
                    controls,
                    warnings: [],
                    phase: "RacingGame Prototype",
                    progress: null
                },
                frameRefs: [{ id: "frame-step-0", kind: "frame" }]
            }
        ],
        { artifactId: "trace-window-controls", fromStep: 0, toStep: 0, sourceSha256: "f".repeat(64) }
    );

    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: { ...detail(), record: visualEpisode },
            scope: scope({ view: "sessions", step: "0" }),
            window
        })
    );

    // Each name is its own line, so a reader can skip down the list instead of
    // reading a paragraph of run-on text.
    assert.match(html, /<li>Control 0 - Lap 4, 65% of the lap - Delta \+7\.6 seconds<\/li>/u);
    assert.doesNotMatch(html, /Control 0 - Lap 4[^<]*·/u);
    // The preview names six of them; the rest are counted and kept one
    // disclosure away rather than dropped.
    const panel = html.slice(html.indexOf("Visible Controls &amp; Phase"));
    const disclosureAt = panel.indexOf("<details");
    const preview = panel.slice(0, disclosureAt);
    const disclosure = panel.slice(disclosureAt);
    assert.match(preview, /<li>Control 5 - Lap 4[^<]*<\/li>/u);
    assert.doesNotMatch(preview, /<li>Control 6 - Lap 4[^<]*<\/li>/u);
    assert.match(html, /3 more controls observed/u);
    assert.match(disclosure, /<li>Control 6 - Lap 4[^<]*<\/li>/u);
});

test("visual spectator derives the latest step from frames, follows live and says when no review exists", () => {
    const visualEpisode: PlaytestEpisode = {
        ...episode(),
        status: "started",
        frames: [
            { id: "frame-step-0", kind: "frame", step: 0, frameIndex: 0 },
            { id: "frame-step-1", kind: "frame", step: 1, frameIndex: 1 },
            { id: "frame-step-2", kind: "frame", step: 2, frameIndex: 2 }
        ],
        stepCount: 3
    };
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: detail(visualEpisode),
            scope: scope({ view: "sessions" }),
            window: null
        })
    );
    assert.match(html, /Following live/u);
    assert.match(html, /data-testid="follow-live-active"/u);
    assert.match(html, /No analyst review is recorded/u);
    assert.match(html, /data-testid="session-live-watch"/u);
    assert.doesNotMatch(html, /Executive Debrief/u);
    assert.doesNotMatch(html, /9.0 \/ 10/u);
});

test("session detail renders persisted visual discovery hypotheses with packet-linked evidence", () => {
    const visual = {
        ...episode(),
        episodeId: "ep-discovery-1",
        batchId: "batch-discovery-1",
        assignmentId: "vis-assign-1",
        status: "completed" as const,
        termination: { reason: "unknown" as const, step: 0 },
        outcome: "unknown" as const,
        frames: [
            {
                id: "discovery-frame-0",
                kind: "frame" as const,
                step: 0,
                frameIndex: 0
            }
        ],
        stepCount: 1
    } satisfies PlaytestEpisode;
    const discoveryReview: PlaytestDiscoverySessionReview = {
        schema: PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA,
        analysisKind: "discovery",
        reviewId: "discovery-review-1",
        version: 1,
        workspaceId: WORKSPACE,
        episodes: [
            { batchId: visual.batchId, episodeId: visual.episodeId },
            { batchId: visual.batchId, episodeId: "ep-sibling" }
        ],
        supersedes: null,
        evidencePacket: {
            packetId: "discovery-packet-1",
            artifact: {
                artifactId: "discovery-packet-1",
                sha256: "a".repeat(64),
                bytes: 512,
                mediaType: PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MEDIA_TYPE
            }
        },
        authorRole: "playtest-analyst",
        authorId: "analyst-1",
        measurementVersion: "playtesting-measurement-v2",
        chronologicalSummary: "One menu choice was visible, but its effect was not observed.",
        observations: [
            {
                hypothesisId: "observation-1",
                status: "hypothesis",
                text: "The race setup menu showed a selectable stage.",
                evidenceRefs: [{ kind: "frame", id: "discovery-frame-0", step: 0, frameIndex: 0, episodeId: visual.episodeId }]
            }
        ],
        interpretations: [
            {
                hypothesisId: "interpretation-1",
                status: "not-observed",
                text: "The packet does not show whether selecting the stage starts a race.",
                evidenceRefs: [{ kind: "frame", id: "discovery-frame-0", step: 0, frameIndex: 0, episodeId: visual.episodeId }]
            }
        ],
        alternativeExplanations: [],
        crossSessionContext: [
            {
                hypothesisId: "cross-1",
                status: "hypothesis",
                text: "Both sessions stopped at the same stage choice.",
                evidenceRefs: [
                    { kind: "frame", id: "discovery-frame-0", step: 0, frameIndex: 0, episodeId: visual.episodeId },
                    { kind: "event", id: "sibling-event-3", step: 3, episodeId: "ep-sibling" },
                    { kind: "episode", id: "ep-sibling", episodeId: "ep-sibling" }
                ]
            }
        ],
        experiments: [],
        measures: computePlaytestObservationalMeasures([visual, { ...visual, episodeId: "ep-sibling" }]),
        evidenceRefs: [{ kind: "frame", id: "discovery-frame-0", step: 0, frameIndex: 0 }],
        createdAt: "2026-10-17T12:00:00.000Z",
        status: "hypothesis"
    };
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: {
                ...detail(visual),
                latestDiscoveryReview: discoveryReview,
                launch: { ...detail(visual).launch, areasOfFocus: "Explore the race setup screen." }
            },
            scope: scope({ view: "sessions" }),
            window: null
        })
    );
    assert.match(html, /Player debrief/u);
    assert.match(html, /data-testid="visual-player-debrief"/u);
    assert.match(html, /Explore the race setup screen/u);
    assert.match(html, /No player debrief was persisted/u);
    assert.doesNotMatch(html, /Explore the setup menu\./u);
    assert.match(html, /Game at a URL · http:\/\/127\.0\.0\.1:5173/u);
    assert.match(html, /fixture-grant · revision 1/u);
    assert.match(html, /First-time player/u);
    assert.match(html, /Not independently verified/u);
    assert.match(html, /step=0/u);
    assert.match(html, /Visual Discovery Review/u);
    assert.match(html, /race setup menu showed a selectable stage/u);
    assert.match(html, /The packet does not show whether selecting the stage starts a race/u);
    assert.match(html, /data-discovery-evidence="frame"/u);
    // A review of sibling sessions names them, shows its cross-session claims,
    // links an episode locator to the session it cites, and carries the
    // measures over every session it covers.
    assert.match(html, /Sessions reviewed together/u);
    assert.match(html, /data-discovery-review-sibling="ep-sibling"/u);
    assert.match(html, /Cross-session context · hypothesis/u);
    assert.match(html, /Both sessions stopped at the same stage choice/u);
    assert.match(
        html,
        /data-discovery-evidence="episode" data-discovery-evidence-id="ep-sibling" data-discovery-evidence-session="ep-sibling" href="\/playtesting\/sessions\/ep-sibling\?/u
    );
    // A sibling's event links to the sibling at its step and says so; this
    // session's frame links here.
    assert.match(
        html,
        /data-discovery-evidence="event" data-discovery-evidence-id="sibling-event-3" data-discovery-evidence-session="ep-sibling" href="\/playtesting\/sessions\/ep-sibling\?[^"]*step=3[^"]*">event · step 3 · ep-sibling</u
    );
    assert.match(
        html,
        new RegExp(
            String.raw`data-discovery-evidence="frame" data-discovery-evidence-id="discovery-frame-0" data-discovery-evidence-session="${visual.episodeId}" href="/playtesting/sessions/${visual.episodeId}\?[^"]*step=0[^"]*">frame · step 0<`,
            "u"
        )
    );
    assert.match(html, /Measures across these 2 sessions/u);
    assert.doesNotMatch(html, /Verified bug/u);
    assert.doesNotMatch(html, /fun score/u);
});

test("player debrief renders persisted self-report and exact stored frame/trace references, not raw trace text", () => {
    const visual: PlaytestEpisode = {
        ...episode(),
        frames: [{ id: "debrief-frame", kind: "frame", step: 1, frameIndex: 4 }],
        playerDebrief: {
            schema: "autodev-playtest-player-debrief-v2",
            status: "complete",
            source: {
                authorRole: "player",
                player: { agentRole: "playtester", skillVersion: "a".repeat(64), toolSurfaceVersion: "b".repeat(64) },
                modelId: "synthetic-model",
                modelVersion: null
            },
            focusInterpretation: {
                schema: "autodev-playtest-focus-interpretation-v2",
                requestedFocus: "Inspect the visible setup menu.",
                objective: "Inspect setup",
                inScope: ["visible setup"],
                forbiddenScope: [],
                stopCriteria: [],
                outcome: "achieved",
                assessmentSource: "player-self-report",
                evidence: [{ kind: "frame", id: "debrief-frame", step: 1, frameIndex: 4 }]
            },
            summary: "Synthetic persisted report: I inspected the setup menu."
        }
    };
    const window = traceWindow(
        [
            {
                step: 1,
                preActionPrediction: {
                    intention: "RAW TRACE MUST NOT BECOME REPORT",
                    predictedVisibleEffect: "TRACE PREDICTION MUST NOT BECOME REPORT"
                }
            }
        ],
        { fromStep: 1, toStep: 1 }
    );
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: detail(visual),
            scope: scope({ view: "sessions" }),
            window
        })
    );
    const start = html.indexOf('data-testid="visual-player-debrief"');
    const end = html.indexOf('data-testid="visual-spectator-stage"', start);
    const panel = html.slice(start, end);
    assert.match(panel, /Synthetic persisted report: I inspected the setup menu/u);
    assert.match(panel, /Interpreted objective/u);
    assert.match(panel, /Inspect setup/u);
    assert.match(panel, /In scope/u);
    assert.match(panel, /visible setup/u);
    assert.match(panel, /Report source/u);
    assert.match(panel, /synthetic-model/u);
    assert.match(panel, /Player self-reported outcome/u);
    assert.match(panel, /not a verified game outcome/u);
    assert.match(panel, /debrief-frame/u);
    assert.match(panel, /step=1/u);
    assert.doesNotMatch(panel, /RAW TRACE MUST NOT BECOME REPORT/u);
    assert.doesNotMatch(panel, /TRACE PREDICTION MUST NOT BECOME REPORT/u);
});

test("an episode renders a debrief its player did not author", () => {
    const record: PlaytestEpisode = {
        ...episode(),
        playerDebrief: {
            schema: "autodev-playtest-player-debrief-v2",
            status: "unavailable",
            reason: "player-report-not-authored"
        }
    };
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: detail(record),
            scope: scope({ view: "sessions" }),
            window: null
        })
    );
    assert.match(html, /data-player-debrief-status="unavailable"/u);
    assert.match(html, /Player debrief is unavailable: player-report-not-authored/u);
});

test("visual spectator surfaces the Follow live jump link when the operator navigates away from the latest step", () => {
    const visualEpisode: PlaytestEpisode = {
        ...episode(),
        status: "completed",
        frames: [
            { id: "frame-step-0", kind: "frame", step: 0, frameIndex: 0 },
            { id: "frame-step-1", kind: "frame", step: 1, frameIndex: 1 }
        ],
        stepCount: 2
    };
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: { ...detail(), record: visualEpisode },
            scope: scope({ view: "sessions", step: "0" }),
            window: null
        })
    );
    assert.match(html, /data-testid="jump-to-live"/u);
    assert.doesNotMatch(html, /Following live/u);
});

test("the session page names the limit that cut a truncated episode short", () => {
    const truncated = {
        ...episode(),
        status: "budget-truncated",
        termination: { reason: "usage-budget", step: 3 }
    } as PlaytestEpisode;
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: detail(truncated),
            scope: scope({ view: "sessions", step: "1" }),
            window: traceWindow(DEFAULT_TRACE_ENTRIES)
        })
    );
    // The episode state cannot say which limit; the termination reason can, and
    // the page has to read it, or the badge falls back to saying only that a
    // limit happened.
    assert.match(html, /Execution status<\/dt>[^]*?Budget exhausted/u);
    assert.doesNotMatch(html, /Execution status<\/dt>[^]*?Limit reached/u);
});

test("the session page says the runtime refused the action", () => {
    const refused = {
        ...episode(),
        status: "crashed",
        termination: { reason: "action-refused", step: 2 }
    } as PlaytestEpisode;
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: detail(refused),
            scope: scope({ view: "sessions", step: "2" }),
            window: traceWindow(DEFAULT_TRACE_ENTRIES)
        })
    );
    // The episode state alone says "crashed", which is not what happened: the
    // runtime declined to act. The badge reads the termination reason.
    assert.match(html, /Execution status<\/dt>[^]*?Action refused/u);
    assert.doesNotMatch(html, /Execution status<\/dt>[^]*?>Crashed</u);
    // The page says what the refusal means and where the refused step is.
    assert.match(html, /The runtime refused the episode/u);
    assert.match(html, /action and ended the episode\./u);
    assert.match(html, /data-playtesting-refused-step="2"/u);
    // No game outcome was observed, and none is inferred.
    assert.match(html, /no win or loss is inferred/u);
});

test("a session row says what the analyst recorded about that session", () => {
    const current = episode();
    const review = {
        reviewId: "review-episode-17",
        episodeIds: [current.episodeId],
        workspaceId: WORKSPACE,
        kind: "discovery" as const,
        status: "hypothesis",
        createdAt: "2026-10-21T12:00:00.000Z",
        observationCount: 10,
        interpretationCount: 5,
        episodeCounts: [{ episodeId: current.episodeId, observationCount: 10, interpretationCount: 5 }],
        findingCount: 2,
        headline: "The fast-forward button may have no visible effect.",
        summary: "Ten observations were recorded against the four captured frames.",
        hypotheses: [
            {
                hypothesisId: "int-1",
                text: "The fast-forward button may have no visible effect.",
                status: "hypothesis" as const
            }
        ],
        findings: [],
        evidenceRefs: []
    };
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionsWorkspace, {
            scope: scope({ view: "sessions" }),
            rows: [current],
            total: 1,
            nextCursor: null,
            reviews: [review],
            reviewTotal: 1
        })
    );
    assert.match(html, /Analysed · 5 hypotheses · 10 observations · 2 findings/u);
    assert.match(html, /data-session-analysis="episode-17"/u);
    // Every review was read, so a session with none of its own says so.
    const withoutReview = renderToStaticMarkup(
        React.createElement(PlaytestingSessionsWorkspace, {
            scope: scope({ view: "sessions" }),
            rows: [current],
            total: 1,
            nextCursor: null,
            reviews: [],
            reviewTotal: 0
        })
    );
    assert.match(withoutReview, /No analyst review recorded/u);

    // A review of two sessions lends neither the claims it makes only about
    // the other: each row counts the claims that cite its own session, and a
    // claim citing both counts on both.
    const sibling = { ...current, episodeId: "episode-18" };
    const together = renderToStaticMarkup(
        React.createElement(PlaytestingSessionsWorkspace, {
            scope: scope({ view: "sessions" }),
            rows: [current, sibling],
            total: 2,
            nextCursor: null,
            reviews: [
                {
                    ...review,
                    reviewId: "review-episodes-17-18",
                    episodeIds: [current.episodeId, sibling.episodeId],
                    observationCount: 3,
                    interpretationCount: 2,
                    episodeCounts: [
                        { episodeId: current.episodeId, observationCount: 2, interpretationCount: 1 },
                        { episodeId: sibling.episodeId, observationCount: 1, interpretationCount: 2 }
                    ],
                    findingCount: 0
                }
            ],
            reviewTotal: 1
        })
    );
    assert.match(together, /data-session-analysis="episode-17"[^>]*>Analysed · 1 hypothesis · 2 observations · 0 findings</u);
    assert.match(together, /data-session-analysis="episode-18"[^>]*>Analysed · 2 hypotheses · 1 observation · 0 findings</u);
});

test("a session row claims no analysis when the review read did not answer", () => {
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionsWorkspace, {
            scope: scope({ view: "sessions" }),
            rows: [episode()],
            total: 1,
            nextCursor: null,
            reviews: null,
            reviewTotal: null
        })
    );
    // A failed read is not evidence that no review exists.
    assert.doesNotMatch(html, /No analyst review recorded/u);
    assert.doesNotMatch(html, /Analysed ·/u);
});

test("a session row says when only part of the workspace's reviews was read", () => {
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionsWorkspace, {
            scope: scope({ view: "sessions" }),
            rows: [episode()],
            total: 1,
            nextCursor: null,
            reviews: [],
            reviewTotal: 120
        })
    );
    assert.match(html, /Analysis counts are shown for the 0 most recent of 120 analyst reviews\./u);
    // A review this page never saw is not the same as no review at all.
    assert.doesNotMatch(html, /No analyst review recorded/u);
});

test("the session list offers a search that the server applies", () => {
    const searched = scope({ view: "sessions", q: "ep-b141d962" });
    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionsWorkspace, {
            scope: searched,
            rows: [],
            total: 0,
            nextCursor: null
        })
    );
    // The search is a form that carries the rest of the scope, so it reaches
    // the server rather than filtering the page in the browser.
    assert.match(html, /aria-label="Session search"/u);
    assert.match(html, /name="q"/u);
    assert.match(html, /value="ep-b141d962"/u);
    // The field keeps an accessible name of its own.
    assert.match(html, /for="filter-q"/u);
    assert.match(html, /Search sessions/u);
    // It carries the workspace and the view with it, so a search does not drop
    // the operator out of the scope they are in.
    assert.match(html, /name="workspaceId" value="owner\/game"/u);
    assert.match(html, /name="view" value="sessions"/u);

    // And it is the only search: the Filters panel carries the other filters,
    // not a second copy of this one. It does carry the term, so applying a
    // filter does not quietly drop the search.
    const view = renderToStaticMarkup(
        React.createElement(PlaytestingView, {
            scope: searched,
            workspaces: [{ id: WORKSPACE, baseBranch: "main", enabled: true, agentRoles: null }],
            list: {
                resource: "episodes",
                rows: [],
                total: 0,
                nextCursor: null
            }
        })
    );
    assert.doesNotMatch(view, /type="search"/u);
    assert.match(view, /name="q" value="ep-b141d962"/u);
});

test("session detail and session list render recorded highlight GIFs and thumbnails", () => {
    const clip = {
        id: "gif-clip-1",
        mediaType: "image/gif" as const,
        sha256: "a".repeat(64),
        bytes: 1024,
        title: "Stuck loop around step 4",
        reason: "anomaly-or-termination" as const,
        startStep: 2,
        endStep: 5,
        frameCount: 4,
        durationMs: 2600,
        frameIds: ["frame-2", "frame-3", "frame-4", "frame-5"]
    };
    const withHighlights = { ...episode(), highlightClips: [clip] };

    const listHtml = renderToStaticMarkup(
        React.createElement(PlaytestingSessionsWorkspace, {
            scope: scope({ view: "sessions" }),
            rows: [withHighlights],
            total: 1,
            nextCursor: null
        })
    );
    assert.match(listHtml, /data-playtest-highlight-thumb="gif-clip-1"/u);
    assert.match(listHtml, /\/api\/playtesting\/episodes\/episode-17\/media\/gif-clip-1\?workspaceId=owner%2Fgame/u);

    const detailHtml = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: {
                schema: "autodev-control-playtesting-detail-v6",
                workspaceId: WORKSPACE,
                resource: "episode",
                readOnly: true,
                record: withHighlights,
                latestDiscoveryReview: null,
                launch: detail(withHighlights).launch
            },
            scope: scope({ view: "sessions" }),
            window: null
        })
    );
    assert.match(detailHtml, /data-playtest-highlights="true"/u);
    assert.match(detailHtml, /Highlight GIFs/u);
    assert.match(detailHtml, /data-playtest-highlight-img="gif-clip-1"/u);
    assert.match(detailHtml, /Stuck loop around step 4/u);
    assert.match(detailHtml, /Steps 2–5 · 4 frames · 2\.6s/u);
    assert.match(detailHtml, /Inspect step 2/u);
});

test("single-pass trace window decoding handles out-of-order duplicate steps, failure links, and sparse frames", () => {
    const window = traceWindow(
        [
            { type: "event", event: { step: 4, eventId: "e-4", type: "tick" }, phase: { phaseId: "late" } },
            {
                type: "event",
                event: { step: 2, eventId: "e-2a", type: "start" },
                action: { actionId: "dash" },
                authoritativeOutcome: { runtimeFailureCode: "browser_timeout" }
            },
            { type: "event", event: { step: 2, eventId: "e-2b", type: "dup" }, action: { actionId: "other" } }
        ],
        { fromStep: 2, toStep: 4 }
    );
    const failedEpisode: PlaytestEpisode = {
        ...episode(),
        status: "crashed",
        termination: { reason: "runtime-failure", step: 2 },
        stepCount: 5,
        frames: [{ kind: "frame", id: "sparse-frame-2", step: 2 }]
    };

    const html = renderToStaticMarkup(
        React.createElement(PlaytestingSessionView, {
            setup: NO_RUN_SETUP,
            detail: detail(failedEpisode),
            scope: scope({ step: "2" }),
            window
        })
    );
    assert.match(html, /data-playtesting-failed-step="2"/u);
    assert.match(html, /Inspect the failed step 2/u);
    assert.match(html, /2 indexed steps/u);
    assert.match(html, /data-playtest-step-next="4"/u);
    assert.match(html, /Selected action/u);
    assert.match(html, /dash/u);
    assert.match(html, /media\/sparse-frame-2\?/u);
});
