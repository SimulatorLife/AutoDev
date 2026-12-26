import type { AcpPinRecord } from "@simulatorlife/autodev-core";

import { linkedAcpPinsForSession } from "./acp-pins.ts";
import {
    chatgptDigestFromNativeSessionId,
    type ChatgptWorkspaceBindingEvidence,
    coordinatorSessionsForNativeChatgpt,
    nativeChatgptSessionForCoordinator
} from "./chatgpt-bindings.ts";
import type { CoordinatorEvidenceReader, SessionXacpxEvidence } from "./xacpx-evidence.ts";

/**
Authoritative session/child ownership from pin, workspace binding and coordinator provenance.
Used by both full session and bounded fleet diagnostics.
*/
export interface ResolvedLineageSeeds {
    readonly initialSeeds: Set<string>;
    readonly initialPins: readonly AcpPinRecord[];
    readonly resolvedNativeParentId: string | null;
    readonly xacpxEvidence: SessionXacpxEvidence;
}

export function resolveLineageSeeds(
    coordinatorEvidence: CoordinatorEvidenceReader,
    requestedId: string,
    ledgerPins: readonly AcpPinRecord[],
    chatgptBindings: readonly ChatgptWorkspaceBindingEvidence[],
    observedIds: ReadonlySet<string>
): ResolvedLineageSeeds {
    const initialSeeds = new Set<string>([requestedId, ...coordinatorSessionsForNativeChatgpt(requestedId, chatgptBindings)]);
    let initialPins = linkedAcpPinsForSession(initialSeeds, ledgerPins);
    let resolvedNativeParentId: string | null = chatgptDigestFromNativeSessionId(requestedId) === null ? null : requestedId;
    for (const pin of initialPins) {
        const nativeParent = nativeChatgptSessionForCoordinator(pin.parentSessionId, chatgptBindings);
        if (nativeParent === null) continue;
        resolvedNativeParentId ??= nativeParent;
        initialSeeds.add(nativeParent);
        for (const handle of coordinatorSessionsForNativeChatgpt(nativeParent, chatgptBindings)) {
            initialSeeds.add(handle);
        }
    }
    if (initialSeeds.size > 1) initialPins = linkedAcpPinsForSession(initialSeeds, ledgerPins);
    const xacpxSeedIds = new Set<string>(initialSeeds);
    for (const pin of initialPins) {
        xacpxSeedIds.add(pin.sessionId);
        if (pin.acpSessionId) xacpxSeedIds.add(pin.acpSessionId);
        if (pin.parentSessionId) xacpxSeedIds.add(pin.parentSessionId);
    }
    const xacpxEvidence = coordinatorEvidence.forSession(xacpxSeedIds, resolvedNativeParentId, observedIds);
    for (const coordinator of xacpxEvidence.matchedCoordinatorSessions) {
        initialSeeds.add(coordinator);
        const nativeParent = nativeChatgptSessionForCoordinator(coordinator, chatgptBindings);
        if (nativeParent === null) continue;
        resolvedNativeParentId ??= nativeParent;
        initialSeeds.add(nativeParent);
    }
    for (const childId of xacpxEvidence.discoveredChildSessionIds) {
        initialSeeds.add(childId);
    }
    if (initialSeeds.size > 1) initialPins = linkedAcpPinsForSession(initialSeeds, ledgerPins);
    return { initialSeeds, initialPins, resolvedNativeParentId, xacpxEvidence };
}

