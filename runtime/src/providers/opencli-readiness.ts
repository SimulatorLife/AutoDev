/**
What refused a browser-backed turn.

A turn that runs in the operator's own browser can fail for different
reasons, and every one of them has its own remedy: the bridge is not
connected, the browser page is hidden, the site is not signed in, the site's composer or model is not
usable, the MCP app is not offered, or the role's tool surface is missing.
One generic failure message is what made the first failure unreadable, so
each refusal is named here and carries the action that resolves it.
*/
import { SIGN_IN_REQUIRED_FAILURE_CLASS } from "@simulatorlife/autodev-core";

import { isOpencliNativeInputHidden, OPENCLI_MODEL_UNAVAILABLE, OPENCLI_NATIVE_INPUT_HIDDEN, OpencliCommandError } from "./opencli-turn.ts";

type OpencliReadinessDimension = "bridge" | "browser_visibility" | "site_auth" | "composer_model" | "mcp_integration" | "role_capability";

type OpencliReadinessCode =
    | "BRIDGE_UNAVAILABLE"
    | typeof OPENCLI_NATIVE_INPUT_HIDDEN
    | "SITE_AUTH_REQUIRED"
    | "COMPOSER_UNAVAILABLE"
    | "MODEL_UNAVAILABLE"
    | "MCP_APP_UNAVAILABLE"
    | "ROLE_CAPABILITY_UNAVAILABLE";

export interface OpencliReadiness {
    readonly dimension: OpencliReadinessDimension;
    readonly code: OpencliReadinessCode;
    readonly detail: string;
    readonly remedy: string;
}

const REMEDIES: Readonly<Record<OpencliReadinessDimension, string>> = {
    bridge: "Open Chrome with the OpenCLI Browser Bridge extension enabled, and keep it enabled in exactly one profile.",
    browser_visibility: "Select the intended provider tab and restore or uncover its browser window before retrying.",
    site_auth: "Sign in to the site in the operator's browser and complete any human verification, then retry.",
    composer_model: "Open the operator's tab for the site and confirm its composer is visible and its model is selectable, then retry.",
    mcp_integration: "Confirm the AutoDev MCP app is connected to the site's surface (the tunnel and the connector registration), then retry.",
    role_capability: "Check the role's tool contract for this provider: the role's surface does not offer the capability the turn needs."
};

const SITE_AUTH_REQUIRED =
    /\b(?:not signed in|sign in to chatgpt|logged[- ]out|human verification required|verify that you are human|complete (?:the )?(?:human verification|security challenge|captcha))\b/iu;
const MCP_APP_UNAVAILABLE =
    /does not offer the .*app|composer menu did not open|tools menu button was not found|app (?:was )?not (?:found|attached)|app did not switch|APP_NOT_FOUND/iu;
const MODEL_UNAVAILABLE =
    /model selection|model selector|model picker|reasoning (?:slider|control|effort)|model did not switch|model option|requested model/iu;
const COMPOSER_UNAVAILABLE = /visible(?:, unique)? composer|composer is (?:not|un)available|composer unavailable|no composer/iu;
const ROLE_CAPABILITY_UNAVAILABLE = /is not available to the [a-z0-9-]+ role/iu;

function readiness(dimension: OpencliReadinessDimension, code: OpencliReadinessCode, detail: string): OpencliReadiness {
    return { dimension, code, detail, remedy: REMEDIES[dimension] };
}

/**
The readiness a failed turn ran into, or null when the failure is not a
readiness refusal: a limit, a transport error or a malformed answer is not
something the operator can fix by changing the browser's state.
*/
export function classifyOpencliFailure(error: unknown): OpencliReadiness | null {
    if (!(error instanceof OpencliCommandError)) return null;
    const detail = error.message;
    if (error.code === "BROWSER_UNAVAILABLE") return readiness("bridge", "BRIDGE_UNAVAILABLE", detail);
    if (isOpencliNativeInputHidden(error)) return readiness("browser_visibility", OPENCLI_NATIVE_INPUT_HIDDEN, detail);
    if (error.code === "AUTH_REQUIRED" || SITE_AUTH_REQUIRED.test(detail)) {
        return readiness("site_auth", "SITE_AUTH_REQUIRED", detail);
    }
    if (error.code === "APP_NOT_FOUND" || MCP_APP_UNAVAILABLE.test(detail)) {
        return readiness("mcp_integration", "MCP_APP_UNAVAILABLE", detail);
    }
    if (error.code === OPENCLI_MODEL_UNAVAILABLE || MODEL_UNAVAILABLE.test(detail)) return readiness("composer_model", "MODEL_UNAVAILABLE", detail);
    if (COMPOSER_UNAVAILABLE.test(detail)) return readiness("composer_model", "COMPOSER_UNAVAILABLE", detail);
    if (ROLE_CAPABILITY_UNAVAILABLE.test(detail)) {
        return readiness("role_capability", "ROLE_CAPABILITY_UNAVAILABLE", detail);
    }
    return null;
}

/**
The failure class of a turn the site's adapter proved it refused before
submitting, or null when the refusal says nothing narrower than a failure.

A model or effort the browser could not select says nothing about the site's
other models, so only that model is held. A signed-out site serves none until
the operator signs in, which is not an outage. A failure without that proof is
never narrowed: the site may have done the work.
*/
export function opencliRefusalFailureClass(error: unknown): string | null {
    if (!(error instanceof OpencliCommandError) || error.settled !== true || error.settlementReason !== "rejected_before_start") return null;
    // A locally hidden target is a request-specific readiness refusal, not a
    // provider outage. A generic message alone cannot authorize that verdict.
    if (error.code === OPENCLI_NATIVE_INPUT_HIDDEN) return "request_error";
    const code = classifyOpencliFailure(error)?.code;
    if (code === "MODEL_UNAVAILABLE") return "model_unavailable";
    return code === "SITE_AUTH_REQUIRED" ? SIGN_IN_REQUIRED_FAILURE_CLASS : null;
}
