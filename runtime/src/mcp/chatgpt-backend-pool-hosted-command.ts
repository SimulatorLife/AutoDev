/**
Hosted command receipts, delivery and deadlines for the ChatGPT backend pool.

A hosted ChatGPT call runs an approved command as a native task. This module
owns what the pool tells that caller while the run is working, what it says
when a repeated submission key has already settled, how a settled command
outcome is delivered as an ordinary result, and how long a request may wait
for a command the approved definition bounds.
*/
import { isRecord } from "@simulatorlife/autodev-core";

import { commandResultContent } from "./command-result-content.ts";
import { type CommandResult, commandResultSchema } from "./commands-catalogue.ts";

type JsonRecord = Record<string, unknown>;

/**
The `_meta` key of a hosted receipt for a command still running.
*/
const HOSTED_COMMAND_META_KEY = "autodev/hosted-command";

// The scheduler bounds queueing plus execution by the approved definition.
// Allow the executor's bounded process-tree/output settlement to finish.
const COMMAND_SETTLEMENT_ALLOWANCE_MS = 30_000;

interface HostedCommandRun {
    readonly status: "working" | "settled";
    readonly taskId: string;
    /**
  When the backend created the run's task, as epoch milliseconds.
  */
    readonly createdAt: number;
}

/**
What a hosted caller can know about a run: how long it has run and, while it
is still in progress, its scheduling phase as the backend last reported it
and the approved deadline that bounds how long it may legitimately run.
*/
interface HostedCommandProgress {
    readonly elapsedMs: number;
    readonly phase?: string;
    readonly deadlineMs?: number;
}

/**
The metadata the pool attaches to every hosted reply it serves through a
native task, naming the one run the reply belongs to.
*/
export function hostedCommandMeta(
    { status, taskId, createdAt }: HostedCommandRun,
    { elapsedMs, phase, deadlineMs }: HostedCommandProgress,
    submissionKey?: string
): JsonRecord {
    return {
        [HOSTED_COMMAND_META_KEY]: {
            status,
            taskId,
            ...(submissionKey !== undefined && { idempotencyKey: submissionKey }),
            createdAt,
            elapsedMs: Math.round(elapsedMs),
            ...(phase !== undefined && { phase }),
            ...(deadlineMs !== undefined && { deadlineMs })
        }
    };
}

/**
The answer to a hosted call whose command is still running: a `running`
command result, not an error, because ChatGPT raises every `isError` result
as an `INVALID_ARGUMENT` runtime exception.
*/
export function hostedCommandRunningResult(tool: string, submissionKey: string, run: HostedCommandRun, progress: HostedCommandProgress): JsonRecord {
    const durationMs = Math.round(progress.elapsedMs);
    const snapshot: CommandResult = {
        commandId: tool,
        status: "running",
        exitCode: null,
        durationMs,
        stdout: "",
        stderr: "",
        outputTruncated: false,
        executionId: run.taskId,
        ...(progress.phase !== undefined && { progress: progress.phase }),
        ...(progress.deadlineMs !== undefined && { deadlineMs: progress.deadlineMs })
    };
    const deadline = progress.deadlineMs === undefined ? undefined : `stops at its approved ${Math.round(progress.deadlineMs / 1000)}s deadline`;
    const state = [`${Math.round(durationMs / 1000)}s`, `task ${run.taskId}`, progress.phase, deadline].filter(Boolean).join("; ");
    return {
        content: [
            {
                type: "text",
                text:
                    `commands__${tool} is still running (${state}). It continues without this request. ` +
                    `Use execution_get, execution_result, or execution_cancel (or native tasks/get, tasks/result, or tasks/cancel) with executionId ${JSON.stringify(run.taskId)} to inspect, collect, or cancel this run; ` +
                    `repeating idempotencyKey ${JSON.stringify(submissionKey)} returns this receipt without starting a second run. Do not report a result until one is returned.`
            }
        ],
        structuredContent: snapshot,
        _meta: hostedCommandMeta(run, progress, submissionKey)
    };
}

/**
Deliver the exact native terminal result while adding hosted rejoin identity.
*/
export function hostedCommandSettledResultResponse(
    id: string | number,
    result: JsonRecord,
    run: { readonly status: "settled"; readonly taskId: string; readonly createdAt: number },
    submissionKey: string
): JsonRecord {
    const meta = isRecord(result._meta) ? result._meta : {};
    const structured =
        isRecord(result.structuredContent) && commandResultSchema.safeParse(result.structuredContent).success
            ? { ...result.structuredContent, executionId: run.taskId }
            : result.structuredContent;
    return {
        jsonrpc: "2.0",
        id,
        result: {
            ...result,
            ...(structured !== undefined && { structuredContent: structured }),
            _meta: {
                ...meta,
                ...hostedCommandMeta(run, { elapsedMs: Math.max(0, Date.now() - run.createdAt) }, submissionKey)
            }
        }
    };
}

/**
Prompt receipt for a repeated submission key whose terminal result is not
available. It never starts a second run and never claims the outcome.
*/
export function hostedCommandSettledReceiptResult(
    tool: string,
    submissionKey: string,
    run: HostedCommandRun,
    elapsedMs: number,
    flags: { readonly notAdmitted?: true; readonly uncertain?: true; readonly resultExpired?: true } = {}
): JsonRecord {
    const durationMs = Math.max(0, Math.round(elapsedMs));
    const detail = flags.resultExpired
        ? "terminal result expired"
        : flags.notAdmitted
          ? "did not start before native admission"
          : flags.uncertain
            ? "ended with an uncertain outcome"
            : "has already settled";
    const snapshot: CommandResult = {
        commandId: tool,
        status: "settled",
        exitCode: null,
        durationMs,
        stdout: "",
        stderr: "",
        outputTruncated: false,
        ...(flags.resultExpired && { resultExpired: true }),
        ...(flags.uncertain && { uncertain: true }),
        executionId: run.taskId
    };
    return {
        content: [
            {
                type: "text",
                text: flags.resultExpired
                    ? `commands__${tool} submission ${JSON.stringify(submissionKey)} still belongs to task ${run.taskId}, but its terminal result expired; ` +
                      "the result is no longer available and no second run was started. Use a new idempotencyKey for a deliberate new run."
                    : `commands__${tool} submission ${JSON.stringify(submissionKey)} already resolved to task ${run.taskId} (${detail}); ` +
                      "no second run was started. Retrieve its terminal outcome via execution_result or tasks/result with this executionId, " +
                      "or use a new idempotencyKey for a deliberate new run."
            }
        ],
        structuredContent: snapshot,
        _meta: hostedCommandMeta(run, { elapsedMs: durationMs }, submissionKey)
    };
}

/**
Deliver a Commands outcome to a hosted ChatGPT call as an ordinary result.
A command that ran and did not succeed is still a delivered, structured
outcome (`status`, exit code, bounded output), but ChatGPT raises every
`isError` result as an `INVALID_ARGUMENT` runtime exception, which hides it
and makes it indistinguishable from a transport or delivery failure. Only a
result that carries a valid command outcome is delivered this way; protocol
errors and anything else stay errors. Goal evidence and telemetry are
recorded from the backend's own result before this.
*/
export function hostedCommandOutcome(response: JsonRecord): JsonRecord {
    const result = isRecord(response.result) ? response.result : null;
    const command = commandResultSchema.safeParse(result?.structuredContent);
    if (!result || !command.success) return response;
    const hasContent = Array.isArray(result.content) && result.content.length > 0;
    if (hasContent && result.isError !== true) return response;
    return {
        ...response,
        result: {
            ...result,
            ...(!hasContent && {
                content: commandResultContent(command.data)
            }),
            ...(result.isError === true && { isError: false })
        }
    };
}

export function commandRequestTimeout(ordinaryTimeoutMs: number, approvedTimeoutMs: number | undefined): number {
    return approvedTimeoutMs === undefined ? ordinaryTimeoutMs : Math.max(ordinaryTimeoutMs, approvedTimeoutMs + COMMAND_SETTLEMENT_ALLOWANCE_MS);
}
