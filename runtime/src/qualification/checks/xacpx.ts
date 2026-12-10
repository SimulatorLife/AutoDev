/**
The XACPX area: the delegation backend the gateway admits, and the
coordinator journals that record delegated work.

The admission check qualifies the real backend through a normally admitted
local session rather than the discovery catalogue, so it observes the
delegation path rather than its advertisement.
*/
import { checkGatewayXacpx } from "../../platform/mcp-gateway-task-listing.ts";
import { collectRecoveryDiagnostics } from "../../router/recovery-diagnostics.ts";

import { blocked, failed, passed, unsupported, type QualificationCheck } from "../types.ts";

export const xacpxChecks: readonly QualificationCheck[] = [
    {
        id: "xacpx.admission",
        area: "xacpx",
        title: "The gateway admits a delegated XACPX session",
        run: async (context) => {
            let reports: Awaited<ReturnType<typeof checkGatewayXacpx>>;
            try {
                reports = await checkGatewayXacpx(context.codexHome, context.home);
            } catch (error) {
                return blocked(error instanceof Error ? error.message : String(error));
            }
            if (reports.length === 0) {
                return blocked("No published gateway surface could be qualified for XACPX delegation.");
            }
            const broken = reports.filter(
                (report) =>
                    report.status !== "ok" &&
                    report.status !== "peer-capability-unavailable" &&
                    report.status !== "unexpected-peer-list"
            );
            if (broken.length > 0) {
                return failed(
                    `XACPX admission failed for ${broken.map((report) => `${report.role} (${report.status})`).join(", ")}.`,
                    "Inspect the gateway's XACPX route and the Router's shared state, then qualify again."
                );
            }
            const degraded = reports.filter((report) => report.status !== "ok");
            if (degraded.length === reports.length) {
                return unsupported("No published gateway surface offers XACPX delegation on this host.");
            }
            return passed(`XACPX admission works for ${String(reports.length - degraded.length)} of ${String(reports.length)} surfaces.`);
        }
    },
    {
        id: "xacpx.coordinators",
        area: "xacpx",
        title: "The delegated coordinator journals are settled",
        run: async (context) => {
            const report = collectRecoveryDiagnostics(context.codexHome);
            if (report.summary.blockedCoordinators > 0) {
                const blockedCoordinators = report.xacpxCoordinators.filter((coordinator) => coordinator.recoveryState !== "none");
                return failed(
                    `${String(report.summary.blockedCoordinators)} delegated coordinator(s) are blocked: ${blockedCoordinators
                        .map((coordinator) => coordinator.coordinatorSession)
                        .join(", ")}.`,
                    "Reconcile the blocked coordinators with `pnpm autodev -- xacpx inspect`."
                );
            }
            if (report.summary.totalCoordinators === 0) {
                return blocked("No delegated coordinator has run on this host, so none could be qualified.");
            }
            return passed(`All ${String(report.summary.totalCoordinators)} delegated coordinators are settled.`);
        }
    }
];
