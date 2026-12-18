import assert from "node:assert/strict";
import test from "node:test";

import { checkAntigravity, type DependencyDependencies, resolveDependencyOptions } from "../src/platform/dependencies.ts";
import { parseCliVersion } from "../src/shared/cli-version.ts";

test("the version is read from the output shapes the CLIs actually print", () => {
    // `claude --version` prints the number and then the product name.
    assert.equal(parseCliVersion("2.1.332 (Claude Code)\n"), "2.1.332");
    // `codex --version` names the program first.
    assert.equal(parseCliVersion("codex-cli 0.172.0\n"), "0.172.0");
    // `copilot --version` ends the number with a full stop and adds a reminder line.
    assert.equal(parseCliVersion("GitHub Copilot CLI 1.0.118.\nRun 'copilot update' to check for updates.\n"), "1.0.118");
    // `agy`, `mcode` and `opencli` print the number on its own.
    assert.equal(parseCliVersion("1.5.23\n"), "1.5.23");
    // `tunnel-client` appends its commit as build metadata, which is not part of the version.
    assert.equal(parseCliVersion("0.0.21+714f2d67844b660af25754f1d19b0360b346b13b (git sha: 714f2d67844b660af25754f1d19b0360b346b13b)\n"), "0.0.21");
    assert.equal(parseCliVersion("tunnel-client version v0.0.21"), "0.0.21");
});

test("a pre-release keeps its suffix and a short version is normalized", () => {
    assert.equal(parseCliVersion("1.2.3-beta.1"), "1.2.3-beta.1");
    assert.equal(parseCliVersion("agy 1.25.2-rc.1+abc"), "1.25.2-rc.1");
    assert.equal(parseCliVersion("tool 2.1"), "2.1.0");
});

test("output with no version in it is not a version", () => {
    assert.equal(parseCliVersion("command not found"), null);
    assert.equal(parseCliVersion(""), null);
});

function agyDependencies(output: string | null): DependencyDependencies {
    return {
        commandPath: () => null,
        capture: (_command, arguments_, environment) => {
            assert.deepEqual(arguments_, ["--version"]);
            assert.equal(environment?.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
            return output;
        },
        run: () => assert.fail("a check never installs"),
        fileExists: () => true,
        download: () => assert.fail("a check never downloads"),
        platform: "darwin",
        arch: "arm64",
        playwrightChromium: () => null,
        playwrightCli: () => "/usr/bin/playwright"
    };
}

test("the Antigravity check reports the version agy prints", (t) => {
    const lines: string[] = [];
    t.mock.method(process.stdout, "write", (chunk: string) => {
        lines.push(chunk);
        return true;
    });
    const environment = { HOME: "/home/operator" };
    const options = { ...resolveDependencyOptions({}), skipAntigravity: false };

    assert.equal(checkAntigravity(options, agyDependencies("1.5.23\n"), environment), 0);
    assert.equal(checkAntigravity(options, agyDependencies("agy: command failed\n"), environment), 1);
    t.mock.restoreAll();

    assert.deepEqual(lines, [
        "ok Antigravity CLI 1.5.23 (/home/operator/.local/bin/agy)\n",
        "missing or unreadable Antigravity CLI at /home/operator/.local/bin/agy; run the AutoDev installer\n"
    ]);
});
