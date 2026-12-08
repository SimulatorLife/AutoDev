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
