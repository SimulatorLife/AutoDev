/**
Canonical capability projection used by the Playtesting Incur operation.
*/
import { createHash } from "node:crypto";

import {
    canonicalPlaytestJson,
    CONTROL_API_PLAYTESTING_CAPABILITIES_SCHEMA_ID,
    type ControlApiPlaytestingCapabilitiesResponse,
    controlApiPlaytestingCapabilitiesResponseSchema,
    type ControlApiPlaytestingCapabilityReason,
    type ControlApiPlaytestingModeReadiness,
    type ControlApiPlaytestingPolicyReadiness,
    type ControlApiPlaytestingVisualTargetReadiness,
    type PlaytestVisualPolicyId
} from "@simulatorlife/autodev-core";
import { WorkspaceVisualPlaytestTargetRepository } from "@simulatorlife/autodev-data/workspaces";

import { type PlaytestMcpSession, PlaytestMcpUnavailableError, type PlaytestRunControl } from "./run-control.ts";
import { isSmartDirectVisualPolicyAvailable } from "./smart-direct-policy.ts";
import { isPlaytestVisualBrowserDriverAvailable } from "./visual-browser-driver.ts";

export interface PlaytestingCapabilitiesActor {
    readonly actor: string;
    readonly role: "viewer" | "operator";
}

export interface PlaytestingCapabilitiesOptions {
    readonly visualTargetRepository?: Pick<WorkspaceVisualPlaytestTargetRepository, "list">;
    readonly visualReadinessProbes?: {
        readonly visualDriverAvailable?: () => boolean;
        readonly smartDirectPolicyAvailable?: () => Promise<boolean>;
    };
}

type CapabilityReasonSeverity = "check-required" | "unavailable";
const CHECK_REQUIRED_STATUS = "check-required" as const;
const UNAVAILABLE_STATUS = "unavailable" as const;
const READY_STATUS = "ready" as const;
const OPERATOR_REQUIRED_REASON: ControlApiPlaytestingCapabilityReason = {
    code: "operator-required",
    label: "Operator required",
    message: "An authorized operator can start or cancel playtest runs.",
    severity: CHECK_REQUIRED_STATUS
};
type VisualTargetApproval = ReturnType<WorkspaceVisualPlaytestTargetRepository["list"]>[number];

function readinessFromReasons(reasons: readonly ControlApiPlaytestingCapabilityReason[]): ControlApiPlaytestingModeReadiness {
    const status = reasons.some((reason) => reason.severity === UNAVAILABLE_STATUS)
        ? UNAVAILABLE_STATUS
        : reasons.length > 0
          ? CHECK_REQUIRED_STATUS
          : READY_STATUS;
    return { status, reasons };
}

function addCapabilityReason(
    reasons: ControlApiPlaytestingCapabilityReason[],
    input: {
        readonly code: string;
        readonly label: string;
        readonly message: string;
        readonly severity: CapabilityReasonSeverity;
    }
): void {
    if (reasons.every((reason) => reason.code !== input.code)) {
        reasons.push(input);
    }
}

function visualModeReadiness(input: {
    readonly workspaceEnabled: boolean;
    readonly operatorActionsAvailable: boolean;
    readonly targetStore: "available" | "unavailable";
    readonly targets: readonly VisualTargetApproval[];
    readonly visualDriverAvailable: boolean;
    readonly policies: readonly ControlApiPlaytestingPolicyReadiness[];
}): ControlApiPlaytestingCapabilitiesResponse["modeReadiness"]["autonomous-visual"] {
    const reasons: ControlApiPlaytestingCapabilityReason[] = [];
    if (!input.visualDriverAvailable) {
        addCapabilityReason(reasons, {
            code: "visual-driver-unavailable",
            label: "Visual browser driver unavailable",
            message: "Runtime could not resolve a Playwright Chromium executable for the visual browser driver.",
            severity: UNAVAILABLE_STATUS
        });
    }
    if (!input.workspaceEnabled) {
        addCapabilityReason(reasons, {
            code: "workspace-disabled",
            label: "Workspace disabled",
            message: "Enable this workspace before starting a visual playtest.",
            severity: UNAVAILABLE_STATUS
        });
    }
    if (!input.operatorActionsAvailable) {
        addCapabilityReason(reasons, OPERATOR_REQUIRED_REASON);
    }
    if (input.targetStore === "unavailable") {
        addCapabilityReason(reasons, {
            code: "visual-target-store-unavailable",
            label: "Visual target approvals unavailable",
            message: "Runtime could not read the approved visual targets for this workspace.",
            severity: UNAVAILABLE_STATUS
        });
    } else if (input.targets.length === 0) {
        addCapabilityReason(reasons, {
            code: "visual-target-required",
            label: "No visual target approved",
            message: "Approve an already-running browser game URL in Workspaces before visual play can be considered.",
            severity: CHECK_REQUIRED_STATUS
        });
    }
    const targets: ControlApiPlaytestingVisualTargetReadiness[] = input.targets.map((target) => {
        const targetReasons: ControlApiPlaytestingCapabilityReason[] = [];
        if (target.entryRequirements !== "none") {
            addCapabilityReason(targetReasons, {
                code: "visual-target-setup-required",
                label: "Operator-assisted setup unsupported",
                message: `Target ${target.name} requires ${target.entryRequirements}; this runtime only supports ungated entry.`,
                severity: UNAVAILABLE_STATUS
            });
        }
        if (target.controlTimingClass === "continuous") {
            addCapabilityReason(targetReasons, {
                code: "visual-control-timing-unsupported",
                label: "Continuous control unsupported",
                message: `Target ${target.name} requires continuous control, which is not supported by the visual turn-based driver.`,
                severity: UNAVAILABLE_STATUS
            });
        }
        return {
            target,
            eligibility: targetReasons.length === 0 ? "supported" : "unsupported",
            reasons: targetReasons
        };
    });
    if (input.targetStore === "available" && targets.length > 0 && targets.every((target) => target.eligibility !== "supported")) {
        addCapabilityReason(reasons, {
            code: "visual-targets-unsupported",
            label: "No supported visual target",
            message: "Every approved visual target requires unsupported setup or continuous control.",
            severity: UNAVAILABLE_STATUS
        });
    }
    // The mode can run when at least one decision backend can be reached.
    // A backend that is down is a fact about that backend, and it is reported
    // on the backend's own readiness rather than as a reason against the mode.
    const availablePolicies = input.policies.filter((policy) => policy.status === "ready");
    if (input.policies.length > 0 && availablePolicies.length === 0) {
        addCapabilityReason(reasons, {
            code: "visual-policy-unavailable",
            label: "No decision backend available",
            message: "The Smart-direct decision backend cannot be reached.",
            severity: UNAVAILABLE_STATUS
        });
    }
    return {
        ...readinessFromReasons(reasons),
        targetStore: input.targetStore,
        targets,
        policies: input.policies
    };
}

/**
One decision backend's readiness: the Smart-directed route needs an
eligible Codex Smart allocation through the authenticated local router.
*/
function visualPolicyReadiness(input: {
    readonly policyId: PlaytestVisualPolicyId;
    readonly available: boolean;
    readonly unavailableReason: ControlApiPlaytestingCapabilityReason;
}): ControlApiPlaytestingPolicyReadiness {
    if (input.available) {
        return { policyId: input.policyId, status: "ready", reasons: [] };
    }
    return {
        policyId: input.policyId,
        status: "unavailable",
        reasons: [input.unavailableReason]
    };
}

function visualTargetsForWorkspace(
    workspaceId: string,
    options: PlaytestingCapabilitiesOptions
): {
    readonly targetStore: "available" | "unavailable";
    readonly targets: readonly VisualTargetApproval[];
} {
    try {
        const repository = options.visualTargetRepository ?? new WorkspaceVisualPlaytestTargetRepository();
        return {
            targetStore: "available",
            targets: repository.list(workspaceId).filter((target) => target.revokedAt === null)
        };
    } catch {
        return { targetStore: "unavailable", targets: [] };
    }
}

export async function projectPlaytestingCapabilities(input: {
    readonly session: PlaytestMcpSession;
    readonly actor: PlaytestingCapabilitiesActor;
    readonly workspaceId: string;
    readonly options: PlaytestingCapabilitiesOptions;
    readonly runControl: PlaytestRunControl;
}): Promise<ControlApiPlaytestingCapabilitiesResponse> {
    const [runCapabilities, visualTargets] = await Promise.all([
        input.runControl.getCapabilities(input.session, input.workspaceId),
        visualTargetsForWorkspace(input.workspaceId, input.options)
    ]);
    const { capabilityRevision: providedCapabilityRevision, ...baseCapabilities } = runCapabilities;
    if (providedCapabilityRevision !== undefined) {
        const existingProjection = controlApiPlaytestingCapabilitiesResponseSchema.safeParse(runCapabilities);
        if (!existingProjection.success) {
            throw new PlaytestMcpUnavailableError("The Runtime returned an invalid playtesting capability projection.");
        }
        return existingProjection.data;
    }
    const isOperatorActionsAvailable = input.actor.role === "operator";
    const probes = input.options.visualReadinessProbes;
    const capabilities: Omit<ControlApiPlaytestingCapabilitiesResponse, "capabilityRevision"> = {
        schema: CONTROL_API_PLAYTESTING_CAPABILITIES_SCHEMA_ID,
        ...baseCapabilities,
        operatorActionsAvailable: isOperatorActionsAvailable,
        modeReadiness: {
            "autonomous-visual": visualModeReadiness({
                workspaceEnabled: runCapabilities.workspaceEnabled,
                operatorActionsAvailable: isOperatorActionsAvailable,
                visualDriverAvailable: probes?.visualDriverAvailable?.() ?? isPlaytestVisualBrowserDriverAvailable(),
                policies: [
                    visualPolicyReadiness({
                        policyId: "smart-direct",
                        available: (await (probes?.smartDirectPolicyAvailable?.() ?? isSmartDirectVisualPolicyAvailable())) === true,
                        unavailableReason: {
                            code: "smart-direct-policy-unavailable",
                            label: "Smart-direct unavailable",
                            message:
                                "Smart-direct requires an eligible Codex Smart allocation: install and sign in to Codex, enable the role and model on Providers, and check quota and cooldown availability.",
                            severity: UNAVAILABLE_STATUS
                        }
                    })
                ],
                ...visualTargets
            })
        }
    };
    const capabilityRevision = createHash("sha256")
        .update(
            canonicalPlaytestJson({
                actor: input.actor.actor,
                role: input.actor.role,
                capabilities
            })
        )
        .digest("hex");
    return controlApiPlaytestingCapabilitiesResponseSchema.parse({ ...capabilities, capabilityRevision });
}
