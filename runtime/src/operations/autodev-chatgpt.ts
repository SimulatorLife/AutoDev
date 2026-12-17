/**
ChatGPT conversation verification, goal operator, external workspace admission,
and investigation comparison operations for the canonical AutoDev CLI.
*/

import {
    CHATGPT_GOALS_CONTROL_PATH,
    type ChatgptConversationLookup,
    chatgptGoalOperatorMutationSchema,
    chatgptGoalProbeEvidenceListSchema,
    chatgptGoalsStatusSchema,
    EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID,
    externalWorkspaceAdmissionInputSchema,
    externalWorkspaceAdmissionsStatusSchema,
    externalWorkspaceRevocationInputSchema,
    parseChatgptConversationReference,
    type SessionDiagnosticsReport,
    sessionDiagnosticsReportSchema
} from "@simulatorlife/autodev-core";
import { type Cli, z } from "incur";

import { compareSessionInvestigations } from "../mcp/autodev-investigation-compare.ts";
import { type ChatgptBrowserTabDriver, createOpenCliChatgptTabDriver } from "../mcp/chatgpt-browser-turns.ts";
import {
    createChatgptConversationAliasStore,
    diagnosticsVerificationPrompt,
    resolveChatgptConversationAlias,
    verifiedAliasSchema,
    verifyChatgptConversation
} from "../mcp/chatgpt-conversation-aliases.ts";
import {
    applyGatewayOperatorGoalAction,
    getGatewayOperatorGoalLastClear,
    GoalWorkSettlementError,
    readGatewayOperatorGoalStatus
} from "../mcp/chatgpt-goal-operator.ts";
import { type ChatgptGoalOperatorAction, chatgptGoalOperatorClearReceiptSchema } from "../mcp/chatgpt-goals.ts";
import { admitExternalWorkspace, revokeExternalWorkspace } from "../mcp/external-workspace-admission.ts";
import { ExternalWorkspaceAdmissionError, readExternalWorkspaceState, toBindingView } from "../mcp/external-workspace-state.ts";
import { errorMessage } from "../shared/error-message.ts";
import { mcpGatewayDirectory } from "../shared/local-admission.ts";
import { nativeSessionIdentity } from "../shared/native-session-observation.ts";
import { AutoDevelopmentDiagnosticsError, resolveAutoDevelopmentCodexHome } from "./autodev-diagnostics.ts";
import {
    execute,
    OPERATOR_MUTATION_MCP_ANNOTATIONS,
    READ_ONLY_MCP_ANNOTATIONS,
    requireOperatorActor,
    resolveAutoDevelopmentMcpScope
} from "./autodev-helpers.ts";
import { registerAutoDevelopmentOperationPolicy } from "./policy-metadata.ts";

const CHATGPT_GOAL_RECORD_KEY_PATTERN = /^[0-9a-f]{64}$/u;

const CHATGPT_GOAL_OPERATOR_OPERATION_NAMES = {
    status: "get-chatgpt-goal-status",
    probes: "list-chatgpt-goal-probes",
    lastClear: "get-chatgpt-goal-receipt",
    pause: "pause-chatgpt-goal",
    resume: "resume-chatgpt-goal",
    cancel: "cancel-chatgpt-goal",
    clear: "archive-chatgpt-goal",
    reconcile: "reconcile-chatgpt-goal"
} as const;

const CHATGPT_CONVERSATION_VERIFICATION_ERROR_STATUSES = {
    autodev_chatgpt_verification_unavailable: 503,
    autodev_chatgpt_verification_failed: 409
} as const;

const EXTERNAL_WORKSPACE_ERROR_STATUSES = {
    autodev_external_workspace_invalid_input: 400,
    autodev_external_workspace_workspace_refused: 400,
    autodev_external_workspace_already_bound: 409,
    autodev_external_workspace_revision_mismatch: 409,
    autodev_external_workspace_capacity_exceeded: 409,
    autodev_external_workspace_gateway_uninstalled: 503,
    autodev_external_workspace_store_unreadable: 503,
    autodev_external_workspace_admissions_unavailable: 503
} as const;

const operationBooleanOptionSchema = z
    .union([z.boolean(), z.stringbool({ truthy: ["true"], falsy: ["false"] })])
    .describe("A boolean option; HTTP query values use true or false.");

const chatgptConversationIdOptionSchema = z
    .string()
    .trim()
    .min(1)
    .refine(
        (value) => parseChatgptConversationReference(value)?.kind === "conversation",
        "Enter a ChatGPT conversation UUID or a supported chatgpt.com conversation URL."
    )
    .transform((value) => {
        const reference = parseChatgptConversationReference(value);
        return reference?.kind === "conversation" ? reference.uuid : value;
    });

const chatgptConversationLookupOptionsSchema = z.object({ conversationId: chatgptConversationIdOptionSchema }).strict();
const nativeChatgptSessionIdSchema = z.string().regex(/^native:chatgpt:[0-9a-f]{24}$/u);
const conversationSessionIdSchema = z.union([z.string().uuid(), nativeChatgptSessionIdSchema]);
const chatgptConversationAliasesOutputSchema = z.array(verifiedAliasSchema.extend({ sessionId: conversationSessionIdSchema.nullable() }).strict());

const beginChatgptConversationVerificationOptionsSchema = registerAutoDevelopmentOperationPolicy(
    z
        .object({
            conversationId: chatgptConversationIdOptionSchema,
            submit: operationBooleanOptionSchema.default(false)
        })
        .strict(),
    {
        requiredRole: "operator",
        maxRequestBodyBytes: 8192,
        audit: {
            action: "begin_chatgpt_conversation_verification",
            resource: () => "/control/operations/begin-chatgpt-conversation-verification",
            changes: null,
            failureReason: (_status, errorCode) =>
                errorCode === "autodev_control_api_forbidden" ? "operator_required" : "verification_apply_failed",
            transportFailureReason: "verification_apply_failed"
        },
        httpErrorStatuses: CHATGPT_CONVERSATION_VERIFICATION_ERROR_STATUSES
    }
);

const manualChatgptConversationVerificationSchema = z
    .object({
        mode: z.literal("manual"),
        verificationId: z.string().uuid(),
        browserConversationId: z.string().uuid(),
        challenge: z.string().min(16).max(128),
        expiresAt: z.iso.datetime(),
        prompt: z.string().min(1).max(1000)
    })
    .strict();

const explicitTabChatgptConversationVerificationSchema = z
    .object({
        mode: z.literal("explicit_tab"),
        verificationId: z.string().uuid(),
        browserConversationId: z.string().uuid(),
        expiresAt: z.iso.datetime(),
        submitted: z.boolean()
    })
    .strict();

const chatgptConversationVerificationOutputSchema = z.discriminatedUnion("mode", [
    manualChatgptConversationVerificationSchema,
    explicitTabChatgptConversationVerificationSchema
]);

const resolvedConversationLookupSchema = z
    .object({
        status: z.literal("resolved"),
        sessionId: conversationSessionIdSchema
    })
    .strict();
const unresolvedConversationLookupSchema = z.object({ status: z.literal("unresolved") }).strict();
const conflictingConversationLookupSchema = z.object({ status: z.literal("conflict") }).strict();
const chatgptConversationLookupOutputSchema = z.union([
    resolvedConversationLookupSchema,
    unresolvedConversationLookupSchema,
    conflictingConversationLookupSchema
]);

const metricNames = ["toolCalls", "tokens", "filesRead", "repeatedReads", "searches", "repeatedSearches", "ccc", "graph", "lsp"] as const;
const metricNameSchema = z.enum(metricNames);
const metricSummarySchema = z
    .object({
        observed: z.number().int().nonnegative(),
        missing: z.number().int().nonnegative(),
        unavailableThreads: z.number().int().nonnegative(),
        total: z.number().nullable(),
        mean: z.number().nullable()
    })
    .strict();
const investigationSummarySchema = z
    .object({
        threads: z.number().int().nonnegative(),
        observedThreads: z.number().int().nonnegative(),
        unavailableThreads: z.number().int().nonnegative(),
        metrics: z.record(metricNameSchema, metricSummarySchema)
    })
    .strict();
const investigationMetricDeltaSchema = z.object({ total: z.number().nullable(), mean: z.number().nullable() }).strict();
const investigationComparisonSchema = z
    .object({
        note: z.string(),
        before: investigationSummarySchema,
        after: investigationSummarySchema,
        deltas: z.record(metricNameSchema, investigationMetricDeltaSchema)
    })
    .strict();

const chatgptGoalProbeListOutputSchema = z.strictObject({
    probes: chatgptGoalProbeEvidenceListSchema
});
const chatgptGoalLastClearOutputSchema = z.strictObject({
    receipt: chatgptGoalOperatorClearReceiptSchema.nullable()
});
const chatgptGoalRecordMutationOptionsSchema = registerAutoDevelopmentOperationPolicy(
    chatgptGoalOperatorMutationSchema.options[0].omit({ action: true }),
    {
        requiredRole: "operator",
        maxRequestBodyBytes: 32_768,
        audit: {
            action: "update_chatgpt_goals",
            resource: () => CHATGPT_GOALS_CONTROL_PATH,
            changes: null
        }
    }
);
const chatgptGoalReconcileOptionsSchema = registerAutoDevelopmentOperationPolicy(
    chatgptGoalOperatorMutationSchema.options[1].omit({ action: true }),
    {
        requiredRole: "operator",
        maxRequestBodyBytes: 32_768,
        audit: {
            action: "update_chatgpt_goals",
            resource: () => CHATGPT_GOALS_CONTROL_PATH,
            changes: null
        }
    }
);

function readChatgptGoalStatus(environment: NodeJS.ProcessEnv): z.output<typeof chatgptGoalsStatusSchema> {
    try {
        return readGatewayOperatorGoalStatus(resolveAutoDevelopmentCodexHome(environment));
    } catch {
        throw new AutoDevelopmentDiagnosticsError("autodev_chatgpt_goals_unavailable", "ChatGPT goal state is unavailable or invalid.");
    }
}

function requireChatgptGoalOperator(operatorActor: string | null | undefined): void {
    if (!operatorActor?.trim()) {
        throw new AutoDevelopmentDiagnosticsError("autodev_control_api_forbidden", "ChatGPT goal controls require an operator.");
    }
}

function chatgptGoalOperatorTarget(options: z.output<typeof chatgptGoalRecordMutationOptionsSchema>): {
    readonly recordKey: string;
    readonly expectedRevision: number;
    readonly reason?: string;
} {
    return {
        recordKey: options.recordKey,
        expectedRevision: options.expectedRevision,
        ...(options.reason !== undefined && { reason: options.reason })
    };
}

function applyChatgptGoalOperatorAction(
    environment: NodeJS.ProcessEnv,
    operatorActor: string | null | undefined,
    action: ChatgptGoalOperatorAction
): z.output<typeof chatgptGoalsStatusSchema> {
    requireChatgptGoalOperator(operatorActor);
    const codexHome = resolveAutoDevelopmentCodexHome(environment);
    try {
        applyGatewayOperatorGoalAction(codexHome, action);
    } catch (error) {
        const message = errorMessage(error);
        const conflict = error instanceof GoalWorkSettlementError || message.includes("revision changed") || message.includes("busy");
        const code = conflict
            ? "autodev_chatgpt_goal_conflict"
            : message.includes("not found")
              ? "autodev_chatgpt_goal_not_found"
              : "autodev_chatgpt_goal_action_invalid";
        throw new AutoDevelopmentDiagnosticsError(code, message);
    }
    return readChatgptGoalStatus(environment);
}

function externalWorkspaceAdmissionsView(environment: NodeJS.ProcessEnv): z.output<typeof externalWorkspaceAdmissionsStatusSchema> {
    const codexHome = resolveAutoDevelopmentCodexHome(environment);
    try {
        const state = readExternalWorkspaceState(codexHome);
        return externalWorkspaceAdmissionsStatusSchema.parse({
            schema: EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID,
            revision: state.revision,
            bindings: state.bindings.map(toBindingView),
            pending: state.pending
        });
    } catch (error) {
        if (error instanceof ExternalWorkspaceAdmissionError) throw error;
        throw new AutoDevelopmentDiagnosticsError(
            "autodev_external_workspace_admissions_unavailable",
            "External workspace admission state is unavailable or invalid."
        );
    }
}

function requireExternalWorkspaceOperator(operatorActor: string | null | undefined): string {
    return requireOperatorActor(operatorActor, "External workspace admission controls require an operator.");
}

function requireChatgptConversationOperator(operatorActor: string | null | undefined): void {
    if (!operatorActor?.trim()) {
        throw new AutoDevelopmentDiagnosticsError("autodev_control_api_forbidden", "ChatGPT conversation identity operations require an operator.");
    }
}

function registerExternalWorkspacePolicy<Schema extends z.ZodType>(schema: Schema): Schema {
    return registerAutoDevelopmentOperationPolicy(schema, {
        requiredRole: "operator",
        maxRequestBodyBytes: 32_768,
        audit: {
            action: "update_external_workspace_admissions",
            resource: () => "/control/mcp-gateway/external-workspaces",
            changes: null,
            failureReason: (status, errorCode) => {
                if (errorCode === "autodev_control_api_forbidden") return "operator_required";
                if (errorCode?.startsWith("autodev_external_workspace_")) {
                    return errorCode.slice("autodev_external_workspace_".length);
                }
                return status === 400 ? "invalid_body" : "admission_apply_failed";
            },
            transportFailureReason: "admission_apply_failed"
        },
        httpErrorStatuses: EXTERNAL_WORKSPACE_ERROR_STATUSES
    });
}

export interface ChatgptAndAdmissionOperationsContext {
    readonly environment: NodeJS.ProcessEnv;
    readonly operatorActor: string | null;
    readonly chatgptBrowserTabDriver?: () => ChatgptBrowserTabDriver;
    readonly readSessionDiagnostics: (sessionId: string) => Promise<unknown>;
}

export function registerChatgptAndAdmissionOperations(operations: Cli.Cli, context: ChatgptAndAdmissionOperationsContext): void {
    const { environment, operatorActor, chatgptBrowserTabDriver, readSessionDiagnostics } = context;

    operations
        .command("list-chatgpt-conversation-aliases", {
            description: "List verified ChatGPT conversation identities retained for diagnostics lookup.",
            options: registerAutoDevelopmentOperationPolicy(z.object({}).strict(), { requiredRole: "operator" }),
            output: chatgptConversationAliasesOutputSchema,
            mcp: operatorActor
                ? {
                      title: "List verified ChatGPT conversation identities",
                      annotations: READ_ONLY_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    requireChatgptConversationOperator(operatorActor);
                    try {
                        const gatewayDirectory = mcpGatewayDirectory(resolveAutoDevelopmentCodexHome(environment));
                        return chatgptConversationAliasesOutputSchema.parse(
                            createChatgptConversationAliasStore(gatewayDirectory)
                                .list()
                                .map((alias) => ({
                                    ...alias,
                                    sessionId: nativeSessionIdentity({
                                        client: "chatgpt",
                                        sessionId: alias.conversationKey
                                    })
                                }))
                        );
                    } catch {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_chatgpt_aliases_unavailable",
                            "Verified ChatGPT conversation identities are unreadable or invalid."
                        );
                    }
                })
        })
        .command("begin-chatgpt-conversation-verification", {
            description: [
                "Create a single-use, expiring challenge that verifies read-only diagnostics identity for one ChatGPT conversation.",
                "Set submit to true only to send the challenge in the explicitly selected idle browser tab; it does not enroll the tab for /goal continuation."
            ].join(" "),
            options: beginChatgptConversationVerificationOptionsSchema,
            output: chatgptConversationVerificationOutputSchema,
            mcp: operatorActor
                ? {
                      title: "Begin ChatGPT conversation verification",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    requireChatgptConversationOperator(operatorActor);
                    const gatewayDirectory = mcpGatewayDirectory(resolveAutoDevelopmentCodexHome(environment));
                    const aliases = createChatgptConversationAliasStore(gatewayDirectory);
                    if (!options.submit) {
                        try {
                            const verification = aliases.beginVerification(options.conversationId);
                            return manualChatgptConversationVerificationSchema.parse({
                                mode: "manual",
                                ...verification,
                                prompt: diagnosticsVerificationPrompt(verification.challenge)
                            });
                        } catch {
                            throw new AutoDevelopmentDiagnosticsError(
                                "autodev_chatgpt_verification_unavailable",
                                "ChatGPT conversation identity verification is unavailable."
                            );
                        }
                    }
                    try {
                        const verification = await verifyChatgptConversation({
                            aliases,
                            driver: chatgptBrowserTabDriver?.() ?? createOpenCliChatgptTabDriver(),
                            expectedUuid: options.conversationId
                        });
                        return explicitTabChatgptConversationVerificationSchema.parse({
                            mode: "explicit_tab",
                            ...verification
                        });
                    } catch (verificationError) {
                        throw new AutoDevelopmentDiagnosticsError("autodev_chatgpt_verification_failed", errorMessage(verificationError));
                    }
                })
        })
        .command("get-chatgpt-conversation-lookup", {
            description: "Resolve a ChatGPT conversation UUID or supported URL using retained, challenge-verified identity evidence.",
            options: chatgptConversationLookupOptionsSchema,
            output: chatgptConversationLookupOutputSchema,
            mcp: {
                title: "Look up a verified ChatGPT conversation",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    let result: ChatgptConversationLookup;
                    try {
                        result = resolveChatgptConversationAlias(resolveAutoDevelopmentCodexHome(environment), options.conversationId);
                    } catch {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_chatgpt_lookup_store_unavailable",
                            "Verified ChatGPT enrollment history is unreadable or invalid."
                        );
                    }
                    return chatgptConversationLookupOutputSchema.parse(result);
                })
        })
        .command("get-session-investigation-comparison", {
            description: [
                "Compare observed tool-call, token, file-read, search, and code-context metrics for two sessions.",
                "Missing observations remain missing; the comparison is descriptive and does not establish causation."
            ].join(" "),
            options: z
                .object({
                    beforeSessionId: z.string().trim().min(1),
                    afterSessionId: z.string().trim().min(1)
                })
                .strict(),
            output: investigationComparisonSchema,
            mcp: {
                title: "Compare session investigation metrics",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    const [before, after] = await Promise.all([
                        readSessionDiagnostics(options.beforeSessionId),
                        readSessionDiagnostics(options.afterSessionId)
                    ]);
                    const beforeReport = sessionDiagnosticsReportSchema.safeParse(before);
                    const afterReport = sessionDiagnosticsReportSchema.safeParse(after);
                    if (!beforeReport.success || !afterReport.success) {
                        throw new Error("The AutoDev diagnostics API returned an invalid session report.");
                    }
                    return compareSessionInvestigations(beforeReport.data as SessionDiagnosticsReport, afterReport.data as SessionDiagnosticsReport);
                })
        })
        .command("list-external-workspace-admissions", {
            description: "Read the current external conversation workspace bindings and pending admission requests.",
            options: z.object({}).strict(),
            output: externalWorkspaceAdmissionsStatusSchema,
            mcp: {
                title: "List external workspace admissions",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) => execute({ error }, () => externalWorkspaceAdmissionsView(environment))
        })
        .command("admit-external-workspace", {
            description:
                "Admit a verified external conversation digest to an authorized workspace. Requires an operator and the current admission revision.",
            options: registerExternalWorkspacePolicy(externalWorkspaceAdmissionInputSchema),
            output: externalWorkspaceAdmissionsStatusSchema,
            mcp: operatorActor
                ? {
                      title: "Admit an external workspace",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const admittedBy = requireExternalWorkspaceOperator(operatorActor);
                    const codexHome = resolveAutoDevelopmentCodexHome(environment);
                    admitExternalWorkspace({
                        codexHome,
                        conversationKey: options.conversationKey,
                        role: options.role,
                        workspace: options.workspace,
                        admittedBy,
                        expectedRevision: options.expectedRevision,
                        ...(options.rebind !== undefined && {
                            rebind: options.rebind
                        })
                    });
                    return externalWorkspaceAdmissionsView(environment);
                })
        })
        .command("revoke-external-workspace", {
            description: "Revoke an external conversation workspace binding. Requires an operator and the current admission revision.",
            options: registerExternalWorkspacePolicy(externalWorkspaceRevocationInputSchema),
            output: externalWorkspaceAdmissionsStatusSchema,
            mcp: operatorActor
                ? {
                      title: "Revoke an external workspace",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    requireExternalWorkspaceOperator(operatorActor);
                    const codexHome = resolveAutoDevelopmentCodexHome(environment);
                    revokeExternalWorkspace({
                        codexHome,
                        conversationKey: options.conversationKey,
                        role: options.role,
                        expectedRevision: options.expectedRevision
                    });
                    return externalWorkspaceAdmissionsView(environment);
                })
        })
        .command(CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.status, {
            description: "Read the global ChatGPT goal status and list, including verified workspace bindings and settlement evidence.",
            options: z.object({}).strict(),
            output: chatgptGoalsStatusSchema,
            mcp: {
                title: "Get global ChatGPT goal status",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) => execute({ error }, () => readChatgptGoalStatus(environment))
        })
        .command(CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.probes, {
            description: "Read recent ChatGPT goal diagnostic probe evidence.",
            options: z.object({}).strict(),
            output: chatgptGoalProbeListOutputSchema,
            mcp: {
                title: "List ChatGPT goal probes",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, () =>
                    chatgptGoalProbeListOutputSchema.parse({
                        probes: readChatgptGoalStatus(environment).diagnosticProbes
                    })
                )
        })
        .command(CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.lastClear, {
            description: "Read the last operator clear receipt for one ChatGPT goal record.",
            options: z.strictObject({
                recordKey: z.string().regex(CHATGPT_GOAL_RECORD_KEY_PATTERN)
            }),
            output: chatgptGoalLastClearOutputSchema,
            mcp: {
                title: "Get ChatGPT goal clear receipt",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    try {
                        return chatgptGoalLastClearOutputSchema.parse({
                            receipt: getGatewayOperatorGoalLastClear(resolveAutoDevelopmentCodexHome(environment), options.recordKey)
                        });
                    } catch {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_chatgpt_goals_unavailable",
                            "ChatGPT goal state is unavailable or invalid."
                        );
                    }
                })
        })
        .command(CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.pause, {
            description: "Pause a ChatGPT goal at its expected revision. Requires an operator.",
            options: chatgptGoalRecordMutationOptionsSchema,
            output: chatgptGoalsStatusSchema,
            mcp: operatorActor
                ? {
                      title: "Pause a ChatGPT goal",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () =>
                    applyChatgptGoalOperatorAction(environment, operatorActor, {
                        action: "pause",
                        ...chatgptGoalOperatorTarget(options)
                    })
                )
        })
        .command(CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.resume, {
            description: "Resume a ChatGPT goal at its expected revision after verifying settled workspace work. Requires an operator.",
            options: chatgptGoalRecordMutationOptionsSchema,
            output: chatgptGoalsStatusSchema,
            mcp: operatorActor
                ? {
                      title: "Resume a ChatGPT goal",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () =>
                    applyChatgptGoalOperatorAction(environment, operatorActor, {
                        action: "resume",
                        ...chatgptGoalOperatorTarget(options)
                    })
                )
        })
        .command(CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.cancel, {
            description: "Cancel a ChatGPT goal at its expected revision. Requires an operator.",
            options: chatgptGoalRecordMutationOptionsSchema,
            output: chatgptGoalsStatusSchema,
            mcp: operatorActor
                ? {
                      title: "Cancel a ChatGPT goal",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () =>
                    applyChatgptGoalOperatorAction(environment, operatorActor, {
                        action: "cancel",
                        ...chatgptGoalOperatorTarget(options)
                    })
                )
        })
        .command(CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.clear, {
            description: "Clear a settled ChatGPT goal with a settlement note at its expected revision. Requires an operator.",
            options: chatgptGoalRecordMutationOptionsSchema,
            output: chatgptGoalsStatusSchema,
            mcp: operatorActor
                ? {
                      title: "Clear a ChatGPT goal",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () =>
                    applyChatgptGoalOperatorAction(environment, operatorActor, {
                        action: "clear",
                        ...chatgptGoalOperatorTarget(options)
                    })
                )
        })
        .command(CHATGPT_GOAL_OPERATOR_OPERATION_NAMES.reconcile, {
            description: "Reconcile an ambiguous ChatGPT goal continuation dispatch at its expected revision. Requires an operator.",
            options: chatgptGoalReconcileOptionsSchema,
            output: chatgptGoalsStatusSchema,
            mcp: operatorActor
                ? {
                      title: "Reconcile a ChatGPT goal dispatch",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () =>
                    applyChatgptGoalOperatorAction(environment, operatorActor, {
                        action: "reconcile_ambiguous",
                        ...chatgptGoalOperatorTarget(options),
                        dispatchId: options.dispatchId,
                        outcome: options.outcome
                    })
                )
        });
}
