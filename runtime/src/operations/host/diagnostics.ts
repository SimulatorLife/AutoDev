import { chatgptGoalBrowserTabViewSchema, QUALIFICATION_AREAS, qualificationRunSchema } from "@simulatorlife/autodev-core";
import { Cli, z } from "incur";

import { defaultGatewayBackend, type GatewayCommandBackend } from "../../cli/gateway.ts";
import {
    initPlaytestIntegration,
    type PlaytestCheckCommandResult,
    playtestCheckCommandResultSchema,
    type PlaytestCommandResult,
    playtestCommandResultSchema,
    runPlaytestCheck,
    runPlaytestConformanceCommand,
    scaffoldPlaytestIntegration
} from "../../cli/playtest.ts";
import { defaultQualifyBackend, type QualifyCommandBackend, type QualifyCommandOptions } from "../../cli/qualify.ts";
import { gatewayTaskListingReportSchema, gatewayToolListingReportSchema, gatewayXacpxReportSchema } from "../../platform/mcp-gateway-task-listing.ts";
import { formatQualificationRun } from "../../qualification/index.ts";

function renderPlaytestMessages(result: PlaytestCommandResult): string {
    return result.messages.map((message) => message.text).join("\n");
}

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
                        ? "The challenge was submitted in the explicitly selected conversation; enrollment is verified when it calls workspace__get_goal (see goal-tabs list)."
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
            description: "Verify the installed gateway lists no native tasks on its exposed role surfaces.",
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
                const ok = roles.length > 0 && roles.every((role) => role.status === "ok");
                if (!ok) process.exitCode = 1;
                return { ok, roles };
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

export interface PlaytestCommandBackend {
    init(
        checkoutRoot: string,
        options: { readonly scaffold?: string; readonly factory: string }
    ): PlaytestCommandResult | Promise<PlaytestCommandResult>;
    check(checkoutRoot: string, shouldWriteHashes: boolean): PlaytestCheckCommandResult | Promise<PlaytestCheckCommandResult>;
    conformance(checkoutRoot: string): PlaytestCommandResult | Promise<PlaytestCommandResult>;
}

export const defaultPlaytestBackend: PlaytestCommandBackend = {
    init: (checkoutRoot, options) =>
        options.scaffold ? scaffoldPlaytestIntegration(checkoutRoot, options.scaffold, options.factory) : initPlaytestIntegration(checkoutRoot),
    check: runPlaytestCheck,
    conformance: runPlaytestConformanceCommand
};

/**
Build the Playtest onboarding commands. The backend seam keeps filesystem and
adapter execution deterministic in tests; the CLI schemas own every argument.
*/
export function createPlaytestCli(backend: PlaytestCommandBackend = defaultPlaytestBackend, isMcpVisible = false) {
    const checkoutRootSchema = z.string().default(".").describe("Workspace checkout to inspect; defaults to the current working directory.");

    return Cli.create("playtest", {
        description: "Initialize, validate, and run conformance checks for a workspace Playtest adapter.",
        ...(!isMcpVisible && { mcp: false })
    })
        .command("init", {
            description: "Add the declarative Playtest section or generate an adapter scaffold.",
            options: z
                .object({
                    checkoutRoot: checkoutRootSchema,
                    scaffold: z.string().min(1).optional().describe("Adapter module path to generate inside the checkout."),
                    factory: z.string().default("createGame").describe("Export name used by a generated adapter scaffold.")
                })
                .strict(),
            output: playtestCommandResultSchema,
            ...(!isMcpVisible && { mcp: false }),
            render: renderPlaytestMessages,
            run: async ({ options }) => {
                const result = await backend.init(options.checkoutRoot, {
                    ...(options.scaffold !== undefined && { scaffold: options.scaffold }),
                    factory: options.factory
                });
                if (result.exitCode !== 0) process.exitCode = result.exitCode;
                return result;
            }
        })
        .command("check", {
            description: "Validate the workspace Playtest integration and optionally regenerate its digests.",
            options: z
                .object({
                    checkoutRoot: checkoutRootSchema,
                    writeHashes: z.boolean().default(false).describe("Regenerate the digests AutoDev owns.")
                })
                .strict(),
            output: playtestCheckCommandResultSchema,
            ...(!isMcpVisible && { mcp: false }),
            render: renderPlaytestMessages,
            run: async ({ options }) => {
                const result = await backend.check(options.checkoutRoot, options.writeHashes);
                if (result.exitCode !== 0) process.exitCode = result.exitCode;
                return result;
            }
        })
        .command("conformance", {
            description: "Run one real adapter episode against the workspace's declared integration.",
            options: z.object({ checkoutRoot: checkoutRootSchema }).strict(),
            output: playtestCommandResultSchema,
            ...(!isMcpVisible && { mcp: false }),
            render: renderPlaytestMessages,
            run: async ({ options }) => {
                const result = await backend.conformance(options.checkoutRoot);
                if (result.exitCode !== 0) process.exitCode = result.exitCode;
                return result;
            }
        });
}

const qualificationAreaSchema = z.enum(QUALIFICATION_AREAS);

export function createQualifyCli(backend: QualifyCommandBackend = defaultQualifyBackend, isMcpVisible = false) {
    return Cli.create("qualify", {
        description: "Run and record the installed system's qualification checks.",
        options: z
            .object({
                area: z.array(qualificationAreaSchema).optional().describe("Limit the run to one area; repeat to cover several."),
                resume: z.boolean().default(true).describe("Resume an interrupted run; use --no-resume to re-run every check.")
            })
            .strict(),
        output: qualificationRunSchema,
        ...(!isMcpVisible && { mcp: false }),
        render: (run) => formatQualificationRun(run).join("\n"),
        run: async ({ options }) => {
            const qualifyOptions: QualifyCommandOptions = {
                ...(options.area && { areas: options.area }),
                resume: options.resume
            };
            const run = await backend.qualify(qualifyOptions);
            if (run.status !== "passed" && run.status !== "unsupported") process.exitCode = 1;
            return run;
        }
    });
}
