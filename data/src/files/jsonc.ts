import { isRecord } from "@simulatorlife/autodev-core";
import { parse as parseJsonc, type ParseError, printParseErrorCode } from "jsonc-parser";

interface JsoncIssue {
    readonly code: string;
    readonly offset: number;
}

type JsoncObjectResult =
    | { readonly status: "valid"; readonly value: Record<string, unknown> }
    | {
          readonly status: "invalid_syntax";
          readonly issues: readonly [JsoncIssue, ...JsoncIssue[]];
      }
    | { readonly status: "non_object" };

function describeIssue({ error, offset }: ParseError): JsoncIssue {
    return { code: printParseErrorCode(error), offset };
}

/**
Parse a JSONC object with up to three syntax diagnostics for the caller.
*/
export function parseJsoncObjectResult(content: string): JsoncObjectResult {
    const errors: ParseError[] = [];
    const parsed: unknown = parseJsonc(content, errors, {
        allowTrailingComma: true,
        disallowComments: false
    });
    const first = errors[0];
    if (first) {
        return {
            status: "invalid_syntax",
            issues: [describeIssue(first), ...errors.slice(1, 3).map(describeIssue)]
        };
    }
    return isRecord(parsed) ? { status: "valid", value: parsed } : { status: "non_object" };
}

/**
Parse a JSONC document into a plain JSON object, throwing a labeled error on
invalid syntax or a non-object root.
*/
export function parseJsoncObject(content: string, label = "JSONC document"): Record<string, unknown> {
    const result = parseJsoncObjectResult(content);
    if (result.status === "non_object") {
        throw new Error(`Invalid ${label}: root must be an object`);
    }
    if (result.status === "invalid_syntax") {
        const summary = result.issues.map(({ code, offset }) => `${code}@${offset}`).join(", ");
        throw new Error(`Invalid ${label}: ${summary}`);
    }
    return result.value;
}
