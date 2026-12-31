import { chatgptGoalBrowserTabViewSchema, QUALIFICATION_AREAS, qualificationRunSchema } from "@simulatorlife/autodev-core";
import {
    gatewayTaskListingReportSchema,
    gatewayToolListingReportSchema,
    gatewayXacpxReportSchema,
    summarizeGatewayTaskListing
} from "@simulatorlife/autodev-runtime/platform";
import { Cli, z } from "incur";

import { defaultGatewayBackend, type GatewayCommandBackend } from "../../cli/gateway.ts";
import { defaultQualifyBackend, type QualifyCommandBackend, type QualifyCommandOptions } from "../../cli/qualify.ts";
import { formatQualificationRun } from "../../qualification/format.ts";
import { MOUNTED_GET_GOAL_TOOL } from "../../shared/tool-names.ts";

/**
Build the gateway's local diagnostics commands. The backend is injectable so
tests exercise the same Incur schemas and handlers without starting installed
services or contacting browser tabs.
*/
export function createGatewayCli(backend: GatewayCommandBackend = defaultGatewayBackend, isMcpVisible = false) {
    const goalTabs = Cli.create("goal-tabs", {
        description: "Inspect and manage local ChatGPT browser enrollments.",
        ...(!isMcpVisible && { mcp: false }),
        outputPolicy: "agent-only"
    })
        .command("list", {
            description: "List local browser tab enrollments without exposing challenge secrets.",
            options: z.object({}).strict(),
            output: z
                .object({
                    ok: z.literal(true),
                    tabs: z.array(chatgptGoalBrowserTabViewSchema).readonly()
                })
                .strict(),
            format: "json",
            ...(!isMcpVisible && { mcp: false }),
            run: () => ({
                ok: true as const,
                tabs: (backend.goalTabsList ?? defaultGatewayBackend.goalTabsList!)()
            })
        })
        .command("enroll", {
            description: "Explicitly select a browser conversation and submit its one-time enrollment challenge.",
            options: z
                .object({
                    conversation: z.string().min(1).describe("Conversation UUID or URL to enroll.")
                })
                .strict(),
            output: z
                .object({
                    ok: z.boolean(),
                    enrollment: chatgptGoalBrowserTabViewSchema,
                    submitted: z.boolean(),
                    next: z.string()
                })
                .strict(),
            format: "json",
            ...(!isMcpVisible && { mcp: false }),
            run: async ({ options }) => {
                const result = await (backend.goalTabsEnroll ?? defaultGatewayBackend.goalTabsEnroll!)(options.conversation);
                if (!result.submitted) process.exitCode = 1;
                return {
                    ok: result.submitted,
                    ...result,
                    next: result.submitted
                        ? `The challenge was submitted in the explicitly selected conversation; enrollment is verified when it calls ${MOUNTED_GET_GOAL_TOOL} (see goal-tabs list).`
                        : "Submission was not confirmed. Inspect goal-tabs list before attempting any recovery; an uncertain challenge is never replayed."
                };
            }
        })
        .command("revoke", {
            description: "Revoke a pending or verified local browser enrollment.",
            options: z
                .object({
                    enrollment: z.string().min(1).describe("Enrollment UUID to revoke."),
                    reason: z.string().default("Revoked by operator.").describe("Reason recorded with the revocation.")
                })
                .strict(),
            output: z
                .object({
                    ok: z.boolean(),
                    tab: chatgptGoalBrowserTabViewSchema.nullable()
                })
                .strict(),
            format: "json",
            ...(!isMcpVisible && { mcp: false }),
            run: ({ options }) => {
                const revoked = (backend.goalTabsRevoke ?? defaultGatewayBackend.goalTabsRevoke!)(options.enrollment, options.reason);
                if (!revoked) process.exitCode = 1;
                return { ok: revoked !== null, tab: revoked };
            }
        });

    return Cli.create("gateway", {
        description: "Run read-only local MCP gateway checks and manage browser enrollments.",
        ...(!isMcpVisible && { mcp: false })
    })
        .command("check-tasks", {
            description: "Verify admitted empty task listings and exact unbound hosted refusals without exposing task records.",
            options: z.object({}).strict(),
            output: z
                .object({
                    ok: z.boolean(),
                    roles: z.array(gatewayTaskListingReportSchema).readonly()
                })
                .strict(),
            format: "json",
            ...(!isMcpVisible && { mcp: false }),
            run: async () => {
                const roles = await backend.checkTasks();
                const summary = summarizeGatewayTaskListing(roles);
                const isOk = roles.length > 0 && summary.failures.length === 0 && summary.notAdvertised === 0;
                if (!isOk) process.exitCode = 1;
                return { ok: isOk, roles };
            }
        })
        .command("check-tools", {
            description: "Compare installed gateway tools with each role's reviewed grants.",
            options: z.object({}).strict(),
            output: z
                .object({
                    ok: z.boolean(),
                    roles: z.array(gatewayToolListingReportSchema).readonly()
                })
                .strict(),
            format: "json",
            ...(!isMcpVisible && { mcp: false }),
            run: async () => {
                const roles = await backend.checkTools();
                const ok = roles.length > 0 && roles.every((role) => role.status === "ok");
                if (!ok) process.exitCode = 1;
                return { ok, roles };
            }
        })
        .command("check-xacpx", {
            description: "Verify the live XACPX coordinator, task listing, and peer listing.",
            options: z.object({}).strict(),
            output: z
                .object({
                    ok: z.boolean(),
                    roles: z.array(gatewayXacpxReportSchema).readonly()
                })
                .strict(),
            format: "json",
            ...(!isMcpVisible && { mcp: false }),
            run: async () => {
                const roles = await backend.checkXacpx();
                const ok = roles.length > 0 && roles.every((role) => role.status === "ok");
                if (!ok) process.exitCode = 1;
                return { ok, roles };
            }
        })
        .command(goalTabs);
}

const qualificationAreaSchema = z.enum(QUALIFICATION_AREAS);
const toolScopeNamesSchema = z.array(z.string()).optional();
const EVERY_SCOPE_HELP = "Also call each local code tool as every role that has it, in every enabled workspace. Starts many server processes.";

export function createQualifyCli(backend: QualifyCommandBackend = defaultQualifyBackend, isMcpVisible = false) {
    return Cli.create("qualify", {
        description: "Run and record the installed system's qualification checks.",
        options: z
            .object({
                area: z.array(qualificationAreaSchema).optional().describe("Limit the run to one area; repeat to cover several."),
                resume: z.boolean().default(true).describe("Resume an interrupted run; use --no-resume to re-run every check."),
                everyScope: z.boolean().default(false).describe(EVERY_SCOPE_HELP),
                workspace: toolScopeNamesSchema.describe("Call each local code tool in this workspace; repeat for several."),
                role: toolScopeNamesSchema.describe("Call each local code tool as this role; repeat for several.")
            })
            .strict()
            .refine(
                ({ area, everyScope, workspace, role }) => (!everyScope && !workspace && !role) || !area || area.includes("gateway"),
                "Tool scopes belong to the gateway area; add --area gateway."
            ),
        output: qualificationRunSchema,
        ...(!isMcpVisible && { mcp: false }),
        render: (run) => formatQualificationRun(run).join("\n"),
        run: async ({ options }) => {
            const qualifyOptions: QualifyCommandOptions = {
                ...(options.area && { areas: options.area }),
                resume: options.resume,
                ...((options.everyScope || options.workspace || options.role) && {
                    toolScopes: { workspaces: options.workspace, roles: options.role }
                })
            };
            const run = await backend.qualify(qualifyOptions);
            if (run.status !== "passed" && run.status !== "unsupported") process.exitCode = 1;
            return run;
        }
    });
}
