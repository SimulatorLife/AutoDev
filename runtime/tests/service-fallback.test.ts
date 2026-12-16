import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempDisposableSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { startServiceFallback } from "../src/platform/service-fallback.ts";

test(
    "service fallback appends both output streams to a private log and forwards its environment",
    { skip: process.platform === "win32" },
    async () => {
        using root = mkdtempDisposableSync(path.join(tmpdir(), "service-fallback-"));
        const run = path.join(root.path, "run");
        const log = path.join(run, "fallback.log");
        const launcher = path.join(root.path, "launcher.sh");
        mkdirSync(run, { mode: 0o755 });
        writeFileSync(log, "previous log\n");
        chmodSync(log, 0o644);
        writeFileSync(launcher, 'printf "%s\\n" "$FALLBACK_VALUE"\nprintf "stderr\\n" >&2\n');
        const child = startServiceFallback(launcher, log, { FALLBACK_VALUE: "stdout" });
        child.ref();
        assert.deepEqual(await once(child, "exit"), [0, null]);
        assert.equal(readFileSync(log, "utf8"), "previous log\nstdout\nstderr\n");
        assert.equal(statSync(run).mode & 0o777, 0o700);
        assert.equal(statSync(log).mode & 0o777, 0o600);
    }
);
