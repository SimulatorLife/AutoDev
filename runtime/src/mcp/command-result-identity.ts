import { type CommandResult, commandResultSchema } from "./commands-catalogue.ts";

/**
Decode only the Commands result belonging to the admitted tool and, for a
native task, its execution. Older native results may omit the execution ID;
an explicit different ID is conflicting evidence, never an alias.
*/
export function readBoundCommandResult(value: unknown, tool: string, executionId?: string): CommandResult | null {
    const parsed = commandResultSchema.safeParse(value);
    if (!parsed.success || parsed.data.commandId !== tool) return null;
    if (executionId !== undefined && parsed.data.executionId !== undefined && parsed.data.executionId !== executionId) return null;
    return parsed.data;
}
