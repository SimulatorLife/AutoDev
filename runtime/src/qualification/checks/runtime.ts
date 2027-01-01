/**
The runtime area: the installed Runtime source tree and the Router ingress
that serves it.

These are the two facts every other area depends on. The source generation
says which Runtime is installed; the ingress says which of them is serving.
*/
import { currentRuntimeSourceGeneration } from "@simulatorlife/autodev-runtime/platform";
import {
    ingressControlSocketPath,
    queryIngressStatus,
    readIngressControlSecret,
    ROUTER_INGRESS_CONTRACT_VERSION,
    SHARED_ROUTER_STATE_CONTRACT_VERSION
} from "@simulatorlife/autodev-runtime/shared/router-ingress-client";

import { blocked, failed, passed, type QualificationCheck } from "../types.ts";

/**
Whether the release the installer published is the one that serves. They differ
after an installation whose Router hand-over was refused or is still waiting.
*/
export function servingReleaseResult(installed: string | null, serving: string | null) {
    if (installed === null || serving === null) {
        return blocked(
            `The ${installed === null ? "installed" : "serving"} Runtime release cannot be read.`,
            "Resolve the other runtime checks, then qualify again."
        );
    }
    if (installed !== serving) {
        return failed(
            `The Router still serves ${serving}, not the installed ${installed}: the last installation is not in service.`,
            "Wait for the Router's running work to finish, then run the installation again."
        );
    }
    return passed(`The Router serves the installed release ${installed}.`);
}

export const runtimeChecks: readonly QualificationCheck[] = [
    {
        id: "runtime.source-generation",
        area: "runtime",
        title: "The installed Runtime source generation is published",
        run: (context) => {
            const generation = currentRuntimeSourceGeneration(context.codexHome);
            if (!generation) {
                return failed(
                    "The installed Runtime source generation is not published.",
                    "Install the Runtime so it publishes a source generation."
                );
            }
            return passed(`The installed Runtime source generation is ${generation}.`);
        }
    },
    {
        id: "runtime.serving-release",
        area: "runtime",
        title: "The Router serves the installed release",
        run: async (context) => {
            const token = readIngressControlSecret(context.codexHome);
            const status = token ? await queryIngressStatus(ingressControlSocketPath(context.codexHome), token) : null;
            return servingReleaseResult(currentRuntimeSourceGeneration(context.codexHome), status?.activeReleaseName ?? null);
        }
    },
    {
        id: "runtime.ingress",
        area: "runtime",
        title: "The Router ingress answers on its control socket",
        run: async (context) => {
            const controlSocket = ingressControlSocketPath(context.codexHome);
            const token = readIngressControlSecret(context.codexHome);
            if (!token) {
                return blocked(
                    "The Router ingress control secret is not installed, so the ingress cannot be asked whether it is serving.",
                    "Install the Router ingress so its control secret is published."
                );
            }
            const status = await queryIngressStatus(controlSocket, token);
            if (!status) {
                return blocked(`The Router ingress is not answering on ${controlSocket}.`, "Start the Router, then qualify again.");
            }
            if (status.ingressContractVersion !== ROUTER_INGRESS_CONTRACT_VERSION) {
                return failed(
                    `The Router ingress speaks contract ${String(status.ingressContractVersion)}; this Runtime requires ${String(ROUTER_INGRESS_CONTRACT_VERSION)}.`,
                    "Install the current Runtime release so the ingress is replaced."
                );
            }
            if (status.sharedStateContractVersion !== SHARED_ROUTER_STATE_CONTRACT_VERSION) {
                return failed(
                    `The Router shared-state contract is ${String(status.sharedStateContractVersion)}; this Runtime requires ${String(SHARED_ROUTER_STATE_CONTRACT_VERSION)}.`,
                    "Install the current Runtime release so the ingress is replaced."
                );
            }
            if (!status.ready) {
                return failed("The Router ingress answered but reports that it is not ready.");
            }
            return passed(
                `The Router ingress is ready on generation ${status.activeGenerationId ?? "an unnamed generation"} (contract ${String(status.ingressContractVersion)}).`
            );
        }
    }
];
