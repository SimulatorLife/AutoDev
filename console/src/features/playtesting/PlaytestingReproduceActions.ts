"use client";

/**
The two writes session detail offers on reproduction: asking Runtime to replay
an episode's admitted calls against one of its recorded symptoms, and asking
Runtime for the finding a reproduction that showed its symptom again supports.
The Console names the episode and the symptom only; Runtime admits the replay
and derives the finding from its own record.
*/
import {
    type ControlApiPlaytestingCapabilitiesOperationOutput,
    type ControlApiPlaytestingRunStartedOperationOutput,
    isRecord,
    PLAYTEST_DEFAULT_PERSONA,
    PLAYTEST_LAUNCH_REQUEST_SCHEMA,
    type PlaytestPersona,
    type PlaytestReproductionSymptom
} from "@simulatorlife/autodev-core";
import { useRouter } from "next/navigation.js";
import React, { useId, useState } from "react";

import { Button } from "../../components/forms/Button.ts";
import { ACTION_LINK_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { readBoundedJsonResponse } from "../../lib/bounded-response.ts";
import { playtestReproductionSymptomLabel } from "./playtesting-labels.ts";
import { responseMessage } from "./playtesting-run-messages.ts";
import { playtestingEpisodeHref, playtestingFindingHref, type PlaytestingScope } from "./playtesting-url.ts";
import { usePlaytestingLaunchRecovery } from "./PlaytestingRunControls.ts";

export interface PlaytestingReproduceActionProperties {
    readonly capabilities: ControlApiPlaytestingCapabilitiesOperationOutput;
    readonly scope: PlaytestingScope;
    readonly workspaceId: string;
    readonly batchId: string;
    readonly episodeId: string;
    readonly launchSourceKind: "commit" | "working-tree";
    readonly persona: PlaytestPersona | null;
    readonly symptoms: readonly PlaytestReproductionSymptom[];
}

/**
Why the replay cannot start now, or null when it can. The grant's own limits
are what a reproduction plays within, one episode at a time.
*/
function reproduceUnavailableReason(
    capabilities: ControlApiPlaytestingCapabilitiesOperationOutput,
    launchSourceKind: "commit" | "working-tree"
): string | null {
    if (capabilities.grant === null) return "This workspace has no approved Playtesting grant.";
    if (capabilities.readiness.status !== "ready") return "Playtesting is not ready to launch in this workspace.";
    if (capabilities.launchSources[launchSourceKind].status !== "ready") return "The source episode's snapshot kind cannot be launched now.";
    return null;
}

export function PlaytestingReproduceAction({
    capabilities,
    scope,
    workspaceId,
    batchId,
    episodeId,
    launchSourceKind,
    persona,
    symptoms
}: PlaytestingReproduceActionProperties): React.JSX.Element {
    const router = useRouter();
    const selectId = useId();
    const [selected, setSelected] = useState(0);
    const recovery = usePlaytestingLaunchRecovery({
        setup: { kind: "available", capabilities },
        workspaceId,
        onRunStarted: (started: ControlApiPlaytestingRunStartedOperationOutput) => {
            const session = started.sessions[0];
            if (session) router.push(playtestingEpisodeHref({ ...scope, step: null }, session.episodeId));
        }
    });
    const unavailable = reproduceUnavailableReason(capabilities, launchSourceKind);
    const symptom = symptoms[selected];

    function reproduce(event: React.FormEvent<HTMLFormElement>): void {
        event.preventDefault();
        if (unavailable !== null || symptom === undefined || capabilities.grant === null) return;
        void recovery.startLaunch({
            schema: PLAYTEST_LAUNCH_REQUEST_SCHEMA,
            workspaceId,
            capabilityRevision: capabilities.capabilityRevision,
            launchSource: { kind: launchSourceKind },
            persona: persona ?? PLAYTEST_DEFAULT_PERSONA,
            areasOfFocus: null,
            limits: { ...capabilities.grant.limits, episodeCount: 1 },
            reproduction: { source: { batchId, episodeId }, symptom }
        });
    }

    return React.createElement(
        "form",
        {
            onSubmit: reproduce,
            role: "group",
            "aria-label": "Reproduce a symptom",
            className: "grid gap-2",
            "data-testid": "reproduce-action"
        },
        React.createElement("label", { htmlFor: selectId, className: "text-sm font-medium text-fg" }, "Symptom to look for"),
        React.createElement(
            "select",
            {
                id: selectId,
                name: "symptom",
                value: String(selected),
                className: "rounded border border-border bg-surface px-2 py-1 text-sm text-fg",
                onChange: (event: React.ChangeEvent<HTMLSelectElement>) => setSelected(Number(event.currentTarget.value))
            },
            ...symptoms.map((entry, index) =>
                React.createElement("option", { key: String(index), value: String(index) }, playtestReproductionSymptomLabel(entry))
            )
        ),
        React.createElement(
            "p",
            { className: MUTED_META_CLASS },
            "Runtime replays this episode's admitted calls on the same snapshot kind, as the same persona, and records whether the symptom appears again."
        ),
        React.createElement(
            "div",
            { className: "flex flex-wrap items-center gap-2" },
            React.createElement(
                Button,
                {
                    type: "submit",
                    variant: "primary",
                    size: "compact",
                    disabled: unavailable !== null || !recovery.recoveryReady || recovery.pendingLaunch !== null,
                    busy: recovery.pending
                },
                "Reproduce"
            ),
            unavailable === null ? null : React.createElement("span", { className: MUTED_META_CLASS }, unavailable)
        ),
        recovery.recoveryPanel,
        recovery.statusMessage
    );
}

export interface PlaytestingCreateFindingActionProperties {
    readonly scope: PlaytestingScope;
    readonly workspaceId: string;
    readonly episodeId: string;
}

type FindingResult =
    { readonly kind: "created"; readonly findingId: string; readonly version: number } | { readonly kind: "failed"; readonly message: string };

const CREATE_FINDING_MAX_BYTES = 64 * 1024;
const CREATE_FINDING_TIMEOUT_MS = 10_000;

async function postCreateFinding(workspaceId: string, episodeId: string): Promise<FindingResult> {
    try {
        const response = await fetch("/api/playtesting/findings", {
            method: "POST",
            headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ workspaceId, episodeId })
        });
        const bodyRead = await readBoundedJsonResponse(response, {
            maxBytes: CREATE_FINDING_MAX_BYTES,
            timeoutMs: CREATE_FINDING_TIMEOUT_MS,
            label: "Playtesting create-finding response"
        });
        const payload: unknown = bodyRead.kind === "ok" ? bodyRead.data : null;
        if (!response.ok || !isRecord(payload) || payload.kind !== "ok" || !isRecord(payload.data)) {
            return { kind: "failed", message: responseMessage(payload) };
        }
        const { findingId, version } = payload.data;
        if (typeof findingId !== "string" || typeof version !== "number") {
            return { kind: "failed", message: "Runtime returned an incompatible finding." };
        }
        return { kind: "created", findingId, version };
    } catch {
        return { kind: "failed", message: "The Console could not reach Runtime to create the finding." };
    }
}

export function PlaytestingCreateFindingAction({ scope, workspaceId, episodeId }: PlaytestingCreateFindingActionProperties): React.JSX.Element {
    const [pending, setPending] = useState(false);
    const [result, setResult] = useState<FindingResult | null>(null);

    async function create(event: React.FormEvent<HTMLFormElement>): Promise<void> {
        event.preventDefault();
        if (pending) return;
        setPending(true);
        setResult(await postCreateFinding(workspaceId, episodeId));
        setPending(false);
    }

    return React.createElement(
        "form",
        {
            onSubmit: (event: React.FormEvent<HTMLFormElement>) => void create(event),
            role: "group",
            "aria-label": "Create a finding",
            className: "flex flex-wrap items-center gap-2",
            "data-testid": "create-finding-action"
        },
        React.createElement(Button, { type: "submit", variant: "primary", size: "compact", busy: pending }, "Create finding"),
        result?.kind === "created"
            ? React.createElement(
                  "a",
                  { className: ACTION_LINK_CLASS, href: playtestingFindingHref(scope, result.findingId), role: "status" },
                  `Open finding (version ${String(result.version)})`
              )
            : null,
        result?.kind === "failed" ? React.createElement("p", { className: "text-sm text-error", role: "alert" }, result.message) : null
    );
}
