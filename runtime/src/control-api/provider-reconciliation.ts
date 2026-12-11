import { buildReconciliationView } from "@simulatorlife/autodev-core";

import { historyForResource } from "./operation-audit.ts";

export function providerMutationReconciliation(
    resource: string,
    desiredGeneration: string,
    isObserved: boolean
): {
    audit: {
        readonly desiredGeneration: string;
        readonly observedGeneration: string | null;
        readonly restartRequired: false;
    };
    view: ReturnType<typeof buildReconciliationView>;
} {
    const evidence = {
        desiredGeneration,
        observedGeneration: isObserved ? desiredGeneration : null,
        lastApplyAt: new Date().toISOString(),
        lastObservationAt: isObserved ? new Date().toISOString() : null,
        lastError: null
    };
    return {
        audit: {
            desiredGeneration,
            observedGeneration: evidence.observedGeneration,
            restartRequired: false
        },
        view: buildReconciliationView({
            evidence,
            history: historyForResource(resource),
            hasObservation: isObserved
        })
    };
}
