/**
The leading decimal digits of a numeric prefix.
*/
const DECIMAL_INTEGER_PREFIX = /^\d+/;

/**
The leading hexadecimal digits of a numeric prefix, including its `0x` marker.
*/
const HEX_INTEGER_PREFIX = /^0[xX][\da-f]+/;

/**
The optional sign that may precede the digits of a numeric prefix.
*/
const INTEGER_SIGN = /^[+-]/;

/**
Read the leading integer of `text` the way `Number.parseInt` does: leading
whitespace and a sign are skipped, a `0x` marker selects hexadecimal, and
trailing characters are ignored. A text with no leading integer reads as `NaN`.
*/
export function parseIntegerPrefix(text: string): number {
    const trimmed = text.trim();
    const isNegative = trimmed.startsWith("-");
    const unsigned = trimmed.replace(INTEGER_SIGN, "");
    const hexadecimal = HEX_INTEGER_PREFIX.exec(unsigned);
    const digits = hexadecimal ? hexadecimal[0].slice(2) : DECIMAL_INTEGER_PREFIX.exec(unsigned)?.[0];
    if (digits === undefined) return NaN;
    const magnitude = hexadecimal ? Number.parseInt(digits, 16) : Number(digits);
    return isNegative ? -magnitude : magnitude;
}

/**
Parse an optional environment value using `Number.parseInt` semantics,
including numeric-prefix acceptance and fractional truncation. Missing,
non-finite, and negative values use the provided fallback.
*/
export function parseNonNegativeInteger(value: string | undefined, fallback: number): number {
    const parsed = parseIntegerPrefix(value ?? "");
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}
