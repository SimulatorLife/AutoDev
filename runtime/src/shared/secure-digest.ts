/**
SHA-256 storage and verification for Runtime-owned challenge secrets.

Stores persist only the digest. Candidate secrets are hashed and compared
with Node's constant-time primitive after their byte lengths are checked.
*/
import { createHash, timingSafeEqual } from "node:crypto";

export function sha256Hex(value: string | Uint8Array): string {
    return typeof value === "string" ? createHash("sha256").update(value, "utf8").digest("hex") : createHash("sha256").update(value).digest("hex");
}

export function isSha256DigestMatch(expectedHex: string, candidate: string): boolean {
    const expected = Buffer.from(expectedHex, "hex");
    const actual = Buffer.from(sha256Hex(candidate), "hex");
    return expected.length === actual.length && timingSafeEqual(expected, actual);
}
