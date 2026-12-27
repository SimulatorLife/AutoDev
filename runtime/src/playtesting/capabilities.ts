/**
What a Playtesting session may launch now, and why anything it may not launch
is refused. The run owner publishes this projection and checks a launch
against the same one, so a launch is never admitted on facts the caller was
not shown.
*/
import { createHash } from "node:crypto";

import {
    canonicalPlaytestJson,
    CONTROL_API_PLAYTESTING_CAPABILITIES_SCHEMA_ID,
    type ControlApiPlaytestingCapabilitiesResponse,
    controlApiPlaytestingCapabilitiesResponseSchema,
    type ControlApiPlaytestingCapabilityReason,
    type ControlApiPlaytestingLaunchReadiness,
    type WorkspacePlaytestingGrant
} from "@simulatorlife/autodev-core";
import type { WorkspaceCatalogRead } from "@simulatorlife/autodev-data";

import type { GameSandboxAvailability } from "./game-session/availability.ts";

const CHECK_REQUIRED = "check-required" as const;
const UNAVAILABLE = "unavailable" as const;

/**
Why a source Runtime has to build and start is refused on this host.
*/
function sandboxUnavailableReason(reason: string): ControlApiPlaytestingCapabilityReason {
    return {
        code: "launch-sandbox-unavailable",
        label: "Sandbox unavailable",
        message: reason + " Only a game already served at a URL can be played here.",
        severity: UNAVAILABLE
    };
}

const REASONS = {
    driver: {
        code: "visual-driver-unavailable",
        label: "Visual browser driver unavailable",
        message: "Runtime could not resolve a Playwright Chromium executable for the visual browser driver.",
        severity: UNAVAILABLE
    },
    player: {
        code: "player-unavailable",
        label: "Player unavailable",
        message: "This Runtime cannot dispatch the playtester agent, so no episode can be played.",
        severity: UNAVAILABLE
    },
    checkout: {
        code: "workspace-checkout-unavailable",
        label: "No local checkout",
        message: "This workspace has no local checkout in the workspace catalog, so Runtime has no source to build the game from.",
        severity: UNAVAILABLE
    },
    workspace: {
        code: "workspace-disabled",
        label: "Workspace disabled",
        message: "Enable this workspace before starting a playtest.",
        severity: UNAVAILABLE
    },
    runner: {
        code: "operator-required",
        label: "Operator required",
        message: "An authorized operator can start or cancel playtest runs.",
        severity: CHECK_REQUIRED
    },
    grantStore: {
        code: "playtesting-grant-store-unavailable",
        label: "Playtesting grant unavailable",
        message: "Runtime could not read this workspace's Playtesting grant.",
        severity: UNAVAILABLE
    },
    grant: {
        code: "playtesting-grant-required",
        label: "No Playtesting grant",
        message: "An operator must approve a Playtesting grant for this workspace in Workspaces.",
        severity: CHECK_REQUIRED
    },
    urlOperator: {
        code: "url-operator-required",
        label: "Operator required",
        message: "Only an operator signed in to the Console can play a game that is already served at a URL.",
        severity: UNAVAILABLE
    },
    urlNotGranted: {
        code: "url-not-granted",
        label: "Not permitted by the grant",
        message: "This workspace's Playtesting grant does not permit playing a game that is already served at a URL.",
        severity: UNAVAILABLE
    }
} as const satisfies Record<string, ControlApiPlaytestingCapabilityReason>;

function readinessFromReasons(reasons: readonly ControlApiPlaytestingCapabilityReason[]): ControlApiPlaytestingLaunchReadiness {
    const status = reasons.some((reason) => reason.severity === UNAVAILABLE) ? UNAVAILABLE : reasons.length > 0 ? CHECK_REQUIRED : "ready";
    return { status, reasons };
}

export interface PlaytestingCapabilityFacts {
    readonly workspaceId: string;
    readonly session: {
        readonly actor: string;
        readonly role: string;
        /**
    The caller is a Console operator proven by the Control API itself.
    */
        readonly isOperatorAuthenticated: boolean;
        readonly canStartRuns: boolean;
    };
    readonly workspaceCatalog: WorkspaceCatalogRead["status"];
    readonly isWorkspaceEnabled: boolean;
    /**
  The stored grant, null when there is none, or undefined when it could not
  be read.
  */
    readonly grant: WorkspacePlaytestingGrant | null | undefined;
    readonly isDriverAvailable: boolean;
    readonly isPlayerAvailable: boolean;
    /**
  Whether this host can confine a game Runtime builds and starts.
  */
    readonly sandbox: GameSandboxAvailability;
    /**
  Whether the workspace catalog names a local checkout for the workspace.
  */
    readonly hasCheckout: boolean;
}

export function projectPlaytestingCapabilities(facts: PlaytestingCapabilityFacts): ControlApiPlaytestingCapabilitiesResponse {
    const { session } = facts;
    const grant = facts.grant?.revokedAt === null ? facts.grant : null;
    const grantStore = facts.grant === undefined ? "unavailable" : "available";
    const reasons: ControlApiPlaytestingCapabilityReason[] = [];
    if (!facts.isDriverAvailable) reasons.push(REASONS.driver);
    if (!facts.isPlayerAvailable) reasons.push(REASONS.player);
    if (!facts.isWorkspaceEnabled) reasons.push(REASONS.workspace);
    if (!session.canStartRuns) reasons.push(REASONS.runner);
    if (grantStore === "unavailable") reasons.push(REASONS.grantStore);
    else if (grant === null) reasons.push(REASONS.grant);

    const sourceReasons: ControlApiPlaytestingCapabilityReason[] = [];
    if (facts.sandbox.status === "unavailable") sourceReasons.push(sandboxUnavailableReason(facts.sandbox.reason));
    if (!facts.hasCheckout) sourceReasons.push(REASONS.checkout);

    const urlReasons: ControlApiPlaytestingCapabilityReason[] = [];
    if (!session.isOperatorAuthenticated) urlReasons.push(REASONS.urlOperator);
    if (grant?.allowRunningUrl === false) urlReasons.push(REASONS.urlNotGranted);

    const capabilities: Omit<ControlApiPlaytestingCapabilitiesResponse, "capabilityRevision"> = {
        schema: CONTROL_API_PLAYTESTING_CAPABILITIES_SCHEMA_ID,
        workspaceId: facts.workspaceId,
        workspaceCatalog: facts.workspaceCatalog,
        workspaceEnabled: facts.isWorkspaceEnabled,
        operatorActionsAvailable: session.canStartRuns,
        grantStore,
        grant,
        readiness: readinessFromReasons(reasons),
        launchSources: {
            commit: readinessFromReasons(sourceReasons),
            "working-tree": readinessFromReasons(sourceReasons),
            url: readinessFromReasons(urlReasons)
        },
        runPreflight: "required-at-start"
    };
    const capabilityRevision = createHash("sha256")
        .update(canonicalPlaytestJson({ actor: session.actor, role: session.role, capabilities }))
        .digest("hex");
    return controlApiPlaytestingCapabilitiesResponseSchema.parse({ ...capabilities, capabilityRevision });
}
