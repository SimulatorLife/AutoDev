import type { CommandResult } from "./commands-catalogue.ts";

/**
Return the canonical text block for a structured command result.
*/
export function commandResultContent(result: CommandResult) {
    return [{ type: "text" as const, text: JSON.stringify(result) }];
}
