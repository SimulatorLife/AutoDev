import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { resolveCommandInvocation } from "../src/mcp/command-invocation.ts";
import { parseCommandCatalogue, parseCommandCatalogueText, parseCommandInput } from "../src/mcp/commands-catalogue.ts";
import {
    commandSandboxProfile,
    createGitHubGitInvocation,
    prepareCommand,
    resolveTrustedExecutables,
    runConfinedCommand
} from "../src/mcp/commands-execution.ts";
import {
    type GitHubRepositoryIdentity,
    hasCanonicalGitHubOrigin,
    isPublishableBranch,
    isSafeGitBranchName,
    parseGitHubRepositoryIdentity
} from "../src/mcp/commands-github-policy.ts";
import { type GitHubAccess, startGitHubProxy } from "../src/mcp/commands-github-proxy.ts";
import { gitConfigEnvironment } from "../src/mcp/git-config-environment.ts";

const OWNER = "AutoDev";
const REPOSITORY = "commands-fixture";
const TOKEN = "fixture-runtime-token";
const REPOSITORY_IDENTITY: GitHubRepositoryIdentity = { owner: OWNER, repository: REPOSITORY };
const CANONICAL_ORIGIN = `https://github.com/${OWNER}/${REPOSITORY}.git`;

function installedCatalogue() {
    const file = path.join(import.meta.dirname, "..", "..", "config", "commands.json");
    return parseCommandCatalogueText(readFileSync(file, "utf8"));
}

interface ProcessResult {
    readonly status: number | null;
    readonly stdout: string;
    readonly stderr: string;
}

interface BackendRequest {
    readonly method: string;
    readonly path: string;
    readonly authorization: string | undefined;
}

interface GitBackendFixture {
    readonly port: number;
    readonly requests: BackendRequest[];
    readonly server: Server;
    setRejectRequests(isRejecting: boolean): void;
}

function setupEnvironment(home: string): NodeJS.ProcessEnv {
    return {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
        TMPDIR: home,
        LANG: "C",
        LC_ALL: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null"
    };
}

function runGitSync(cwd: string, arguments_: readonly string[], environment: NodeJS.ProcessEnv): string {
    const result = spawnSync("git", [...arguments_], { cwd, env: environment, encoding: "utf8" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`git ${arguments_[0] ?? ""} failed: ${result.stderr}`);
    return result.stdout.trim();
}

function runGit(cwd: string, arguments_: readonly string[], environment: NodeJS.ProcessEnv): Promise<ProcessResult> {
    return new Promise((resolve, reject) => {
        const child = spawn("git", [...arguments_], { cwd, env: environment, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
            stdout += chunk;
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
            stderr += chunk;
        });
        child.once("error", reject);
        child.once("close", (status) => resolve({ status, stdout, stderr }));
    });
}

async function listen(server: Server): Promise<number> {
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
        });
    });
    const address = server.address() as AddressInfo | null;
    assert.ok(address && address.port > 0);
    return address.port;
}

async function closeServer(server: Server): Promise<void> {
    if (!server.listening) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function readRequestBody(request: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks);
}

function parseCgiResponse(output: Buffer): { status: number; headers: Record<string, string>; body: Buffer } | null {
    let separator = output.indexOf(Buffer.from("\r\n\r\n"));
    let separatorLength = 4;
    if (separator < 0) {
        separator = output.indexOf(Buffer.from("\n\n"));
        separatorLength = 2;
    }
    if (separator < 0) return null;

    const headerText = output.subarray(0, separator).toString("latin1");
    const headers: Record<string, string> = {};
    let status = 200;
    for (const line of headerText.split(/\r?\n/u)) {
        const colon = line.indexOf(":");
        if (colon < 1) continue;
        const name = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim();
        if (name === "status") {
            status = Number(value.slice(0, 3));
        } else {
            headers[name] = value;
        }
    }
    return { status, headers, body: output.subarray(separator + separatorLength) };
}

async function startGitBackend(projectRoot: string, home: string): Promise<GitBackendFixture> {
    const requests: BackendRequest[] = [];
    let isRejectRequests = false;
    const server = createServer((request, response) => {
        void (async () => {
            requests.push({
                method: request.method ?? "",
                path: request.url ?? "",
                authorization: request.headers.authorization
            });
            if (isRejectRequests) {
                request.resume();
                response.writeHead(401, { "content-type": "text/plain", "content-length": "0" });
                response.end();
                return;
            }

            const body = await readRequestBody(request);
            const target = new URL(request.url ?? "/", "http://fixture.invalid");
            const environment: NodeJS.ProcessEnv = {
                PATH: process.env.PATH ?? "/usr/bin:/bin",
                HOME: home,
                GIT_PROJECT_ROOT: projectRoot,
                GIT_HTTP_EXPORT_ALL: "1",
                PATH_INFO: target.pathname,
                QUERY_STRING: target.search.slice(1),
                REQUEST_METHOD: request.method ?? "GET",
                CONTENT_TYPE: request.headers["content-type"] ?? "",
                CONTENT_LENGTH: String(body.length),
                HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "",
                GIT_PROTOCOL: String(request.headers["git-protocol"] ?? ""),
                GATEWAY_INTERFACE: "CGI/1.1",
                SERVER_PROTOCOL: "HTTP/1.1",
                SERVER_NAME: "127.0.0.1",
                SERVER_PORT: String((server.address() as AddressInfo).port),
                SERVER_ADDR: "127.0.0.1",
                REMOTE_ADDR: "127.0.0.1",
                REMOTE_USER: "local-fixture",
                LANG: "C",
                LC_ALL: "C",
                GIT_CONFIG_NOSYSTEM: "1",
                GIT_CONFIG_GLOBAL: "/dev/null"
            };
            const backend = spawnSync("git", ["http-backend"], {
                cwd: projectRoot,
                env: environment,
                input: body,
                encoding: "buffer",
                maxBuffer: 16 * 1024 * 1024
            });
            if (backend.error || backend.status !== 0) {
                response.writeHead(502, { "content-length": "0" });
                response.end();
                return;
            }
            const parsed = parseCgiResponse(backend.stdout ?? Buffer.alloc(0));
            if (!parsed) {
                response.writeHead(502, { "content-length": "0" });
                response.end();
                return;
            }
            response.writeHead(parsed.status, parsed.headers);
            response.end(parsed.body);
        })().catch(() => {
            if (!response.headersSent) response.writeHead(502, { "content-length": "0" });
            response.end();
        });
    });
    const port = await listen(server);
    return {
        port,
        requests,
        server,
        setRejectRequests(isRejecting) {
            isRejectRequests = isRejecting;
        }
    };
}

function upstreamFor(port: number) {
    return {
        requestUpstream: (
            options: {
                readonly method: "GET" | "POST";
                readonly path: string;
                readonly headers: Readonly<Record<string, string>>;
                readonly signal: AbortSignal;
            },
            callback: (response: IncomingMessage) => void
        ) =>
            httpRequest(
                {
                    hostname: "127.0.0.1",
                    port,
                    path: options.path,
                    method: options.method,
                    headers: { ...options.headers },
                    signal: options.signal
                },
                callback
            )
    };
}

function brokerEnvironment(home: string, config: readonly (readonly [string, string])[]): NodeJS.ProcessEnv {
    return {
        ...setupEnvironment(home),
        GIT_TERMINAL_PROMPT: "0",
        ...gitConfigEnvironment(config)
    };
}

async function runScopedGit(workspace: string, home: string, backend: GitBackendFixture, access: GitHubAccess, branch: string) {
    const proxy = await startGitHubProxy({ repository: REPOSITORY_IDENTITY, access, token: TOKEN }, upstreamFor(backend.port));
    try {
        const { operation } = access;
        const invocation = createGitHubGitInvocation(operation, proxy, [operation, "--", branch]);
        const environment = brokerEnvironment(home, [["core.fsmonitor", "false"], ...invocation.gitConfiguration]);
        assert.equal(environment.AUTODEV_GITHUB_TOKEN, undefined);
        assert.equal(environment.GITHUB_PERSONAL_ACCESS_TOKEN, undefined);
        assert.ok(!invocation.arguments.includes(TOKEN));
        return await runGit(workspace, invocation.arguments, environment);
    } finally {
        await proxy.close();
    }
}

function runScopedPush(workspace: string, home: string, backend: GitBackendFixture): Promise<ProcessResult> {
    return runScopedGit(workspace, home, backend, { operation: "push", branch: "main" }, "main");
}

async function proxyRequest(
    endpoint: string,
    requestPath: string,
    method: "GET" | "POST",
    authorization: string,
    body?: Buffer
): Promise<{ status: number; body: Buffer }> {
    const url = new URL(endpoint);
    return new Promise((resolve, reject) => {
        const request = httpRequest(
            {
                hostname: url.hostname,
                port: Number(url.port),
                path: requestPath,
                method,
                headers: {
                    authorization,
                    ...(body && {
                        "content-type": "application/x-git-receive-pack-request",
                        "content-length": String(body.length)
                    })
                }
            },
            (response: IncomingMessage) => {
                const chunks: Buffer[] = [];
                response.on("data", (chunk: Buffer | string) => {
                    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                });
                response.once("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks) }));
            }
        );
        request.once("error", reject);
        request.end(body);
    });
}

async function resolveOrNull<T>(promise: Promise<T>): Promise<T | null> {
    try {
        return await promise;
    } catch {
        return null;
    }
}

function pktLine(payload: string): Buffer {
    const body = Buffer.from(payload, "ascii");
    return Buffer.concat([Buffer.from((body.length + 4).toString(16).padStart(4, "0"), "ascii"), body]);
}

async function startWorkspaceFixture(root: string) {
    const environment = setupEnvironment(root);
    const projectRoot = path.join(root, "project");
    const bare = path.join(projectRoot, OWNER, REPOSITORY + ".git");
    const seed = path.join(root, "seed");
    const workspace = path.join(root, "workspace");
    const hooks = path.join(root, "untrusted-hooks");
    const hookMarker = path.join(root, "hook-ran");
    const credentialMarker = path.join(root, "credential-helper-ran");
    const askpassMarker = path.join(root, "askpass-ran");

    mkdirSync(path.dirname(bare), { recursive: true });
    runGitSync(root, ["init", "--bare", "--initial-branch=main", bare], environment);
    runGitSync(bare, ["config", "http.receivepack", "true"], environment);
    runGitSync(root, ["init", "--initial-branch=main", seed], environment);
    runGitSync(seed, ["config", "user.name", "Local Fixture"], environment);
    runGitSync(seed, ["config", "user.email", "fixture@example.invalid"], environment);
    writeFileSync(path.join(seed, "README.md"), "fixture base\n");
    runGitSync(seed, ["add", "README.md"], environment);
    runGitSync(seed, ["commit", "-m", "fixture base"], environment);
    runGitSync(seed, ["push", bare, "main"], environment);
    runGitSync(root, ["clone", bare, workspace], environment);
    runGitSync(workspace, ["config", "user.name", "Local Fixture"], environment);
    runGitSync(workspace, ["config", "user.email", "fixture@example.invalid"], environment);
    runGitSync(workspace, ["remote", "set-url", "origin", CANONICAL_ORIGIN], environment);
    writeFileSync(path.join(workspace, "README.md"), "fixture pushed change\n");
    runGitSync(workspace, ["add", "README.md"], environment);
    runGitSync(workspace, ["commit", "-m", "fixture pushed change"], environment);

    mkdirSync(hooks, { recursive: true });
    writeFileSync(path.join(hooks, "pre-push"), `#!/bin/sh\ntouch ${hookMarker}\n`);
    chmodSync(path.join(hooks, "pre-push"), 0o755);
    const askpass = path.join(root, "untrusted-askpass");
    writeFileSync(askpass, `#!/bin/sh\ntouch ${askpassMarker}\nprintf ignored\n`);
    chmodSync(askpass, 0o755);
    runGitSync(workspace, ["config", "--local", "core.hooksPath", hooks], environment);
    runGitSync(workspace, ["config", "--local", "core.askPass", askpass], environment);
    runGitSync(workspace, ["config", "--local", "credential.helper", `!touch ${credentialMarker}`], environment);
    runGitSync(workspace, ["config", "--local", "http.extraHeader", "Authorization: Bearer workspace-config"], environment);
    runGitSync(workspace, ["config", "--local", "http.proxy", "http://127.0.0.1:1"], environment);

    return { projectRoot, bare, workspace, hooks, hookMarker, credentialMarker, askpassMarker, environment };
}

test("a broker-owned GitHub proxy pushes only one explicit branch through a local Git HTTP fixture", async (context: TestContext) => {
    const root = mkdtempSync(path.join(tmpdir(), "commands-github-"));
    const fixture = await startWorkspaceFixture(root);
    const backend = await startGitBackend(fixture.projectRoot, root);
    context.after(async () => {
        await closeServer(backend.server);
        rmSync(root, { recursive: true, force: true });
    });

    assert.deepEqual(parseGitHubRepositoryIdentity(`${OWNER}/${REPOSITORY}`), REPOSITORY_IDENTITY);
    assert.equal(parseGitHubRepositoryIdentity("owner/repository/extra"), null);
    assert.equal(hasCanonicalGitHubOrigin(fixture.workspace, REPOSITORY_IDENTITY), true);
    assert.equal(isSafeGitBranchName("release/2026.12"), true);
    for (const branch of ["--all", "-option", "main:other", "bad..name", "bad//name", ".hidden", "branch.lock", "main~1", String.raw`main\nnext`]) {
        assert.equal(isSafeGitBranchName(branch), false, branch);
    }

    const firstPush = await runScopedPush(fixture.workspace, root, backend);
    assert.equal(firstPush.status, 0, firstPush.stderr);
    const published = runGitSync(fixture.bare, ["rev-parse", "refs/heads/main"], fixture.environment);
    const localHead = runGitSync(fixture.workspace, ["rev-parse", "HEAD"], fixture.environment);
    assert.equal(published, localHead);
    assert.equal(readFileSync(path.join(fixture.workspace, "README.md"), "utf8"), "fixture pushed change\n");
    assert.equal(runGitSync(root, ["--git-dir", fixture.bare, "show", "refs/heads/main:README.md"], fixture.environment), "fixture pushed change");
    assert.equal(backend.requests.length, 2);
    assert.deepEqual(
        backend.requests.map(({ path: requestPath }) => requestPath),
        [`/${OWNER}/${REPOSITORY}.git/info/refs?service=git-receive-pack`, `/${OWNER}/${REPOSITORY}.git/git-receive-pack`]
    );
    assert.ok(backend.requests.every(({ authorization }) => authorization === "Basic " + Buffer.from(`x-access-token:${TOKEN}`).toString("base64")));
    assert.equal(readFileSync(path.join(fixture.workspace, ".git", "config"), "utf8").includes(TOKEN), false);
    assert.equal(readFileSync(path.join(fixture.workspace, ".git", "config"), "utf8").includes("workspace-config"), true);
    assert.equal(isMarkerMissing(fixture.hookMarker), true);

    const safeInvocation = createGitHubGitInvocation(
        "push",
        {
            repository: REPOSITORY_IDENTITY,
            endpoint: "http://127.0.0.1:43210",
            remoteUrl: `http://127.0.0.1:43210/${OWNER}/${REPOSITORY}.git`,
            clientAuthorization: "Bearer " + "A".repeat(43)
        },
        ["push", "--", "main"]
    );
    assert.deepEqual(safeInvocation.arguments.slice(0, 7), [
        "--no-pager",
        "push",
        "--porcelain",
        "--no-verify",
        "--no-follow-tags",
        "--no-force",
        "--"
    ]);
    assert.equal(safeInvocation.arguments.at(-2), `http://127.0.0.1:43210/${OWNER}/${REPOSITORY}.git`);
    assert.equal(safeInvocation.arguments.at(-1), "refs/heads/main:refs/heads/main");
    assert.ok(safeInvocation.arguments.every((argument) => !argument.includes(TOKEN)));
    assert.ok(safeInvocation.gitConfiguration.some(([key, value]) => key === "credential.helper" && value === ""));
    assert.ok(safeInvocation.gitConfiguration.some(([key, value]) => key === "http.proxy" && value === ""));
    assert.ok(safeInvocation.gitConfiguration.some(([key, value]) => key === "http.extraHeader" && value === ""));
    assert.match(safeInvocationTransportNonce(safeInvocation), /^[A-Za-z0-9_-]{40,}$/u);
    const scratch = path.join(root, "profile-scratch");
    const cache = path.join(root, "profile-cache");
    mkdirSync(scratch, { mode: 0o700 });
    mkdirSync(cache, { mode: 0o700 });
    const profile = commandSandboxProfile(fixture.workspace, scratch, cache, [path.dirname(realpathSync(process.execPath))], {
        gitHubPort: safeInvocation.gitHubPort
    });
    assert.ok(profile.includes(`(allow network-outbound (remote ip "localhost:${safeInvocation.gitHubPort}"))`));
    assert.ok(profile.includes(`(allow network-inbound (remote ip "localhost:${safeInvocation.gitHubPort}"))`));
    assert.ok(!profile.includes('(allow network-outbound (remote ip "localhost:*"))'));

    const upstreamCount = backend.requests.length;
    const policyProxy = await startGitHubProxy(
        { repository: REPOSITORY_IDENTITY, access: { operation: "push", branch: "main" }, token: TOKEN },
        upstreamFor(backend.port)
    );
    try {
        const wrongAuth = await proxyRequest(
            policyProxy.endpoint,
            `/${OWNER}/${REPOSITORY}.git/info/refs?service=git-receive-pack`,
            "GET",
            "Bearer incorrect"
        );
        assert.equal(wrongAuth.status, 401);
        const wrongPath = await proxyRequest(
            policyProxy.endpoint,
            "/other/repository.git/info/refs?service=git-receive-pack",
            "GET",
            policyProxy.clientAuthorization
        );
        assert.equal(wrongPath.status, 404);
        const oldObject = "1".repeat(40);
        const deleted = pktLine(`${oldObject} ${"0".repeat(40)} refs/heads/main\0report-status\n`);
        const refusedDelete = await proxyRequest(
            policyProxy.endpoint,
            `/${OWNER}/${REPOSITORY}.git/git-receive-pack`,
            "POST",
            policyProxy.clientAuthorization,
            Buffer.concat([deleted, Buffer.from("0000", "ascii")])
        );
        assert.equal(refusedDelete.status, 400);
        assert.equal(backend.requests.length, upstreamCount);
    } finally {
        await policyProxy.close();
    }

    const multiReferenceProxy = await startGitHubProxy(
        { repository: REPOSITORY_IDENTITY, access: { operation: "push", branch: "main" }, token: TOKEN },
        upstreamFor(backend.port)
    );
    try {
        const firstUpdate = pktLine(`${"1".repeat(40)} ${"2".repeat(40)} refs/heads/main\0report-status\n`);
        const secondUpdate = pktLine(`${"2".repeat(40)} ${"3".repeat(40)} refs/heads/other\n`);
        const refusedMultipleReferences = await proxyRequest(
            multiReferenceProxy.endpoint,
            `/${OWNER}/${REPOSITORY}.git/git-receive-pack`,
            "POST",
            multiReferenceProxy.clientAuthorization,
            Buffer.concat([firstUpdate, secondUpdate, Buffer.from("0000", "ascii")])
        );
        assert.equal(refusedMultipleReferences.status, 400);
        assert.equal(backend.requests.length, upstreamCount);
    } finally {
        await multiReferenceProxy.close();
    }

    writeFileSync(path.join(fixture.workspace, "denied.txt"), "not published\n");
    runGitSync(fixture.workspace, ["add", "denied.txt"], fixture.environment);
    runGitSync(fixture.workspace, ["commit", "-m", "deny credential fallback"], fixture.environment);
    backend.setRejectRequests(true);
    const deniedPush = await runScopedPush(fixture.workspace, root, backend);
    assert.notEqual(deniedPush.status, 0);
    assert.equal(isMarkerMissing(fixture.credentialMarker), true);
    assert.equal(isMarkerMissing(fixture.askpassMarker), true);
    backend.setRejectRequests(false);

    const peer = path.join(root, "peer");
    runGitSync(root, ["clone", fixture.bare, peer], fixture.environment);
    runGitSync(peer, ["config", "user.name", "Local Peer"], fixture.environment);
    runGitSync(peer, ["config", "user.email", "peer@example.invalid"], fixture.environment);
    writeFileSync(path.join(peer, "peer.txt"), "advanced remotely\n");
    runGitSync(peer, ["add", "peer.txt"], fixture.environment);
    runGitSync(peer, ["commit", "-m", "advance remote"], fixture.environment);
    runGitSync(peer, ["push", "origin", "main"], fixture.environment);
    writeFileSync(path.join(fixture.workspace, "local-after-divergence.txt"), "local commit\n");
    runGitSync(fixture.workspace, ["add", "local-after-divergence.txt"], fixture.environment);
    runGitSync(fixture.workspace, ["commit", "-m", "diverge from remote"], fixture.environment);

    const remoteBeforeRejectedPush = runGitSync(fixture.bare, ["rev-parse", "refs/heads/main"], fixture.environment);
    const nonFastForward = await runScopedPush(fixture.workspace, root, backend);
    assert.notEqual(nonFastForward.status, 0);
    assert.match(nonFastForward.stdout + nonFastForward.stderr, /rejected|non-fast-forward|fetch first/iu);
    assert.equal(runGitSync(fixture.bare, ["rev-parse", "refs/heads/main"], fixture.environment), remoteBeforeRejectedPush);
});

function isMarkerMissing(marker: string): boolean {
    return !existsSync(marker);
}

function safeInvocationTransportNonce(invocation: ReturnType<typeof createGitHubGitInvocation>): string {
    const header = invocation.gitConfiguration.find(([key, value]) => key === "http.extraHeader" && value.startsWith("Authorization: Bearer "));
    return header?.[1].slice("Authorization: Bearer ".length) ?? "";
}

test(
    "prepared GitHub pushes use the proxy port and never receive the broker secret",
    { skip: process.platform !== "darwin" },
    (context: TestContext) => {
        const root = mkdtempSync(path.join(tmpdir(), "commands-github-prepare-"));
        context.after(() => rmSync(root, { recursive: true, force: true }));
        const workspace = path.join(root, "workspace");
        const scratch = path.join(root, "scratch");
        const cache = path.join(root, "cache");
        for (const directory of [workspace, scratch, cache]) mkdirSync(directory, { mode: 0o700 });

        const trusted = resolveTrustedExecutables(["git"]);
        const git = trusted.executables.git;
        assert.ok(git);
        const catalogue = installedCatalogue();
        const definition = catalogue.commands.git_push!;
        const nonce = "A".repeat(43);
        const transport = {
            repository: REPOSITORY_IDENTITY,
            endpoint: "http://127.0.0.1:43210",
            remoteUrl: `http://127.0.0.1:43210/${OWNER}/${REPOSITORY}.git`,
            clientAuthorization: `Bearer ${nonce}`
        };
        const prepared = prepareCommand(
            {
                workspace,
                scratch,
                cache,
                toolchainRoots: trusted.toolchainRoots,
                executables: { git },
                gitHubTransport: transport
            },
            definition,
            ["push", "--", "main"],
            scratch
        );
        const invocation = createGitHubGitInvocation("push", transport, ["push", "--", "main"]);

        assert.deepEqual(prepared.args.slice(-invocation.arguments.length), invocation.arguments);
        assert.equal(prepared.env.GIT_CONFIG_NOSYSTEM, "1");
        assert.equal(prepared.env.GIT_CONFIG_GLOBAL, "/dev/null");
        assert.equal(prepared.env.GIT_TERMINAL_PROMPT, "0");
        assert.equal(prepared.env.AUTODEV_GITHUB_TOKEN, undefined);
        assert.equal(prepared.env.GITHUB_PERSONAL_ACCESS_TOKEN, undefined);
        assert.ok(!JSON.stringify(prepared.env).includes(TOKEN));
        const configCount = Number(prepared.env.GIT_CONFIG_COUNT);
        const config = Array.from({ length: configCount }, (_, index) => [
            prepared.env[`GIT_CONFIG_KEY_${index}`],
            prepared.env[`GIT_CONFIG_VALUE_${index}`]
        ]);
        assert.ok(config.some(([key, value]) => key === "http.extraHeader" && value === `Authorization: Bearer ${nonce}`));
        assert.ok(config.some(([key, value]) => key === "credential.helper" && value === ""));
        for (const setting of ["maintenance.autoDetach", "gc.autoDetach"])
            assert.ok(
                config.some(([key, value]) => key === setting && value === "false"),
                `${setting}: no Git process outlives its command`
            );
        assert.ok(config.some(([key, value]) => key === "http.proxy" && value === ""));
        assert.ok(prepared.args[1]?.includes(`localhost:${new URL(transport.endpoint).port}`));
    }
);

test("GitHub push policy rejects unsupported remotes and malformed catalogue branches", async (context: TestContext) => {
    const root = mkdtempSync(path.join(tmpdir(), "commands-github-policy-"));
    const fixture = await startWorkspaceFixture(root);
    context.after(() => rmSync(root, { recursive: true, force: true }));

    assert.equal(hasCanonicalGitHubOrigin(fixture.workspace, REPOSITORY_IDENTITY), true);
    const catalogue = installedCatalogue();
    const push = catalogue.commands.git_push!;
    for (const branch of ["--all", "main:other", "bad..name", "bad//name", ".hidden", "branch.lock", "main~1"]) {
        assert.throws(() => parseCommandInput(push, { branch }));
    }
    assert.equal(parseCommandInput(push, { branch: "release/2026.12" }).options.branch, "release/2026.12");
    assert.throws(() => parseCommandCatalogue({ version: 1, commands: { git_push: { ...push, args: ["push", "--mirror"] } } }));
    runGitSync(fixture.workspace, ["remote", "set-url", "origin", "git@github.com:AutoDev/commands-fixture.git"], fixture.environment);
    assert.equal(hasCanonicalGitHubOrigin(fixture.workspace, REPOSITORY_IDENTITY), false);
    runGitSync(fixture.workspace, ["remote", "set-url", "origin", CANONICAL_ORIGIN], fixture.environment);
    runGitSync(fixture.workspace, ["remote", "set-url", "--push", "origin", "https://github.com/other/repository.git"], fixture.environment);
    assert.equal(hasCanonicalGitHubOrigin(fixture.workspace, REPOSITORY_IDENTITY), false);
});

function createCheckoutScope(root: string, workspace: string) {
    const scratch = path.join(root, "scratch");
    const cache = path.join(root, "cache");
    for (const directory of [scratch, cache]) mkdirSync(directory, { mode: 0o700 });
    return { workspace, scratch, cache, ...resolveTrustedExecutables(["git"]) };
}

/**
Another clone publishes a commit and a tag, as a merged pull request would.
*/
function advanceRemote(root: string, bare: string, environment: NodeJS.ProcessEnv): string {
    const peer = path.join(root, "peer");
    runGitSync(root, ["clone", bare, peer], environment);
    writeFileSync(path.join(peer, "merged.txt"), "merged elsewhere\n");
    runGitSync(peer, ["add", "merged.txt"], environment);
    runGitSync(peer, ["-c", "user.name=Peer", "-c", "user.email=peer@example.invalid", "commit", "-m", "merged elsewhere"], environment);
    runGitSync(peer, ["tag", "v1"], environment);
    runGitSync(peer, ["push", "origin", "main", "v1"], environment);
    return runGitSync(peer, ["rev-parse", "HEAD"], environment);
}

test("a fetch moves only the remote-tracking branch, and its transport cannot publish", async (context: TestContext) => {
    const root = mkdtempSync(path.join(tmpdir(), "commands-github-fetch-"));
    const { projectRoot, bare, workspace, environment, ...markers } = await startWorkspaceFixture(root);
    const backend = await startGitBackend(projectRoot, root);
    context.after(async () => {
        await closeServer(backend.server);
        rmSync(root, { recursive: true, force: true });
    });
    const merged = advanceRemote(root, bare, environment);
    const read = (...arguments_: string[]) => runGitSync(workspace, arguments_, environment);
    const localHead = read("rev-parse", "HEAD");
    const config = readFileSync(path.join(workspace, ".git", "config"), "utf8");

    const fetched = await runScopedGit(workspace, root, backend, { operation: "fetch" }, "main");
    assert.equal(fetched.status, 0, fetched.stderr);
    assert.equal(read("rev-parse", "refs/remotes/origin/main"), merged);
    assert.equal(read("rev-parse", "HEAD"), localHead, "the local branch stays");
    assert.equal(read("tag", "--list"), "", "no tag is copied");
    assert.equal(read("status", "--porcelain"), "", "no file changes");
    assert.equal(existsSync(path.join(workspace, ".git", "FETCH_HEAD")), false);
    assert.equal(readFileSync(path.join(workspace, ".git", "config"), "utf8"), config);
    assert.ok(backend.requests.every(({ path: requested }) => requested.includes("git-upload-pack")));
    assert.ok([markers.hookMarker, markers.credentialMarker, markers.askpassMarker].every(isMarkerMissing));

    const missing = await runScopedGit(workspace, root, backend, { operation: "fetch" }, "absent");
    assert.notEqual(missing.status, 0);

    const upstreamCount = backend.requests.length;
    const proxy = await startGitHubProxy(
        { repository: REPOSITORY_IDENTITY, access: { operation: "fetch" }, token: TOKEN },
        upstreamFor(backend.port)
    );
    context.after(() => proxy.close());
    const repositoryUrl = `/${OWNER}/${REPOSITORY}.git`;
    const update = Buffer.concat([pktLine(`${localHead} ${merged} refs/heads/main\0report-status\n`), Buffer.from("0000", "ascii")]);
    const refused = await Promise.all([
        proxyRequest(proxy.endpoint, `${repositoryUrl}/info/refs?service=git-receive-pack`, "GET", proxy.clientAuthorization),
        proxyRequest(proxy.endpoint, `${repositoryUrl}/git-receive-pack`, "POST", proxy.clientAuthorization, update),
        proxyRequest(proxy.endpoint, "/other/repository.git/info/refs?service=git-upload-pack", "GET", proxy.clientAuthorization)
    ]);
    assert.deepEqual(
        refused.map(({ status }) => status),
        [404, 404, 404]
    );
    assert.equal(backend.requests.length, upstreamCount, "nothing reached GitHub");
});

test(
    "[host] a root without a shell takes a pull request from its branch back to the updated base branch",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    async (context: TestContext) => {
        const temporary = realpathSync(tmpdir());
        const root = mkdtempSync(path.join(temporary, "commands-github-branch-"));
        const { projectRoot, bare, workspace, environment } = await startWorkspaceFixture(root);
        const backend = await startGitBackend(projectRoot, root);
        context.after(async () => {
            await closeServer(backend.server);
            rmSync(root, { recursive: true, force: true });
        });
        const read = (...arguments_: string[]) => runGitSync(workspace, arguments_, environment);
        const checkoutScope = createCheckoutScope(root, workspace);
        read("reset", "--hard", "refs/remotes/origin/main");
        const merged = advanceRemote(root, bare, environment);
        const { commands } = installedCatalogue();
        const run = (name: string, input: Record<string, string>) => {
            const definition = commands[name]!;
            const { argv } = resolveCommandInvocation(definition, input, workspace);
            return runConfinedCommand(
                name,
                definition,
                argv,
                checkoutScope,
                new AbortController().signal,
                () => {},
                () => {}
            );
        };
        const expectSuccess = async (name: string, input: Record<string, string>) => {
            const result = await run(name, input);
            assert.equal(result.status, "succeeded", `${name}: ${result.stderr}`);
        };
        const fetchMain = () => runScopedGit(workspace, root, backend, { operation: "fetch" }, "main");

        assert.equal((await fetchMain()).status, 0);
        await expectSuccess("git_start_branch", { branch: "autodev/fix-login", start_point: "origin/main" });
        assert.equal(read("branch", "--show-current"), "autodev/fix-login");
        assert.equal(read("rev-parse", "HEAD"), merged, "the branch starts from GitHub's base branch, not the stale local one");
        assert.throws(() => read("config", "branch.autodev/fix-login.merge"), "a plain push or pull has no upstream to act on");

        writeFileSync(path.join(workspace, "merged.txt"), "uncommitted work\n");
        assert.equal((await run("git_switch", { branch: "main" })).status, "failed");
        assert.equal(readFileSync(path.join(workspace, "merged.txt"), "utf8"), "uncommitted work\n", "uncommitted work is never overwritten");
        read("checkout", "--", "merged.txt");

        await expectSuccess("git_switch", { branch: "main" });
        await expectSuccess("git_fast_forward", { revision: "origin/main" });
        assert.equal(read("rev-parse", "main"), merged);

        writeFileSync(path.join(workspace, "local.txt"), "only here\n");
        read("add", "local.txt");
        read("commit", "-m", "only here");
        const diverged = read("rev-parse", "HEAD");
        read("update-ref", "refs/remotes/origin/main", read("commit-tree", merged + "^{tree}", "-p", merged, "-m", "other work"));
        assert.equal((await run("git_fast_forward", { revision: "origin/main" })).status, "failed");
        assert.equal(read("rev-parse", "HEAD"), diverged, "diverged work is left for the user");
    }
);

test("branch commands take one plain branch name and no option", () => {
    const { commands } = installedCatalogue();
    for (const [name, rest] of [
        ["git_fetch", {}],
        ["git_start_branch", { start_point: "origin/main" }],
        ["git_switch", {}]
    ] as const) {
        assert.equal(parseCommandInput(commands[name]!, { branch: "autodev/fix-login", ...rest }).options.branch, "autodev/fix-login");
        for (const branch of ["--all", "-f", "main:other", "bad..name", "main~1", "@{-1}"]) {
            assert.throws(() => parseCommandInput(commands[name]!, { branch, ...rest }), `${name} ${branch}`);
        }
    }
    assert.throws(() => parseCommandInput(commands.git_start_branch!, { branch: "autodev/x", start_point: "--force" }));
    assert.throws(() => parseCommandInput(commands.git_fast_forward!, { revision: "--no-ff" }));
    const fetch = commands.git_fetch!;
    assert.throws(() => parseCommandCatalogue({ version: 1, commands: { git_fetch: { ...fetch, args: ["fetch", "--all"] } } }));
    assert.throws(() => parseCommandCatalogue({ version: 1, commands: { git_fetch: { ...fetch, gitHubTransport: "push" } } }));
});

test("pull-request delivery publishes only AutoDev's own branches", () => {
    for (const branch of ["main", "feature/x", "autodev", "autodev/a/b", "autodev/"]) {
        assert.equal(isPublishableBranch(branch, "github-pr"), false, branch);
    }
    assert.equal(isPublishableBranch("autodev/fix-login", "github-pr"), true);
    assert.equal(isPublishableBranch("main", "local"), true);
});

test("cancelling a scoped GitHub proxy aborts its upstream request", async (context: TestContext) => {
    const root = mkdtempSync(path.join(tmpdir(), "commands-github-cancel-"));
    const upstreamStarted = Promise.withResolvers<void>();
    const upstreamClosed = Promise.withResolvers<void>();
    const backend = createServer((request, _response) => {
        request.resume();
        request.socket.once("close", upstreamClosed.resolve);
        upstreamStarted.resolve();
    });
    const port = await listen(backend);
    context.after(async () => {
        await closeServer(backend);
        rmSync(root, { recursive: true, force: true });
    });

    const controller = new AbortController();
    const proxy = await startGitHubProxy(
        { repository: REPOSITORY_IDENTITY, access: { operation: "push", branch: "main" }, token: TOKEN, signal: controller.signal },
        upstreamFor(port)
    );
    const pending = resolveOrNull(
        proxyRequest(proxy.endpoint, `/${OWNER}/${REPOSITORY}.git/info/refs?service=git-receive-pack`, "GET", proxy.clientAuthorization)
    );
    await upstreamStarted;
    controller.abort();
    await proxy.close();
    await pending;
    await upstreamClosed;
    assert.equal(backend.listening, true);
});

test("the push proxy refuses a credential that carries a control character", async () => {
    for (const code of [0, 0x09, 0x0a, 0x1f, 0x7f]) {
        await assert.rejects(
            // Already aborted, so a credential that is wrongly accepted fails here instead of leaving a proxy listening.
            startGitHubProxy({
                repository: REPOSITORY_IDENTITY,
                access: { operation: "push", branch: "main" },
                token: `fixture${String.fromCharCode(code)}token`,
                signal: AbortSignal.abort()
            }),
            /GitHub authorization is unavailable/u
        );
    }
});
