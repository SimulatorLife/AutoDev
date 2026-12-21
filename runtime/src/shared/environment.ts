const INTEGER_PREFIX = /^([+-]?)(?:0[xX]([\da-f]+)|(\d+))/;

/**
Read the leading integer from `text`, including a sign. Decimal prefixes use
digits; hexadecimal prefixes accept lowercase digits after `0x` or `0X`.
Trailing characters are ignored, and text with no integer prefix reads as `NaN`.
*/
export function parseIntegerPrefix(text: string): number {
    const match = INTEGER_PREFIX.exec(text.trim());
    if (!match) return NaN;
    const [, sign, hexadecimal, decimal] = match;
    const magnitude = hexadecimal ? Number.parseInt(hexadecimal, 16) : Number(decimal);
    return sign === "-" ? -magnitude : magnitude;
}

/**
Parse a nonnegative integer prefix from an optional environment value. Missing,
invalid, non-finite, and negative values use the provided fallback.
*/
export function parseNonNegativeInteger(value: string | undefined, fallback: number): number {
    const parsed = parseIntegerPrefix(value ?? "");
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}
