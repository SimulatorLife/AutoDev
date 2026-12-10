/**
The browser area: the OpenCLI Browser Bridge that drives the operator's
browser.

The bridge's own readiness model distinguishes the states that mean
something different to the operator: a bridge that is ready, one that starts
on demand, one that is not connected, and one that is incompatible with what
AutoDev needs. Qualification keeps that distinction instead of collapsing it
into a single boolean.
*/
import { checkChatgptBrowserBridgeReadiness } from "../../mcp/chatgpt-browser-turns.ts";

import { blocked, failed, passed, untested, unsupported, type QualificationCheck } from "../types.ts";

export const browserChecks: readonly QualificationCheck[] = [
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
    }
];
