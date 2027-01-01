/**
OpenCLI's role execution contract.

OpenCLI is an execution transport, not a capability or permission boundary.
An opencli-backed provider serves every role whose MCP surface the site can
natively reach, through the same shared Supergateway that every other
provider uses. The site attaches AutoDev's one MCP app, and a new conversation
is first bound to its role: the opening message asks the model to present a
single-use challenge through `workspace__bind_role`, and only once the gateway
has bound the conversation is the task sent. Every call the conversation makes
then runs with the role's canonical contract and under the role's own
coordinator.

The site never sees a translated tool-call protocol. The prompt states which
role the model acts as and that the app is the only surface it may act
through; the model then calls the app's native MCP tools, exactly as it would
in a hand-written ChatGPT conversation.
*/

import { resolveServiceHost, resolveServicePort, serviceEndpointUrl } from "@simulatorlife/autodev-core";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import {
    OPENCLI_PROVIDER_SITES,
    OPENCLI_PROVIDERS,
    opencliModel,
    type OpencliProvider,
    type OpencliSite
} from "@simulatorlife/autodev-runtime/shared/provider-model-ids";
import {
    PROVIDER_PHASES_FIELD,
    providerPhasesFromResponse,
    type ProviderPhaseTiming
} from "@simulatorlife/autodev-runtime/telemetry/provider-phases";
import { z } from "zod";

import { readBoundedJsonResponse } from "../shared/bounded-response.ts";
import { type ChatgptConversationRoleBinding, roleBindingPrompt } from "../shared/chatgpt-conversation-roles.ts";
import { sharedMainCheckoutPolicy } from "../shared/role-subagents.ts";
import {
    OPENCLI_EXECUTION_STATES,
    OPENCLI_SETTLEMENT_REASONS,
    type OpencliExecutionRecord,
    opencliExecutionRecordSchema
} from "./opencli-executions.ts";
import {
    answeredIn,
    GEMINI_REPLY_PREFIX,
    GEMINI_THINKING_LEVELS,
    geminiConversationId,
    geminiModelLimit,
    isGeminiModelSelectionFailure,
    isGeminiThinkingSelectionFailure,
    OpencliCommandError,
    replyFromRow
} from "./opencli-turn.ts";

export { classifyOpencliFailure } from "./opencli-readiness.ts";

/**
The default number of seconds a role turn may run before it is abandoned.
*/
export const DEFAULT_OPENCLI_TURN_TIMEOUT_SECONDS = 300;

/**
The number of seconds the role binding turn may run before it is abandoned.

The binding turn presents one challenge and answers with one tool call, so it
carries its own bounded budget: a slow handshake must not spend the budget
the coding turn needs, and it must not hold the browser open indefinitely.
*/
export const OPENCLI_ROLE_BINDING_TIMEOUT_SECONDS = 120;

/**
The number of seconds a role turn may run before its transport gives up.

A turn whose conversation still has to bind its role spends the bounded
handshake before the coding turn starts, so both budgets belong to the turn's
deadline: the browser service and the transport that waits for it agree.
*/
export function opencliRoleTurnBudgetSeconds(task: { readonly timeoutSeconds: number; readonly roleBinding: OpencliRoleBinding | null }): number {
    return task.timeoutSeconds + (task.roleBinding ? OPENCLI_ROLE_BINDING_TIMEOUT_SECONDS : 0);
}

/**
The role whose site-native GitHub connection replaces an MCP `github`
server. Every other role's MCP surface reaches AutoDev through the shared
gateway's app.
*/
export const GITHUB_WORKER_ROLE = "github-worker";

/**
Whether a provider is driven through an opencli site rather than ACP.
*/
export function isOpencliProvider(provider: string): provider is OpencliProvider {
    return Object.hasOwn(OPENCLI_PROVIDER_SITES, provider);
}

/**
The site an opencli provider drives.
*/
export function opencliProviderSite(provider: string): OpencliSite | null {
    return isOpencliProvider(provider) ? OPENCLI_PROVIDER_SITES[provider] : null;
}

export interface OpencliRoleTaskSpec {
    readonly executionId?: string;
    readonly role: string;
    readonly provider: OpencliProvider;
    readonly site: OpencliSite;
    readonly model: string;
    readonly reasoningEffort?: string | null;
    readonly sessionId: string;
    /**
  The coordinator that owns the delegated work this turn runs for.
  */
    readonly coordinatorSession: string;
    /**
  The site's own conversation identity, pinned after the first turn.
  */
    readonly conversationId: string | null;
    readonly workspace: string;
    readonly repository: string | null;
    /**
  The site's MCP app that carries this role's tool surface, or null when
  the site has no native MCP ingress for the role.
  */
    readonly mcpApp: string | null;
    /**
  The challenge that binds a new conversation to this role before the task is
  sent, or null when the conversation needs no binding.
  */
    readonly roleBinding: OpencliRoleBinding | null;
    readonly prompt: string;
    readonly timeoutSeconds: number;
}

export interface OpencliRoleBinding {
    readonly id: string;
    readonly challenge: string;
}

/**
Reads back which conversation presented an issued role binding challenge, and
which delegation the resulting binding authorizes.
*/
export interface OpencliRoleBindings {
    presentedBy(challengeId: string): string | null;
    bindingOf(challengeId: string): ChatgptConversationRoleBinding | null;
    /**
  Record the execution a challenge was admitted for. The browser service that
  admitted the turn stamps it, so a binding can only ever authorize the one
  execution that actually ran.
  */
    stampExecution(challengeId: string, executionId: string): boolean;
}

export interface OpencliRunResult {
    readonly outputText: string;
    readonly exitCode: number;
    readonly conversationId: string;
    /**
  Where the turn spent its time -- waiting for a site tab, then on the site
  -- as the browser service measured it, or null when it measured neither.
  */
    readonly phases: ProviderPhaseTiming | null;
}

export type OpencliRunner = (task: OpencliRoleTaskSpec, signal?: AbortSignal) => Promise<OpencliRunResult>;

/** A definitive local or authenticated service admission rejection.
No browser turn was submitted. Ordinary transport errors are not proof
of non-start, even when their provider error code is the same.
*/
export class OpencliRoleTurnRejected extends OpencliCommandError {}

/**
Compose the prompt one site-driven role turn sends.

The role's canonical system prompt owns role behavior. A managed web role
lacks native user-level instructions, so project the canonical shared checkout
policy as well as the repository and permitted app surface. External GitHub
work follows its own authorized delivery path.
*/
export function composeOpencliRolePrompt(options: {
    readonly role: string;
    readonly systemPrompt: string;
    readonly task: string;
    readonly repository: string | null;
    readonly mcpApp: string | null;
}): string {
    const sections: string[] = [];
    const systemPrompt = options.systemPrompt.trim();
    if (systemPrompt) sections.push(systemPrompt);
    if (options.role !== GITHUB_WORKER_ROLE) {
        const collaboration = sharedMainCheckoutPolicy();
        if (!systemPrompt.includes(collaboration)) sections.push(collaboration);
    }
    if (options.repository) {
        sections.push(`Repository: ${options.repository}`);
    }
    if (options.role === GITHUB_WORKER_ROLE) {
        sections.push(
            "You are AutoDev's `github-worker` subagent. Use your connected GitHub integration/tools directly to complete the full multi-step GitHub task below autonomously:",
            "",
            "Report the exact resulting pull request/issue URL, branch name, and final status. Never fabricate repository changes or URLs."
        );
    } else if (options.mcpApp) {
        sections.push(
            `Act only through the "${options.mcpApp}" app's tools. They are the only surface that can read or change this workspace, and they are already scoped to your role. Do not describe a tool result you did not receive, and do not invent file paths, URLs, or identifiers.`
        );
    }
    sections.push("", options.task.trim());
    return sections.join("\n");
}

/**
Build the task one site-driven role turn executes.
*/
export function buildOpencliRoleTaskSpec(options: {
    readonly executionId?: string;
    readonly role: string;
    readonly provider: OpencliProvider;
    readonly model: string;
    readonly reasoningEffort?: string | null;
    readonly sessionId: string;
    readonly coordinatorSession?: string;
    readonly conversationId?: string | null;
    readonly workspace: string;
    readonly repository?: string | null;
    readonly mcpApp?: string | null;
    readonly roleBinding?: OpencliRoleBinding | null;
    readonly systemPrompt: string;
    readonly task: string;
    readonly timeoutSeconds?: number;
}): OpencliRoleTaskSpec {
    return {
        ...(options.executionId && { executionId: options.executionId }),
        role: options.role,
        provider: options.provider,
        site: OPENCLI_PROVIDER_SITES[options.provider],
        model: options.model,
        reasoningEffort: options.reasoningEffort ?? null,
        sessionId: options.sessionId,
        coordinatorSession: options.coordinatorSession ?? options.sessionId,
        conversationId: options.conversationId ?? null,
        workspace: options.workspace,
        repository: options.repository ?? null,
        mcpApp: options.mcpApp ?? null,
        roleBinding: options.roleBinding ?? null,
        prompt: composeOpencliRolePrompt({
            role: options.role,
            systemPrompt: options.systemPrompt,
            task: options.task,
            repository: options.repository ?? null,
            mcpApp: options.mcpApp ?? null
        }),
        timeoutSeconds: options.timeoutSeconds ?? DEFAULT_OPENCLI_TURN_TIMEOUT_SECONDS
    };
}

/**
Only the trusted Runtime uses these internal, loopback service routes.
*/
export const OPENCLI_ROLE_TURN_PATH = "/internal/role-turn";
export const OPENCLI_ROLE_TURNS_PREFIX = "/internal/role-turns/";
export const OPENCLI_ROUTER_AUTH_VARIABLE = "CODEX_ROUTER_OPENCLI_API_KEY";
export const OPENCLI_DEFAULT_PORT = 4004;
const TURN_TRANSPORT_GRACE_MS = 30_000;
const STATUS_QUERY_TIMEOUT_MS = 5000;

export const opencliRoleTurnSchema = z.strictObject({
    executionId: z.string().uuid().optional(),
    role: z.string().min(1).max(128),
    provider: z.enum(OPENCLI_PROVIDERS),
    model: z.string().min(1).max(128),
    sessionId: z.string().min(1).max(512),
    coordinatorSession: z.string().min(1).max(512),
    workspace: z.string().min(1).max(4096),
    reasoningEffort: z.string().min(1).max(64).nullable().optional(),
    conversationId: z
        .string()
        .regex(/^[\w-]+$/u)
        .max(256)
        .nullable(),
    mcpApp: z.string().min(1).max(256).nullable(),
    roleBinding: z
        .strictObject({
            id: z.string().uuid(),
            challenge: z.string().regex(/^[A-Za-z0-9_-]{32}$/u)
        })
        .nullable(),
    prompt: z.string().min(1).max(100_000),
    timeoutSeconds: z.number().int().positive().max(900)
});

type RoleTurn = z.infer<typeof opencliRoleTurnSchema>;
type RunSite = (request: { readonly args: readonly string[]; readonly signal: AbortSignal }) => Promise<Record<string, unknown>[]>;

const resultSchema = z.strictObject({
    outputText: z.string(),
    exitCode: z.literal(0),
    conversationId: z.string().min(1)
});
const roleTurnErrorSchema = z.strictObject({
    message: z.string(),
    code: z.string(),
    exitCode: z.number().int().nullable()
});
const phasesSchema = z.strictObject({
    queued_ms: z.number().nonnegative(),
    on_site_ms: z.number().nonnegative()
});
const responseSchema = z.discriminatedUnion("ok", [
    z.strictObject({
        ok: z.literal(true),
        result: resultSchema,
        executionId: z.string().uuid().optional(),
        state: z.enum(OPENCLI_EXECUTION_STATES).optional(),
        settled: z.boolean().optional(),
        settlementReason: z.enum(OPENCLI_SETTLEMENT_REASONS).nullable().optional(),
        [PROVIDER_PHASES_FIELD]: phasesSchema.optional()
    }),
    z.strictObject({
        ok: z.literal(false),
        executionId: z.string().uuid().optional(),
        state: z.enum(OPENCLI_EXECUTION_STATES).optional(),
        settled: z.boolean().optional(),
        settlementReason: z.enum(OPENCLI_SETTLEMENT_REASONS).nullable().optional(),
        error: roleTurnErrorSchema,
        [PROVIDER_PHASES_FIELD]: phasesSchema.optional()
    })
]);

const executionLookupErrorSchema = z.strictObject({
    message: z.string(),
    code: z.string(),
    exitCode: z.number().int().nullable()
});
const executionLookupResponseSchema = z.discriminatedUnion("ok", [
    z.strictObject({
        ok: z.literal(true),
        durable: z.boolean().optional(),
        execution: opencliExecutionRecordSchema
    }),
    z.strictObject({
        ok: z.literal(false),
        durable: z.boolean().optional(),
        error: executionLookupErrorSchema
    })
]);

export type OpencliExecutionLookupResult =
    | { readonly status: "found"; readonly execution: OpencliExecutionRecord; readonly durable: boolean }
    | { readonly status: "not_found"; readonly durable: boolean }
    | { readonly status: "unavailable"; readonly message: string };

/**
Only durable terminal evidence for the original admitted execution permits recovery.
*/
export function verifiedOpencliSettlement(
    result: OpencliExecutionLookupResult | null,
    expected: { readonly executionId: string; readonly provider?: string; readonly model?: string }
): OpencliExecutionRecord | null {
    if (result?.status !== "found" || !result.durable) return null;
    const { execution } = result;
    return execution.executionId === expected.executionId &&
        (expected.provider === undefined || execution.provider === expected.provider) &&
        (expected.model === undefined || execution.model === expected.model) &&
        execution.settled &&
        execution.settledAt &&
        ["completed", "failed", "cancelled"].includes(execution.state)
        ? execution
        : null;
}

export function resolveOpencliServiceEndpoint(environment: NodeJS.ProcessEnv = process.env): { readonly baseUrl: string; readonly token: string } {
    const token = environment[OPENCLI_ROUTER_AUTH_VARIABLE]?.trim();
    if (!token) {
        throw new OpencliRoleTurnRejected("OpenCLI Runtime service credential is missing; reconcile the installer.", "AUTH_REQUIRED", null);
    }
    try {
        const host = resolveServiceHost(environment.CODEX_OPENCLI_PROXY_HOST, "127.0.0.1", "CODEX_OPENCLI_PROXY_HOST");
        // Enforce loopback-only policy for OpenCLI role endpoint
        if (!["127.0.0.1", "::1", "localhost"].includes(host)) {
            throw new OpencliRoleTurnRejected("OpenCLI role execution requires a loopback browser service.", "COMMAND_EXEC", null);
        }
        const port = resolveServicePort(environment.CODEX_OPENCLI_PROXY_PORT, {
            kind: "client-address",
            name: "CODEX_OPENCLI_PROXY_PORT",
            fallback: OPENCLI_DEFAULT_PORT
        });
        const baseUrl = serviceEndpointUrl(host, port, "/").slice(0, -1);
        return { baseUrl, token };
    } catch (error) {
        if (error instanceof OpencliRoleTurnRejected) throw error;
        if (error instanceof RangeError) {
            throw new OpencliRoleTurnRejected(error.message, "COMMAND_EXEC", null);
        }
        throw error;
    }
}

type OpencliRoleTurnLookupOptions = {
    readonly signal?: AbortSignal;
    readonly environment?: NodeJS.ProcessEnv;
};

type OpencliRoleTurnLookupAction = "status" | "cancel";

const executionIdUuidSchema = z.uuid();

async function lookupOpencliRoleTurn(
    executionId: string,
    action: OpencliRoleTurnLookupAction,
    options: OpencliRoleTurnLookupOptions
): Promise<OpencliExecutionLookupResult> {
    if (!executionIdUuidSchema.safeParse(executionId).success) {
        return { status: "unavailable", message: "Invalid OpenCLI execution id." };
    }
    let endpoint: { readonly baseUrl: string; readonly token: string };
    try {
        endpoint = resolveOpencliServiceEndpoint(options.environment);
    } catch (error) {
        return { status: "unavailable", message: errorMessage(error) };
    }
    const isCancellation = action === "cancel";
    const deadline = AbortSignal.timeout(STATUS_QUERY_TIMEOUT_MS + (isCancellation ? 5000 : 0));
    const requestSignal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
    let response: Response;
    try {
        response = await fetch(
            `${endpoint.baseUrl}${OPENCLI_ROLE_TURNS_PREFIX}${encodeURIComponent(executionId)}${isCancellation ? "/cancel" : ""}`,
            {
                method: isCancellation ? "POST" : "GET",
                headers: { authorization: `Bearer ${endpoint.token}` },
                redirect: "error",
                signal: requestSignal
            }
        );
    } catch (error) {
        return { status: "unavailable", message: errorMessage(error) };
    }
    const bodyRead = await readBoundedJsonResponse(response, {
        maxBytes: OPENCLI_LOOKUP_MAX_BYTES,
        signal: requestSignal,
        label: `OpenCLI ${action} response`
    });
    const parsed = executionLookupResponseSchema.safeParse(bodyRead.kind === "ok" ? bodyRead.data : null);
    if (!parsed.success) {
        const detail = bodyRead.kind === "ok" ? `invalid payload (HTTP ${response.status})` : `${bodyRead.message} (HTTP ${response.status})`;
        return {
            status: "unavailable",
            message: `OpenCLI ${action} endpoint returned an ${detail}.`
        };
    }
    if (parsed.data.ok) {
        return {
            status: "found",
            execution: parsed.data.execution,
            durable: parsed.data.durable === true
        };
    }
    if (response.status === 404 && parsed.data.error.code === "EXECUTION_NOT_FOUND") {
        return { status: "not_found", durable: parsed.data.durable === true };
    }
    return { status: "unavailable", message: parsed.data.error.message };
}

/**
Query the authoritative OpenCLI browser service for a previously admitted
execution's durable state and settlement status.
*/
export function queryOpencliRoleTurn(executionId: string, options: OpencliRoleTurnLookupOptions = {}): Promise<OpencliExecutionLookupResult> {
    return lookupOpencliRoleTurn(executionId, "status", options);
}

/**
Request cancellation of an in-flight OpenCLI execution and return its updated
authoritative state from the browser service.
*/
export function cancelOpencliRoleTurn(executionId: string, options: OpencliRoleTurnLookupOptions = {}): Promise<OpencliExecutionLookupResult> {
    return lookupOpencliRoleTurn(executionId, "cancel", options);
}

const OPENCLI_LOOKUP_MAX_BYTES = 1024 * 1024;
const OPENCLI_ROLE_TURN_MAX_BYTES = 2 * 1024 * 1024;

/**
Run the Gemini ask command, falling back through the thinking level and then
the model when the site refuses the selection.
*/
async function runGeminiAsk(
    run: RunSite,
    baseAskArguments: (model: string | null, thinking: string | null) => string[],
    siteModel: string,
    requestedThinking: string | null,
    signal: AbortSignal
): Promise<Record<string, unknown>[]> {
    let rows: Record<string, unknown>[];
    try {
        rows = await run({ args: baseAskArguments(siteModel, requestedThinking), signal });
    } catch (error) {
        if (requestedThinking !== null && isGeminiThinkingSelectionFailure(error)) {
            writeErrorLine(`opencli gemini could not switch to ${requestedThinking}: ${errorMessage(error)}`);
            try {
                rows = await run({ args: baseAskArguments(siteModel, null), signal });
            } catch (retryError) {
                if (!isGeminiModelSelectionFailure(retryError)) {
                    throw geminiModelLimit(retryError) ?? retryError;
                }
                writeErrorLine(`opencli gemini could not switch to ${siteModel}: ${errorMessage(retryError)}`);
                rows = await run({ args: baseAskArguments(null, null), signal });
            }
        } else if (isGeminiModelSelectionFailure(error)) {
            writeErrorLine(`opencli gemini could not switch to ${siteModel}: ${errorMessage(error)}`);
            rows = await run({ args: baseAskArguments(null, null), signal });
        } else {
            throw geminiModelLimit(error) ?? error;
        }
    }
    return rows;
}

/**
Open a new ChatGPT conversation that only binds itself to the turn's role.

The opening message carries nothing but the challenge, so no work runs before
the gateway knows the conversation's role. The task is sent only once the
gateway reports that this conversation presented the challenge; otherwise the
turn is refused before its task started, and another route may serve it.
*/
async function bindConversationRole(
    task: RoleTurn,
    binding: OpencliRoleBinding,
    siteModel: string,
    run: RunSite,
    signal: AbortSignal,
    roleBindings: OpencliRoleBindings | undefined
): Promise<string> {
    if (!roleBindings) return refuse("OpenCLI cannot confirm ChatGPT role bindings in this service.");
    const rows = await run({
        args: [
            "chatgpt",
            "ask",
            roleBindingPrompt(binding.challenge),
            "--model",
            siteModel,
            "--app",
            task.mcpApp!,
            "--new",
            "true",
            "--timeout",
            String(Math.min(task.timeoutSeconds, OPENCLI_ROLE_BINDING_TIMEOUT_SECONDS)),
            "-f",
            "json"
        ],
        signal
    });
    const row = rows[0];
    const conversationId = row ? replyFromRow(row).conversationId : null;
    if (!conversationId) return refuse("ChatGPT opened no verifiable conversation for the role binding.");
    const bound = roleBindings.bindingOf(binding.id);
    if (!bound) {
        return refuse(`ChatGPT did not bind conversation ${conversationId} to the ${task.role} role; the task was not sent.`);
    }
    // The binding must be the one this turn asked for: the same role, the
    // same execution, the same worker, the same coordinator and the same
    // workspace. A binding that belongs to another delegation authorizes
    // nothing here, and the task is not sent.
    const delegation = bound.delegation;
    const isThisTurnBinding =
        bound.role === task.role &&
        delegation !== undefined &&
        delegation.executionId === task.executionId &&
        delegation.workerSession === task.sessionId &&
        delegation.coordinatorSession === task.coordinatorSession &&
        delegation.workspace === task.workspace;
    if (!isThisTurnBinding) {
        return refuse(`ChatGPT bound conversation ${conversationId} to a delegation other than this turn's; the task was not sent.`);
    }
    return conversationId;
}

const ROLE_UNBOUND_CODE = "ROLE_UNBOUND";

function refuse(message: string): never {
    throw new OpencliRoleTurnRejected(message, ROLE_UNBOUND_CODE, null, { settled: true, settlementReason: "rejected_before_start" });
}

/**
Execute the native site command only inside the existing browser owner.
*/
/**
The site's answer to one role turn. The browser service that runs it measures
the turn's phases around it.
*/
export type OpencliSiteReply = Omit<OpencliRunResult, "phases">;

/**
The readiness a failed browser turn ran into. The turn's owner classifies the
failure with it, so every consumer of a turn failure reads the same taxonomy.
*/

export async function executeOpencliRoleTurn(
    task: RoleTurn,
    run: RunSite,
    signal: AbortSignal,
    roleBindings?: OpencliRoleBindings
): Promise<OpencliSiteReply> {
    const parsed = opencliModel(task.model);
    if (!parsed || parsed.provider !== task.provider) {
        throw new OpencliCommandError("OpenCLI model does not match the pinned provider.", "INVALID_OUTPUT", null);
    }
    const site = OPENCLI_PROVIDER_SITES[task.provider];
    const conversationId =
        site === "chatgpt" && task.mcpApp && task.conversationId === null && task.roleBinding
            ? await bindConversationRole(task, task.roleBinding, parsed.siteModel, run, signal, roleBindings)
            : task.conversationId;
    const baseAskArguments = (model: string | null, thinking: string | null): string[] => [
        site,
        "ask",
        task.prompt,
        ...(model === null ? [] : ["--model", model]),
        ...(thinking === null ? [] : ["--thinking", thinking]),
        ...(site === "chatgpt" && task.mcpApp ? ["--app", task.mcpApp] : []),
        ...(conversationId ? ["--conversation", conversationId] : ["--new", "true"]),
        "--timeout",
        String(task.timeoutSeconds),
        "-f",
        "json"
    ];
    let rows: Record<string, unknown>[];
    if (site === "gemini") {
        const requestedThinking =
            typeof task.reasoningEffort === "string" && GEMINI_THINKING_LEVELS.includes(task.reasoningEffort) ? task.reasoningEffort : null;
        rows = await runGeminiAsk(run, baseAskArguments, parsed.siteModel, requestedThinking, signal);
    } else {
        rows = await run({
            args: baseAskArguments(parsed.siteModel, null),
            signal
        });
    }
    const row = rows[0];
    if (!row) {
        throw new OpencliCommandError("OpenCLI returned no response row.", "INVALID_OUTPUT", null);
    }
    const reply = replyFromRow(row);
    const rawConversationId = site === "gemini" ? geminiConversationId(row.url) : reply.conversationId;
    const outputText =
        site === "gemini" && reply.response.startsWith(GEMINI_REPLY_PREFIX) ? reply.response.slice(GEMINI_REPLY_PREFIX.length) : reply.response;
    const verified = answeredIn(site === "gemini" ? "Gemini" : "ChatGPT", conversationId, {
        response: outputText,
        conversationId: rawConversationId
    });
    if (!verified.conversationId) {
        throw new OpencliCommandError("OpenCLI response has no verifiable conversation identity.", "INVALID_OUTPUT", null);
    }
    return {
        outputText: verified.response,
        exitCode: 0,
        conversationId: verified.conversationId
    };
}

/**
The failure a transport error raises when the role turn never reached the
browser service.
*/
function opencliTransportFailure(signal: AbortSignal | undefined, deadline: AbortSignal, executionId: string | undefined): OpencliCommandError {
    const message = signal?.aborted
        ? "OpenCLI turn cancelled."
        : deadline.aborted
          ? "OpenCLI browser service turn deadline exceeded."
          : "OpenCLI browser service unavailable; reconcile the installed Runtime.";
    return new OpencliCommandError(message, signal?.aborted ? "CANCELLED" : "COMMAND_EXEC", null, { settled: false, executionId });
}

/**
Whether the browser service refused the turn before it started executing.

The authenticated role endpoint emits these statuses only before executing
the site command. A 502 or lost response may follow a submitted turn and must
never be classified as non-start.
*/
function isRejectedBeforeStart(
    response: Response,
    settled: boolean | undefined,
    settlementReason: string | null | undefined,
    reportedExecutionId: string | undefined,
    requestedExecutionId: string | undefined
): boolean {
    if ([400, 401, 403].includes(response.status)) return true;
    return (
        settled === true && settlementReason === "rejected_before_start" && (!requestedExecutionId || reportedExecutionId === requestedExecutionId)
    );
}

/**
Runtime-side client of the browser owner. No raw argv or arbitrary
executable is accepted by the service, and no direct spawn fallback exists.
*/
export async function runOpencliRoleTurn(task: OpencliRoleTaskSpec, signal?: AbortSignal): Promise<OpencliRunResult> {
    if (signal?.aborted) {
        throw new OpencliRoleTurnRejected("OpenCLI turn cancelled before admission.", "CANCELLED", null, {
            settled: true,
            settlementReason: "rejected_before_start",
            executionId: task.executionId
        });
    }
    let endpoint: { readonly baseUrl: string; readonly token: string };
    try {
        endpoint = resolveOpencliServiceEndpoint();
    } catch (error) {
        if (error instanceof OpencliRoleTurnRejected) throw error;
        throw new OpencliRoleTurnRejected(errorMessage(error), "COMMAND_EXEC", null, {
            settled: true,
            settlementReason: "rejected_before_start",
            executionId: task.executionId
        });
    }
    const parsedBody = opencliRoleTurnSchema.safeParse({
        ...(task.executionId && { executionId: task.executionId }),
        role: task.role,
        provider: task.provider,
        model: task.model,
        sessionId: task.sessionId,
        coordinatorSession: task.coordinatorSession,
        workspace: task.workspace,
        reasoningEffort: task.reasoningEffort ?? null,
        conversationId: task.conversationId,
        mcpApp: task.mcpApp,
        roleBinding: task.roleBinding,
        prompt: task.prompt,
        timeoutSeconds: task.timeoutSeconds
    });
    if (!parsedBody.success) {
        throw new OpencliRoleTurnRejected("Invalid OpenCLI role turn body.", "INVALID_OUTPUT", null, {
            settled: true,
            settlementReason: "rejected_before_start",
            executionId: task.executionId
        });
    }
    const body = parsedBody.data;
    const deadline = AbortSignal.timeout(opencliRoleTurnBudgetSeconds(body) * 1000 + TURN_TRANSPORT_GRACE_MS);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;

    const recoverFromAuthority = async (fallbackError: OpencliCommandError): Promise<OpencliRunResult> => {
        if (!body.executionId) throw fallbackError;
        const lookup = signal?.aborted ? await cancelOpencliRoleTurn(body.executionId) : await queryOpencliRoleTurn(body.executionId);
        const record = verifiedOpencliSettlement(lookup, {
            executionId: body.executionId,
            provider: body.provider,
            model: body.model
        });
        if (!record) throw fallbackError;
        if (record.state === "completed" && record.result && !signal?.aborted) {
            // A result recovered from the durable record lost the live
            // response that measured the turn's phases.
            return { ...record.result, phases: null };
        }
        const ErrorType = record.settlementReason === "rejected_before_start" ? OpencliRoleTurnRejected : OpencliCommandError;
        throw new ErrorType(
            record.error?.message ?? fallbackError.message,
            record.error?.code ?? fallbackError.code,
            record.error?.exitCode ?? fallbackError.exitCode,
            {
                settled: true,
                settlementReason: record.settlementReason ?? undefined,
                executionId: record.executionId
            }
        );
    };

    let response: Response;
    try {
        response = await fetch(`${endpoint.baseUrl}${OPENCLI_ROLE_TURN_PATH}`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${endpoint.token}`,
                "content-type": "application/json"
            },
            redirect: "error",
            body: JSON.stringify(body),
            signal: requestSignal
        });
    } catch {
        return recoverFromAuthority(opencliTransportFailure(signal, deadline, body.executionId));
    }
    const bodyRead = await readBoundedJsonResponse(response, {
        maxBytes: OPENCLI_ROLE_TURN_MAX_BYTES,
        signal: requestSignal,
        label: "OpenCLI role-turn response"
    });
    if (bodyRead.kind === "aborted" || bodyRead.kind === "timed-out") {
        return recoverFromAuthority(opencliTransportFailure(signal, deadline, body.executionId));
    }
    const parsed = responseSchema.safeParse(bodyRead.kind === "ok" ? bodyRead.data : null);
    if (!parsed.success) {
        const detail =
            bodyRead.kind === "ok"
                ? `OpenCLI browser service returned an invalid result (HTTP ${response.status}).`
                : `${bodyRead.message} (HTTP ${response.status})`;
        return recoverFromAuthority(
            new OpencliCommandError(detail, "INVALID_OUTPUT", null, {
                settled: false,
                executionId: body.executionId
            })
        );
    }
    if (!parsed.data.ok) {
        const error = parsed.data.error;
        const executionId = parsed.data.executionId ?? body.executionId;
        if (isRejectedBeforeStart(response, parsed.data.settled, parsed.data.settlementReason, parsed.data.executionId, body.executionId)) {
            throw new OpencliRoleTurnRejected(error.message, error.code, error.exitCode, {
                settled: true,
                settlementReason: parsed.data.settlementReason ?? "rejected_before_start",
                executionId
            });
        }
        throw new OpencliCommandError(error.message, error.code, error.exitCode, {
            settled: parsed.data.settled === true,
            settlementReason: parsed.data.settlementReason ?? undefined,
            executionId,
            phases: providerPhasesFromResponse(parsed.data)
        });
    }
    if (!response.ok) {
        return recoverFromAuthority(
            new OpencliCommandError(`OpenCLI browser service returned HTTP ${response.status}.`, "COMMAND_EXEC", null, {
                settled: false,
                executionId: body.executionId
            })
        );
    }
    return { ...parsed.data.result, phases: providerPhasesFromResponse(parsed.data) };
}
