import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { compareStrings } from "@simulatorlife/autodev-core";

import { removeBrowserBuild } from "../e2e/browser-build.ts";

const OWN_BUILD = ".next-staging-e2e-1-2";
const typesOf = (directory: string) => `import "./${directory}/types/routes.d.ts";\n`;

function consoleFixture(root: string, builds: readonly string[], types: string) {
    for (const build of builds) mkdirSync(path.join(root, build, "types"), { recursive: true });
    writeFileSync(path.join(root, "next-env.d.ts"), types);
}

test("a browser run removes its own build and returns the generated types to the ordinary one", () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-browser-build-"));
    consoleFixture(directory.path, [".next", OWN_BUILD, ".next-staging-e2e-3-4"], typesOf(OWN_BUILD));
    removeBrowserBuild(directory.path, OWN_BUILD);
    assert.deepEqual(readdirSync(directory.path).toSorted(compareStrings), [".next", ".next-staging-e2e-3-4", "next-env.d.ts"]);
    assert.equal(readFileSync(path.join(directory.path, "next-env.d.ts"), "utf8"), typesOf(".next"));
});

test("types that refer to another build are left alone", () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-browser-build-"));
    consoleFixture(directory.path, [OWN_BUILD], typesOf(".next-dev"));
    removeBrowserBuild(directory.path, OWN_BUILD);
    assert.equal(readFileSync(path.join(directory.path, "next-env.d.ts"), "utf8"), typesOf(".next-dev"));
});

test("a checkout with no ordinary build keeps no reference to a removed one", () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-browser-build-"));
    consoleFixture(directory.path, [OWN_BUILD], typesOf(OWN_BUILD));
    removeBrowserBuild(directory.path, OWN_BUILD);
    assert.equal(existsSync(path.join(directory.path, "next-env.d.ts")), false);
});
