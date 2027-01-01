import assert from "node:assert/strict";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { LAUNCH_LABELS } from "@simulatorlife/autodev-runtime/platform/install-materializer";
import { doesLaunchAgentMatch, renderLaunchAgent, resolveLaunchAgentValues } from "@simulatorlife/autodev-runtime/platform/launchagent";

import {
    ROUTER_LAUNCHD_EXIT_TIMEOUT_SECONDS,
    ROUTER_WORKER_SHUTDOWN_TIMEOUT_MS,
    ROUTER_WORKER_STARTUP_TIMEOUT_MS
} from "../../runtime/src/shared/router-ingress-client.ts";
import { withTemporaryDirectory } from "../support/test-helpers.ts";

test("launchagent rendering replaces placeholders without replacement-string interpolation", () =>
    withTemporaryDirectory((directory) => {
        const template = join(directory, "template.plist");
        const target = join(directory, "nested", "service.plist");
        const values = {
            codexHome: "/tmp/codex/$value",
            home: "/tmp/home&safe",
            repositoryRoot: String.raw`/tmp/repo\path`,
            nodeBin: "/tmp/node$&/bin/node",
            codexBin: "/tmp/codex $value/bin/codex",
            consolePort: "3300"
        };
        writeFileSync(
            template,
            "<string>__CODEX_HOME__</string>\n<string>__HOME__</string>\n<string>__AUTODEV_REPO_ROOT__</string>\n<string>__AUTODEV_NODE_BIN__</string>\n<string>__CODEX_BIN__</string>\n<string>__AUTODEV_CONSOLE_PORT__</string>\n"
        );
        renderLaunchAgent(template, target, values);
        assert.equal(
            readFileSync(target, "utf8"),
            "<string>/tmp/codex/$value</string>\n<string>/tmp/home&safe</string>\n<string>/tmp/repo\\path</string>\n<string>/tmp/node$&/bin/node</string>\n<string>/tmp/codex $value/bin/codex</string>\n<string>3300</string>\n"
        );
        assert.equal(doesLaunchAgentMatch(template, target, values), true);
    }));

test("router LaunchAgent carries an explicit Antigravity override with XML escaping", () =>
    withTemporaryDirectory((directory) => {
        const template = join(directory, "template.plist");
        const target = join(directory, "service.plist");
        writeFileSync(template, "<key>AGY_CLI_PATH</key><string>__AGY_CLI_PATH__</string>");
        const values = {
            codexHome: "/codex",
            home: "/home",
            repositoryRoot: "/repo",
            nodeBin: "/node",
            codexBin: "",
            consolePort: "3300",
            agyBin: "/custom/a&b/agy"
        };
        renderLaunchAgent(template, target, values);
        assert.equal(readFileSync(target, "utf8"), "<key>AGY_CLI_PATH</key><string>/custom/a&amp;b/agy</string>");
        assert.equal(doesLaunchAgentMatch(template, target, values), true);
        assert.equal(doesLaunchAgentMatch(template, target, { ...values, agyBin: "" }), false);
    }));

test("launchagent drift check detects changed rendered output", () =>
    withTemporaryDirectory((directory) => {
        const template = join(directory, "template.plist");
        const target = join(directory, "service.plist");
        writeFileSync(template, "__CODEX_HOME__");
        const values = {
            codexHome: "/codex",
            home: "/home",
            repositoryRoot: "/repo",
            nodeBin: "/node",
            codexBin: "/codex-bin",
            consolePort: "3300"
        };
        renderLaunchAgent(template, target, values);
        writeFileSync(target, "drift");
        assert.equal(doesLaunchAgentMatch(template, target, values), false);
    }));

test("every service LaunchAgent pins the installer's Node for its launcher", () => {
    for (const label of LAUNCH_LABELS) {
        const template = readFileSync(new URL(`../../config/launchagents/${label}.plist`, import.meta.url), "utf8");
        assert.match(
            template,
            /<key>AUTODEV_NODE_BIN<\/key>\s*<string>__AUTODEV_NODE_BIN__<\/string>/u,
            `${label}: launchd's PATH would otherwise pick /usr/local/bin/node`
        );
        assert.match(
            template,
            /<key>AUTODEV_REPO_ROOT<\/key>\s*<string>__AUTODEV_REPO_ROOT__<\/string>/u,
            `${label}: runtime bridges must resolve their canonical source checkout`
        );
        assert.doesNotMatch(template, /<string>Background<\/string>/u, `${label}: Background puts the service in the throttled darwinbg tier`);
    }
});

test("model router LaunchAgent resolves canonical configuration from the checkout", () => {
    const template = readFileSync(new URL("../../config/launchagents/com.codex.model-router.plist", import.meta.url), "utf8");
    assert.match(template, /<key>AUTODEV_REPO_ROOT<\/key>\s*<string>__AUTODEV_REPO_ROOT__<\/string>/u);
});

test("launchd does not throttle the router while a command or agent is busy", () => {
    const template = readFileSync(new URL("../../config/launchagents/com.codex.model-router.plist", import.meta.url), "utf8");
    assert.match(template, /<key>ProcessType<\/key>\s*<string>Interactive<\/string>/u);
});

test("the model router LaunchAgent pins the Codex CLI its role dispatch runs on", () => {
    const template = readFileSync(new URL("../../config/launchagents/com.codex.model-router.plist", import.meta.url), "utf8");
    assert.match(
        template,
        /<key>CODEX_BIN<\/key>\s*<string>__CODEX_BIN__<\/string>/u,
        "launchd's PATH would otherwise pick an old Codex CLI that rejects the role bridge's flags"
    );
});

const RENDERED_VALUES = {
    codexHome: "/codex",
    home: "/home",
    repositoryRoot: "/repo",
    nodeBin: "/node",
    codexBin: "/codex-bin",
    consolePort: "3300"
};

test("router LaunchAgent exit allowance covers candidate startup and worker settlement", () =>
    withTemporaryDirectory((directory) => {
        const template = new URL("../../config/launchagents/com.codex.model-router.plist", import.meta.url).pathname;
        const target = join(directory, "router.plist");
        renderLaunchAgent(template, target, RENDERED_VALUES);
        const match = /<key>ExitTimeOut<\/key>\s*<integer>(\d+)<\/integer>/u.exec(readFileSync(target, "utf8"));
        assert.ok(match);
        assert.equal(Number(match[1]), ROUTER_LAUNCHD_EXIT_TIMEOUT_SECONDS);
        assert.ok(Number(match[1]) * 1000 > ROUTER_WORKER_STARTUP_TIMEOUT_MS + ROUTER_WORKER_SHUTDOWN_TIMEOUT_MS);
    }));

test("every shipped LaunchAgent template renders with no unresolved placeholder", () =>
    withTemporaryDirectory((directory) => {
        for (const label of LAUNCH_LABELS) {
            const template = new URL(`../../config/launchagents/${label}.plist`, import.meta.url).pathname;
            const target = join(directory, `${label}.plist`);
            // renderLaunchAgent throws on an unresolved placeholder, so reaching the
            // drift assertion already proves the rendered file is launchd-ready.
            renderLaunchAgent(template, target, RENDERED_VALUES);
            assert.doesNotMatch(readFileSync(target, "utf8"), /__[A-Z0-9_]+__/u, `${label}: rendered plist must carry no unsubstituted placeholder`);
            assert.equal(doesLaunchAgentMatch(template, target, RENDERED_VALUES), true);
        }
    }));

test("the unresolved-placeholder guard fires and names the placeholder", () =>
    withTemporaryDirectory((directory) => {
        const template = join(directory, "template.plist");
        const target = join(directory, "service.plist");
        writeFileSync(template, "<string>__CODEX_HOME__</string>\n<string>__UNKNOWN__</string>\n");

        assert.throws(
            () => renderLaunchAgent(template, target, RENDERED_VALUES),
            (error: unknown) => error instanceof Error && error.message.includes("__UNKNOWN__") && error.message.includes(template),
            "an unrendered placeholder must fail the render and name both the placeholder and its template"
        );
        assert.equal(existsSync(target), false, "a refused render must not leave a partial plist for launchd to load");
        // The drift gate cannot certify a file it could not fully resolve, so it
        // reports drift and asks for a re-render instead of passing.
        assert.equal(doesLaunchAgentMatch(template, target, RENDERED_VALUES), false);
    }));

test("resolveLaunchAgentValues derives the console port the installer renders", () =>
    withTemporaryDirectory((directory) => {
        writeFileSync(join(directory, "package.json"), JSON.stringify({ engines: { node: process.versions.node } }));
        const paths = {
            repositoryRoot: directory,
            home: directory,
            codexHome: "/codex"
        };
        assert.equal(resolveLaunchAgentValues(paths, { AUTODEV_CONSOLE_PORT: "4400" }).consolePort, "4400");
        assert.equal(resolveLaunchAgentValues(paths, {}).consolePort, "3300", "an unset port must render the documented default, not a placeholder");
        assert.throws(
            () => resolveLaunchAgentValues(paths, { AUTODEV_CONSOLE_PORT: "not-a-port" }),
            /AUTODEV_CONSOLE_PORT must be a whole decimal number/u,
            "a bad override must fail at install time rather than reach launchd"
        );
    }));

test("renderLaunchAgent skips rewriting identical target plists", () =>
    withTemporaryDirectory((directory) => {
        const template = join(directory, "template.plist");
        const target = join(directory, "service.plist");
        writeFileSync(template, "<string>__CODEX_HOME__</string>\n");

        renderLaunchAgent(template, target, RENDERED_VALUES);
        const firstStat = lstatSync(target);
        renderLaunchAgent(template, target, RENDERED_VALUES);
        const secondStat = lstatSync(target);
        assert.equal(secondStat.ino, firstStat.ino);

        writeFileSync(template, "<string>__HOME__</string>\n");
        renderLaunchAgent(template, target, RENDERED_VALUES);
        assert.equal(readFileSync(target, "utf8"), `<string>${RENDERED_VALUES.home}</string>\n`);
    }));
