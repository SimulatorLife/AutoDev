/**
Quote one argument for a POSIX shell.
*/
export function shellQuote(value: string): string {
    return `'${value.replaceAll("'", String.raw`'\''`)}'`;
}
