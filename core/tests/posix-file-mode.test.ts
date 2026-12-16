import assert from "node:assert/strict";
import test from "node:test";

import { hasModeBits } from "../src/index.ts";

test("POSIX permission checks distinguish private and shared modes", () => {
    for (const platform of ["darwin", "linux", "freebsd"]) {
        assert.equal(hasModeBits(0o600, 0o077, platform), false);
        assert.equal(hasModeBits(0o644, 0o077, platform), true);
        assert.equal(hasModeBits(0o700, 0o022, platform), false);
        assert.equal(hasModeBits(0o770, 0o022, platform), true);
    }
});

test("Windows synthesized mode bits do not imply shared ACL access", () => {
    for (const mode of [0o444, 0o666, 0o777]) {
        assert.equal(hasModeBits(mode, 0o077, "win32"), false);
    }
});
