import { tokenize, wrappedCommandIndex } from "../shared/shell-tokenize.ts";
import { shellInterpreterScript, splitSegments } from "./read-only-policy.ts";

/**
How many shells deep a script is still read: `bash -c "sh -c 'git log'"`.
*/
const MAX_INTERPRETER_DEPTH = 2;

/**
The first program in a shell command that `match` recognises, looking through
chained segments, wrappers such as `env`, and scripts handed to a shell.
Returns what `match` returned, or null when it recognised nothing.
*/
export function findShellInvocation<T>(command: string, match: (program: string, arguments_: readonly string[]) => T | null, depth = 0): T | null {
    for (const segment of splitSegments(command)) {
        const tokens = tokenize(segment);
        const index = wrappedCommandIndex(tokens);
        const executable = tokens[index];
        if (executable === undefined) continue;
        const program = executable.slice(executable.lastIndexOf("/") + 1);
        const arguments_ = tokens.slice(index + 1);
        const script = shellInterpreterScript(program, arguments_);
        const isReadable = script !== null && depth < MAX_INTERPRETER_DEPTH;
        const found = script === null ? match(program, arguments_) : isReadable ? findShellInvocation(script, match, depth + 1) : null;
        if (found !== null) return found;
    }
    return null;
}
