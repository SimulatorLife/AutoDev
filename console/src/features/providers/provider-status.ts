import {
    type ControlApiProviderRecord,
    type ProviderActiveFailure,
    providerActiveFailure,
    providerHealthReadiness,
    type ProviderQuotaExhaustion,
    SIGN_IN_REQUIRED_FAILURE_CLASS
} from "@simulatorlife/autodev-core";
import React from "react";

import { Button } from "../../components/forms/Button.ts";
import { Icon } from "../../components/icons/Icon.ts";
import { NOT_OBSERVED_LABEL, StatusBadge, type StatusBadgeVariant } from "../../components/status/StatusBadge.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import { MUTED_META_CLASS } from "../../components/ui/text-classes.ts";

/**
One provider's overall usability, as a single verdict.

The target state is explicit that Status "is a single verdict, not a summary
of parts": `Ready` only when the provider is healthy *and* fully configured,
and otherwise the specific blocking state rather than a generic warning. A
provider whose parts are individually fine but which cannot serve a request
must not read Ready.

`resolveProviderStatus` is a pure function of the provider record and an
optional authoritative quota verdict, so the ordering is testable without
rendering and the column cannot drift into showing a summary by accident.
*/
export type ProviderVerdict =
    | "disabled"
    | "unrouted"
    | "missing-credential"
    | "sign-in-required"
    | "cooling-down"
    | "unavailable"
    | "quota-exhausted"
    | "quota-report-exhausted"
    | "not-observed"
    | "ready";

const NOT_OBSERVED_TONE = "not-observed" as const;

export type ProviderStatus = {
    /**
  The typed verdict; consumers classify on this, never on `label`.
  */
    readonly verdict: ProviderVerdict;
    readonly tone: StatusBadgeVariant;
    readonly label: string;
    readonly title: string;
    /**
  When the Runtime's own hold on this route ends, for a verdict that has one.
  */
    readonly heldUntil?: string;
    /**
  The failure behind that hold, when it is the provider's latest one.
  */
    readonly latestFailure?: { readonly at: string; readonly model: string | null };
};

/**
Distinguish a prior request's hold from the independent usage report.
*/
export function quotaCooldownStatus(provider: ControlApiProviderRecord): ProviderStatus | null {
    const cooldown = provider.health?.cooldown;
    if (cooldown?.failureClass !== "quota_exhausted") return null;
    const lastFailure = provider.health?.lastFailure;
    const runtimeModels = provider.routingQuota?.models;
    const noQuotaExclusions =
        runtimeModels?.length && runtimeModels.every((model) => model.exclusion === null)
            ? " The current allocation snapshot reports no quota exclusion for the configured models. That is not evidence of available quota; the reading may be absent, stale, or from another account or profile."
            : "";
    return {
        verdict: "cooling-down",
        tone: "unavailable",
        label: "Quota cooldown",
        heldUntil: cooldown.until,
        ...(lastFailure?.failureClass === cooldown.failureClass && { latestFailure: { at: lastFailure.at, model: lastFailure.model ?? null } }),
        title:
            "A previous request hit a quota limit. Runtime is holding this route until its cooldown ends." +
            noQuotaExclusions +
            " The usage bars are measured separately; remaining capacity there does not prove the failed request's account or profile recovered. A provider re-check tests connectivity and model listing, not recovery from provider-declared quota."
    };
}

/**
The verdict for live failure evidence: a signed-out account is an operator
action, a cooldown is the Runtime's own hold, and anything else is unavailable.
*/
function activeFailureStatus(activeFailure: ProviderActiveFailure, provider: ControlApiProviderRecord): ProviderStatus {
    const { failureClass } = activeFailure;
    if (failureClass === SIGN_IN_REQUIRED_FAILURE_CLASS) {
        return {
            verdict: "sign-in-required",
            tone: "invalid",
            label: "Sign-in required",
            title: activeFailure.detail
                ? `Action needed: ${activeFailure.detail}`
                : "Action needed: the provider's account is signed out. Sign in to it in the browser it is driven through, then re-check."
        };
    }
    if (activeFailure.source === "cooldown") {
        const quotaCooldown = quotaCooldownStatus(provider);
        if (quotaCooldown !== null) return quotaCooldown;
        return {
            verdict: "cooling-down",
            tone: "unavailable",
            label: failureClass === null ? "Cooling down" : `Cooling down (${failureClass})`,
            title: "This provider is in cooldown and will not serve requests until it passes.",
            ...(provider.health?.cooldown && { heldUntil: provider.health.cooldown.until })
        };
    }
    return {
        verdict: "unavailable",
        tone: "unavailable",
        label: failureClass ? `Unavailable (${failureClass})` : "Unavailable",
        title: activeFailure.detail ?? "The latest provider health evidence is a failure."
    };
}

/**
Quota reports describe the collector's observed lane; only Runtime's
explicit candidate exclusions establish the managed route's quota block.
*/
function resolveQuotaStatus(provider: ControlApiProviderRecord, reportExhaustion: ProviderQuotaExhaustion | undefined): ProviderStatus | null {
    const models = provider.routingQuota?.models;
    const runtimeExhaustion = models?.length && models.every((model) => model.exclusion !== null) ? models[0]?.exclusion : null;
    if (runtimeExhaustion) {
        return {
            verdict: "quota-exhausted",
            tone: "unavailable",
            label: "Quota exhausted",
            title: `Quota scope ${runtimeExhaustion.scope} is exhausted (limiting window: ${runtimeExhaustion.limitingWindowId}). Runtime excludes all configured allocation candidates covered by this evidence.`
        };
    }
    if (!reportExhaustion) return null;
    const allocation = models?.length
        ? models.some((model) => model.exclusion !== null)
            ? "Runtime reports quota exclusions for only some configured candidates."
            : "Runtime reports no quota exclusion for the configured candidates."
        : "Whether a quota limit excludes this provider is unknown.";
    return {
        verdict: "quota-report-exhausted",
        tone: NOT_OBSERVED_TONE,
        label: "Quota report exhausted",
        title: `Reported quota scope ${reportExhaustion.scope} is exhausted (limiting window: ${reportExhaustion.limitingWindowId}). ${allocation} The report alone does not establish the managed account's quota or route readiness.`
    };
}

/**
The blocking state that stops this provider serving a request, or null when it
can.

The order matters and is the whole point: an operator who fixes
`Missing CODEX_ROUTE` must not then be told `Missing credential` while the
route is still absent, so configuration is checked before credentials, and
credentials before live health. The most fundamental blocker is reported, not
the most recently discovered one.

Runtime health remains distinct from quota: an unavailable health verdict is
retained, while explicit Runtime allocation exclusions establish a scoped
quota block. Report-only exhaustion is still visible, but does not establish
the managed route's readiness. A configured route with no successful
observation and no such quota verdict is `Unknown`, not `Ready`. A provider whose account must be signed in again -- a web-chat
site signed out in the browser it is driven through -- reads `Sign-in
required`: it is an action for the operator, not an outage that passes by
itself.
*/
export function resolveProviderStatus(provider: ControlApiProviderRecord, quotaExhaustion?: ProviderQuotaExhaustion): ProviderStatus {
    if (provider.disabled) {
        return {
            verdict: "disabled",
            tone: "invalid",
            label: "Disabled",
            title: "This provider is disabled. Its priorities, models and limits are preserved and return when it is enabled again."
        };
    }
    if (provider.route === null) {
        return {
            verdict: "unrouted",
            tone: "invalid",
            label: "Missing CODEX_ROUTE",
            title: "No route is configured for this provider, so no request can reach it."
        };
    }
    if (provider.credential.envKey !== null && !provider.credential.configured) {
        return {
            verdict: "missing-credential",
            tone: "invalid",
            label: `Missing ${provider.credential.envKey}`,
            title: `The environment variable ${provider.credential.envKey} is not set for the Runtime, so no request can be authenticated.`
        };
    }
    const activeFailure = providerActiveFailure(provider.health);
    if (activeFailure !== null) return activeFailureStatus(activeFailure, provider);
    const readiness = providerHealthReadiness(provider.health);
    const quotaStatus = resolveQuotaStatus(provider, quotaExhaustion);
    if (quotaStatus) return quotaStatus;
    if (readiness === "not-observed") {
        return {
            verdict: "not-observed",
            tone: NOT_OBSERVED_TONE,
            label: NOT_OBSERVED_LABEL,
            title: "No successful provider health check yet."
        };
    }
    return {
        verdict: "ready",
        tone: "ready",
        label: "Ready",
        title: "Healthy, routed and credentialed: this provider can serve requests now."
    };
}

/**
The re-check control inside a provider's verdict.

Every verdict carries one, not only a failing one. Routing re-probes a
provider when a request is about to use it, so a verdict nobody has
re-checked is only as current as the moment it was observed -- and it can be
stale in either direction. An operator who wants to know whether a provider
is serving now should not have to wait for it to fail first, and a provider
that has recovered reads `Ready` only after somebody looked at it again.

It submits the enclosing form (`ProviderStatusBadge`), and the Console's
form owner marks that form `aria-busy` while the check runs -- which is what
swaps the refresh symbol for a spinning circle, with no client state of its
own. The redirected page then carries the new verdict.
*/
function ProviderCheckButton({ provider }: { readonly provider: string }): React.JSX.Element {
    return React.createElement(
        Button,
        {
            type: "submit",
            variant: "inline",
            size: "icon",
            className: "ml-1.5 -mr-1 shrink-0 group-aria-busy:pointer-events-none group-aria-busy:cursor-default",
            ariaLabel: `Re-check provider ${provider}`,
            title: "Re-check this provider now: its live probe and model listing.",
            dataAttributes: { "data-provider-check": provider }
        },
        React.createElement(Icon, {
            name: "refresh",
            size: 12,
            className: "group-aria-busy:hidden"
        }),
        React.createElement(Icon, {
            name: "spinner",
            size: 12,
            className: "hidden animate-spin group-aria-busy:block"
        })
    );
}

/**
The Status column: one verdict per provider, never a summary of parts.

Every verdict carries the re-check control, because every verdict is
evidence that was observed at some moment and can go stale. The control
rides inside the badge so it reads as part of the verdict it acts on, and
the form wraps the badge -- a form cannot sit inside the badge's inline
box -- and it is the form's busy state that turns the control into a
spinner.

`returnTo` is required rather than optional. The check is a redirect back to
the page it was started from, and the Console's check route refuses a
submission that does not carry one, so a badge without a return path could
only ever render a control that fails.
*/
export function ProviderStatusBadge({
    provider,
    returnTo,
    quotaExhaustion
}: {
    readonly provider: ControlApiProviderRecord;
    readonly returnTo: string;
    readonly quotaExhaustion?: ProviderQuotaExhaustion;
}): React.JSX.Element {
    const status = resolveProviderStatus(provider, quotaExhaustion);
    const badge = React.createElement(StatusBadge, {
        status: status.tone,
        label: status.label,
        // The control is on every verdict, not only on the failing ones: an
        // operator who wants a provider's status re-checked should not have to
        // wait for it to look broken first.
        action: React.createElement(ProviderCheckButton, { provider: provider.id }),
        title: `${status.label} — ${status.title}`
    });
    const checkForm = React.createElement(
        "form",
        {
            className: "group inline-flex max-w-full",
            "data-provider-check-form": provider.id,
            "data-pending-message": "Re-checking provider...",
            "data-completed-message": "Provider re-checked.",
            action: `/api/providers/${encodeURIComponent(provider.id)}/check`,
            method: "POST",
            // A per-row check button inside a table cell is a control group, not
            // a page-level unnamed form landmark.
            role: "group"
        },
        React.createElement("input", {
            type: "hidden",
            name: "provider",
            value: provider.id
        }),
        React.createElement("input", {
            type: "hidden",
            name: "returnTo",
            value: returnTo
        }),
        badge
    );
    if (status.verdict === "ready") return checkForm;
    return React.createElement(
        "div",
        { className: "flex min-w-0 max-w-full flex-col items-start gap-1" },
        checkForm,
        status.heldUntil === undefined
            ? null
            : React.createElement(
                  "span",
                  { className: MUTED_META_CLASS },
                  "Until ",
                  React.createElement(InstantDisplay, { value: status.heldUntil, label: "Cooldown end" })
              ),
        React.createElement(ProviderStatusReason, { provider: provider.id, status })
    );
}

/**
Why a provider is not ready, opened by click, tap or keyboard.

The badge shows the verdict; its explanation is a sentence or more, and a hover
title alone would keep it from touch and keyboard.
*/
function ProviderStatusReason({ provider, status }: { readonly provider: string; readonly status: ProviderStatus }): React.JSX.Element {
    return React.createElement(
        "details",
        { className: "max-w-full text-xs", "data-provider-status-reason": provider },
        React.createElement("summary", { className: "cursor-pointer text-fg-secondary", "aria-label": `Why ${provider} is not ready` }, "Why"),
        React.createElement("p", { className: "mt-1 whitespace-normal break-words text-fg-secondary" }, status.title),
        status.latestFailure
            ? React.createElement(
                  "p",
                  { className: "mt-1 whitespace-normal break-words text-fg-secondary" },
                  "Latest recorded quota failure: ",
                  React.createElement(InstantDisplay, { value: status.latestFailure.at, label: "Latest quota failure" }),
                  status.latestFailure.model ? ` (${status.latestFailure.model})` : null
              )
            : null
    );
}

/**
Credential presence on its own.

This is a detail-page fact, not a Providers column: the four-column table
folds credential into the Status verdict, but a provider's detail page lists
what is configured as separate labelled facts, where naming the exact
environment variable is the point. Values never reach the Console.
*/
export function CredentialBadge({ credential }: { readonly credential: ControlApiProviderRecord["credential"] }): React.JSX.Element {
    if (credential.envKey === null) {
        return React.createElement(StatusBadge, {
            status: "valid",
            label: "Not required"
        });
    }
    const missingLabel = `Missing ${credential.envKey}`;
    return React.createElement(StatusBadge, {
        status: credential.configured ? "valid" : "invalid",
        label: credential.configured ? "Configured" : missingLabel,
        // An environment key is longer than most columns are wide, so the badge
        // ellipsizes. The full key stays reachable on hover instead of being
        // silently shortened to an identifier that no longer exists.
        title: credential.configured ? undefined : missingLabel
    });
}
