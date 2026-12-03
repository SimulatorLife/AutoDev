import { isTransientFailureClass } from "./provider-limits.ts";
import type { ControlApiProviderHealth } from "./types.ts";

export type ProviderHealthReadiness = "ready" | "unavailable" | "not-observed";

export interface ProviderActiveFailure {
    readonly source: "cooldown" | "check" | "request";
    readonly failureClass: string | null;
    readonly detail: string | null;
}

/**
The failure class of a provider whose account has to be signed in again.

A browser-driven provider (the opencli web-chat sites) serves through a
dedicated browser profile, so a signed-out site -- or a Google account
without the Gemini app -- is not an outage the provider recovers from by
itself: it waits for the operator. The bridge reports it under this code
from its health endpoint, its model listing and its turns, and the Runtime
records it under this class wherever it records a provider failure.
*/
export const SIGN_IN_REQUIRED_FAILURE_CLASS = "sign_in_required";

/**
Whether a failure has stopped being live evidence.

A transient failure is live while the Runtime is still cooling the provider
down for it, and stops being live once that cooldown has passed: the Runtime
will route to the provider again, so the failure no longer speaks for it.
A provider with no positive evidence at all -- it has never served a request
and never passed a check -- has nothing to fall back on, so its failure stands.
*/
function isFailureExpiredTransient(health: ControlApiProviderHealth, lastSuccessAt: number): boolean {
    if (lastSuccessAt === -Infinity || !isTransientFailureClass(health.lastFailure?.failureClass)) {
        return false;
    }
    const hasActiveCooldown = health.cooldown !== null || Boolean(health.modelCooldowns && Object.keys(health.modelCooldowns).length > 0);
    return !hasActiveCooldown;
}

function lastPositiveObservationAt(health: ControlApiProviderHealth): number {
    const check = health.lastCheck;
    return Math.max(timestamp(health.lastSuccessAt), check?.ok ? timestamp(check.at) : -Infinity);
}

/**
The live failure evidence currently deciding a provider's health, or null when
none applies.

An active provider cooldown is the Runtime's immediate verdict. Otherwise, a
non-expired request failure or a failed operator check newer than the latest
positive observation (`lastSuccessAt` or a passing `lastCheck`) decides the
verdict; when both exist, the newer failure wins.
*/
export function providerActiveFailure(health: ControlApiProviderHealth | null): ProviderActiveFailure | null {
    if (health === null) return null;
    if (health.cooldown !== null) {
        return {
            source: "cooldown",
            failureClass: health.cooldown.failureClass,
            detail: null
        };
    }
    const lastSuccessAt = lastPositiveObservationAt(health);
    const requestFailure =
        health.lastFailure === null || isFailureExpiredTransient(health, lastSuccessAt)
            ? null
            : {
                  at: timestamp(health.lastFailure.at, Infinity),
                  source: "request" as const,
                  failureClass: health.lastFailure.failureClass,
                  detail: null
              };
    const check = health.lastCheck;
    const checkFailure =
        check && !check.ok
            ? {
                  at: timestamp(check.at, Infinity),
                  source: "check" as const,
                  failureClass: check.failureClass,
                  detail: check.detail
              }
            : null;
    const candidates = [checkFailure, requestFailure].filter(
        (entry): entry is NonNullable<typeof entry> => entry !== null && entry.at > lastSuccessAt
    );
    const latest = candidates.sort((a, b) => b.at - a.at)[0];
    if (!latest) return null;
    return {
        source: latest.source,
        failureClass: latest.failureClass,
        detail: latest.detail
    };
}

/**
Whether the provider is unavailable because its account must be signed in
again: its health reads unavailable, and the active failure evidence that
decides it is `sign_in_required`.
*/
export function isProviderSignInRequired(health: ControlApiProviderHealth | null): boolean {
    return providerActiveFailure(health)?.failureClass === SIGN_IN_REQUIRED_FAILURE_CLASS;
}

export function providerHealthReadiness(health: ControlApiProviderHealth | null): ProviderHealthReadiness {
    if (health === null) return "not-observed";
    if (providerActiveFailure(health) !== null) return "unavailable";
    return lastPositiveObservationAt(health) === -Infinity ? "not-observed" : "ready";
}

function timestamp(value: string | null, invalid: number = -Infinity): number {
    if (value === null) return -Infinity;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : invalid;
}
