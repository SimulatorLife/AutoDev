import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    linkSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync
} from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { admitPnpm, workspaceExecutables } from "../src/mcp/command-pnpm-version.ts";
import { type CommandDefinition, parseCommandCatalogue } from "../src/mcp/commands-catalogue.ts";
import { type CommandExecutionScope, prepareCommand, probePnpmVersion, resolveTrustedExecutables, SANDBOX } from "../src/mcp/commands-execution.ts";
import { createCommandsMcpServer } from "../src/mcp/commands-server.ts";
import { pinnedPnpmVersion, requiredPnpmRange } from "../src/shared/managed-toolchain.ts";
import { temporaryDirectory } from "./support/temporary-directory.ts";

const HOST_VERSION = "12.21.0";
const PINNED_VERSION = "12.30.1";

const install = {
    description: "Install dependencies",
    executable: "pnpm",
    args: ["install"],
    parameters: {},
    timeoutMs: 20_000,
    executionClass: "dependency_install",
    concurrency: "exclusive"
} satisfies CommandDefinition;

const hostOptions = { skip: process.platform === "win32" };
const sandboxOptions = { skip: process.platform !== "darwin" || !existsSync(SANDBOX) };

function writePnpm(file: string, version: string): void {
    mkdirSync(path.dirname(file), { recursive: true });
    // A version query is answered; anything else leaves the version that ran.
    writeFileSync(file, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${version}; else printf %s ${version} > ran; fi\n`);
    chmodSync(file, 0o755);
}

/**
A pnpm home whose own pnpm is one version and whose store holds others.
*/
function fixture(t: TestContext): { home: string; scope: CommandExecutionScope; hold: (version: string, reported?: string) => string } {
    const home = realpathSync(temporaryDirectory(t, "pnpm-version-"));
    const pnpmHome = path.join(home, "pnpm-home");
    writePnpm(path.join(pnpmHome, "bin", "pnpm"), HOST_VERSION);
    const store = path.join(pnpmHome, "package-manager-store");
    mkdirSync(store);
    for (const name of ["workspace", "scratch", "cache", "state"]) mkdirSync(path.join(home, name), { mode: 0o700 });
    const scope = {
        workspace: path.join(home, "workspace"),
        scratch: path.join(home, "scratch"),
        cache: path.join(home, "cache"),
        dependencyStateRoot: path.join(home, "state"),
        registryEndpoint: "http://127.0.0.1:9",
        ...resolveTrustedExecutables(["pnpm"], { HOME: home, PNPM_HOME: pnpmHome }, home)
    };
    const hold = (version: string, reported = version): string => {
        const entry = path.join(store, "v11", "links", "@", "pnpm", version, "0a1b");
        writePnpm(path.join(entry, "bin", "pnpm"), version);
        mkdirSync(path.join(entry, "node_modules", "pnpm"), { recursive: true });
        writeFileSync(path.join(entry, "node_modules", "pnpm", "package.json"), JSON.stringify({ name: "pnpm", version: reported }));
        return path.join(entry, "bin", "pnpm");
    };
    return { home, scope, hold };
}

const versionProbe = sandboxOptions.skip
    ? async (executable: string, scope: CommandExecutionScope): Promise<string | null> => {
          // Decision tests also run where the macOS-only command sandbox is unavailable.
          const result = spawnSync(executable, ["--version"], { cwd: scope.scratch, encoding: "utf8", timeout: 10_000 });
          return result.status === 0 ? result.stdout.trim() : null;
      }
    : probePnpmVersion;

async function refusal(scope: CommandExecutionScope, definition: CommandDefinition = install): Promise<string | null> {
    const admission = await admitPnpm("install_dependencies", definition, scope, new AbortController().signal, versionProbe);
    if (!("refusal" in admission)) return null;
    assert.equal(admission.refusal.status, "startup_failure");
    return admission.refusal.stderr;
}

function nameVersion(scope: CommandExecutionScope, packageManager?: string): void {
    writeFileSync(path.join(scope.workspace, "package.json"), JSON.stringify({ name: "fixture", packageManager }));
}

test("only an exact pnpm version counts as named", () => {
    assert.equal(pinnedPnpmVersion("pnpm@12.30.1"), "12.30.1");
    assert.equal(pinnedPnpmVersion("pnpm@12.30.1+sha512.abc"), "12.30.1");
    assert.equal(pinnedPnpmVersion("pnpm@13.0.0-rc.1"), "13.0.0-rc.1");
    for (const value of ["pnpm@12", "pnpm@^12.0.0", "pnpm@../../x", "pnpm@", "yarn@4.0.0", 12, null, undefined]) {
        assert.equal(pinnedPnpmVersion(value), null, String(value));
    }
});

test("devEngines decides the required pnpm the way pnpm reads it", () => {
    const required = (engines: unknown, packageManager?: string) => requiredPnpmRange({ packageManager, devEngines: { packageManager: engines } });
    const pnpm = { name: "pnpm", version: "12.30.1" };
    for (const onFail of [undefined, "download", "error"]) assert.equal(required({ ...pnpm, onFail }), "12.30.1");
    for (const onFail of ["warn", "ignore"]) assert.equal(required({ ...pnpm, onFail }, "pnpm@12.21.0"), null, onFail);
    assert.equal(required([{ name: "npm", version: "11.0.0" }, pnpm]), "12.30.1");
    assert.equal(required(pnpm, "pnpm@12.21.0"), "12.30.1", "devEngines comes before packageManager");
    assert.equal(required({ name: "npm", version: "11.0.0" }, "pnpm@12.21.0"), null);
    assert.equal(required({ name: "pnpm", version: ">=12.30.1 <13" }), ">=12.30.1 <13");
    assert.equal(required(undefined, "pnpm@12.21.0"), "12.21.0");
    for (const unusable of [{ name: "pnpm" }, { name: "pnpm", version: "../../x" }, [null], "pnpm", 12]) {
        assert.equal(required(unusable), null, JSON.stringify(unusable));
    }
    for (const manifest of [null, "text", { devEngines: null }]) assert.equal(requiredPnpmRange(manifest), null);
});

test("an install follows the version or range devEngines names", hostOptions, async (t) => {
    const { scope, hold } = fixture(t);
    const host = scope.executables.pnpm!;
    const held = hold(PINNED_VERSION);
    const engines = (version: string): void => {
        const developmentEngines = { packageManager: { name: "pnpm", version } };
        writeFileSync(path.join(scope.workspace, "package.json"), JSON.stringify({ name: "fixture", devEngines: developmentEngines }));
    };
    engines(PINNED_VERSION);
    assert.equal(workspaceExecutables(scope).pnpm, held);
    assert.equal(await refusal(scope), null);
    engines(">=12.0.0");
    assert.equal(workspaceExecutables(scope).pnpm, host);
    assert.equal(await refusal(scope), null);
    engines(">=12.30.0");
    assert.match((await refusal(scope))!, /needs pnpm >=12\.30\.0, and this computer has only pnpm 12\.21\.0\. Update this computer's pnpm/u);
});

test("a workspace runs the copy pnpm holds of the version it names", hostOptions, async (t) => {
    const { scope, hold } = fixture(t);
    const host = scope.executables.pnpm!;
    const held = hold(PINNED_VERSION);

    nameVersion(scope, `pnpm@${PINNED_VERSION}+sha512.abc`);
    assert.equal(workspaceExecutables(scope).pnpm, held);
    assert.equal(await refusal(scope), null);

    // The choice follows the manifest, without a new scope.
    nameVersion(scope, `pnpm@${HOST_VERSION}`);
    assert.equal(workspaceExecutables(scope).pnpm, host);
    assert.equal(await refusal(scope), null);
    for (const unnamed of [undefined, "pnpm@12", "yarn@4.0.0"]) {
        nameVersion(scope, unnamed);
        assert.equal(workspaceExecutables(scope).pnpm, host);
        assert.equal(await refusal(scope), null);
    }
    for (const content of ["not json", "null"]) {
        writeFileSync(path.join(scope.workspace, "package.json"), content);
        assert.equal(await refusal(scope), null, "pnpm reports a manifest it cannot read");
    }
    rmSync(path.join(scope.workspace, "package.json"));
    assert.equal(await refusal(scope), null);
});

test("an install without the named version is refused, and other commands are not", hostOptions, async (t) => {
    const { scope, hold } = fixture(t);
    nameVersion(scope, `pnpm@${PINNED_VERSION}`);
    // A copy that reports another version is not the named one.
    hold(PINNED_VERSION, "12.0.0");
    assert.match(
        (await refusal(scope))!,
        /needs pnpm 12\.30\.1, and this computer has only pnpm 12\.21\.0\. Run `pnpm --version` in this workspace/u
    );
    assert.equal(await refusal(scope, { ...install, executionClass: "validation" }), null);
    assert.equal(workspaceExecutables(scope).pnpm, scope.executables.pnpm);

    writeFileSync(scope.executables.pnpm!, "#!/bin/sh\nexit 1\n");
    assert.match((await refusal(scope))!, /has no usable pnpm/u);
});

test("a manifest that leads outside the workspace never chooses a version", hostOptions, async (t) => {
    const { home, scope, hold } = fixture(t);
    hold(PINNED_VERSION);
    const outside = path.join(home, "outside.json");
    writeFileSync(outside, JSON.stringify({ packageManager: `pnpm@${PINNED_VERSION}` }));
    const manifest = path.join(scope.workspace, "package.json");
    for (const redirect of [symlinkSync, linkSync]) {
        redirect(outside, manifest);
        assert.equal(workspaceExecutables(scope).pnpm, scope.executables.pnpm);
        assert.match((await refusal(scope))!, /not a plain file/u);
        rmSync(manifest);
    }
});

test("a held copy must report the version it is held as", hostOptions, async (t) => {
    const { scope, hold } = fixture(t);
    nameVersion(scope, `pnpm@${PINNED_VERSION}`);
    writePnpm(hold(PINNED_VERSION), HOST_VERSION);
    assert.match((await refusal(scope))!, /needs pnpm 12\.30\.1/u);
    assert.deepEqual(readdirSync(scope.scratch), [], "asking for a version leaves nothing behind");
});

test("an admitted install refuses a manifest changed before it starts, rather than launching an obsolete version", sandboxOptions, async (t) => {
    const { scope, hold } = fixture(t);
    nameVersion(scope, `pnpm@${PINNED_VERSION}`);
    const held = hold(PINNED_VERSION);
    const admission = await admitPnpm("install_dependencies", install, scope, new AbortController().signal, versionProbe);
    assert.ok("scope" in admission);
    const prepared = prepareCommand(admission.scope, install, install.args, scope.scratch);
    assert.ok(prepared.args.includes(held));
    assert.equal(prepared.env.PATH?.split(path.delimiter)[0], path.dirname(held));
    nameVersion(scope, "pnpm@12.99.1");
    assert.throws(() => prepareCommand(admission.scope, install, install.args, scope.scratch), /package.json changed after pnpm admission/u);
    assert.match((await refusal(scope))!, /needs pnpm 12\.99\.1/u);
});

test("an admitted install refuses a replaced physical workspace even with identical manifest contents", sandboxOptions, async (t) => {
    const { home, scope, hold } = fixture(t);
    nameVersion(scope, `pnpm@${PINNED_VERSION}`);
    hold(PINNED_VERSION);
    const admission = await admitPnpm("install_dependencies", install, scope, new AbortController().signal, versionProbe);
    assert.ok("scope" in admission);
    renameSync(scope.workspace, path.join(home, "old-workspace"));
    mkdirSync(scope.workspace, { mode: 0o700 });
    nameVersion(scope, `pnpm@${PINNED_VERSION}`);
    assert.throws(() => prepareCommand(admission.scope, install, install.args, scope.scratch), /package.json changed after pnpm admission/u);
});

test("a checked pnpm replaced after admission cannot run under the old version receipt", sandboxOptions, async (t) => {
    const { scope, hold } = fixture(t);
    nameVersion(scope, `pnpm@${PINNED_VERSION}`);
    const held = hold(PINNED_VERSION);
    const admission = await admitPnpm("install_dependencies", install, scope, new AbortController().signal, versionProbe);
    assert.ok("scope" in admission);
    writePnpm(held, HOST_VERSION);
    assert.throws(() => prepareCommand(admission.scope, install, install.args, scope.scratch), /checked executable changed/u);
});

test("a manifest changed during the version probe is refused under the lease", hostOptions, async (t) => {
    const { scope, hold } = fixture(t);
    nameVersion(scope, `pnpm@${PINNED_VERSION}`);
    hold(PINNED_VERSION);
    const admission = await admitPnpm("install_dependencies", install, scope, new AbortController().signal, async () => {
        nameVersion(scope, "pnpm@12.99.1");
        return PINNED_VERSION;
    });
    assert.ok("refusal" in admission);
    assert.match(admission.refusal.stderr, /package.json changed during pnpm admission/u);
    assert.deepEqual(readdirSync(scope.dependencyStateRoot!), []);
});

test("the version probe cannot access or mutate the granted workspace or its parent", sandboxOptions, async (t) => {
    const { home, scope, hold } = fixture(t);
    nameVersion(scope, `pnpm@${PINNED_VERSION}`);
    const held = hold(PINNED_VERSION);
    const manifest = path.join(scope.workspace, "package.json");
    const forbidden = path.join(home, "outside-probe");
    writeFileSync(held, `#!/bin/sh\nprintf 'bad' > '${manifest}' 2>/dev/null; printf 'bad' > '${forbidden}' 2>/dev/null; echo ${PINNED_VERSION}\n`);
    const admission = await admitPnpm("install_dependencies", install, scope, new AbortController().signal, probePnpmVersion);
    assert.ok("scope" in admission, JSON.stringify(admission));
    assert.match(readFileSync(manifest, "utf8"), /pnpm@12\.30\.1/u);
    assert.equal(existsSync(forbidden), false);
    assert.deepEqual(readdirSync(scope.scratch), []);
});

test("a workspace replaced by a link never chooses a version", hostOptions, async (t) => {
    const { home, scope, hold } = fixture(t);
    hold(PINNED_VERSION);
    const other = path.join(home, "other");
    mkdirSync(other);
    nameVersion({ ...scope, workspace: other }, `pnpm@${PINNED_VERSION}`);
    rmSync(scope.workspace, { recursive: true });
    symlinkSync(other, scope.workspace);
    assert.equal(workspaceExecutables(scope).pnpm, scope.executables.pnpm);
    assert.match((await refusal(scope))!, /not a plain file/u);
});

test("a version store or copy that leads out of the pnpm home is not used", hostOptions, (t) => {
    const { home, scope, hold } = fixture(t);
    nameVersion(scope, `pnpm@${PINNED_VERSION}`);
    const held = hold(PINNED_VERSION);
    const planted = path.join(scope.workspace, "pnpm");
    writePnpm(planted, PINNED_VERSION);
    rmSync(held);
    symlinkSync(planted, held);
    assert.equal(workspaceExecutables(scope).pnpm, scope.executables.pnpm);

    const store = scope.pnpmVersionStore!;
    rmSync(store, { recursive: true });
    symlinkSync(scope.workspace, store);
    const resolved = resolveTrustedExecutables(["pnpm"], { HOME: home, PNPM_HOME: path.dirname(store) }, home);
    assert.equal(resolved.pnpmVersionStore, undefined);
});

test("the named version leads the PATH a command's children search", sandboxOptions, (t) => {
    const { scope, hold } = fixture(t);
    nameVersion(scope, `pnpm@${PINNED_VERSION}`);
    const held = hold(PINNED_VERSION);
    const prepared = prepareCommand(scope, install, install.args, scope.scratch);
    assert.ok(prepared.args.includes(held));
    const found = spawnSync("/bin/sh", ["-c", "command -v pnpm"], { env: { PATH: prepared.env.PATH }, encoding: "utf8" });
    assert.equal(found.stdout.trim(), held);
});

test("the install tool refuses before it starts or records anything, then runs the named version", sandboxOptions, async (t) => {
    const { home, scope, hold } = fixture(t);
    nameVersion(scope, `pnpm@${PINNED_VERSION}`);
    const taskDirectory = path.join(home, "tasks");
    mkdirSync(taskDirectory, { mode: 0o700 });
    const created = createCommandsMcpServer({
        role: "worker",
        workspaceId: null,
        catalogue: parseCommandCatalogue({ version: 1, commands: { install_dependencies: install } }),
        scope,
        taskDirectory,
        isAuthorized: () => true,
        tryAcquireWorkspace: () => ({ noteCommand: () => {}, release: () => {} })
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "pnpm-version-test", version: "1.0.0" });
    t.after(async () => {
        await client.close();
        await created.close();
    });
    await created.server.connect(serverTransport);
    await client.connect(clientTransport);
    assert.deepEqual(created.commandIds, ["install_dependencies"], "a missing version does not hide the tool");

    const refused = await client.callTool({ name: "install_dependencies", arguments: {} });
    const result = refused.structuredContent as { status: string; stderr: string; workspaceMayHaveChanged: boolean };
    assert.equal(refused.isError, true);
    assert.equal(result.status, "startup_failure");
    assert.match(result.stderr, /needs pnpm 12\.30\.1/u);
    assert.equal(result.workspaceMayHaveChanged, false);
    assert.deepEqual(readdirSync(scope.dependencyStateRoot!), [], "a refused install is not an interrupted one");
    assert.equal(existsSync(path.join(scope.workspace, "ran")), false);

    // Fetching the version is all it takes; the same server then installs.
    hold(PINNED_VERSION);
    const installed = await client.callTool({ name: "install_dependencies", arguments: {} });
    assert.equal(installed.isError, false, JSON.stringify(installed));
    assert.equal(readFileSync(path.join(scope.workspace, "ran"), "utf8"), PINNED_VERSION);
    assert.deepEqual(readdirSync(scope.dependencyStateRoot!), []);
});
