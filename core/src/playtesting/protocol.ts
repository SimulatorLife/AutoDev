/**
JSON-RPC v1 envelope schemas for the Core-owned game-adapter contract.

The protocol is intentionally stricter than JSON-RPC 2.0: a fresh
`expectedRevision` must accompany every `submit_step`, the adapter may only
answer with the closed `error.code` vocabulary below, and a missing
`advertise_capabilities` call is treated as protocol violation rather than
as a successful but unspecified session.

Each wire shape is one zod schema, and its TypeScript type is inferred from
that schema, so the type a caller narrows to cannot drift from the shape
that is enforced. The `assert*` validators throw `TypeError` with a
single-line reason -- the message of the first rejected field -- so the
Runtime can log them verbatim; they never return a permissive
`{ valid: false }` that a downstream caller could silently drop.
*/

import { z } from "zod";

import { SHA256_PATTERN } from "../shared/sha256.ts";
import {
    PLAYTESTS_ADAPTER_APPLICATION_ERROR_CODES,
    PLAYTESTS_ADAPTER_DEFAULT_QUOTAS,
    PLAYTESTS_ADAPTER_ERROR_CODES,
    PLAYTESTS_ADAPTER_METHODS,
    PLAYTESTS_ADAPTER_NOTIFICATIONS,
    PLAYTESTS_GAME_MODES,
    PLAYTESTS_LOCATOR_KINDS,
    PLAYTESTS_MINIPXI_ENJ_MAX,
    PLAYTESTS_MINIPXI_ENJ_MIN,
    PLAYTESTS_OPTIONAL_ADAPTER_METHODS,
    PLAYTESTS_PROTOCOL_VERSION
} from "./types.ts";

const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

const APPLICATION_ERROR_CODES = new Set<number>(Object.values(PLAYTESTS_ADAPTER_APPLICATION_ERROR_CODES));

const EPISODE_DISPOSITIONS = ["unchanged", "aborted", "unknown"] as const;

/**
Throw the first rejected field's message as the validator's single-line `TypeError`.
*/
function assertSchema(schema: z.ZodType, value: unknown): void {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new TypeError(parsed.error.issues[0]?.message ?? "Value does not match the game-adapter protocol.");
}

function objectError(notObject: string, unknownField: string): (issue: { readonly code?: string }) => string {
    return (issue) => (issue.code === "unrecognized_keys" ? unknownField : notObject);
}

function jsonRpcVersionSchema(envelope: string) {
    return z.literal("2.0", { error: `${envelope} must carry jsonrpc === "2.0".` });
}

function requestIdSchema(message: string) {
    return z.string({ error: message }).regex(REQUEST_ID_PATTERN, { error: message });
}

function nonEmptyStringSchema(message: string) {
    return z.string({ error: message }).min(1, { error: message });
}

function nonNegativeIntegerSchema(message: string) {
    return z.int({ error: message }).nonnegative({ error: message });
}

function plainObjectSchema(message: string) {
    return z.record(z.string(), z.unknown(), { error: message }).readonly();
}

function hasUniqueEntries(entries: readonly unknown[]): boolean {
    return new Set(entries).size === entries.length;
}

/**
A strict, single JSON-RPC v1 request envelope (never a batch); protocol request IDs are unique strings.
*/
export const playtestJsonRpcRequestSchema = z
    .strictObject(
        {
            jsonrpc: jsonRpcVersionSchema("JSON-RPC request"),
            id: requestIdSchema("JSON-RPC request id must be a bounded non-empty string."),
            method: z.enum(PLAYTESTS_ADAPTER_METHODS, {
                error: (issue) => `JSON-RPC method must be one of ${PLAYTESTS_ADAPTER_METHODS.join(", ")}; received ${String(issue.input)}.`
            }),
            params: plainObjectSchema("JSON-RPC params must be a plain object.")
        },
        {
            error: objectError(
                "JSON-RPC request must be a plain object; batch arrays are unsupported.",
                "JSON-RPC request contains an unsupported envelope field."
            )
        }
    )
    .readonly();

export type PlaytestJsonRpcRequest = z.infer<typeof playtestJsonRpcRequestSchema>;

/**
A JSON-RPC notification; no `id` means no response may be emitted.
*/
export const playtestJsonRpcNotificationSchema = z
    .strictObject(
        {
            jsonrpc: jsonRpcVersionSchema("JSON-RPC notification"),
            method: z.enum(PLAYTESTS_ADAPTER_NOTIFICATIONS, { error: "JSON-RPC notification method must be game.event or game.progress." }),
            params: plainObjectSchema("JSON-RPC notification params must be a plain object.")
        },
        {
            error: objectError("JSON-RPC notification must be a plain object.", "JSON-RPC notification must not carry an id or unknown field.")
        }
    )
    .readonly();

export type PlaytestJsonRpcNotification = z.infer<typeof playtestJsonRpcNotificationSchema>;

const SUCCESS_SHAPE_MESSAGE = "JSON-RPC success must contain only jsonrpc, id, and result.";

/**
A JSON-RPC v1 success response envelope.
*/
export const playtestJsonRpcSuccessSchema = z
    .strictObject(
        {
            jsonrpc: jsonRpcVersionSchema("JSON-RPC success"),
            id: requestIdSchema("JSON-RPC success id must be a bounded non-empty string."),
            result: z.unknown().optional()
        },
        { error: SUCCESS_SHAPE_MESSAGE }
    )
    .refine((value) => "result" in value, { error: "JSON-RPC success must include a `result` field." })
    .readonly();

export type PlaytestJsonRpcSuccess = z.infer<typeof playtestJsonRpcSuccessSchema>;

/**
The disposition an application error declares for the episode it interrupted.
*/
export const playtestAdapterErrorDataSchema = z
    .strictObject(
        {
            category: nonEmptyStringSchema("Application error category and retryable fields are invalid."),
            retryable: z.boolean({ error: "Application error category and retryable fields are invalid." }),
            episodeDisposition: z.enum(EPISODE_DISPOSITIONS, { error: "Application error episodeDisposition is invalid." })
        },
        { error: "Application error data must declare category, retryable, and episodeDisposition." }
    )
    .readonly();

export type PlaytestAdapterErrorData = z.infer<typeof playtestAdapterErrorDataSchema>;

const ERROR_SHAPE_MESSAGE = "JSON-RPC error must contain only jsonrpc, id, and error.";

const ERROR_CODE_MESSAGE = `JSON-RPC error code must be one of ${PLAYTESTS_ADAPTER_ERROR_CODES.join(", ")}.`;

const playtestJsonRpcErrorBodySchema = z
    .strictObject(
        {
            code: z.literal(PLAYTESTS_ADAPTER_ERROR_CODES, { error: ERROR_CODE_MESSAGE }),
            message: nonEmptyStringSchema("JSON-RPC error message must be a non-empty string."),
            data: z.unknown().optional()
        },
        { error: "JSON-RPC error envelope must contain code, message, and optional data." }
    )
    .readonly();

/**
A JSON-RPC v1 error response envelope. Standard JSON-RPC codes may carry any
`data`; the game-adapter application codes must keep their request id and
declare their disposition through `PlaytestAdapterErrorData`.
*/
export const playtestJsonRpcErrorSchema = z
    .strictObject(
        {
            jsonrpc: jsonRpcVersionSchema("JSON-RPC error"),
            id: requestIdSchema("JSON-RPC error id must be a bounded string or null.").nullable(),
            error: playtestJsonRpcErrorBodySchema
        },
        { error: ERROR_SHAPE_MESSAGE }
    )
    .superRefine((value, context) => {
        if (!APPLICATION_ERROR_CODES.has(value.error.code)) return;
        if (value.id === null) {
            context.addIssue({ code: "custom", message: "Game-adapter application errors must retain their request id.", path: ["id"] });
            return;
        }
        const [issue] = playtestAdapterErrorDataSchema.safeParse(value.error.data).error?.issues ?? [];
        if (issue) context.addIssue({ code: "custom", message: issue.message, path: ["error", "data", ...issue.path] });
    })
    .readonly();

export type PlaytestJsonRpcError = z.infer<typeof playtestJsonRpcErrorSchema>;

export type PlaytestJsonRpcResponse = PlaytestJsonRpcSuccess | PlaytestJsonRpcError;

/**
Validate a strict, single JSON-RPC v1 request envelope (never a batch).
*/
export function assertPlaytestJsonRpcRequest(value: unknown): asserts value is PlaytestJsonRpcRequest {
    assertSchema(playtestJsonRpcRequestSchema, value);
}

/**
Validate a JSON-RPC notification with no id and no response.
*/
export function assertPlaytestJsonRpcNotification(value: unknown): asserts value is PlaytestJsonRpcNotification {
    assertSchema(playtestJsonRpcNotificationSchema, value);
}

/**
Validate a JSON-RPC v1 success response envelope.
*/
export function assertPlaytestJsonRpcSuccess(value: unknown): asserts value is PlaytestJsonRpcSuccess {
    assertSchema(playtestJsonRpcSuccessSchema, value);
}

/**
Validate a JSON-RPC v1 error response envelope and application disposition.
*/
export function assertPlaytestJsonRpcError(value: unknown): asserts value is PlaytestJsonRpcError {
    assertSchema(playtestJsonRpcErrorSchema, value);
}

/**
Validate exactly one JSON-RPC v1 result or error response.
*/
export function assertPlaytestJsonRpcResponse(value: unknown): asserts value is PlaytestJsonRpcResponse {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new TypeError("JSON-RPC response must be a plain object.");
    }
    if ("result" in value && "error" in value) {
        throw new TypeError("JSON-RPC response must not contain both result and error.");
    }
    assertSchema("error" in value ? playtestJsonRpcErrorSchema : playtestJsonRpcSuccessSchema, value);
}

function uniqueCapabilityListSchema<Entry extends z.ZodType>(field: string, entry: (invalid: string) => Entry) {
    const invalid = `Capability advertisement ${field} must be a non-empty valid array.`;
    return z
        .array(entry(invalid), { error: invalid })
        .min(1, { error: invalid })
        .refine(hasUniqueEntries, { error: `Capability advertisement ${field} must not contain duplicates.` })
        .readonly();
}

function schemaHashSchema(field: string) {
    const message = `Capability advertisement ${field} must be a SHA-256 hex digest.`;
    return z.string({ error: message }).regex(SHA256_PATTERN, { error: message });
}

function jsonSchemaObjectSchema(field: string) {
    return plainObjectSchema(`Capability advertisement ${field} must be a JSON Schema object.`);
}

function quotaSchema(key: Exclude<keyof typeof PLAYTESTS_ADAPTER_DEFAULT_QUOTAS, "cancelGraceMs">) {
    const maximum = PLAYTESTS_ADAPTER_DEFAULT_QUOTAS[key];
    const message = `Capability advertisement quota ${key} must be between 1 and ${String(maximum)}.`;
    return z.int({ error: message }).min(1, { error: message }).max(maximum, { error: message });
}

/**
Adapter quotas are negotiated before reset and may not exceed v1 defaults.
*/
const playtestAdapterQuotasSchema = z
    .strictObject(
        {
            maxMessageBytes: quotaSchema("maxMessageBytes"),
            maxQueuedRequests: quotaSchema("maxQueuedRequests"),
            ordinaryCallTimeoutMs: quotaSchema("ordinaryCallTimeoutMs"),
            resetReplayTimeoutMs: quotaSchema("resetReplayTimeoutMs")
        },
        { error: "Capability advertisement quotas must match the v1 quota schema." }
    )
    .readonly();

export type PlaytestAdapterQuotas = z.infer<typeof playtestAdapterQuotasSchema>;

const DETERMINISTIC_VALUES_MESSAGE = "Capability advertisement deterministic guarantee values are invalid.";

/**
The complete, exact v1 capability advertisement returned by the first `game.capabilities` call.
*/
export const playtestCapabilityAdvertisementSchema = z
    .strictObject(
        {
            protocolVersion: z.literal(PLAYTESTS_PROTOCOL_VERSION, { error: "Capability advertisement protocolVersion must be exactly 1." }),
            schemaHashAlgorithm: z.literal("sha256-canonical-json-v1", {
                error: "Capability advertisement schemaHashAlgorithm must be sha256-canonical-json-v1."
            }),
            engineBuild: nonEmptyStringSchema("Capability advertisement engineBuild must be non-empty."),
            modes: uniqueCapabilityListSchema("modes", (invalid) => z.enum(PLAYTESTS_GAME_MODES, { error: invalid })),
            scenarioIds: uniqueCapabilityListSchema("scenarioIds", nonEmptyStringSchema),
            observationSchema: jsonSchemaObjectSchema("observationSchema"),
            actionSchema: jsonSchemaObjectSchema("actionSchema"),
            eventSchema: jsonSchemaObjectSchema("eventSchema"),
            observationSchemaHash: schemaHashSchema("observationSchemaHash"),
            actionSchemaHash: schemaHashSchema("actionSchemaHash"),
            eventSchemaHash: schemaHashSchema("eventSchemaHash"),
            optionalOperations: z
                .array(z.enum(PLAYTESTS_OPTIONAL_ADAPTER_METHODS, { error: "Capability advertisement lists an unknown optional operation." }), {
                    error: "Capability advertisement optionalOperations must be an array."
                })
                .refine(hasUniqueEntries, { error: "Capability advertisement optionalOperations must not contain duplicates." })
                .readonly(),
            quotas: playtestAdapterQuotasSchema,
            deterministic: z
                .strictObject(
                    {
                        seededRuns: z.boolean({ error: DETERMINISTIC_VALUES_MESSAGE }),
                        rngVersion: nonEmptyStringSchema(DETERMINISTIC_VALUES_MESSAGE).nullable(),
                        traceReplayable: z.boolean({ error: DETERMINISTIC_VALUES_MESSAGE })
                    },
                    { error: "Capability advertisement deterministic guarantees are invalid." }
                )
                .refine((guarantees) => !guarantees.seededRuns || guarantees.rngVersion !== null, {
                    error: "Seeded deterministic runs must name the RNG version."
                })
                .readonly()
        },
        { error: "Capability advertisement must match the complete v1 schema." }
    )
    .readonly();

export type PlaytestCapabilityAdvertisement = z.infer<typeof playtestCapabilityAdvertisementSchema>;

/**
A JSON Schema document an adapter advertises for its observations, actions or events.
*/
export type PlaytestJsonSchema = PlaytestCapabilityAdvertisement["observationSchema"];

/**
Validate the complete, exact v1 capability negotiation payload.
*/
export function assertPlaytestCapabilityAdvertisement(value: unknown): asserts value is PlaytestCapabilityAdvertisement {
    assertSchema(playtestCapabilityAdvertisementSchema, value);
}

/**
A single structured evidence locator: the only way a review, finding or
comparison can refer to evidence. The schema rejects any locator whose
`kind` is outside the closed vocabulary, whose `id` is empty, or whose
numeric sub-fields are not non-negative integers; this is the first line of
defence against nonexistent/irrelevant locators becoming "verified".
Episode and event locators carry the optional sub-range fields.
*/
export const playtestEvidenceLocatorSchema = z
    .object(
        {
            kind: z.enum(PLAYTESTS_LOCATOR_KINDS, {
                error: (issue) => `Evidence locator kind must be one of ${PLAYTESTS_LOCATOR_KINDS.join(", ")}; received ${String(issue.input)}.`
            }),
            id: nonEmptyStringSchema("Evidence locator id must be a non-empty string."),
            step: nonNegativeIntegerSchema("Evidence locator step must be a non-negative integer.").exactOptional(),
            revision: nonNegativeIntegerSchema("Evidence locator revision must be a non-negative integer.").exactOptional(),
            frameIndex: nonNegativeIntegerSchema("Evidence locator frameIndex must be a non-negative integer.").exactOptional(),
            phaseId: nonEmptyStringSchema("Evidence locator phaseId must be a non-empty string when present.").exactOptional()
        },
        { error: "Evidence locator must be a plain object." }
    )
    .readonly();

export type PlaytestEvidenceLocator = z.infer<typeof playtestEvidenceLocatorSchema>;

/**
Validate a structured evidence locator.
*/
export function assertPlaytestEvidenceLocator(value: unknown): asserts value is PlaytestEvidenceLocator {
    assertSchema(playtestEvidenceLocatorSchema, value);
}

/**
Normalise a candidate native miniPXI Likert value. Returns the value when
it is an integer in the closed `[-3, 3]` range, otherwise returns `null`
and a stable reason so the caller can record missingness honestly.
*/
export function normaliseMiniPxiEnjValue(value: unknown): {
    value: number | null;
    missingReason: "missing-ENJ" | "wrong-instrument" | null;
} {
    if (value === null || value === undefined) {
        return { value: null, missingReason: "missing-ENJ" };
    }
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < PLAYTESTS_MINIPXI_ENJ_MIN || value > PLAYTESTS_MINIPXI_ENJ_MAX) {
        return { value: null, missingReason: "wrong-instrument" };
    }
    return { value, missingReason: null };
}

/**
Stable schema version for diagnostic output.
*/
export { PLAYTESTS_SCHEMA_VERSION as PLAYTESTS_CURRENT_PROTOCOL_VERSION } from "./types.ts";
