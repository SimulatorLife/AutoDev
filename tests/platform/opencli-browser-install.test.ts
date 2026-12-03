import assert from "node:assert/strict";
import test from "node:test";

import { installOpencliBrowser } from "@simulatorlife/autodev-runtime/platform/opencli-browser-install";

const repositoryRoot = "/workspace/autodev";
const codexHome = "/home/operator/.codex";
const playwrightCli = `${repositoryRoot}/runtime/node_modules/playwright-core/cli.js`;
const browserCache = `${codexHome}/provider-runtime/opencli/browsers`;
const pinnedBrowserFiles = new Set([
    playwrightCli,
    `${browserCache}/chromium-1243/INSTALLATION_COMPLETE`,
    `${browserCache}/ffmpeg-1011/INSTALLATION_COMPLETE`
]);

function dependencies(
    overrides: {
        readonly fileExists?: (filePath: string) => boolean;
        readonly createDirectory?: (directory: string) => void;
        readonly run?: (command: string, arguments_: readonly string[], environment: NodeJS.ProcessEnv) => number;
    } = {}
) {
    return {
        fileExists: overrides.fileExists ?? (() => true),
        createDirectory: overrides.createDirectory ?? (() => undefined),
        run: overrides.run ?? (() => 0)
    };
}

test("installs only the Runtime-pinned headed Chromium into AutoDev's private cache", () => {
    let directory = "";
    let invocation: {
        command: string;
        args: readonly string[];
        env: NodeJS.ProcessEnv;
    } | null = null;
    const status = installOpencliBrowser(
        { repositoryRoot, codexHome },
        dependencies({
            createDirectory: (path) => {
                directory = path;
            },
            run: (command, arguments_, environment) => {
                invocation = { command, args: arguments_, env: environment };
                return 0;
            }
        }),
        { KEEP: "value" }
    );

    assert.equal(status, 0);
    assert.equal(directory, browserCache);
    assert.deepEqual(invocation, {
        command: process.execPath,
        args: [playwrightCli, "install", "chromium", "--no-shell"],
        env: {
            KEEP: "value",
            CODEX_HOME: codexHome,
            PLAYWRIGHT_BROWSERS_PATH: browserCache
        }
    });
});

test("does not run Playwright when the pinned Runtime CLI is missing", () => {
    let isRan = false;
    let isCreatedDirectory = false;
    const status = installOpencliBrowser(
        { repositoryRoot, codexHome },
        dependencies({
            fileExists: (filePath) => filePath !== playwrightCli,
            createDirectory: () => {
                isCreatedDirectory = true;
            },
            run: () => {
                isRan = true;
                return 0;
            }
        })
    );

    assert.equal(status, 1);
    assert.equal(isRan, false);
    assert.equal(isCreatedDirectory, false);
});

test("propagates a failed browser download to the normal installer", () => {
    const status = installOpencliBrowser({ repositoryRoot, codexHome }, dependencies({ run: () => 17 }));

    assert.equal(status, 17);
});

test("skips Playwright download when the pinned Chromium and ffmpeg markers already exist", () => {
    let isRan = false;
    let isCreatedDirectory = false;
    const manifestPath = `${repositoryRoot}/runtime/node_modules/playwright-core/browsers.json`;
    const status = installOpencliBrowser(
        { repositoryRoot, codexHome },
        {
            fileExists: (filePath) => pinnedBrowserFiles.has(filePath),
            createDirectory: () => {
                isCreatedDirectory = true;
            },
            readFile: (filePath) => {
                if (filePath !== manifestPath) throw new Error(`unexpected read ${filePath}`);
                return JSON.stringify({
                    browsers: [
                        { name: "chromium", revision: "1243" },
                        { name: "ffmpeg", revision: "1011" }
                    ]
                });
            },
            run: () => {
                isRan = true;
                return 0;
            }
        }
    );

    assert.equal(status, 0);
    assert.equal(isRan, false);
    assert.equal(isCreatedDirectory, false);
});

test("reinstalls when the Playwright manifest bumps the pinned Chromium revision", () => {
    let isRan = false;
    const manifestPath = `${repositoryRoot}/runtime/node_modules/playwright-core/browsers.json`;
    const status = installOpencliBrowser(
        { repositoryRoot, codexHome },
        {
            fileExists: (filePath) => pinnedBrowserFiles.has(filePath),
            createDirectory: () => undefined,
            readFile: (filePath) => {
                if (filePath !== manifestPath) throw new Error(`unexpected read ${filePath}`);
                return JSON.stringify({
                    browsers: [
                        { name: "chromium", revision: "1250" },
                        { name: "ffmpeg", revision: "1011" }
                    ]
                });
            },
            run: () => {
                isRan = true;
                return 0;
            }
        }
    );

    assert.equal(status, 0);
    assert.equal(isRan, true);
});
