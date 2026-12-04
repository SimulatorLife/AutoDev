/**
The trusted operator actions over the external-workspace admission state.

Authorization is not selection: only an authenticated operator (the Control
API or the local operator CLI) may bind an external conversation to a
workspace or revoke that binding, and never from untrusted model arguments.
Both actions run under the store's writer lock, so a concurrent pending
request cannot resurrect a revoked grant.

The state they act on -- the bindings, the pending requests and the
transitions the gateway performs over them -- lives in
`external-workspace-state.ts`.
*/
import {
    admitExternalWorkspaceLocked,
    type AdmitExternalWorkspaceOptions,
    type ExternalWorkspaceAdmission,
    type ExternalWorkspaceRevocation,
    revokeExternalWorkspaceLocked,
    withStoreWriteLock
} from "./external-workspace-state.ts";

/**
Authorize an external conversation to execute in one resolved workspace under
one canonical role, issuing a fresh signed canonical session grant.

Must be called only from trusted Runtime/operator surfaces (authenticated
Control API or local operator CLI), never from untrusted model arguments.
*/
export function admitExternalWorkspace(options: AdmitExternalWorkspaceOptions): ExternalWorkspaceAdmission {
    return withStoreWriteLock(options.codexHome, () => admitExternalWorkspaceLocked(options));
}

/**
Revoke an external conversation's workspace binding (and clear any pending
request for that conversation/role). Takes effect immediately on the next
gateway tool or task invocation.
*/
export function revokeExternalWorkspace(options: {
    readonly codexHome: string;
    readonly conversationKey: string;
    readonly role: string;
    readonly expectedRevision?: string;
    readonly now?: number;
}): ExternalWorkspaceRevocation {
    return withStoreWriteLock(options.codexHome, () => revokeExternalWorkspaceLocked(options));
}
