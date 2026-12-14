const WHITESPACE = /\s/u;
const DOUBLE_QUOTED_ESCAPE_CHARS = new Set(['"', "\\", "$", "`"]);

function consumeEscapedTokenChar(segment: string, index: number, quote: '"' | "'" | null): { char: string; nextIndex: number } | null {
    if (quote === "'" || segment[index] !== "\\" || index + 1 >= segment.length) {
        return null;
    }
    const next = segment[index + 1]!;
    if (quote === '"' && !DOUBLE_QUOTED_ESCAPE_CHARS.has(next)) return null;
    return { char: next, nextIndex: index + 1 };
}

/**
Consume one character inside a quoted run. The closing quote ends the run and
contributes no character of its own.
*/
function consumeQuotedCharacter(character: string, quote: '"' | "'"): { readonly quote: '"' | "'" | null; readonly character: string } {
    if (character === quote) return { quote: null, character: "" };
    return { quote, character };
}

/**
Split one shell segment into its command and arguments.

Quoting is honoured so that a quoted argument is one argument: a command
whose name is quoted is still the command it names. Backslash escapes
inside double quotes (`\"`, `\\`) or outside quotes preserve quoting.
*/
export function tokenize(segment: string): string[] {
    const tokens: string[] = [];
    let current = "";
    let quote: '"' | "'" | null = null;
    for (let index = 0; index < segment.length; index += 1) {
        const escaped = consumeEscapedTokenChar(segment, index, quote);
        if (escaped) {
            current += escaped.char;
            index = escaped.nextIndex;
            continue;
        }
        const character = segment[index]!;
        if (quote) {
            const quoted = consumeQuotedCharacter(character, quote);
            quote = quoted.quote;
            current += quoted.character;
            continue;
        }
        if (character === '"' || character === "'") {
            quote = character;
            continue;
        }
        if (WHITESPACE.test(character)) {
            if (current.length > 0) {
                tokens.push(current);
                current = "";
            }
            continue;
        }
        current += character;
    }
    if (current.length > 0) tokens.push(current);
    return tokens;
}

const ENVIRONMENT_ASSIGNMENT = /^[A-Za-z_]\w*=/u;
const DURATION = /^\d/u;

/**
Commands that execute a wrapped command and arguments that follow.
*/
export const DEFAULT_COMMAND_WRAPPERS: ReadonlySet<string> = new Set([
    "builtin",
    "command",
    "env",
    "exec",
    "nice",
    "nohup",
    "sudo",
    "time",
    "timeout",
    "xargs"
]);

const VALUE_OPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
    env: new Set(["-C", "-S", "-u", "--chdir", "--split-string", "--unset"]),
    nice: new Set(["-n", "--adjustment"]),
    sudo: new Set(["-C", "-D", "-R", "-T", "-U", "-g", "-h", "-p", "-r", "-t", "-u"]),
    timeout: new Set(["-k", "-s", "--kill-after", "--signal"]),
    xargs: new Set(["-a", "-d", "-E", "-I", "-L", "-n", "-P", "-s"])
};

function wrappedCommandArgumentEnd(tokens: readonly string[], startIndex: number, wrapper: string): number {
    const valueFlags = VALUE_OPTIONS[wrapper];
    let index = startIndex;
    let hasTimeoutDuration = false;
    while (index < tokens.length) {
        const argument = tokens[index]!;
        if (argument === "--") return index + 1;
        if (argument.startsWith("-")) {
            index += valueFlags?.has(argument) ? 2 : 1;
            continue;
        }
        if (wrapper === "timeout" && !hasTimeoutDuration && DURATION.test(argument)) {
            hasTimeoutDuration = true;
            index += 1;
            continue;
        }
        break;
    }
    return Math.min(index, tokens.length);
}

/**
The index of the command a tokenized shell segment runs, past leading
environment assignments, wrapper commands, and their options.
*/
export function wrappedCommandIndex(tokens: readonly string[], wrappers: ReadonlySet<string> = DEFAULT_COMMAND_WRAPPERS): number {
    let index = 0;
    while (index < tokens.length) {
        const token = tokens[index] ?? "";
        if (ENVIRONMENT_ASSIGNMENT.test(token)) {
            index += 1;
            continue;
        }
        const wrapper = token.slice(token.lastIndexOf("/") + 1);
        if (!wrappers.has(wrapper)) return index;
        index += 1;
        // Wrapper flags and an initial `timeout` duration precede the wrapped command.
        index = wrappedCommandArgumentEnd(tokens, index, wrapper);
    }
    return index;
}
