/**
The installer's first look at the running Router. A release that changes the
ingress itself can only go live by replacing it, and the ingress allows that
only when nothing it owns would be lost. Asking before anything is built or
published keeps a refused installation from leaving new launchers and a new
gateway in front of the old Router.
*/
import { ConfigError } from "@simulatorlife/autodev-runtime/config";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";

import {
    ingressControlSocketPath,
    type IngressMaintenanceStatus,
    type IngressStatusResponse,
    queryIngressMaintenance,
    queryIngressStatus,
    readIngressControlSecret
} from "../shared/router-ingress-client.ts";
import { runtimeSourceTree } from "./install-materializer.ts";
import { RUNNING_WORK_WAIT_MS, runningWork, unsettlingRefusal } from "./router-maintenance.ts";
import { doesServingIngressDiffer } from "./service-restart.ts";

export interface RouterHandoverEvidence {
    /**
    The serving ingress, or null when none can be asked. Starting or repairing
    that Router is the service restart's decision, not this check's.
    */
    readonly query: () => Promise<{ readonly status: IngressStatusResponse; readonly maintenance: IngressMaintenanceStatus } | null>;
    /**
    Whether this checkout would give the Router a different ingress.
    */
    readonly doesIngressChange: (status: IngressStatusResponse) => Promise<boolean>;
}

function installedRouterEvidence(repositoryRoot: string, codexHome: string): RouterHandoverEvidence {
    return {
        query: async () => {
            const token = readIngressControlSecret(codexHome);
            if (!token) return null;
            const socket = ingressControlSocketPath(codexHome);
            const [status, maintenance] = await Promise.all([queryIngressStatus(socket, token), queryIngressMaintenance(socket, token)]);
            return status && maintenance ? { status, maintenance } : null;
        },
        doesIngressChange: async (status) => {
            const tree = runtimeSourceTree(repositoryRoot, codexHome);
            try {
                return await doesServingIngressDiffer(status, codexHome, tree);
            } catch {
                // An unverifiable serving release is replaced, not compared.
                return true;
            }
        }
    };
}

/**
Refuse an installation whose Router hand-over is already known to be
impossible, and announce one that will have to wait.
*/
export async function assertRouterCanBeHandedOver(
    repositoryRoot: string,
    codexHome: string,
    evidence: RouterHandoverEvidence = installedRouterEvidence(repositoryRoot, codexHome)
): Promise<void> {
    const observed = await evidence.query();
    if (!observed) return;
    const refusal = unsettlingRefusal(observed.maintenance);
    const running = runningWork(observed.maintenance);
    if ((!refusal && !running) || !(await evidence.doesIngressChange(observed.status))) return;
    if (refusal) {
        throw new ConfigError(
            `This release replaces the running Router, which cannot be handed over: ${refusal}. Nothing was installed or changed. Resolve that, then run the installation again.`
        );
    }
    writeErrorLine(
        `This release replaces the running Router, which is busy: ${running}. Installation continues; the hand-over at its end waits up to ${RUNNING_WORK_WAIT_MS / 60_000} minutes for that work to finish.`
    );
}
