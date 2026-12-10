/**
The generated operation types carry one JSDoc comment per operation, taken
from the OpenAPI description it documents.
*/
const SINGLE_LINE_JSDOC = /^([ \t]*)\/\*\* (.+) \*\/$/gm;

/**
Rewrite the single-line JSDoc comments that openapi-typescript emits as
multiline block comments. The repository's lint rules require a block comment
to span several lines, and the generated file is not ours to hand-edit, so the
generator emits them that way in the first place.
*/
export function toMultilineBlockComments(source: string): string {
    return source.replaceAll(
        SINGLE_LINE_JSDOC,
        (_match: string, indent: string, comment: string) => `${indent}/**\n${indent}${comment}\n${indent}*/`
    );
}
