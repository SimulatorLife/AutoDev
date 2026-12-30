/**
The authenticated local Commands transport's private hosted submission
operations. These are not MCP tools: the gateway uses the existing native
task-store authority before forwarding a native task and after its result.
*/
import { ResultSchema, TaskSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import {
    COMMAND_ID_PATTERN,
    type DurableCommandTaskStore,
    hostedNativeRequestId,
    isHostedNativeRequestId,
    SUBMISSION_ID
} from "./command-task-store.ts";

export const COMMANDS_SERVICE_RECOVERY_METHOD = "autodev.commands/hostedRecovery";
export const COMMANDS_SERVICE_RECOVERY_ID_PREFIX = "autodev.commands.recovery:";
const submissionId = z.string().regex(SUBMISSION_ID);
const commandId = z.string().regex(COMMAND_ID_PATTERN);
const requestId = z.string().max(128).refine(isHostedNativeRequestId);

export const commandsServiceRecoveryRequestSchema = z.discriminatedUnion("operation", [
    z.strictObject({ operation: z.literal("prepare"), submissionId, commandId }),
    z.strictObject({ operation: z.literal("reject"), submissionId }),
    z
        .strictObject({ operation: z.literal("register"), submissionId, requestId })
        .refine((value) => value.requestId === hostedNativeRequestId(value.submissionId)),
    z.strictObject({ operation: z.literal("forget"), requestId }),
    z.strictObject({ operation: z.literal("recover"), submissionId, commandId }),
    z.strictObject({ operation: z.literal("acknowledge"), submissionId, commandId })
]);
export type CommandsServiceRecoveryRequest = z.infer<typeof commandsServiceRecoveryRequestSchema>;

const recoveryReceiptSchema = z
    .strictObject({
        task: TaskSchema,
        result: ResultSchema.optional(),
        admissionPending: z.literal(true).optional(),
        notAdmitted: z.literal(true).optional(),
        /**
        The native record passed its retention window. Its terminal output is
        never served again, and the expiry is reported rather than inferred.
        */
        expired: z.literal(true).optional(),
        /**
        The moment the terminal result stops being served.
        */
        expiresAt: z.number().optional()
    })
    .nullable();

export const commandsServiceRecoveryResponseSchema = z.discriminatedUnion("operation", [
    z.strictObject({ operation: z.enum(["prepare", "reject", "register", "forget", "acknowledge"]) }),
    z.strictObject({ operation: z.literal("recover"), receipt: recoveryReceiptSchema })
]);
export type CommandsServiceRecoveryResponse = z.infer<typeof commandsServiceRecoveryResponseSchema>;

export function isCommandsServiceRecoveryId(id: unknown): id is string {
    return (
        typeof id === "string" &&
        id.startsWith(COMMANDS_SERVICE_RECOVERY_ID_PREFIX) &&
        SUBMISSION_ID.test(id.slice(COMMANDS_SERVICE_RECOVERY_ID_PREFIX.length))
    );
}

export function executeCommandsServiceRecovery(
    store: DurableCommandTaskStore,
    request: CommandsServiceRecoveryRequest
): CommandsServiceRecoveryResponse {
    switch (request.operation) {
        case "prepare": {
            store.prepareHostedSubmission(request.submissionId, request.commandId);
            break;
        }
        case "reject": {
            store.rejectHostedSubmission(request.submissionId);
            break;
        }
        case "register": {
            store.registerHostedSubmission(request.requestId, request.submissionId);
            break;
        }
        case "forget": {
            store.forgetHostedSubmission(request.requestId);
            break;
        }
        case "recover": {
            return { operation: request.operation, receipt: store.recoverHostedTask(request.submissionId, request.commandId) };
        }
        case "acknowledge": {
            store.acknowledgeHostedSettlement(request.submissionId, request.commandId);
            break;
        }
    }
    return { operation: request.operation };
}
