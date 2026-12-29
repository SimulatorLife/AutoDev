"use client";

import {
    type ControlApiPlaytestingCapabilitiesOperationOutput,
    type ControlApiPlaytestingRunRequestLookupOperationOutput,
    type ControlApiPlaytestingRunStartedOperationOutput,
    isPlaytestPersona,
    isRecord,
    isWorkspacePlaytestingLimits,
    PLAYTEST_LAUNCH_REQUEST_SCHEMA,
    type PlaytestLaunchRequest,
    type PlaytestLaunchSource,
    playtestLaunchUrlOrigin
} from "@simulatorlife/autodev-core";
import {
    isControlApiPlaytestingRunRequestLookup,
    isControlApiPlaytestingRunStarted
} from "@simulatorlife/autodev-core/control-api/playtesting-guards";
import { useRouter } from "next/navigation.js";
import React, { useEffect, useRef, useState } from "react";

import { Button } from "../../components/forms/Button.ts";
import { LoadingSpinner } from "../../components/status/LoadingSpinner.ts";
import { MUTED_BODY_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { readBoundedJsonResponse } from "../../lib/bounded-response.ts";
import { responseMessage } from "./playtesting-run-messages.ts";
import type { PlaytestLaunchRequestDraft } from "./PlaytestingLaunchForm.ts";

type PlaytestingCapabilitiesOutput = ControlApiPlaytestingCapabilitiesOperationOutput;

export type PlaytestingRunSetup =
    | {
          readonly kind: "available";
          readonly capabilities: PlaytestingCapabilitiesOutput;
      }
    | {
          readonly kind: "unavailable";
          readonly code: string;
          readonly message: string;
      };

function RunStatusMessage({ notice, failure }: { readonly notice: string | null; readonly failure: string | null }): React.JSX.Element | null {
    if (failure) {
        return React.createElement("p", { className: "text-sm text-error", role: "alert" }, failure);
    }
    if (notice) {
        return React.createElement("p", { className: MUTED_META_CLASS, role: "status" }, notice);
    }
    return null;
}

const PENDING_LAUNCH_STORAGE_PREFIX = "autodev.playtesting.pending-launch.";
const LAST_ACCEPTED_LAUNCH_STORAGE_PREFIX = "autodev.playtesting.last-accepted.";
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const CAPABILITY_REVISION_PATTERN = /^[a-f\d]{64}$/u;
const LAUNCH_REQUEST_FIELDS: ReadonlySet<string> = new Set([
    "schema",
    "workspaceId",
    "requestId",
    "capabilityRevision",
    "launchSource",
    "persona",
    "areasOfFocus",
    "limits",
    "reproduction"
]);

function isLaunchSource(value: unknown): value is PlaytestLaunchSource {
    if (!isRecord(value)) return false;
    return value.kind === "url"
        ? Object.keys(value).length === 2 && playtestLaunchUrlOrigin(value.url) !== null
        : Object.keys(value).length === 1 && (value.kind === "commit" || value.kind === "working-tree");
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/**
A batch or episode id as a launch request bounds it.
*/
function isEntityId(value: unknown): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= 256;
}

/**
The shape of a saved reproduction: the source episode and the symptom it
looks for. Runtime checks the symptom against the source's record again.
*/
function isReproductionRequest(value: unknown): boolean {
    if (!isRecord(value) || !hasExactKeys(value, ["source", "symptom"])) return false;
    const { source, symptom } = value;
    if (
        !isRecord(source) ||
        !hasExactKeys(source, ["batchId", "episodeId"]) ||
        !isEntityId(source.batchId) ||
        !isEntityId(source.episodeId) ||
        !isRecord(symptom)
    ) {
        return false;
    }
    switch (symptom.kind) {
        case "page-error":
        case "console-error": {
            return hasExactKeys(symptom, ["kind", "text"]) && typeof symptom.text === "string";
        }
        case "failed-request": {
            return (
                hasExactKeys(symptom, ["kind", "method", "url", "status"]) &&
                typeof symptom.method === "string" &&
                typeof symptom.url === "string" &&
                (symptom.status === null || typeof symptom.status === "number")
            );
        }
        case "launch-failure": {
            return hasExactKeys(symptom, ["kind", "result"]) && typeof symptom.result === "string" && symptom.result !== "ready";
        }
        default: {
            return false;
        }
    }
}

function restorePendingLaunch(serialized: string, workspaceId: string): PlaytestLaunchRequest | null {
    let value: unknown;
    try {
        value = JSON.parse(serialized);
    } catch {
        return null;
    }
    if (
        !isRecord(value) ||
        value.schema !== PLAYTEST_LAUNCH_REQUEST_SCHEMA ||
        value.workspaceId !== workspaceId ||
        typeof value.requestId !== "string" ||
        !REQUEST_ID_PATTERN.test(value.requestId) ||
        typeof value.capabilityRevision !== "string" ||
        !CAPABILITY_REVISION_PATTERN.test(value.capabilityRevision) ||
        !isLaunchSource(value.launchSource) ||
        !isPlaytestPersona(value.persona) ||
        (value.areasOfFocus !== null && (typeof value.areasOfFocus !== "string" || value.areasOfFocus.length > 2000)) ||
        !isWorkspacePlaytestingLimits(value.limits) ||
        // A playtest from the Play dialog, or a reproduction from session detail.
        (value.reproduction !== null && !isReproductionRequest(value.reproduction)) ||
        Object.keys(value).length !== LAUNCH_REQUEST_FIELDS.size ||
        Object.keys(value).some((key) => !LAUNCH_REQUEST_FIELDS.has(key))
    ) {
        return null;
    }
    return value as unknown as PlaytestLaunchRequest;
}

function payloadFingerprint(request: PlaytestLaunchRequest): string {
    const { requestId: _requestId, ...payload } = request;
    return JSON.stringify(payload);
}

function withPlaytestLaunchLock<Result>(workspaceId: string | null, operation: () => Promise<Result>): Promise<Result> {
    if (!workspaceId || !navigator.locks) return operation();
    return navigator.locks.request<Promise<Result>>(`autodev-playtest-launch:${workspaceId}`, { mode: "exclusive" }, operation);
}

function requestForConcurrentTab(
    serialized: string,
    workspaceId: string,
    expectedFingerprint: string,
    clickStartedAt: number
): PlaytestLaunchRequest | null {
    let value: unknown;
    try {
        value = JSON.parse(serialized);
    } catch {
        return null;
    }
    if (
        !isRecord(value) ||
        typeof value.acceptedAt !== "number" ||
        value.acceptedAt < clickStartedAt ||
        value.payloadFingerprint !== expectedFingerprint ||
        typeof value.launchRequest !== "string"
    ) {
        return null;
    }
    return restorePendingLaunch(value.launchRequest, workspaceId);
}

const PLAYTESTING_RUN_CONTROL_MAX_BYTES = 256 * 1024;
const PLAYTESTING_RUN_CONTROL_TIMEOUT_MS = 10_000;

async function readRunRequest(
    workspaceId: string,
    requestId: string
): Promise<
    | {
          readonly kind: "ok";
          readonly data: ControlApiPlaytestingRunRequestLookupOperationOutput;
      }
    | { readonly kind: "error"; readonly message: string }
> {
    try {
        const query = new URLSearchParams({ workspaceId, requestId });
        const response = await fetch("/api/playtesting/runs/by-request?" + query, {
            headers: { accept: "application/json" },
            cache: "no-store"
        });
        const bodyRead = await readBoundedJsonResponse(response, {
            maxBytes: PLAYTESTING_RUN_CONTROL_MAX_BYTES,
            timeoutMs: PLAYTESTING_RUN_CONTROL_TIMEOUT_MS,
            label: "Playtesting request-recovery response"
        });
        const payload: unknown = bodyRead.kind === "ok" ? bodyRead.data : null;
        if (!response.ok || !isRecord(payload) || payload.kind !== "ok") {
            return { kind: "error", message: responseMessage(payload) };
        }
        const data = payload.data;
        // The shape is Core's contract; the request this read asked about is
        // this caller's own correlation.
        if (!isControlApiPlaytestingRunRequestLookup(data) || data.requestId !== requestId) {
            return {
                kind: "error",
                message: "Runtime returned an incompatible request-recovery receipt."
            };
        }
        return { kind: "ok", data };
    } catch {
        return {
            kind: "error",
            message: "The Console could not recover this request receipt."
        };
    }
}

type LaunchPostResult =
    | {
          readonly kind: "accepted";
          readonly receipt: ControlApiPlaytestingRunStartedOperationOutput;
      }
    | { readonly kind: "stale-capabilities" }
    | { readonly kind: "rejected"; readonly message: string }
    | { readonly kind: "invalid-receipt" }
    | { readonly kind: "unreachable" };

async function postRunLaunch(launchRequest: PlaytestLaunchRequest): Promise<LaunchPostResult> {
    try {
        const form = new URLSearchParams({
            launchRequest: JSON.stringify(launchRequest)
        });
        const response = await fetch("/api/playtesting/runs", {
            method: "POST",
            headers: {
                accept: "application/json",
                "content-type": "application/x-www-form-urlencoded"
            },
            body: form
        });
        const bodyRead = await readBoundedJsonResponse(response, {
            maxBytes: PLAYTESTING_RUN_CONTROL_MAX_BYTES,
            timeoutMs: PLAYTESTING_RUN_CONTROL_TIMEOUT_MS,
            label: "Playtesting run-launch response"
        });
        const payload: unknown = bodyRead.kind === "ok" ? bodyRead.data : null;
        if (!response.ok) {
            const stale = response.status === 409 && isRecord(payload) && payload.code === "autodev_control_playtesting_capability_revision_changed";
            return stale ? { kind: "stale-capabilities" } : { kind: "rejected", message: responseMessage(payload) };
        }
        if (!isRecord(payload) || payload.kind !== "ok") {
            return { kind: "invalid-receipt" };
        }
        const data = payload.data;
        return isControlApiPlaytestingRunStarted(data) ? { kind: "accepted", receipt: data } : { kind: "invalid-receipt" };
    } catch {
        return { kind: "unreachable" };
    }
}

async function submitPlaytestLaunch(input: {
    readonly capabilities: PlaytestingCapabilitiesOutput | null;
    readonly storageKey: string | null;
    readonly launchRequest: PlaytestLaunchRequest;
    readonly setPending: (isPending: boolean) => void;
    readonly setNotice: (notice: string | null) => void;
    readonly setFailure: (failure: string | null) => void;
    readonly setPendingLaunch: (launch: PlaytestLaunchRequest | null) => void;
    readonly requestIdRef: { current: string | null };
    readonly clearPendingLaunch: () => void;
    readonly onRunStarted: (receipt: ControlApiPlaytestingRunStartedOperationOutput) => void;
    readonly refresh: () => void;
}): Promise<void> {
    const { capabilities, launchRequest } = input;
    if (!capabilities) return;
    if (launchRequest.workspaceId !== capabilities.workspaceId) {
        input.setFailure("This saved request belongs to another workspace. Switch back to that workspace to recover it.");
        return;
    }
    input.setPending(true);
    input.setFailure(null);
    input.setNotice(null);
    try {
        if (input.storageKey) {
            localStorage.setItem(input.storageKey, JSON.stringify(launchRequest));
        }
    } catch {
        input.requestIdRef.current = null;
        input.setPendingLaunch(null);
        input.setFailure(
            "This browser could not preserve the requestId for recovery. Do not retry after an uncertain response without checking active runs."
        );
        input.setPending(false);
        return;
    }
    const result = await postRunLaunch(launchRequest);
    if (result.kind === "stale-capabilities") {
        input.setFailure("Playtesting readiness changed after preflight. Review the refreshed options before starting again.");
        input.clearPendingLaunch();
        input.refresh();
    } else if (result.kind === "rejected") {
        input.setPendingLaunch(launchRequest);
        input.setFailure(result.message);
        input.setNotice("The request may have been accepted. Check its requestId before retrying; retries must use the exact saved payload.");
    } else if (result.kind === "unreachable") {
        input.setPendingLaunch(launchRequest);
        input.setFailure("The same-origin run request could not confirm acceptance.");
        input.setNotice("The request may have been accepted. Recover by requestId before retrying.");
    } else if (result.kind === "invalid-receipt") {
        input.setPendingLaunch(launchRequest);
        input.setFailure("The Runtime did not confirm a complete run receipt.");
        input.setNotice("The request may have been accepted. Recover by requestId before retrying.");
    } else {
        try {
            localStorage.setItem(
                LAST_ACCEPTED_LAUNCH_STORAGE_PREFIX + encodeURIComponent(capabilities.workspaceId),
                JSON.stringify({
                    acceptedAt: Date.now(),
                    payloadFingerprint: payloadFingerprint(launchRequest),
                    launchRequest: JSON.stringify(launchRequest)
                })
            );
        } catch {
            // Runtime's durable receipt remains authoritative without the tab hint.
        }
        input.clearPendingLaunch();
        input.onRunStarted(result.receipt);
        input.setNotice("Run accepted. Live status below is read from Runtime; assignment and episode IDs remain distinct.");
    }
    input.setPending(false);
}

async function beginPlaytestLaunch(input: {
    readonly capabilities: PlaytestingCapabilitiesOutput | null;
    readonly storageKey: string | null;
    readonly launchPayload: PlaytestLaunchRequestDraft;
    readonly pendingLaunch: PlaytestLaunchRequest | null;
    readonly requestIdRef: { current: string | null };
    readonly setPendingLaunch: (launch: PlaytestLaunchRequest | null) => void;
    readonly setFailure: (failure: string | null) => void;
    readonly setNotice: (notice: string | null) => void;
    readonly withLaunchLock: <Result>(operation: () => Promise<Result>) => Promise<Result>;
    readonly submit: (launch: PlaytestLaunchRequest) => Promise<void>;
}): Promise<void> {
    const { capabilities } = input;
    if (!capabilities || input.pendingLaunch) return;
    if (input.launchPayload.workspaceId !== capabilities.workspaceId || input.launchPayload.capabilityRevision !== capabilities.capabilityRevision) {
        input.setFailure("Playtesting readiness changed before launch. Review the refreshed options before starting again.");
        return;
    }
    const clickStartedAt = Date.now();
    const launchPayload = input.launchPayload;
    const fingerprint = JSON.stringify(launchPayload);
    await input.withLaunchLock(async () => {
        if (input.storageKey) {
            let saved: string | null;
            try {
                saved = localStorage.getItem(input.storageKey);
            } catch {
                input.setFailure("This browser cannot check for an unresolved request in another tab; no launch was submitted.");
                return;
            }
            const restored = saved ? restorePendingLaunch(saved, capabilities.workspaceId) : null;
            if (restored) {
                input.requestIdRef.current = restored.requestId;
                input.setPendingLaunch(restored);
                input.setNotice("Another tab already has an unresolved request. Recover that request before starting another.");
                return;
            }
            try {
                const marker = localStorage.getItem(LAST_ACCEPTED_LAUNCH_STORAGE_PREFIX + encodeURIComponent(capabilities.workspaceId));
                const shared = marker ? requestForConcurrentTab(marker, capabilities.workspaceId, fingerprint, clickStartedAt) : null;
                if (shared) {
                    localStorage.setItem(input.storageKey, JSON.stringify(shared));
                    input.requestIdRef.current = shared.requestId;
                    input.setPendingLaunch(shared);
                    input.setNotice("Another tab submitted this identical request. Check its Runtime receipt before continuing.");
                    return;
                }
            } catch {
                // The durable Data idempotency record guards every accepted request.
            }
        }
        const launchRequest: PlaytestLaunchRequest = {
            ...launchPayload,
            requestId: (input.requestIdRef.current ??= crypto.randomUUID())
        };
        await input.submit(launchRequest);
    });
}

async function recoverPlaytestLaunch(input: {
    readonly pendingLaunch: PlaytestLaunchRequest | null;
    readonly workspaceId: string | null;
    readonly setPending: (isPending: boolean) => void;
    readonly setFailure: (failure: string | null) => void;
    readonly setNotice: (notice: string | null) => void;
    readonly setRequestLookup: (lookup: ControlApiPlaytestingRunRequestLookupOperationOutput | null) => void;
    readonly clearPendingLaunch: () => void;
    readonly onRunStarted: (receipt: ControlApiPlaytestingRunStartedOperationOutput) => void;
}): Promise<void> {
    const { pendingLaunch, workspaceId } = input;
    if (!pendingLaunch || !workspaceId || pendingLaunch.workspaceId !== workspaceId) return;
    input.setPending(true);
    input.setFailure(null);
    input.setNotice(null);
    const result = await readRunRequest(workspaceId, pendingLaunch.requestId);
    if (result.kind === "error") {
        input.setFailure(result.message);
        input.setPending(false);
        return;
    }
    const found = result.data;
    input.setRequestLookup(found);
    if (found.state === "accepted") {
        const receipt: ControlApiPlaytestingRunStartedOperationOutput = {
            batchId: found.batchId!,
            assignmentCount: found.assignmentCount!,
            assignmentIds: found.assignmentIds,
            sessions: found.sessions,
            createdAt: found.createdAt!,
            status: found.status!
        };
        input.clearPendingLaunch();
        input.onRunStarted(receipt);
        input.setNotice("Recovered the Runtime receipt for the original request.");
    } else if (found.state === "pending") {
        input.setNotice("Runtime reserved this request, but no assignment manifest or episode exists yet. Resume with the same requestId.");
    } else if (found.state === "not-found") {
        input.setNotice("Runtime has no receipt for this requestId. Retrying the exact saved payload is safe.");
    } else {
        input.setNotice("This requestId has expired. Confirm the prior run history before creating a new request.");
    }
    input.setPending(false);
}

function pendingRunPanel(input: {
    readonly launch: PlaytestLaunchRequest | null;
    readonly lookup: ControlApiPlaytestingRunRequestLookupOperationOutput | null;
    readonly pending: boolean;
    readonly workspaceId: string | null;
    readonly onRetry: () => void;
    readonly onRecover: () => void;
    readonly onDiscard: () => void;
}): React.JSX.Element | null {
    const { launch, lookup, pending } = input;
    if (!launch) return null;
    const episodeCount = launch.limits.episodeCount;
    const isLookupPending = lookup?.state === "pending";
    const canDiscard = lookup?.state === "not-found" || lookup?.state === "expired";
    const retryLabel = lookup?.state === "not-found" ? "Retry same request" : isLookupPending ? "Resume same request" : "Check request status";
    return React.createElement(
        "section",
        {
            className: "grid gap-3 rounded-lg border border-warning/40 bg-surface-raised p-4",
            "aria-label": "Pending playtest request",
            "data-request-id": launch.requestId,
            "aria-live": "polite"
        },
        React.createElement("h3", { className: "font-semibold" }, "Pending run request"),
        React.createElement(
            "p",
            { className: MUTED_BODY_CLASS },
            `${String(episodeCount)} ${episodeCount === 1 ? "episode" : "episodes"} · request ${launch.requestId}`
        ),
        isLookupPending
            ? React.createElement(
                  "p",
                  { className: MUTED_BODY_CLASS },
                  `Runtime reserved batch ${lookup.batchId}; no gameplay episode is recorded yet.`
              )
            : null,
        pending
            ? React.createElement(LoadingSpinner, { label: "Checking Runtime", size: 16 })
            : React.createElement(
                  "div",
                  { className: "flex flex-wrap gap-2" },
                  React.createElement(
                      Button,
                      {
                          type: "button",
                          variant: "primary",
                          disabled: lookup?.state === "accepted",
                          onClick: isLookupPending || lookup?.state === "not-found" ? input.onRetry : input.onRecover
                      },
                      retryLabel
                  ),
                  isLookupPending
                      ? React.createElement(
                            Button,
                            {
                                type: "button",
                                variant: "secondary",
                                onClick: input.onRecover
                            },
                            "Refresh receipt"
                        )
                      : null,
                  canDiscard
                      ? React.createElement(
                            Button,
                            {
                                type: "button",
                                variant: "secondary",
                                onClick: input.onDiscard
                            },
                            "Discard and edit"
                        )
                      : null
              )
    );
}

export function usePlaytestingLaunchRecovery({
    setup,
    workspaceId: requestedWorkspaceId,
    onRunStarted
}: {
    readonly setup: PlaytestingRunSetup;
    readonly workspaceId: string | null;
    readonly onRunStarted: (started: ControlApiPlaytestingRunStartedOperationOutput) => void;
}): {
    readonly pending: boolean;
    readonly recoveryReady: boolean;
    readonly pendingLaunch: PlaytestLaunchRequest | null;
    readonly recoveryPanel: React.JSX.Element | null;
    readonly statusMessage: React.JSX.Element | null;
    readonly startLaunch: (payload: PlaytestLaunchRequestDraft) => Promise<void>;
} {
    const router = useRouter();
    const capabilities = setup.kind === "available" ? setup.capabilities : null;
    const workspaceId = capabilities?.workspaceId ?? requestedWorkspaceId;
    const storageKey = workspaceId ? PENDING_LAUNCH_STORAGE_PREFIX + encodeURIComponent(workspaceId) : null;
    const [pending, setPending] = useState(false);
    const [recoveryReady, setRecoveryReady] = useState(false);
    const [notice, setNotice] = useState<string | null>(null);
    const [failure, setFailure] = useState<string | null>(null);
    const [pendingLaunch, setPendingLaunch] = useState<PlaytestLaunchRequest | null>(null);
    const [requestLookup, setRequestLookup] = useState<ControlApiPlaytestingRunRequestLookupOperationOutput | null>(null);
    const launchRequestId = useRef<string | null>(null);

    function clearPendingLaunch(): void {
        if (storageKey) {
            try {
                localStorage.removeItem(storageKey);
            } catch {
                // Browser storage can be unavailable; Runtime remains the authority.
            }
        }
        launchRequestId.current = null;
        setPendingLaunch(null);
        setRequestLookup(null);
    }

    useEffect(() => {
        if (!workspaceId || !storageKey) {
            setRecoveryReady(true);
            return () => {};
        }
        setRecoveryReady(false);
        setPendingLaunch(null);
        setRequestLookup(null);
        launchRequestId.current = null;
        const restore = (serialized: string | null): void => {
            if (!serialized) return;
            const restored = restorePendingLaunch(serialized, workspaceId);
            if (!restored) {
                try {
                    localStorage.removeItem(storageKey);
                } catch {
                    // Ignore corrupt, inaccessible local recovery data.
                }
                return;
            }
            launchRequestId.current = restored.requestId;
            setPendingLaunch(restored);
            setNotice("A prior start request has no confirmed receipt. Recover it before starting or editing another run.");
        };
        try {
            restore(localStorage.getItem(storageKey));
        } catch {
            setNotice("A previous request could not be restored. Check active runs before submitting another launch.");
        }
        setRecoveryReady(true);
        const onStorage = (event: StorageEvent): void => {
            if (event.key !== storageKey) return;
            if (event.newValue === null) {
                setPendingLaunch(null);
                setRequestLookup(null);
                launchRequestId.current = null;
                setNotice("Another tab confirmed or cleared this launch request.");
                router.refresh();
                return;
            }
            restore(event.newValue);
        };
        globalThis.addEventListener("storage", onStorage);
        return () => globalThis.removeEventListener("storage", onStorage);
    }, [workspaceId, storageKey, router]);

    const submitLaunch = (launchRequest: PlaytestLaunchRequest) =>
        submitPlaytestLaunch({
            capabilities,
            storageKey,
            launchRequest,
            setPending,
            setNotice,
            setFailure,
            setPendingLaunch,
            requestIdRef: launchRequestId,
            clearPendingLaunch,
            onRunStarted,
            refresh: () => router.refresh()
        });

    const withLaunchLock = <Result>(operation: () => Promise<Result>) => withPlaytestLaunchLock(workspaceId, operation);

    const startLaunch = (launchPayload: PlaytestLaunchRequestDraft) => {
        if (!recoveryReady || pendingLaunch) return Promise.resolve();
        return beginPlaytestLaunch({
            capabilities,
            storageKey,
            launchPayload,
            pendingLaunch,
            requestIdRef: launchRequestId,
            setPendingLaunch,
            setFailure,
            setNotice,
            withLaunchLock,
            submit: submitLaunch
        });
    };

    const recoverLaunch = () =>
        withLaunchLock(() =>
            recoverPlaytestLaunch({
                pendingLaunch,
                workspaceId,
                setPending,
                setFailure,
                setNotice,
                setRequestLookup,
                clearPendingLaunch,
                onRunStarted
            })
        );

    function discardUnacceptedRequest(): void {
        if (requestLookup?.state !== "not-found" && requestLookup?.state !== "expired") {
            return;
        }
        clearPendingLaunch();
        setNotice("The unresolved request was cleared. Review the form before starting a new attempt.");
        setFailure(null);
    }

    const recoveryPanel = pendingRunPanel({
        launch: pendingLaunch,
        lookup: requestLookup,
        pending,
        workspaceId,
        onRetry: () => {
            if (pendingLaunch) {
                void withLaunchLock(() => submitLaunch(pendingLaunch));
            }
        },
        onRecover: () => void recoverLaunch(),
        onDiscard: discardUnacceptedRequest
    });

    return {
        pending,
        recoveryReady,
        pendingLaunch,
        recoveryPanel,
        statusMessage: RunStatusMessage({ notice, failure }),
        startLaunch
    };
}
