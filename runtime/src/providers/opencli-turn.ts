/**
OpenCLI's site adapters: the models each site offers, and the parsing of
what it answers.

The role turn itself is composed in `opencli-role.ts`. This module owns
only what both the turn and the model discovery share.
*/
import { isRecord } from "@simulatorlife/autodev-core";
import { OPENCLI_SITES, type OpencliSite } from "@simulatorlife/autodev-runtime/shared/provider-model-ids";
import type { ProviderPhaseTiming } from "@simulatorlife/autodev-runtime/telemetry/provider-phases";

type JsonRecord = Record<string, unknown>;

export type OpencliExec = (arguments_: readonly string[]) => Promise<JsonRecord[]>;

export interface OpencliReply {
    readonly response: string;
    readonly conversationId: string | null;
}

export interface OpencliSiteSpec {
    readonly site: OpencliSite;
    readonly models: readonly string[] | ((exec: OpencliExec) => Promise<string[]>);
}

export const GEMINI_REPLY_PREFIX = "💬 ";
export const GEMINI_THINKING_LEVELS = Object.freeze(["low", "medium", "high"]);
const GEMINI_CONVERSATION_PATTERN = /\/app\/([\w-]+)/u;
const JSON_FORMAT = ["-f", "json"] as const;

export const CHATGPT_MODELS = Object.freeze(["fast", "balanced", "advanced", "xhigh", "pro", "gpt-5.6-pro"]);

export const CHAT_MISMATCH = "CHAT_MISMATCH";

export function answeredIn(site: string, expected: string | null, reply: OpencliReply): OpencliReply {
    if (expected !== null && reply.conversationId !== null && reply.conversationId !== expected) {
        throw new OpencliCommandError(`${site} answered in chat ${reply.conversationId}, not ${expected}`, CHAT_MISMATCH, null);
    }
    return reply;
}

const SITE_AUTH_REQUIRED = "AUTH_REQUIRED";
export const OPENCLI_MODEL_UNAVAILABLE = "MODEL_UNAVAILABLE";
export const OPENCLI_NATIVE_INPUT_HIDDEN = "NATIVE_INPUT_HIDDEN";
const PRE_SUBMIT_CODES: ReadonlyMap<string, string> = new Map([
    ["PRE_SUBMIT_REJECTED", "PRE_SUBMIT_REJECTED"],
    ["PRE_SUBMIT_AUTH_REQUIRED", SITE_AUTH_REQUIRED],
    ["PRE_SUBMIT_MODEL_UNAVAILABLE", OPENCLI_MODEL_UNAVAILABLE],
    ["PRE_SUBMIT_NATIVE_INPUT_HIDDEN", OPENCLI_NATIVE_INPUT_HIDDEN]
]);

const CHATGPT_COMPOSER_REQUIRED =
    /^ChatGPT (?:ask|(?:model|tool|app) selection) requires a logged-in ChatGPT session with a visible composer\.(?:$|\s)/u;
const SITE_VERIFICATION_REQUIRED =
    /\b(?:human verification required|verify (?:that )?you are human|complete (?:the )?(?:human verification|security challenge|CAPTCHA))\b/iu;
const NATIVE_INPUT_HIDDEN_MESSAGE = /^Native input requires a visible browser page; input was not dispatched\.(?:$|\s)/u;

/**
The current OpenCLI guard sometimes arrives with the generic command error.
Its exact message is actionable, but only a typed pre-submit adapter receipt
can prove no work was submitted.
*/
export function isOpencliNativeInputHidden(error: OpencliCommandError): boolean {
    return error.code === OPENCLI_NATIVE_INPUT_HIDDEN || NATIVE_INPUT_HIDDEN_MESSAGE.test(error.message);
}

/**
An authentication refusal or an explicitly reported verification challenge
requires operator action. An unavailable ChatGPT composer is ambiguous: it
may indicate a login gate, verification page, or inaccessible UI.
*/
export function opencliOperatorAction(error: unknown): string | null {
    if (!(error instanceof OpencliCommandError)) return null;
    if (isOpencliNativeInputHidden(error)) {
        return "Select the intended provider tab and restore or uncover its browser window before retrying.";
    }
    if (error.code === SITE_AUTH_REQUIRED || SITE_VERIFICATION_REQUIRED.test(error.message)) {
        return "Open the provider's browser and complete any required sign-in or human verification yourself before retrying.";
    }
    if (CHATGPT_COMPOSER_REQUIRED.test(error.message)) {
        return "Inspect the provider's browser: the composer is unavailable. Complete any required sign-in or human verification yourself, and confirm the composer is visible before retrying.";
    }
    return null;
}

const GEMINI_MODEL_SELECTION_FAILURE =
    /Gemini model discovery returned no selectable models|Gemini model selection|Failed to open (?:Gemini )?model picker|model picker button was not found|Failed to click Gemini model picker|not found in picker menu/u;

export function isGeminiModelSelectionFailure(error: unknown): boolean {
    return (
        error instanceof OpencliCommandError &&
        error.settled !== false &&
        opencliOperatorAction(error) === null &&
        GEMINI_MODEL_SELECTION_FAILURE.test(error.message)
    );
}

const GEMINI_THINKING_SELECTION_FAILURE =
    /Could not select thinking level|--thinking must be one of|--thinking '[^']*' is not (?:currently )?available/u;

export function isGeminiThinkingSelectionFailure(error: unknown): boolean {
    return (
        error instanceof OpencliCommandError &&
        error.settled !== false &&
        opencliOperatorAction(error) === null &&
        GEMINI_THINKING_SELECTION_FAILURE.test(error.message)
    );
}

const GEMINI_MODEL_LIMIT = "MODEL_LIMIT";
const GEMINI_LIMITED_MODEL = /^Gemini model "([^"]+)" is out of usage/u;
const GEMINI_LIMIT_RESETS = /Limit resets ([A-Za-z]{3})[a-z]* (\d{1,2}), (\d{1,2}):(\d{2})\s*([AP]M)\b/iu;
const MONTHS = Object.freeze(["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]);
const GEMINI_RESET_HORIZON_MS = 45 * 24 * 60 * 60 * 1000;

function geminiLimitReset(month: string, day: string, hour12: number, minute: number, meridiem: string, now: number): string | null {
    const monthIndex = MONTHS.indexOf(month.toLowerCase());
    if (monthIndex === -1 || hour12 < 1 || hour12 > 12 || minute > 59) {
        return null;
    }
    const hour = (hour12 % 12) + (meridiem.toLowerCase() === "pm" ? 12 : 0);
    const at = (year: number) => new Date(year, monthIndex, Number(day), hour, minute).getTime();
    const year = new Date(now).getFullYear();
    const reset = [at(year), at(year + 1)].find((candidate) => candidate >= now && candidate - now <= GEMINI_RESET_HORIZON_MS);
    return reset === undefined ? null : new Date(reset).toISOString();
}

export function geminiModelLimit(error: unknown, now = Date.now()): OpencliCommandError | null {
    if (!(error instanceof OpencliCommandError) || error.code !== GEMINI_MODEL_LIMIT) {
        return null;
    }
    const model = GEMINI_LIMITED_MODEL.exec(error.message)?.[1];
    const resets = GEMINI_LIMIT_RESETS.exec(error.message);
    const resetsAt = resets ? geminiLimitReset(resets[1] ?? "", resets[2] ?? "", Number(resets[3]), Number(resets[4]), resets[5] ?? "", now) : null;
    return new OpencliCommandError(
        `Gemini usage limit reached${model ? ` for ${model}` : ""}${resetsAt ? `; resets at ${resetsAt}` : ""}`,
        GEMINI_MODEL_LIMIT,
        error.exitCode,
        {
            settled: error.settled,
            settlementReason: error.settlementReason,
            executionId: error.executionId
        }
    );
}

export function geminiConversationId(url: unknown): string | null {
    return typeof url === "string" ? (GEMINI_CONVERSATION_PATTERN.exec(url)?.[1] ?? null) : null;
}

export const OPENCLI_SITE_SPECS: Readonly<Record<OpencliSite, OpencliSiteSpec>> = {
    chatgpt: {
        site: "chatgpt",
        models: CHATGPT_MODELS
    },
    gemini: {
        site: "gemini",
        models: async (exec) => {
            const rows = await exec(["gemini", "models", ...JSON_FORMAT]);
            return rows.map((row) => (typeof row.model === "string" ? row.model.trim() : "")).filter((model) => model !== "");
        }
    }
};

for (const site of OPENCLI_SITES) {
    if (!Object.hasOwn(OPENCLI_SITE_SPECS, site)) {
        throw new Error(`opencli site ${site} has no adapter spec`);
    }
}

export interface OpencliCommandErrorOptions {
    readonly settled?: boolean | undefined;
    readonly settlementReason?: string | null | undefined;
    readonly executionId?: string | null | undefined;
    /**
  Where the failed turn spent its time, when the browser service measured it.
  */
    readonly phases?: ProviderPhaseTiming | null | undefined;
}

export class OpencliCommandError extends Error {
    readonly code: string;
    readonly exitCode: number | null;
    readonly settled: boolean | undefined;
    readonly settlementReason: string | null;
    readonly executionId: string | null;
    readonly phases: ProviderPhaseTiming | null;

    constructor(message: string, code: string, exitCode: number | null, options: OpencliCommandErrorOptions = {}) {
        super(message);
        this.name = "OpencliCommandError";
        this.code = code;
        this.exitCode = exitCode;
        this.settled = options.settled;
        this.settlementReason = options.settlementReason ?? null;
        this.executionId = options.executionId ?? null;
        this.phases = options.phases ?? null;
    }
}

function stringField(record: JsonRecord, ...keys: string[]): string | null {
    for (const key of keys) {
        const value = record[key];
        if (typeof value === "string" && value.trim()) return value;
    }
    return null;
}

export function parseOpencliOutput(stdout: string, exitCode: number | null): JsonRecord[] {
    const trimmed = stdout.trim();
    let envelope: unknown;
    try {
        envelope = JSON.parse(trimmed.slice(trimmed.indexOf("{")));
    } catch {
        throw new OpencliCommandError(
            `opencli returned no JSON result (exit ${exitCode ?? "signal"}): ${trimmed.slice(-500) || "empty output"}`,
            "INVALID_OUTPUT",
            exitCode
        );
    }
    if (!isRecord(envelope)) {
        throw new OpencliCommandError("opencli returned a non-object result", "INVALID_OUTPUT", exitCode);
    }
    if (envelope.ok !== true) {
        const error = isRecord(envelope.error) ? envelope.error : {};
        const message = stringField(error, "message") ?? "opencli command failed";
        const hint = stringField(error, "hint");
        const reportedCode = stringField(error, "code") ?? "COMMAND_EXEC";
        const preSubmitCode = PRE_SUBMIT_CODES.get(reportedCode);
        const code = preSubmitCode ?? reportedCode;
        const status = typeof error.exitCode === "number" ? error.exitCode : exitCode;
        const action = opencliOperatorAction(new OpencliCommandError(message, code, status));
        const detail = [hint, action].filter(Boolean).join(" ");
        throw new OpencliCommandError(detail ? `${message} (${detail})` : message, code, status, {
            ...(error.outcome === "unknown"
                ? { settled: false, settlementReason: "cleanup_unverified" }
                : preSubmitCode === undefined
                  ? {}
                  : { settled: true, settlementReason: "rejected_before_start" })
        });
    }
    const data = Array.isArray(envelope.data) ? envelope.data : [envelope.data];
    return data.filter(isRecord);
}

export function replyFromRow(row: JsonRecord): Pick<OpencliReply, "response" | "conversationId"> {
    const response = stringField(row, "response");
    if (response === null) {
        throw new OpencliCommandError("opencli returned an empty reply", "EMPTY_RESPONSE", null);
    }
    return {
        response,
        conversationId: stringField(row, "conversationId", "conversation_id")
    };
}
