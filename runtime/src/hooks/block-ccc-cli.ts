import { readFileSync } from "node:fs";

import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";

import { logPreToolUseDenial } from "./hook-log.ts";
import { extractHookContext, extractHookToolCall, formatPreToolUseDenyResponse, parseHookPayload } from "./hook-payload.ts";

export const REDIRECTION_MESSAGE = `Direct CLI execution of 'ccc' is blocked by policy.
Do NOT run 'ccc' commands in bash or terminal.
Instead:
1. Use the 'cocoindex-code' MCP server tool: \`tools.mcp__cocoindex_code__search\` (or \`cocoindex-code/search\` in standard MCP).
2. The MCP search tool automatically maintains and updates the index before querying (\`refresh_index: true\` by default) — you do not need to run 'ccc index'.
3. For details on tool parameters and semantic search capabilities, consult the 'ccc' skill.`;

const CCC_TOKEN = /(?:^|[\s/;|&`('"=])ccc(?:\s|$|['";|&`)])/;
const ENV_ASSIGNMENT = /^[A-Za-z_]\w*=(?:[^\s"'\\]+|"[^"]*"|'[^']*')\s*/;
const COMMAND_WRAPPER = /^(?:sudo|exec|nohup|time|xargs|env|eval|command|builtin)\s+(\S.*)$/;
const FIRST_WORD = /^(\S+)/;
const DELIMITER_END = /[\s;&|()]/;

/**
The shell's own separators, as the characters that end one command.

A separator only ends a command where the shell would read one: inside a
quoted string, a heredoc body or a command substitution it is text. The
split used to ignore that, so an `rg` pattern like
`'CodeGraph|CocoIndex|ccc|LSP MCP'` was read as three commands -- `rg
-n -i 'CodeGraph`, `CocoIndex` and `ccc` -- and the third was blocked as a
`ccc` invocation. A search for the word `ccc` was the one search the policy
forbade.
*/
const SEGMENT_SEPARATORS = new Set([";", "\n", "|", "&", "(", ")"]);

/**
The characters that open or close a quoted string.
*/
const QUOTE_CHARACTERS: ReadonlySet<string> = new Set(["'", '"', "`"]);

/**
The quote state after one character of a quoted string was read.
*/
interface QuoteStep {
    readonly quote: string | null;
    readonly index: number;
}

/**
The delimiter of a heredoc, and the index just past it.
*/
interface HeredocOpening {
    readonly delimiter: string;
    readonly nextIndex: number;
}

/**
Read one character inside a quoted string.

An escaped character is read as two, so the quote it might carry does not
close the string.
*/
function stepQuotedCharacter(command: string, index: number, quote: string): QuoteStep {
    const ch = command[index]!;
    if (ch === "\\" && quote !== "'") return { quote, index: index + 2 };
    if (ch === quote) return { quote: null, index: index + 1 };
    return { quote, index: index + 1 };
}

/**
Whether a heredoc opens at `index`.
*/
function hasHeredocOpening(command: string, index: number): boolean {
    return command[index] === "<" && command[index + 1] === "<";
}

/**
Read the delimiter of a heredoc, and the index just past it.

The delimiter may be quoted, in which case it runs to the closing quote; an
unquoted one runs to the first character the shell would read as a separator.
*/
function readHeredocOpening(command: string, index: number): HeredocOpening | null {
    let cursor = index + 2;
    if (command[cursor] === "-") cursor += 1;
    while (command[cursor] === " " || command[cursor] === "\t") cursor += 1;
    const quoteChar = command[cursor];
    let delimiter = "";
    if (quoteChar === '"' || quoteChar === "'") {
        cursor += 1;
        while (cursor < command.length && command[cursor] !== quoteChar) {
            delimiter += command[cursor];
            cursor += 1;
        }
        cursor += 1;
    } else {
        while (cursor < command.length && !DELIMITER_END.test(command[cursor]!)) {
            delimiter += command[cursor];
            cursor += 1;
        }
    }
    if (!delimiter) return null;
    return { delimiter, nextIndex: cursor };
}

/**
The offset of the end of a heredoc body: the start of the delimiter line, or
the end of the command when the delimiter never appears.
*/
function findHeredocBodyEnd(command: string, bodyStart: number, delimiter: string): number {
    let lineStart = bodyStart + 1;
    while (lineStart <= command.length) {
        const lineEnd = command.indexOf("\n", lineStart);
        const line = command.slice(lineStart, lineEnd === -1 ? command.length : lineEnd);
        if (line.trim() === delimiter) return lineStart;
        if (lineEnd === -1) return command.length;
        lineStart = lineEnd + 1;
    }
    return command.length;
}

/**
Mask the body of a heredoc with spaces.
*/
function maskHeredocBody(masked: string[], bodyStart: number, bodyEnd: number): void {
    for (let position = bodyStart + 1; position < bodyEnd; position += 1) {
        if (masked[position] !== "\n") masked[position] = " ";
    }
}

/**
The index the scan continues at after a heredoc was masked.
*/
interface MaskedHeredoc {
    readonly nextIndex: number;
}

/**
Mask the heredoc that opens at the given index, if one opens there.

A here-string carries a word rather than a block, so it is skipped without
masking.
*/
function maskHeredocAt(command: string, masked: string[], index: number): MaskedHeredoc | null {
    if (!hasHeredocOpening(command, index)) return null;
    if (command[index + 2] === "<") return { nextIndex: index + 3 };
    const opening = readHeredocOpening(command, index);
    if (!opening) return { nextIndex: index + 2 };
    const bodyStart = command.indexOf("\n", opening.nextIndex);
    if (bodyStart === -1) return { nextIndex: opening.nextIndex };
    const bodyEnd = findHeredocBodyEnd(command, bodyStart, opening.delimiter);
    maskHeredocBody(masked, bodyStart, bodyEnd);
    return { nextIndex: bodyEnd };
}

/**
Mask the body of every heredoc with spaces.

A heredoc body is data, not commands: `cat <<'EOF' ... ccc ... EOF` runs
`cat` and nothing else. Masking it keeps the body's separators and words out
of the segment scan, so a body that mentions `ccc` cannot be read as an
invocation.
*/
export function maskHeredocBodies(command: string): string {
    const masked = command.split("");
    let quote: string | null = null;
    let index = 0;
    while (index < command.length) {
        if (quote) {
            const step = stepQuotedCharacter(command, index, quote);
            quote = step.quote;
            index = step.index;
            continue;
        }
        const ch = command[index]!;
        if (ch === "\\") {
            index += 2;
            continue;
        }
        if (QUOTE_CHARACTERS.has(ch)) {
            quote = ch;
            index += 1;
            continue;
        }
        const heredoc = maskHeredocAt(command, masked, index);
        index = heredoc === null ? index + 1 : heredoc.nextIndex;
    }
    return masked.join("");
}

/**
Split a shell command into the commands the shell would run separately.

The separators are the shell's own, read outside quotes and outside command
substitutions: a `|` inside a quoted pattern is a character of the pattern,
not a pipe between two commands.
*/
/**
Read one character inside a quoted string of a command segment.

The quote state and the segment text are returned so the caller can continue
the scan where the character left it.
*/
function readQuotedSegmentCharacter(
    command: string,
    index: number,
    quote: string
): { readonly character: string; readonly quote: string | null; readonly index: number } {
    const character = command[index]!;
    return { character, quote: character === quote ? null : quote, index: index + 1 };
}

/**
Read one character of a command substitution.

A substitution is data, not commands: its separators and words belong to the
substituted text, so the scan continues inside it until it closes.
*/
function readCommandSubstitutionCharacter(
    command: string,
    index: number,
    substitutionDepth: number
): { readonly index: number; readonly substitutionDepth: number } {
    const isClosing = command[index] === ")";
    return { index: index + 1, substitutionDepth: isClosing ? substitutionDepth - 1 : substitutionDepth };
}

export function splitShellSegments(command: string): string[] {
    const masked = maskHeredocBodies(command);
    const segments: string[] = [];
    let current = "";
    let quote: string | null = null;
    let isEscaped = false;
    let substitutionDepth = 0;
    let index = 0;

    const push = (): void => {
        const trimmed = current.trim();
        if (trimmed.length > 0) segments.push(trimmed);
        current = "";
    };

    while (index < masked.length) {
        const ch = masked[index]!;
        if (isEscaped) {
            current += ch;
            isEscaped = false;
            index += 1;
            continue;
        }
        if (ch === "\\" && quote !== "'") {
            current += ch;
            isEscaped = true;
            index += 1;
            continue;
        }
        if (quote) {
            const step = readQuotedSegmentCharacter(masked, index, quote);
            current += step.character;
            quote = step.quote;
            index = step.index;
            continue;
        }
        if (["'", '"', "`"].includes(ch)) {
            quote = ch;
            current += ch;
            index += 1;
            continue;
        }
        if (ch === "$" && masked[index + 1] === "(") {
            substitutionDepth += 1;
            current += "$(";
            index += 2;
            continue;
        }
        if (substitutionDepth > 0) {
            const step = readCommandSubstitutionCharacter(masked, index, substitutionDepth);
            current += ch;
            index = step.index;
            substitutionDepth = step.substitutionDepth;
            continue;
        }
        if (SEGMENT_SEPARATORS.has(ch)) {
            push();
            index += 1;
            continue;
        }
        current += ch;
        index += 1;
    }
    push();
    return segments;
}

/**
Strip leading `NAME=value` environment assignments from a command segment.
*/
function withoutEnvironmentAssignments(segment: string): string {
    let rest = segment;
    for (let assignment = ENV_ASSIGNMENT.exec(rest); assignment; assignment = ENV_ASSIGNMENT.exec(rest)) rest = rest.slice(assignment[0].length);
    return rest;
}

/**
The command word of a segment, without the quotes that may wrap it.
*/
function commandWord(segment: string): string {
    const match = FIRST_WORD.exec(segment);
    if (!match) return "";
    return match[1]!.replaceAll(/^["']|["']$/g, "");
}

export function isCccInvocation(command: string): boolean {
    if (!command || typeof command !== "string" || !CCC_TOKEN.test(command)) return false;

    for (const segment of splitShellSegments(command)) {
        let candidate = withoutEnvironmentAssignments(segment.trim());
        const wrapped = COMMAND_WRAPPER.exec(candidate);
        if (wrapped) candidate = wrapped[1]!.trim();
        const base = commandWord(candidate).split("/").pop() ?? "";
        if (base === "ccc") return true;
    }
    return false;
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type JsonObject = { [key: string]: JsonValue };

function extractCommandString(payload: JsonObject): string {
    const call = extractHookToolCall(payload);
    const toolName = (call?.toolName ?? "").toLowerCase().replaceAll(/[\s-]+/g, "_");
    const commandTools = new Set(["exec_command", "execcommand", "execute_command", "bash", "terminal", "run_command"]);
    if (!commandTools.has(toolName)) return "";

    const rawArguments = call?.toolInput;
    if (typeof rawArguments === "string") return rawArguments;
    if (!rawArguments || typeof rawArguments !== "object" || Array.isArray(rawArguments)) return "";
    const object = rawArguments as JsonObject;
    for (const key of ["cmd", "command", "exec", "input"]) {
        const value = object[key];
        if (typeof value === "string") return value;
        if (!value || typeof value !== "object" || Array.isArray(value)) continue;
        const nested = (value as JsonObject).cmd ?? (value as JsonObject).command;
        if (typeof nested === "string") return nested;
    }
    return "";
}

export function evaluatePreToolUse(rawInput: string): {
    blocked: boolean;
    reason?: string;
} {
    const parsed = parseHookPayload(rawInput) as JsonObject | null;
    if (!parsed) return { blocked: false };

    const command = extractCommandString(parsed);
    if (command && isCccInvocation(command)) {
        return { blocked: true, reason: REDIRECTION_MESSAGE };
    }
    return { blocked: false };
}

export function runBlockCccCli(raw = readFileSync(0, "utf8"), arguments_: readonly string[] = process.argv.slice(2)): number {
    const result = evaluatePreToolUse(raw);
    if (result.blocked) {
        const reason = result.reason ?? REDIRECTION_MESSAGE;
        const parsed = parseHookPayload(raw) as JsonObject | null;
        if (parsed) {
            const command = extractCommandString(parsed);
            const call = extractHookToolCall(parsed);
            const context = extractHookContext(parsed, process.env, arguments_);
            logPreToolUseDenial({
                hook: "block-ccc-cli",
                policy: "block-ccc-cli",
                origin: context.origin,
                role: context.role,
                model: context.model,
                session: context.sessionId,
                turn: context.turnId,
                tool: call?.toolName ?? null,
                reason,
                toolInput: command ? { cmd: command } : undefined
            });
        }
        writeErrorLine(reason);
        process.stdout.write(`${formatPreToolUseDenyResponse(reason)}\n`);
        return 2;
    }
    return 0;
}

function setExitCode(exitCode: number): void {
    process.exitCode = exitCode;
}

if (isEntryPoint(import.meta.url)) {
    try {
        setExitCode(runBlockCccCli());
    } catch {
        setExitCode(0);
    }
}
