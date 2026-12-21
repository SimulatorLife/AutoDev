import type { StatusBadgeVariant } from "../../components/status/StatusBadge.ts";

/**
Whether a workspace has an approved visual playtest target, read from its
target approvals: one active target approves it, and a workspace whose every
target was revoked is `revoked`.

`unavailable` is kept distinct from `none` on purpose. The Control API
failing to answer is not the same claim as it answering "there is no
approval" -- the first is missing evidence, the second is observed absence,
and collapsing them would let a store outage render as a quiet, confident
"Not approved".
*/
export type WorkspaceApprovalStatus = "unavailable" | "none" | "active" | "revoked";

export function workspaceApprovalStatus(targets: readonly { readonly revokedAt: string | null }[]): WorkspaceApprovalStatus {
    if (targets.length === 0) return "none";
    return targets.some((target) => target.revokedAt === null) ? "active" : "revoked";
}

const STATUS_BADGE_VARIANT: Readonly<Record<WorkspaceApprovalStatus, StatusBadgeVariant>> = {
    unavailable: "unavailable",
    none: "not-observed",
    active: "valid",
    revoked: "invalid"
};

const STATUS_LABEL: Readonly<Record<WorkspaceApprovalStatus, string>> = {
    unavailable: "Unavailable",
    none: "Not approved",
    active: "Active",
    revoked: "Revoked"
};

export function workspaceApprovalBadgeVariant(status: WorkspaceApprovalStatus): StatusBadgeVariant {
    return STATUS_BADGE_VARIANT[status];
}

export function workspaceApprovalBadgeLabel(status: WorkspaceApprovalStatus): string {
    return STATUS_LABEL[status];
}
