/**
Canonical Incur operations for owner-scoped Commands native task lifecycle.

The Runtime Commands service keeps one durable native MCP task store per
admitted scope. These four operations are the sanctioned way to read or
cancel the native executions a caller owns. Each carries an opaque
execution identity, and the list operation carries a bounded cursor.
Nothing else: an owner, a session or a workspace is never caller-supplied
input, because a caller that may name its own scope may name another's.

Authority comes from the injected resolver. It receives the trusted
transport context -- the MCP request metadata, the inbound HTTP request and
the caller's cancellation signal -- and returns methods already bound to
the caller's verified native task session. A session that cannot be
verified fails the operation. This module creates no store, derives no
authority from an identity, and never falls back to a broader scope.
*/
import { CallToolResultSchema, ListTasksResultSchema, type Result, type Task, TaskSchema } from "@modelcontextprotocol/sdk/types.js";
import { Cli, type Mcp, z } from "incur";

import { execute, READ_ONLY_MCP_ANNOTATIONS } from "./autodev-helpers.ts";
import { registerAutoDevelopmentOperationPolicy } from "./policy-metadata.ts";

/**
The server name of the owner-scoped Commands execution lifecycle surface.
*/
const COMMAND_EXECUTION_TASKS_SERVER = "command-execution-tasks";

/**
The canonical operation names of this surface. The set is exact: a Commands
execution is read, listed, cancelled, or none of these.
*/
export const COMMAND_EXECUTION_TASK_OPERATIONS = ["execution_get", "execution_result", "execution_list", "execution_cancel"] as const;

/**
The longest opaque execution identity one operation accepts. The identity is
opaque here: only the verified session knows whether it names one execution.
*/
const MAX_EXECUTION_ID_LENGTH = 128;

/**
Cancellation stops one execution and settles it. Repeating it returns the
same terminal execution: the adapter owns that idempotence, and this module
returns the adapter's result unchanged.
*/
const CANCEL_MCP_ANNOTATIONS = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
} as const;

/**
The trusted transport context of one call. It carries what the transport
knows about the caller and nothing about the operation: the operation input
never reaches the resolver, and the resolver never sees a caller-named
scope.
*/
export interface CommandExecutionTaskTransportContext {
    /**
  The request metadata the transport supplied, when it supplied any.
  */
    readonly metadata: unknown;
    /**
  The inbound HTTP request, when the call did not arrive over MCP.
  */
    readonly request: Request | undefined;
    /**
  The caller's cancellation signal, when the transport supplied one.
  */
    readonly signal: AbortSignal | undefined;
}

/**
The caller's already-verified native task session.

Every method is bound to one verified scope. A task that the verified scope
does not own -- missing, foreign, expired or still settling -- rejects; it
never resolves to an empty value, so a caller cannot read one scope's
absence as another scope's answer.
*/
export interface CommandExecutionTaskSession {
    /**
  Read one execution's native task state.
  */
    get(executionId: string): Promise<Task>;
    /**
  Read one execution's native result.
  */
    result(executionId: string): Promise<Result>;
    /**
  List one bounded page of the session's executions: the native tasks and
  the cursor of the page after them.
  */
    list(cursor: string | undefined): Promise<{ readonly tasks: readonly Task[]; readonly nextCursor?: string | undefined }>;
    /**
  Cancel one execution. Repeating the call returns the same terminal
  execution without settling it twice.
  */
    cancel(executionId: string): Promise<Task>;
}

/**
Resolves the caller's verified native task session from the trusted
transport context. A resolver that cannot verify the caller rejects; the
operation then fails rather than widening the scope.
*/
export type CommandExecutionTaskSessionResolver = (
    context: CommandExecutionTaskTransportContext
) => CommandExecutionTaskSession | Promise<CommandExecutionTaskSession>;

const executionIdentitySchema = z
    .string()
    .trim()
    .min(1)
    .max(MAX_EXECUTION_ID_LENGTH)
    .describe("The opaque identity of one Commands native task execution.");

const executionReadIdentityOptionsSchema = registerAutoDevelopmentOperationPolicy(z.strictObject({ executionId: executionIdentitySchema }), {
    requiredRole: "operator",
    readOnly: true,
    httpErrorStatuses: {
        autodev_control_api_forbidden: 403,
        autodev_commands_service_unavailable: 503
    }
});

const executionCancelOptionsSchema = registerAutoDevelopmentOperationPolicy(z.strictObject({ executionId: executionIdentitySchema }), {
    requiredRole: "operator",
    maxRequestBodyBytes: 4096,
    httpErrorStatuses: {
        autodev_control_api_forbidden: 403,
        autodev_commands_service_unavailable: 503
    },
    audit: {
        action: "cancel_command_execution",
        resource: () => "/control/operations/execution_cancel",
        changes: null,
        recordsOutcome: (status) => status < 400,
        failureReason: (status, errorCode) =>
            errorCode === "autodev_control_api_forbidden" || status === 403 ? "operator_required" : "execution_cancel_failed"
    }
});

const executionListOptionsSchema = registerAutoDevelopmentOperationPolicy(
    z.strictObject({
        cursor: z
            .string()
            .trim()
            .min(1)
            .max(MAX_EXECUTION_ID_LENGTH)
            .optional()
            .describe("The cursor of the next bounded page, as the previous page returned it.")
    }),
    {
        requiredRole: "operator",
        readOnly: true,
        httpErrorStatuses: {
            autodev_control_api_forbidden: 403,
            autodev_commands_service_unavailable: 503
        }
    }
);

/**
The transport context of one call. The metadata is the transport's own
request metadata, never an operation input, so no caller-supplied scope
reaches the resolver through it.
*/
function transportContext(mcp: Mcp.RequestContext | undefined, request: Request | undefined): CommandExecutionTaskTransportContext {
    return {
        metadata: mcp?._meta,
        request,
        signal: mcp?.signal ?? request?.signal
    };
}

/**
Build the owner-scoped Commands execution lifecycle operations.

The resolver is the only source of authority: it binds the caller to one
already-verified native task session, and every lifecycle call runs through
that session alone. The definitions register exactly the canonical
operations, and each one carries one handler and one schema that the CLI,
the MCP tools and the HTTP API all share.
*/
export function createCommandExecutionTaskOperations(resolver: CommandExecutionTaskSessionResolver): Cli.Cli {
    const cli = Cli.create(COMMAND_EXECUTION_TASKS_SERVER, {
        description: "Read, list and cancel the Commands native task executions the caller owns.",
        mcp: { tools: { discovery: "direct" } }
    });
    const session = (mcp: Mcp.RequestContext | undefined, request: Request | undefined): Promise<CommandExecutionTaskSession> =>
        Promise.resolve(resolver(transportContext(mcp, request)));

    return cli
        .command("execution_get", {
            description: "Read the state of one Commands native task execution the caller owns.",
            options: executionReadIdentityOptionsSchema,
            output: TaskSchema,
            mcp: { name: "execution_get", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error, mcp, request }) =>
                execute({ error }, async () => {
                    const native = await session(mcp, request);
                    return TaskSchema.parse(await native.get(options.executionId));
                })
        })
        .command("execution_result", {
            description: "Read the native result of one Commands native task execution the caller owns.",
            options: executionReadIdentityOptionsSchema,
            output: CallToolResultSchema,
            mcp: { name: "execution_result", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error, mcp, request }) =>
                execute({ error }, async () => {
                    const native = await session(mcp, request);
                    return CallToolResultSchema.parse(await native.result(options.executionId));
                })
        })
        .command("execution_list", {
            description: "List one bounded page of the Commands native task executions the caller owns.",
            options: executionListOptionsSchema,
            output: ListTasksResultSchema,
            mcp: { name: "execution_list", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error, mcp, request }) =>
                execute({ error }, async () => {
                    const native = await session(mcp, request);
                    return ListTasksResultSchema.parse(await native.list(options.cursor));
                })
        })
        .command("execution_cancel", {
            description: "Cancel one Commands native task execution the caller owns and settle it.",
            options: executionCancelOptionsSchema,
            output: TaskSchema,
            mcp: { name: "execution_cancel", annotations: CANCEL_MCP_ANNOTATIONS },
            run: ({ options, error, mcp, request }) =>
                execute({ error }, async () => {
                    const native = await session(mcp, request);
                    return TaskSchema.parse(await native.cancel(options.executionId));
                })
        });
}
