/**
The browser area: the OpenCLI Browser Bridge that drives the operator's
browser.

The bridge's own readiness model distinguishes the states that mean
something different to the operator: a bridge that is ready, one that starts
on demand, one that is not connected, and one that is incompatible with what
AutoDev needs. Qualification keeps that distinction instead of collapsing it
into a single boolean.
*/
import path from "node:path";

import { loadRoutingConfig } from "@simulatorlife/autodev-runtime/router/routing";
import { providerContract } from "@simulatorlife/autodev-runtime/shared/execution-contract";
import { resolveChatgptMcpApp } from "@simulatorlife/autodev-runtime/shared/opencli-mcp-app";

import { checkChatgptBrowserBridgeReadiness } from "../../mcp/chatgpt-browser-turns.ts";
import { OPENCLI_ROUTER_AUTH_VARIABLE, resolveOpencliServiceEndpoint } from "../../providers/opencli-role.ts";
import { type OpencliRuntimeIdentity, queryOpencliRuntimeIdentity, readOpencliRuntimeIdentity } from "../../shared/opencli-runtime-identity.ts";
import { readEnvironmentFileValue } from "../../shared/runtime-secrets.ts";
import { blocked, failed, passed, type QualificationCheck, unsupported, untested } from "../types.ts";

/**
The provider that runs AutoDev's delegated work in the operator's own ChatGPT
session.
*/
const CHATGPT_WEB_PROVIDER = "opencli-chatgpt";

/** A matching version without matching adapter bytes is not release evidence. */
export function opencliServingIdentityResult(expected: OpencliRuntimeIdentity, serving: OpencliRuntimeIdentity | null) {
    const remediation = "Reconcile the installed OpenCLI service after its active work settles, then qualify again.";
    if (!expected.release || !serving?.release) return blocked("The installed or serving OpenCLI Runtime release is unobserved.", remediation);
    if (expected.release !== serving.release) {
        return failed(`OpenCLI serves ${serving.release}, not the installed ${expected.release}.`, remediation);
    }
    if (expected.adapter.kind !== "managed" || serving.adapter.kind !== "managed") {
        return blocked("The managed ChatGPT adapter identity is unavailable or an explicit binary override is active.", remediation);
    }
    if (expected.adapter.version !== serving.adapter.version || expected.adapter.digest !== serving.adapter.digest) {
        return failed("The serving ChatGPT adapter version or content digest does not match the installed Runtime dependency.", remediation);
    }
    return passed(`OpenCLI serves ${serving.release} with ChatGPT adapter ${serving.adapter.version} (SHA256 ${serving.adapter.digest}).`);
}

export const browserChecks: readonly QualificationCheck[] = [
    {
        id: "browser.opencli_serving_release",
        area: "browser",
        title: "The OpenCLI service resolves the installed ChatGPT adapter",
        run: async (context) => {
            const expected = readOpencliRuntimeIdentity(path.join(context.codexHome, "src", "shared"), {});
            const token = readEnvironmentFileValue(path.join(context.codexHome, ".env"), OPENCLI_ROUTER_AUTH_VARIABLE);
            if (!token) return blocked("The OpenCLI service credential is unavailable.", "Reconcile the installation, then qualify again.");
            try {
                const endpoint = resolveOpencliServiceEndpoint({ ...context.environment, [OPENCLI_ROUTER_AUTH_VARIABLE]: token });
                return opencliServingIdentityResult(expected, await queryOpencliRuntimeIdentity(endpoint.baseUrl, endpoint.token));
            } catch {
                return blocked("The authenticated OpenCLI service could not be observed.", "Reconcile the installation, then qualify again.");
            }
        }
    },
    {
        id: "browser.bridge",
        area: "browser",
        title: "The browser bridge can serve AutoDev's browser work",
        run: async () => {
            const readiness = await checkChatgptBrowserBridgeReadiness();
            if (readiness.state === "incompatible") {
                if (readiness.cause === "bridge_module") {
                    return unsupported(readiness.detail);
                }
                return failed(readiness.detail, "Install the qualified browser bridge extension, then qualify again.");
            }
            if (readiness.state === "ready") {
                return passed(readiness.detail);
            }
            if (readiness.state === "on_demand") {
                return untested(readiness.detail);
            }
            return blocked(readiness.detail, "Open Chrome with the OpenCLI Browser Bridge extension enabled.");
        }
    },
    {
        id: "browser.chatgpt_web_provider",
        area: "browser",
        title: "The ChatGPT web provider reaches AutoDev's MCP surface",
        run: (context) => {
            // The provider has to be registered and has to reach AutoDev's
            // tools through the gateway ingress: a ChatGPT conversation that
            // cannot reach the gateway can bind a role but can do no work.
            const loaded = loadRoutingConfig(context.environment);
            const provider = loaded.config.providers[CHATGPT_WEB_PROVIDER];
            if (!provider) {
                return failed(`The provider registry does not register ${CHATGPT_WEB_PROVIDER}.`, "Register the provider, then qualify again.");
            }
            const contract = providerContract(CHATGPT_WEB_PROVIDER);
            if (contract.mcpIngress !== "gateway") {
                return failed(
                    `The ${CHATGPT_WEB_PROVIDER} contract declares MCP ingress '${contract.mcpIngress ?? "none"}'; the ChatGPT web path needs the gateway ingress.`,
                    "Restore the provider's gateway MCP ingress, then qualify again."
                );
            }
            const app = resolveChatgptMcpApp(context.environment);
            // Registration and connector naming describe intended routing. Neither
            // authorizes an actual browser invocation; retained widget/enrollment
            // evidence does not by itself attest delivery in this generation.
            return untested(
                `The ${CHATGPT_WEB_PROVIDER} provider is registered with gateway ingress and configured app "${app}". Live MCP reachability, host acknowledgment and ordinary browser continuation are not observed by this check.`
            );
        }
    }
];
