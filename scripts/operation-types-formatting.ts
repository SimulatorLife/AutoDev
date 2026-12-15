const SINGLE_LINE_JSDOC = /^([ \t]*)\/\*\* (.+) \*\/$/gm;
const MULTILINE_JSDOC_START = /^([ \t]*)\/\*\*$/u;
const ASTERISK_DOC_LINE = /^[ \t]*\* ?/u;
const JSDOC_END = /^[ \t]*\*\/$/u;

function stripMultilineBlockCommentAsterisks(source: string): string {
    const lines = source.split("\n");
    const output: string[] = [];
    let index = 0;
    while (index < lines.length) {
        const startMatch = MULTILINE_JSDOC_START.exec(lines[index]!);
        if (!startMatch) {
            output.push(lines[index]!);
            index += 1;
            continue;
        }
        const indent = startMatch[1]!;
        let cursor = index + 1;
        const body: string[] = [];
        while (cursor < lines.length && ASTERISK_DOC_LINE.test(lines[cursor]!) && !JSDOC_END.test(lines[cursor]!)) {
            body.push(`${indent}${lines[cursor]!.replace(ASTERISK_DOC_LINE, "")}`);
            cursor += 1;
        }
        if (body.length > 0 && cursor < lines.length && JSDOC_END.test(lines[cursor]!)) {
            output.push(`${indent}/**`, ...body, `${indent}*/`);
            index = cursor + 1;
            continue;
        }
        output.push(lines[index]!);
        index += 1;
    }
    return output.join("\n");
}

/**
Rewrite JSDoc block comments emitted by openapi-typescript so single-line
comments span multiple lines and multiline comments omit leading `*` prefixes.
The repository's lint rules require both, and the generated file is not ours
to hand-edit, so the generator emits them that way in the first place.
*/
export function toMultilineBlockComments(source: string): string {
    const multiline = source.replaceAll(
        SINGLE_LINE_JSDOC,
        (_match: string, indent: string, comment: string) => `${indent}/**\n${indent}${comment}\n${indent}*/`
    );
    return stripMultilineBlockCommentAsterisks(multiline);
}
