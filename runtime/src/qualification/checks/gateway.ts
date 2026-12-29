/**
The gateway area: the managed MCP gateway service and the role surfaces it
publishes.

The service is a macOS LaunchAgent, so a host without one has no supported
native mechanism for it. The role surfaces are qualified through the
gateway's own checks, which already probe the live inventory rather than the
catalogue, so this area does not repeat them.
*/
import {
    checkGatewayTaskListing,
    checkGatewayTools,
    type GatewayTaskListingReport,
    type GatewayToolListingReport,
    isMcpGatewayReady,
    readMcpGatewayState,
    summarizeGatewayTaskListing
} from "@simulatorlife/autodev-runtime/platform";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";

import { blocked, failed, passed, type QualificationCheck, unsupported, untested } from "../types.ts";

export const gatewayChecks: readonly QualificationCheck[] = [
    {
        id: "gateway.service",
        area: "gateway",
        title: "The MCP gateway service is installed and ready",
        run: async (context) => {
            if (context.platform !== "darwin") {
                return unsupported("The AutoDev MCP gateway service is a macOS LaunchAgent; this host has no supported equivalent.");
            }
            if (!readMcpGatewayState(context.codexHome)) {
                return blocked("The MCP gateway is not installed on this host.", "Install the MCP gateway, then qualify again.");
            }
            const ready = await isMcpGatewayReady({
                repositoryRoot: context.repositoryRoot,
                home: context.home,
                codexHome: context.codexHome
            });
            if (!ready) {
                return failed("The MCP gateway is installed but does not match its published state and serve its role surfaces.");
            }
            return passed("The MCP gateway is installed and ready.");
        }
    },
    {
        id: "gateway.task-listing",
        area: "gateway",
        title: "Admitted task listings and unbound hosted refusals are observed separately",
        run: async (context) => {
            let reports: readonly GatewayTaskListingReport[];
            try {
                reports = await checkGatewayTaskListing(context.codexHome, context.home);
            } catch (error) {
                return blocked(errorMessage(error));
            }
            if (reports.length === 0) {
                return blocked("The gateway published no role surface to qualify.");
            }
            const summary = summarizeGatewayTaskListing(reports);
            if (summary.failures.length > 0) {
                return failed(
                    `The gateway's task listing check failed for ${summary.failures.map((report) => `${report.role} (${report.status})`).join(", ")}.`,
                    "Inspect the gateway's published role surfaces, then qualify again."
                );
            }
            if (summary.notAdvertised === reports.length) {
                return unsupported("No published gateway surface advertises task listing on this host.");
            }
            const detail = `Admitted empty task listings: ${String(summary.observedBound)}; exact unbound refusals: ${String(summary.observedUnbound)}; not advertised: ${String(summary.notAdvertised)}. Hosted bound task listing remains untested.`;
            return summary.observedBound > 0 ? passed(detail) : untested(detail);
        }
    },
    {
        id: "gateway.tool-listing",
        area: "gateway",
        title: "The gateway publishes the tool inventory it declares",
        run: async (context) => {
            let reports: readonly GatewayToolListingReport[];
            try {
                reports = await checkGatewayTools(context.codexHome);
            } catch (error) {
                return blocked(errorMessage(error));
            }
            if (reports.length === 0) {
                return blocked("The gateway published no role surface to qualify.");
            }
            const broken = reports.filter((report) => !["ok", "delegation-unavailable", "contract-incomplete"].includes(report.status));
            if (broken.length > 0) {
                return failed(
                    `The gateway's tool listing failed for ${broken.map((report) => `${report.role} (${report.status})`).join(", ")}.`,
                    "Inspect the gateway's published role surfaces, then qualify again."
                );
            }
            const incomplete = reports.filter((report) => report.status !== "ok");
            if (incomplete.length === reports.length) {
                return unsupported("No published gateway surface offers the full tool inventory on this host.");
            }
            return passed(
                `The gateway's tool listing matches its declaration for ${String(reports.length - incomplete.length)} of ${String(reports.length)} surfaces.`
            );
        }
    }
];
