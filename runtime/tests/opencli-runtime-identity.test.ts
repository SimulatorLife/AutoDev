import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempDisposableSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createOpencliHealthServer } from "../src/providers/opencli.ts";
import { opencliServingIdentityResult } from "../src/qualification/checks/browser.ts";
import { queryOpencliMaintenance } from "../src/shared/opencli-maintenance.ts";
import { OPENCLI_RUNTIME_IDENTITY_PATH, queryOpencliRuntimeIdentity, readOpencliRuntimeIdentity } from "../src/shared/opencli-runtime-identity.ts";

function installFixture(root: string, release: string) {
    const directory = path.join(root, release, "shared");
    const pkg = path.join(root, release, "node_modules", "@jackwener", "opencli");
    mkdirSync(directory, { recursive: true });
    mkdirSync(path.join(pkg, "clis", "chatgpt"), { recursive: true });
    writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ version: "2.2.0", bin: { opencli: "main.js" } }));
    writeFileSync(path.join(pkg, "main.js"), "entry");
    for (const name of ["utils.js", "ask.js", "ask-file.js", "send.js"]) {
        writeFileSync(path.join(pkg, "clis", "chatgpt", name), name);
    }
    return { directory, pkg };
}

test("OpenCLI runtime evidence distinguishes same-version patch changes, missing files, and overrides", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-opencli-identity-"));
    const release = ".src-0123456789abcdef";
    const a = installFixture(root.path, release);
    const expected = readOpencliRuntimeIdentity(a.directory, {});
    assert.equal(expected.release, release);
    assert.equal(expected.adapter.kind, "managed");
    assert.equal(opencliServingIdentityResult(expected, expected).status, "passed");

    writeFileSync(path.join(a.pkg, "clis", "chatgpt", "utils.js"), "changed patch");
    const changed = readOpencliRuntimeIdentity(a.directory, {});
    assert.equal(changed.adapter.kind, "managed");
    assert.equal(opencliServingIdentityResult(expected, changed).status, "failed");
    const next = installFixture(root.path, ".src-fedcba9876543210");
    assert.equal(opencliServingIdentityResult(expected, readOpencliRuntimeIdentity(next.directory, {})).status, "failed");
    const override = readOpencliRuntimeIdentity(a.directory, { OPENCLI_BIN: "/untrusted/override" });
    assert.deepEqual(override, { release, adapter: { kind: "override" } });
    assert.equal(opencliServingIdentityResult(expected, override).status, "blocked");
    assert.equal(opencliServingIdentityResult(expected, null).status, "blocked");

    const adapter = path.join(a.pkg, "clis", "chatgpt", "utils.js");
    unlinkSync(adapter);
    assert.equal(readOpencliRuntimeIdentity(a.directory, {}).adapter.kind, "unavailable");
    symlinkSync(path.join(next.pkg, "clis", "chatgpt", "utils.js"), adapter);
    assert.equal(readOpencliRuntimeIdentity(a.directory, {}).adapter.kind, "unavailable", "never read an out-of-package adapter link");
});

test("authenticated OpenCLI identity query does not launch browser work or alter maintenance ownership", async (t) => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-opencli-identity-owner-"));
    const release = installFixture(root.path, ".src-0123456789abcdef");
    const expected = readOpencliRuntimeIdentity(release.directory, {});
    const token = "fixture-only";
    let observations = 0;
    let launches = 0;
    const service = createOpencliHealthServer({
        roleTurnToken: token,
        runtimeIdentity: () => {
            observations += 1;
            return readOpencliRuntimeIdentity(release.directory, {});
        },
        run: async () => {
            launches += 1;
            throw new Error("identity must not launch browser work");
        }
    });
    const server = createServer((request, response) => void service.handle(request, response));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
        await service.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        assert.equal(launches, 0);
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const before = await queryOpencliMaintenance(base, token);
    assert.ok(before);
    assert.equal(await queryOpencliRuntimeIdentity(base, "wrong-token"), null);
    assert.equal((await fetch(base + OPENCLI_RUNTIME_IDENTITY_PATH)).status, 401);
    assert.equal(observations, 0);
    assert.deepEqual(await queryOpencliRuntimeIdentity(base, token), expected);
    assert.equal(observations, 1);
    assert.deepEqual(await queryOpencliMaintenance(base, token), before);
});
