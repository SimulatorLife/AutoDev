/**
The independently supervised Runtime Commands service host.

The Runtime Commands service owns command execution: one process, one
scheduler, one durable native task store, reached only through an
authenticated local socket. It is hosted the way the MCP gateway is
hosted -- launchd starts it, the installer reconciles it, and a readiness
check proves it serves before an installation is called operational --
but it is independent of the gateway. The gateway never launches a
second command runner, and this host never serves the gateway's
surfaces.

Everything private about the host lives in the Runtime's own protected
service directory: the HMAC key the service authenticates grants with,
the installed state, and the LaunchAgent template. The key never reaches
an environment, a log or a LaunchAgent, and the socket lives in a short
private directory because the platform's socket path has a hard length
bound.
*/
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { didWaitForProbe } from "@simulatorlife/autodev-runtime/shared/bounded-wait";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import { z } from "zod";

import { resolveCommandsScope } from "../mcp/commands-main.ts";
import { type RuntimeCommandsService, type RuntimeCommandsServiceOptions, startRuntimeCommandsService } from "../mcp/commands-service.ts";
import { isCommandsServiceOwnerReady } from "../mcp/commands-service-transport.ts";
import { ensurePrivateDirectory, privateRead, privateWrite } from "../shared/private-service-files.ts";
import { onStopSignal } from "../shared/stop-signal.ts";
import { doesLaunchAgentMatch, type LaunchAgentValues, renderLaunchAgent, resolveLaunchAgentValues } from "./macos/launchagent.ts";
import {
    captureLaunchAgent,
    failureDetail,
    LaunchdClient,
    launchdJobPid,
    launchdReplacementPid,
    restoreLaunchAgent,
    unrestoredServiceError
} from "./macos/launchd.ts";
import { installedServiceRunner, serviceSearchPath, withInstallLock } from "./mcp-gateway-service.ts";
import { currentRuntimeSourceGeneration } from "./runtime-source-generation.ts";
import {
    defaultServiceReplacementDependencies,
    drainServiceForReplacement,
    replacementStatusFile,
    serveReplacementDrain
} from "./service-replacement.ts";
import { sleep } from "./sleep.ts";

/**
The launchd job that supervises the Runtime Commands service. It is
independent of the gateway's job: neither service restarts the other,
and each answers for its own readiness.
*/
export const COMMANDS_SERVICE_HOST_LABEL = "com.codex.autodev-commands-service";

/**
The entry point the supervised job runs, relative to the installed
Runtime source tree. The job names a generation, not the `src` link, so
installing a new Runtime changes the job definition and reconciliation
restarts the service instead of leaving it running superseded code.
*/
export const COMMANDS_SERVICE_HOST_RUNNER = "cli/commands-service.ts";

const COMMANDS_SERVICE_SECRET_FILE = "service.key";
const COMMANDS_SERVICE_STATE_FILE = "state.json";
const COMMANDS_SERVICE_STAGED_STATE_FILE = "staged.json";
const COMMANDS_SERVICE_TEMPLATE_FILE = "launchagent.plist";
const COMMANDS_SERVICE_LOGS_DIRECTORY = "logs";
const COMMANDS_SERVICE_SOCKET_FILE = "commands.sock";

/**
The canonical Apple property list DTD. It identifies the document type; no
process fetches it, so the scheme Apple publishes is the one to name.
*/
// eslint-disable-next-line unicorn/prefer-https -- the identifier is the one Apple publishes; no process fetches it.
const PROPERTY_LIST_DOCTYPE = "http://www.apple.com/DTDs/PropertyList-1.0.dtd";

/**
The Runtime's own 32-byte HMAC key format.
*/
const SECRET_PATTERN = /^[0-9a-f]{64}$/u;

/**
The bound the Commands service itself enforces on a socket path. The
host never hands the service a path it would refuse.
*/
const MAX_SOCKET_PATH_BYTES = 96;

/**
How long the reconcile waits for the supervised service to serve its
socket, and how long it waits for a replaced service to release it.
*/
const READINESS_TIMEOUT_MS = 30_000;
const SOCKET_RELEASE_TIMEOUT_MS = 10_000;

export interface CommandsServiceHostPaths {
    readonly repositoryRoot: string;
    readonly home: string;
    readonly codexHome: string;
}

/**
The installed state of the host: what runs it, where it serves, and
which Runtime generation it belongs to. It never holds the service key.
*/
export const commandsServiceHostStateSchema = z.strictObject({
    version: z.literal(1),
    label: z.literal(COMMANDS_SERVICE_HOST_LABEL),
    socketPath: z.string().min(1).max(512).refine(path.isAbsolute),
    node: z.string().refine(path.isAbsolute),
    runner: z.string().refine(path.isAbsolute),
    repositoryRoot: z.string().refine(path.isAbsolute),
    codexHome: z.string().refine(path.isAbsolute),
    home: z.string().refine(path.isAbsolute),
    generation: z.string().min(1).max(128),
    servicePath: z.string().min(1),
    logDirectory: z.string().refine(path.isAbsolute)
});
export type CommandsServiceHostState = z.infer<typeof commandsServiceHostStateSchema>;

/**
The host's protected service directory inside one installation's home.
*/
export function commandsServiceHostDirectory(codexHome: string): string {
    return path.join(codexHome, "commands-service");
}

/**
The installed state file.
*/
export function commandsServiceHostStateFile(codexHome: string): string {
    return path.join(commandsServiceHostDirectory(codexHome), COMMANDS_SERVICE_STATE_FILE);
}

/**
Candidate state is private to its exact runner until readiness commits it.
*/
function commandsServiceHostStagedStateFile(codexHome: string): string {
    return path.join(commandsServiceHostDirectory(codexHome), COMMANDS_SERVICE_STAGED_STATE_FILE);
}

/**
The service's private HMAC key file. It is readable by the owner alone
and never leaves this directory.
*/
export function commandsServiceHostSecretFile(codexHome: string): string {
    return path.join(commandsServiceHostDirectory(codexHome), COMMANDS_SERVICE_SECRET_FILE);
}

/**
The LaunchAgent template the host renders its job from.
*/
export function commandsServiceHostTemplateFile(codexHome: string): string {
    return path.join(commandsServiceHostDirectory(codexHome), COMMANDS_SERVICE_TEMPLATE_FILE);
}

/**
The LaunchAgent stdout and stderr directory, separate from the service
key and state.
*/
export function commandsServiceHostLogsDirectory(codexHome: string): string {
    return path.join(commandsServiceHostDirectory(codexHome), COMMANDS_SERVICE_LOGS_DIRECTORY);
}

/**
The installed LaunchAgent of the supervised service.
*/
export function commandsServiceHostLaunchAgentPath(paths: CommandsServiceHostPaths): string {
    return path.join(paths.home, "Library", "LaunchAgents", COMMANDS_SERVICE_HOST_LABEL + ".plist");
}

/**
The job definition the host renders. Its values are the shared
LaunchAgent placeholders, so the rendered job escapes them exactly as
every other Runtime-owned job does.
*/
const COMMANDS_SERVICE_HOST_TEMPLATE = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "${PROPERTY_LIST_DOCTYPE}">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${COMMANDS_SERVICE_HOST_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>__SERVICE_NODE__</string>
    <string>__SERVICE_RUNNER__</string>
    <string>run</string>
    <string>__SERVICE_REPOSITORY_ROOT__</string>
    <string>__SERVICE_HOME__</string>
    <string>__SERVICE_CODEX_HOME__</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>__SERVICE_HOME__</string>
    <key>PATH</key>
    <string>__SERVICE_PATH__</string>
  </dict>
  <key>WorkingDirectory</key>
  <string>__SERVICE_WORKING_DIRECTORY__</string>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ExitTimeOut</key>
  <integer>15</integer>
  <key>StandardOutPath</key>
  <string>__SERVICE_LOG_DIRECTORY__/stdout.log</string>
  <key>StandardErrorPath</key>
  <string>__SERVICE_LOG_DIRECTORY__/stderr.log</string>
</dict>
</plist>
`;

/**
The installed state of the host. A file whose shape no longer matches
is treated as absent so the next reconcile re-projects it, while
unreadable JSON still fails loudly.
*/
export function readCommandsServiceHostState(codexHome: string): CommandsServiceHostState | undefined {
    const raw = privateRead(commandsServiceHostStateFile(codexHome));
    return raw ? parseCommandsServiceHostState(raw) : undefined;
}

/**
Only the launching generation may read its staged configuration. Other
clients read the committed state; a superseded runner cannot borrow the
candidate's generation or socket.
*/
export function readCommandsServiceHostStartupState(codexHome: string, runner: string): CommandsServiceHostState | undefined {
    const raw = privateRead(commandsServiceHostStagedStateFile(codexHome));
    if (raw) {
        const staged = parseCommandsServiceHostState(raw);
        if (!staged || staged.runner === runner) return staged;
    }
    const committed = readCommandsServiceHostState(codexHome);
    return committed?.runner === runner ? committed : undefined;
}

/**
The installed state, parsed. A file whose shape no longer matches is
treated as absent so the next reconcile re-projects it, while unreadable
JSON still fails loudly.
*/
function parseCommandsServiceHostState(text: string): CommandsServiceHostState | undefined {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new Error("The Runtime Commands service state file is not valid JSON");
    }
    const result = commandsServiceHostStateSchema.safeParse(parsed);
    return result.success ? result.data : undefined;
}

/**
The service's private HMAC key, provisioned once and never rotated by
an install: a rotated key revokes every admitted grant, so the key
outlives the generation that created it.
*/
export function ensureCommandsServiceHostSecret(codexHome: string): string {
    const file = commandsServiceHostSecretFile(codexHome);
    const existing = privateRead(file);
    if (existing) {
        if (!SECRET_PATTERN.test(existing)) throw new Error("The Runtime Commands service key is not a 32-byte HMAC key.");
        return existing;
    }
    const secret = randomBytes(32).toString("hex");
    privateWrite(file, secret + "\n");
    return secret;
}

/**
The installed service key, or null when the host has none.
*/
export function readCommandsServiceHostSecret(codexHome: string): string | null {
    const value = privateRead(commandsServiceHostSecretFile(codexHome));
    return SECRET_PATTERN.test(value) ? value : null;
}

/**
The private directory the service's socket lives in.

The socket path has a hard platform bound, and an installation's home
may be too long to carry it. The socket therefore lives in a short
private directory named for the installation it belongs to, so two
installations on one machine never share an endpoint.
*/
export function commandsServiceHostSocketDirectory(codexHome: string): string {
    const suffix = createHash("sha256").update(codexHome).digest("hex").slice(0, 12);
    const rejected: string[] = [];
    for (const root of ["/tmp", "/var/tmp", tmpdir()]) {
        let physical: string;
        try {
            physical = realpathSync(root);
        } catch {
            rejected.push(root + ": is unavailable");
            continue;
        }
        const directory = path.join(physical, "autodev-commands-" + suffix);
        const socketPath = path.join(directory, COMMANDS_SERVICE_SOCKET_FILE);
        if (Buffer.byteLength(socketPath, "utf8") <= MAX_SOCKET_PATH_BYTES) return directory;
        rejected.push(socketPath + " is longer than the socket path bound");
    }
    throw new Error("No short directory is available for the Runtime Commands service socket: " + rejected.join("; "));
}

function assertSocketPathLength(socketPath: string): void {
    if (Buffer.byteLength(socketPath, "utf8") > MAX_SOCKET_PATH_BYTES)
        throw new Error("The Runtime Commands service socket path is longer than the platform bound.");
}

/**
Whether the service's socket answers. A stale socket file left by a
service that died does not answer, so it never proves readiness.
*/
export function doesCommandsServiceSocketAnswer(socketPath: string, timeoutMs = 1000): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
        const socket = createConnection(socketPath);
        const finish = (isAnswering: boolean): void => {
            clearTimeout(timer);
            socket.destroy();
            resolve(isAnswering);
        };
        const timer = setTimeout(() => finish(false), timeoutMs);
        timer.unref?.();
        socket.once("connect", () => finish(true));
        socket.once("error", () => finish(false));
    });
}

/**
The launchd operations the host drives. The readiness of a job is
observed through its own reported pid.
*/
export type CommandsServiceHostLaunchd = Pick<LaunchdClient, "isLoaded" | "bootout" | "disable" | "enable" | "bootstrap" | "print">;

/**
Everything the host needs from the machine, so its lifecycle can be
exercised without a real launchd, a real job or a real service.
*/
export interface CommandsServiceHostDependencies {
    readonly platform: NodeJS.Platform;
    readonly launchd: (home: string) => CommandsServiceHostLaunchd;
    readonly launchValues: (paths: CommandsServiceHostPaths) => LaunchAgentValues;
    /**
  The private directory the service's socket lives in.
  */
    readonly socketDirectory: (codexHome: string) => string;
    /**
  Start the service itself. The composition root owns the service's
  own scope and grant policy; the host owns its lifecycle.
  */
    readonly startService: (options: RuntimeCommandsServiceOptions) => Promise<RuntimeCommandsService>;
    /**
  Whether the service's socket answers.
  */
    readonly probe: (socketPath: string) => Promise<boolean>;
    /**
    Prove the exact installed process owns the listening protocol.
    */
    readonly probeReady: (state: CommandsServiceHostState, secret: string, pid: number) => Promise<boolean>;
    /**
  Return once this service process runs no command and starts none.
  */
    readonly drainCommands: (pid: number, codexHome: string) => Promise<void>;
    readonly wait: typeof didWaitForProbe;
    readonly sleep: (ms: number) => Promise<void>;
}

/**
The host's production dependencies.
*/
export function defaultCommandsServiceHostDependencies(): CommandsServiceHostDependencies {
    return {
        platform: process.platform,
        launchd: (home) => new LaunchdClient({ home }),
        launchValues: resolveLaunchAgentValues,
        socketDirectory: commandsServiceHostSocketDirectory,
        startService: startRuntimeCommandsService,
        probe: (socketPath) => doesCommandsServiceSocketAnswer(socketPath),
        probeReady: (state, secret, pid) => isCommandsServiceOwnerReady(state.socketPath, secret, state.generation, pid),
        drainCommands: (pid, codexHome) =>
            drainServiceForReplacement(
                pid,
                { service: "Runtime Commands service", file: replacementStatusFile(commandsServiceHostDirectory(codexHome)) },
                defaultServiceReplacementDependencies(writeLine)
            ),
        wait: didWaitForProbe,
        sleep
    };
}

/**
The LaunchAgent values the host's job renders from.
*/
function commandsServiceHostLaunchValues(
    paths: CommandsServiceHostPaths,
    state: CommandsServiceHostState,
    values: LaunchAgentValues
): LaunchAgentValues {
    return {
        ...values,
        service: {
            node: state.node,
            runner: state.runner,
            repositoryRoot: paths.repositoryRoot,
            codexHome: paths.codexHome,
            workingDirectory: paths.repositoryRoot,
            servicePath: state.servicePath,
            logDirectory: state.logDirectory
        }
    };
}

/**
Write the job template the host renders from. The template is part of
the protected state: it is the only description of the job, and it
holds no credential.
*/
function writeCommandsServiceHostTemplate(codexHome: string): string {
    const file = commandsServiceHostTemplateFile(codexHome);
    privateWrite(file, COMMANDS_SERVICE_HOST_TEMPLATE);
    return file;
}

/**
The state the host would install for these paths.
*/
function nextCommandsServiceHostState(
    paths: CommandsServiceHostPaths,
    values: LaunchAgentValues,
    socketPath: string,
    generation: string
): CommandsServiceHostState {
    return commandsServiceHostStateSchema.parse({
        version: 1,
        label: COMMANDS_SERVICE_HOST_LABEL,
        socketPath,
        node: values.nodeBin,
        runner: installedServiceRunner(paths, COMMANDS_SERVICE_HOST_RUNNER),
        repositoryRoot: paths.repositoryRoot,
        codexHome: paths.codexHome,
        home: paths.home,
        generation,
        servicePath: serviceSearchPath(paths.home, [values.nodeBin]),
        logDirectory: commandsServiceHostLogsDirectory(paths.codexHome)
    });
}

/**
Whether the installed host matches its state and serves.
*/
export async function isCommandsServiceHostReady(
    paths: CommandsServiceHostPaths,
    dependencies: CommandsServiceHostDependencies = defaultCommandsServiceHostDependencies()
): Promise<boolean> {
    try {
        if (lstatSync(commandsServiceHostStagedStateFile(paths.codexHome), { throwIfNoEntry: false })) return false;
        const state = readCommandsServiceHostState(paths.codexHome);
        const secret = readCommandsServiceHostSecret(paths.codexHome);
        if (
            !state ||
            !secret ||
            state.generation !== currentRuntimeSourceGeneration(paths.codexHome) ||
            state.runner !== installedServiceRunner(paths, COMMANDS_SERVICE_HOST_RUNNER)
        )
            return false;
        const values = dependencies.launchValues(paths);
        if (state.node !== values.nodeBin) return false;
        const template = commandsServiceHostTemplateFile(paths.codexHome);
        if (
            !existsSync(template) ||
            !doesLaunchAgentMatch(template, commandsServiceHostLaunchAgentPath(paths), commandsServiceHostLaunchValues(paths, state, values))
        )
            return false;
        return (
            (await isInstalledCommandsOwnerReady(state, secret, dependencies.launchd(paths.home), dependencies)) &&
            currentRuntimeSourceGeneration(paths.codexHome) === state.generation &&
            !lstatSync(commandsServiceHostStagedStateFile(paths.codexHome), { throwIfNoEntry: false })
        );
    } catch {
        return false;
    }
}

/**
A connecting listener is not evidence of the supervised process or its generation.
*/
async function isInstalledCommandsOwnerReady(
    state: CommandsServiceHostState,
    secret: string,
    launchd: CommandsServiceHostLaunchd,
    dependencies: CommandsServiceHostDependencies
): Promise<boolean> {
    try {
        if (!launchd.isLoaded(COMMANDS_SERVICE_HOST_LABEL)) return false;
        const pid = launchdJobPid(launchd.print(COMMANDS_SERVICE_HOST_LABEL));
        if (pid === null || !(await dependencies.probeReady(state, secret, pid))) return false;
        return launchd.isLoaded(COMMANDS_SERVICE_HOST_LABEL) && launchdJobPid(launchd.print(COMMANDS_SERVICE_HOST_LABEL)) === pid;
    } catch {
        // A transient launchd observation failure is not a readiness receipt.
        return false;
    }
}

/**
Wait for the replaced service to let go of its socket, and take the
socket file back when it is left behind by a service that died. A
socket that still answers belongs to a live service and is never taken.
*/
async function releaseCommandsServiceSocket(socketPath: string, dependencies: CommandsServiceHostDependencies): Promise<void> {
    if (!existsSync(socketPath)) return;
    const released = await dependencies.wait(
        { probe: () => Promise.resolve(!existsSync(socketPath)), sleep: dependencies.sleep },
        SOCKET_RELEASE_TIMEOUT_MS
    );
    if (released) return;
    if (await dependencies.probe(socketPath)) throw new Error("The previous Runtime Commands service is still serving its socket.");
    const identity = lstatSync(socketPath, { throwIfNoEntry: false });
    if (identity?.isSocket() && (!process.getuid || identity.uid === process.getuid())) unlinkSync(socketPath);
}

/**
Reconcile the Runtime Commands service host: provision its protected
state, publish its job and prove that it serves.

A reconcile that finds the installed host already serving its current
generation changes nothing. A replaced service first finishes the commands it
runs; one that cannot, or a candidate that fails, leaves the previous service
running.
*/
export function ensureCommandsServiceHost(
    paths: CommandsServiceHostPaths,
    dependencies: CommandsServiceHostDependencies = defaultCommandsServiceHostDependencies()
): Promise<CommandsServiceHostState> {
    return Promise.try(() => {
        if (dependencies.platform !== "darwin") throw new Error("The Runtime Commands service host currently requires macOS");
        const directory = commandsServiceHostDirectory(paths.codexHome);
        ensurePrivateDirectory(directory);
        return withInstallLock(directory, () => reconcileCommandsServiceHost(paths, dependencies));
    });
}

async function reconcileCommandsServiceHost(
    paths: CommandsServiceHostPaths,
    dependencies: CommandsServiceHostDependencies
): Promise<CommandsServiceHostState> {
    const stagedFile = commandsServiceHostStagedStateFile(paths.codexHome);
    if (lstatSync(stagedFile, { throwIfNoEntry: false }))
        throw new Error("The Runtime Commands service has an unresolved staged installation; verify its owner before retrying.");
    ensurePrivateDirectory(commandsServiceHostLogsDirectory(paths.codexHome));
    const secret = ensureCommandsServiceHostSecret(paths.codexHome);
    const socketDirectory = dependencies.socketDirectory(paths.codexHome);
    ensurePrivateDirectory(socketDirectory);
    const socketPath = path.join(socketDirectory, COMMANDS_SERVICE_SOCKET_FILE);
    assertSocketPathLength(socketPath);
    const values = dependencies.launchValues(paths);
    const generation = currentRuntimeSourceGeneration(paths.codexHome);
    if (!generation) throw new Error("The Runtime is not installed; the Runtime Commands service host has no generation to run.");
    const state = nextCommandsServiceHostState(paths, values, socketPath, generation);
    const prior = readCommandsServiceHostState(paths.codexHome);
    const template = writeCommandsServiceHostTemplate(paths.codexHome);
    const plistFile = commandsServiceHostLaunchAgentPath(paths);
    const stateFile = commandsServiceHostStateFile(paths.codexHome);
    const launchValues = commandsServiceHostLaunchValues(paths, state, values);
    const isUnchanged = prior !== undefined && JSON.stringify(prior) === JSON.stringify(state);
    if (isUnchanged && doesLaunchAgentMatch(template, plistFile, launchValues) && (await isCommandsServiceHostReady(paths, dependencies))) {
        writeLine("AutoDev Runtime Commands service already ready: " + state.socketPath);
        return prior;
    }
    const launchd = dependencies.launchd(paths.home);
    const previous = captureLaunchAgent(launchd, COMMANDS_SERVICE_HOST_LABEL, plistFile);
    let isStopped = false;
    let isRollbackFailed = false;
    let stage = "staging";
    try {
        // Stopping this service cancels every command it runs.
        stage = "command drain";
        const runningPid = previous.wasRunning
            ? launchdReplacementPid(launchd.print(COMMANDS_SERVICE_HOST_LABEL), COMMANDS_SERVICE_HOST_LABEL)
            : null;
        if (runningPid !== null) await dependencies.drainCommands(runningPid, paths.codexHome);
        stage = "launchd stop";
        launchd.bootout(COMMANDS_SERVICE_HOST_LABEL, runningPid);
        isStopped = true;
        stage = "socket release";
        await releaseCommandsServiceSocket(socketPath, dependencies);
        stage = "state staging";
        privateWrite(stagedFile, JSON.stringify(state, null, 2) + "\n");
        stage = "launchd start";
        renderLaunchAgent(template, plistFile, launchValues);
        launchd.enable(COMMANDS_SERVICE_HOST_LABEL);
        launchd.bootstrap(plistFile);
        stage = "service readiness";
        if (
            !(await dependencies.wait(
                { probe: () => isInstalledCommandsOwnerReady(state, secret, launchd, dependencies), sleep: dependencies.sleep },
                READINESS_TIMEOUT_MS
            ))
        )
            throw new Error("The Runtime Commands service did not become ready");
        stage = "state commit";
        if (currentRuntimeSourceGeneration(paths.codexHome) !== state.generation)
            throw new Error("The installed Runtime generation changed while the Commands service was starting.");
        privateWrite(stateFile, JSON.stringify(state, null, 2) + "\n");
        writeLine("AutoDev Runtime Commands service ready: " + state.socketPath);
        return state;
    } catch (error) {
        if (isStopped) {
            try {
                // Withdraw the candidate before a previous runner may start.
                restoreLaunchAgent(launchd, previous, () => {
                    rmSync(stagedFile, { force: true });
                    if (prior && previous.plist) privateWrite(stateFile, JSON.stringify(prior, null, 2) + "\n");
                    else rmSync(stateFile, { force: true });
                });
            } catch (rollbackError) {
                isRollbackFailed = true;
                throw unrestoredServiceError(`The Runtime Commands service setup failed (${stage})`, error, rollbackError);
            }
        }
        throw new Error(
            "The Runtime Commands service setup failed (" +
                stage +
                "): " +
                failureDetail(error) +
                "; the previous service configuration was retained.",
            { cause: error }
        );
    } finally {
        if (!isRollbackFailed) rmSync(stagedFile, { force: true });
    }
}

/**
Stop the service this host owns: the job is unloaded and disabled, and
the socket it served is taken back. The protected state and the service
key stay, so a later reconcile brings the same service back rather than
issuing a new key.
*/
export function stopCommandsServiceHost(
    paths: CommandsServiceHostPaths,
    dependencies: CommandsServiceHostDependencies = defaultCommandsServiceHostDependencies()
): Promise<{ readonly wasRunning: boolean }> {
    return Promise.try(() => {
        const directory = commandsServiceHostDirectory(paths.codexHome);
        ensurePrivateDirectory(directory);
        return withInstallLock(directory, async () => {
            const launchd = dependencies.launchd(paths.home);
            const wasRunning = launchd.isLoaded(COMMANDS_SERVICE_HOST_LABEL);
            launchd.bootout(COMMANDS_SERVICE_HOST_LABEL);
            launchd.disable(COMMANDS_SERVICE_HOST_LABEL);
            const stagedFile = commandsServiceHostStagedStateFile(paths.codexHome);
            const stagedRaw = privateRead(stagedFile);
            const staged = stagedRaw ? parseCommandsServiceHostState(stagedRaw) : undefined;
            if (stagedRaw && !staged)
                throw new Error("The staged Commands installation is invalid; the service is stopped and its state was retained.");
            const state = readCommandsServiceHostState(paths.codexHome);
            const sockets = new Set([state?.socketPath, staged?.socketPath].filter((socket): socket is string => socket !== undefined));
            await Promise.all(Array.from(sockets, (socket) => releaseCommandsServiceSocket(socket, dependencies)));
            rmSync(stagedFile, { force: true });
            return { wasRunning };
        });
    });
}

/**
Run the Runtime Commands service until launchd stops it.

The service owns the Runtime's command execution; this process is only
its host. It publishes no surface of its own and holds no credential
beyond the key it reads from the protected service directory.
*/
export async function runCommandsServiceHost(
    paths: CommandsServiceHostPaths,
    environment: NodeJS.ProcessEnv = process.env,
    dependencies: CommandsServiceHostDependencies = defaultCommandsServiceHostDependencies(),
    runningRunner = path.join(realpathSync(path.resolve(import.meta.dirname, "..")), COMMANDS_SERVICE_HOST_RUNNER)
): Promise<number> {
    const state = readCommandsServiceHostStartupState(paths.codexHome, runningRunner);
    if (!state) {
        writeErrorLine("The Runtime Commands service is not configured.");
        return 1;
    }
    const secret = readCommandsServiceHostSecret(paths.codexHome);
    if (!secret) {
        writeErrorLine("The Runtime Commands service key is unavailable.");
        return 1;
    }
    ensurePrivateDirectory(path.dirname(state.socketPath));
    if (await dependencies.probe(state.socketPath)) {
        writeErrorLine("The Runtime Commands service is already serving its socket.");
        return 1;
    }
    const stale = lstatSync(state.socketPath, { throwIfNoEntry: false });
    if (stale?.isSocket() && (!process.getuid || stale.uid === process.getuid())) unlinkSync(state.socketPath);
    let service: RuntimeCommandsService;
    try {
        service = await dependencies.startService({
            codexHome: state.codexHome,
            originContext: {
                home: state.home,
                repositoryRoot: state.repositoryRoot,
                catalogueWorkspace: state.repositoryRoot
            },
            socketPath: state.socketPath,
            secret,
            generation: state.generation,
            resolveScope: (grant) =>
                resolveCommandsScope({
                    moduleDirectory: import.meta.dirname,
                    env: environment,
                    home: state.home,
                    args: ["--role", grant.role, "--workspace", grant.workspace]
                }),
            isGrantCurrent: (grant) => grant.generation === state.generation
        });
    } catch (error) {
        writeErrorLine("The Runtime Commands service could not start: " + errorMessage(error));
        return 1;
    }
    writeLine("AutoDev Runtime Commands service serving: " + state.socketPath);
    const replacement = serveReplacementDrain({
        file: replacementStatusFile(commandsServiceHostDirectory(paths.codexHome)),
        scheduler: service.scheduler
    });
    await waitForStopSignal();
    replacement.close();
    await service.close();
    return 0;
}

/**
Resolve when the host is asked to stop. launchd stops a supervised
service with a termination signal, and the service closes its socket
and its scheduler on the way out.
*/
function waitForStopSignal(): Promise<void> {
    return new Promise<void>((resolve) => {
        onStopSignal(resolve);
    });
}
