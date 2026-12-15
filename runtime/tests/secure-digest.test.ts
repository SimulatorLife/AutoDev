import assert from "node:assert/strict";
import test from "node:test";

import { isSha256DigestMatch, sha256Hex } from "../src/shared/secure-digest.ts";

const SHA256_ABC = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

test("sha256Hex hashes UTF-8 strings and byte arrays to lowercase SHA-256 hex", () => {
    assert.equal(sha256Hex("abc"), SHA256_ABC);
    assert.equal(sha256Hex(Buffer.from("abc", "utf8")), SHA256_ABC);
    assert.equal(sha256Hex(new Uint8Array([0x61, 0x62, 0x63])), SHA256_ABC);
});

test("isSha256DigestMatch preserves digest matching behavior", () => {
    assert.equal(isSha256DigestMatch(SHA256_ABC, "abc"), true);
    assert.equal(isSha256DigestMatch(SHA256_ABC.toUpperCase(), "abc"), true);
    assert.equal(isSha256DigestMatch(SHA256_ABC, "abd"), false);
    assert.equal(isSha256DigestMatch("not a hex digest", "abc"), false);
});
