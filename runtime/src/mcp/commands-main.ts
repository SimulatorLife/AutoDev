/**
The Commands MCP server's stdio entry point.

The server runs as one process per admitted role/workspace scope. It reads
the *installed* catalogue -- the copy the installer materializes outside every
workspace -- and never the workspace's own declaration, so a live edit to the
checkout takes effect only through an install. When the installed catalogue
cannot be established, the server refuses to start.
*/
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
    chmodSync,
    closeSync,
    constants,
    existsSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    readSync,
    realpathSync,
    rmdirSync,
    rmSync,
    statSync,
    unlinkSync,
    writeFileSync
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
    type CommandLeaseProcessEvidence,
    hasModeBits,
    isGithubWorkspace,
    isRecord,
    type WorkspaceDelivery,
    workspaceDelivery
} from "@simulatorlife/autodev-core";
import { ConfigRepository, loadEffectiveConsumerConfig } from "@simulatorlife/autodev-data";
import { arePathsOverlapping, isPathWithin, resolvePathWithExistingAncestor } from "@simulatorlife/autodev-data/files";
import { autodevRunDirectory } from "@simulatorlife/autodev-runtime/shared/autodev-home";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { gitCommitIdentityEnvironment } from "@simulatorlife/autodev-runtime/shared/git-commit-identity";
import { readRuntimeSecret } from "@simulatorlife/autodev-runtime/shared/runtime-secrets";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

import { findHostWorkspace, resolveHostConfigPath } from "../shared/host-workspace.ts";
import { resolveObservedProjectId } from "../shared/observed-project-identity.ts";
import { writeAndSyncPrivateRecord } from "../shared/private-record.ts";
import { onStopSignal } from "../shared/stop-signal.ts";
import type { ChatgptGoalStore } from "./chatgpt-goals.ts";
import { isRecordedProcessAlive, readProcessStartIdentitySync } from "./command-process-tree.ts";
import { SUPERVISED_NOT_STARTED_KEY, SUPERVISED_SETTLED_KEY } from "./command-recovery-record.ts";
import type { CommandScheduler } from "./command-scheduler.ts";
import { workspaceScopedCommands, workspaceScriptCommands } from "./command-scripts.ts";
import type { DurableCommandTaskStore } from "./command-task-store.ts";
import {
    type CommandCatalogue,
    type CommandDefinition,
    isPackageRegistryRequired,
    MAX_CATALOGUE_BYTES,
    parseCommandCatalogueText,
    type PostSettleStatus
} from "./commands-catalogue.ts";
import { type CommandExecutionScope, commandWorkspaceKey, resolveTrustedExecutables } from "./commands-execution.ts";
import { parseGitHubRepositoryIdentity } from "./commands-github-policy.ts";
import { startRegistryProxy } from "./commands-registry-proxy.ts";
import {
    type CommandWorkspaceLease,
    createCommandsMcpServer,
    effectiveCommands,
    effectiveScriptRunner,
    profileScriptRunner
} from "./commands-server.ts";
import { GITHUB_MCP_TOKEN_SECRET } from "./launcher.ts";
import { configureCommandExecutionTelemetry, shutdownTelemetry } from "./mcp-telemetry.ts";

/**
The environment variable that names the role this server serves.
*/
const COMMANDS_ROLE_ENV = "AUTODEV_MCP_ROLE";
/**
The environment variable that names the canonical workspace id.
*/
const COMMANDS_WORKSPACE_ID_ENV = "AUTODEV_MCP_WORKSPACE_ID";
/**
The environment variable that names the workspace root.
*/
const COMMANDS_WORKSPACE_ENV = "AUTODEV_MCP_WORKSPACE";
/**
The command profile assigned to the workspace, if any.
*/
const COMMANDS_PROFILE_ENV = "AUTODEV_MCP_COMMAND_PROFILE";
/**
The registry dependency installation is pointed at.
*/
const COMMANDS_REGISTRY_ENV = "AUTODEV_COMMAND_REGISTRY";

/**
The installed catalogue's file name inside the Runtime's config directory.
*/
export const COMMAND_CATALOGUE_FILE = "commands.json";

const ABSOLUTE_COMMAND_STATE_ERROR = "Command state directory must be absolute.";

class CommandsAdmissionError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "CommandsAdmissionError";
    }
}

/**
The path the installed catalogue is read from.

It lives with the Runtime's own configuration -- the installed tree's
config directory -- and never inside a workspace. The check is explicit
rather than implied: when AutoDev itself is the workspace, the checkout's
copy of the catalogue is editable by the very agent it authorizes, and the
only safe answer is to refuse.
*/
function installedCataloguePath(moduleDirectory: string, workspace: string): string {
    const root = resolveRuntimeSourceRoot(moduleDirectory);
    const configDirectory = path.join(root, "config");
    // Both paths are compared in their physical form: a symlinked spelling of
    // the same directory is the same directory, and a spelling that hides it
    // must not be able to slip past the check.
    assertProtectedCatalogueDirectory(configDirectory);
    const catalogueDirectory = realpathSync(configDirectory);
    const catalogue = path.join(catalogueDirectory, COMMAND_CATALOGUE_FILE);
    // Resolve the file too, not just its parent. A link to an editable
    // catalogue must never be treated as the installed revision.
    let resolvedCatalogue: string;
    try {
        resolvedCatalogue = realpathSync(catalogue);
    } catch {
        throw new CommandsAdmissionError("The installed command catalogue is unavailable.");
    }
    let workspaceRoot: string;
    try {
        workspaceRoot = realpathSync(workspace);
    } catch {
        workspaceRoot = path.resolve(workspace);
    }
    if (isPathWithin(workspaceRoot, catalogue) || isPathWithin(workspaceRoot, resolvedCatalogue)) {
        throw new CommandsAdmissionError(
            "The installed command catalogue resolves inside the authorized workspace; an agent that can edit it would be editing its own authority. Install the Runtime and run the command surface from the installed configuration."
        );
    }
    if (resolvedCatalogue !== catalogue) {
        throw new CommandsAdmissionError("The installed command catalogue must not be a symbolic link.");
    }
    return catalogue;
}

/**
The catalogue's parent is itself authority-bearing: a writable or redirected
parent can replace an otherwise protected file. Use this same guard before
publication and at admission/revocation reads.
*/
export function assertProtectedCatalogueDirectory(directory: string): void {
    const stat = lstatSync(directory);
    if (stat.isSymbolicLink()) throw new CommandsAdmissionError("The installed command catalogue directory must not be a symbolic link.");
    if (!stat.isDirectory() || hasModeBits(stat.mode, 0o022, process.platform) || (process.getuid && stat.uid !== process.getuid())) {
        throw new CommandsAdmissionError("The installed command catalogue must be in a protected directory.");
    }
}

function isSameRegularFile(left: ReturnType<typeof fstatSync>, right: NonNullable<ReturnType<typeof lstatSync>>): boolean {
    return left.isFile() && right.isFile() && left.dev === right.dev && left.ino === right.ino;
}

/**
Read one protected revision through a descriptor, refusing symbolic links,
shared hard links and files writable by another user. The installed parent
directory must also be protected by the Runtime admission boundary.
*/
export function readInstalledCatalogue(cataloguePath: string): string {
    assertProtectedCatalogueDirectory(path.dirname(cataloguePath));
    // O_NOFOLLOW is not implemented on Windows. Check the leaf itself and
    // compare its identity with the opened descriptor on every platform.
    const before = lstatSync(cataloguePath);
    if (!before.isFile()) throw new CommandsAdmissionError("The installed command catalogue is not a protected regular file.");
    const descriptor = openSync(cataloguePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = fstatSync(descriptor);
        const current = lstatSync(cataloguePath);
        if (
            !isSameRegularFile(stat, before) ||
            !isSameRegularFile(stat, current) ||
            stat.nlink !== 1 ||
            hasModeBits(stat.mode, 0o022, process.platform) ||
            (process.getuid && stat.uid !== process.getuid())
        ) {
            throw new CommandsAdmissionError("The installed command catalogue is not a protected regular file.");
        }
        if (stat.size > MAX_CATALOGUE_BYTES) {
            throw new CommandsAdmissionError("The installed command catalogue exceeds its size limit.");
        }
        // Bound reads even if the file grows between fstat and read.
        const buffer = Buffer.alloc(Math.min(stat.size + 1, MAX_CATALOGUE_BYTES + 1));
        let bytes = 0;
        while (bytes < buffer.length) {
            const count = readSync(descriptor, buffer, bytes, buffer.length - bytes, null);
            if (count === 0) break;
            bytes += count;
        }
        if (bytes !== stat.size) {
            throw new CommandsAdmissionError("The installed command catalogue changed during read.");
        }
        return buffer.toString("utf8", 0, bytes);
    } finally {
        closeSync(descriptor);
    }
}

/**
The digest of the installed catalogue, which is what revocation is judged on.
*/
export function catalogueDigest(content: string): string {
    return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

/**
A revocation check bound to one installed catalogue revision.

The installed catalogue is re-read on every check. Replacement or removal
revokes this grant permanently once observed. The command server checks
active executions periodically as well as at lifecycle requests.
*/
function createInstalledCatalogueGrant(cataloguePath: string): {
    readonly digest: string;
    readonly catalogue: CommandCatalogue;
    isAuthorized(): boolean;
} {
    const content = readInstalledCatalogue(cataloguePath);
    const digest = catalogueDigest(content);
    const catalogue = parseCommandCatalogueText(content);
    let isRevoked = false;
    return {
        digest,
        catalogue,
        isAuthorized(): boolean {
            if (!isRevoked) {
                try {
                    isRevoked = catalogueDigest(readInstalledCatalogue(cataloguePath)) !== digest;
                } catch {
                    isRevoked = true;
                }
            }
            return !isRevoked;
        }
    };
}

/**
Validate state directories using the same ownership and physical-path rules
for leases, scratch and cache. A Runtime run directory may be readable by
other users, but never writable by them; command-private children are 0700.
*/
function commandDirectoryIdentity(directory: string, isPrivateDirectory: boolean) {
    const stat = lstatSync(directory);
    if (
        !stat.isDirectory() ||
        hasModeBits(stat.mode, isPrivateDirectory ? 0o077 : 0o022, process.platform) ||
        (process.getuid && stat.uid !== process.getuid())
    ) {
        throw new CommandsAdmissionError("Command state directory must be private and must not redirect.");
    }
    return stat;
}

function ensureCommandRunDirectory(runDirectory: string, workspace?: string): string {
    if (!path.isAbsolute(runDirectory)) {
        throw new CommandsAdmissionError(ABSOLUTE_COMMAND_STATE_ERROR);
    }
    const absolute = path.resolve(runDirectory);
    // A not-yet-created run directory has no realpath. Resolve its nearest
    // existing ancestor first, so even /tmp aliases and redirected parents
    // cannot cause us to create command state inside an admitted workspace.
    const physicalRun = resolvePathWithExistingAncestor(absolute);
    if (workspace && arePathsOverlapping(physicalRun, workspace)) {
        throw new CommandsAdmissionError("Command state directory overlaps the authorized workspace.");
    }
    mkdirSync(absolute, { recursive: true, mode: 0o700 });
    commandDirectoryIdentity(absolute, false);
    if (realpathSync(absolute) !== physicalRun) {
        throw new CommandsAdmissionError("Command state directory changed during admission.");
    }
    return physicalRun;
}

function isSameDirectory(directory: string, identity: ReturnType<typeof commandDirectoryIdentity>, isPrivateDirectory = false): boolean {
    try {
        const current = commandDirectoryIdentity(directory, isPrivateDirectory);
        return realpathSync(directory) === directory && current.dev === identity.dev && current.ino === identity.ino;
    } catch {
        return false;
    }
}

/**
Who holds a lease, and which command it was taken for.

The holder is the server process that took the lease; the command PID
names the independent supervisor registered before launch (older records
may name the command root). Only explicit settlement evidence establishes
that the executor finished its descendant cleanup.
*/
interface CommandLeaseRecord {
    readonly holder: number;
    readonly holderStart: string | null;
    readonly command: number | null;
    readonly commandStart: string | null;
    readonly prepared: boolean;
    readonly supervisedNotStarted: boolean;
    readonly settled: boolean;
    readonly cleanupUncertain: boolean;
}

/**
What a lease's record says about the workspace it protects.

`held` is a lease whose holder is alive. `abandoned` is one whose holder is
gone, whose command is no longer alive and whose settlement was recorded.
Without that proof, the lease is `unverifiable`: a root PID disappearing
does not establish that its detached descendants have exited.
*/
type CommandLeaseState = "held" | "abandoned" | "unverifiable";

export interface CommandLeaseReport extends CommandLeaseAssessment {
    readonly workspaceKey: string;
    readonly recoveryGuardPresent: boolean;
}

/**
Retained process/lease evidence, never a native command-task receipt.
*/
export function classifyRetainedCommandLease(lease: CommandLeaseReport): CommandLeaseProcessEvidence {
    if (lease.recoveryGuardPresent || lease.settlement === "uncertain" || lease.settlement === "unreadable") return "unresolved";
    if (lease.isHolderAlive || lease.isCommandAlive || lease.state === "held") return "active";
    if (lease.state === "unverifiable") return "unresolved";
    if (lease.launchProvenNotStarted) return "not_launched";
    return lease.settlement === "settled" ? "settled" : "unresolved";
}

const LEASE_PROCESS_ID = /^[0-9]+$/u;
const LEASE_KEY_ORDER = new Intl.Collator();
const LEASE_FILE_PREFIX = "command-";
const LEASE_FILE_SUFFIX = ".lock";
const LEASE_HOLDER_KEY = "holder";
const LEASE_HOLDER_START_KEY = "holder-start";
const LEASE_COMMAND_KEY = "command";
const LEASE_COMMAND_START_KEY = "command-start";
// This marker is written only by the gated supervisor protocol. The
// supervisor PID must be durably registered before the start message.
const LEASE_PREPARED_KEY = "prepared";
const LEASE_SETTLED_KEY = "settled";
const LEASE_UNCERTAIN_KEY = "uncertain";
const LEASE_WORKSPACE_KEY = /^[A-Za-z0-9._-]{1,128}$/u;
const LEASE_START_VALUE = /^[^\r\n=]{1,128}$/u;
const MAX_LEASE_BYTES = 1024;
const LEASE_RECOVERY_SUFFIX = ".recovery";

function hasLeaseRecoveryGuard(lockPath: string): boolean {
    try {
        lstatSync(`${lockPath}${LEASE_RECOVERY_SUFFIX}`);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
}

/**
Read a lease's record.

A record this cannot read is one whose provenance is unknown, and a lease
whose provenance is unknown is never reclaimed.
*/
/**
The facts one lease record can establish, as its lines are read.
*/
interface LeaseRecordFacts {
    holder: number | null;
    holderStart: string | null;
    command: number | null;
    commandStart: string | null;
    isPrepared: boolean;
    isSettled: boolean;
    isSupervisedSettled: boolean;
    isSupervisedNotStarted: boolean;
    isCleanupUncertain: boolean;
}

function emptyLeaseRecordFacts(): LeaseRecordFacts {
    return {
        holder: null,
        holderStart: null,
        command: null,
        commandStart: null,
        isPrepared: false,
        isSettled: false,
        isSupervisedSettled: false,
        isSupervisedNotStarted: false,
        isCleanupUncertain: false
    };
}

/**
Apply the settlement evidence a detached supervisor left behind.

A detached supervisor can finish after the broker has given up waiting for
its reply. Its independently verified evidence remains valid even when the
broker already recorded uncertainty.
*/
function didApplySupervisedLeaseLine(facts: LeaseRecordFacts, key: string, value: string): boolean {
    if (value !== "1" || facts.holder === null || facts.isSupervisedSettled || facts.isSupervisedNotStarted) return false;
    if (key === SUPERVISED_SETTLED_KEY && facts.command === null) return false;
    if (key === SUPERVISED_NOT_STARTED_KEY && !facts.isPrepared) return false;
    facts.isSupervisedSettled = key === SUPERVISED_SETTLED_KEY;
    facts.isSupervisedNotStarted = key === SUPERVISED_NOT_STARTED_KEY;
    return true;
}

/**
Apply the marker the gated supervisor protocol writes before a launch.
*/
function didApplyPreparedLeaseLine(facts: LeaseRecordFacts, value: string): boolean {
    if (value !== "1" || facts.holder === null || facts.isPrepared || facts.command !== null || facts.isSupervisedSettled) return false;
    facts.isPrepared = true;
    return true;
}

/**
Apply the broker's own settlement or uncertainty marker.
*/
function didApplySettledLeaseLine(facts: LeaseRecordFacts, key: string, value: string): boolean {
    if (value !== "1" || facts.holder === null) return false;
    facts.isSettled = key === LEASE_SETTLED_KEY;
    facts.isCleanupUncertain = key === LEASE_UNCERTAIN_KEY;
    return true;
}

/**
Apply the start marker of the holder or of the command it launched.
*/
function didApplyLeaseStartLine(facts: LeaseRecordFacts, key: string, value: string): boolean {
    if (!LEASE_START_VALUE.test(value)) return false;
    if (key === LEASE_HOLDER_START_KEY) {
        if (facts.holder === null || facts.holderStart !== null) return false;
        facts.holderStart = value;
        return true;
    }
    if (facts.command === null || facts.commandStart !== null) return false;
    facts.commandStart = value;
    return true;
}

/**
Apply the PID of the holder or of the command it launched.
*/
function didApplyLeaseProcessLine(facts: LeaseRecordFacts, key: string, value: string): boolean {
    if (facts.isSupervisedSettled || !LEASE_PROCESS_ID.test(value)) return false;
    const pid = Number(value);
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    if (key === LEASE_HOLDER_KEY) {
        if (facts.holder !== null) return false;
        facts.holder = pid;
        return true;
    }
    if (key !== LEASE_COMMAND_KEY || facts.holder === null || facts.command !== null) return false;
    facts.command = pid;
    return true;
}

/**
Apply one lease record line, or reject the whole record.
*/
function didApplyLeaseRecordLine(facts: LeaseRecordFacts, line: string): boolean {
    const separator = line.indexOf("=");
    if (separator <= 0) return false;
    const key = line.slice(0, separator);
    const value = line.slice(separator + 1);
    if (key === SUPERVISED_SETTLED_KEY || key === SUPERVISED_NOT_STARTED_KEY) return didApplySupervisedLeaseLine(facts, key, value);
    if (facts.isSettled || facts.isCleanupUncertain) return false;
    if (key === LEASE_PREPARED_KEY) return didApplyPreparedLeaseLine(facts, value);
    if (key === LEASE_SETTLED_KEY || key === LEASE_UNCERTAIN_KEY) return didApplySettledLeaseLine(facts, key, value);
    if (key === LEASE_HOLDER_START_KEY || key === LEASE_COMMAND_START_KEY) return didApplyLeaseStartLine(facts, key, value);
    return didApplyLeaseProcessLine(facts, key, value);
}

function readLeaseRecord(content: string): CommandLeaseRecord | null {
    // A partial write is not a settlement record.
    if (!content.endsWith("\n")) return null;
    const facts = emptyLeaseRecordFacts();
    for (const line of content.split("\n")) {
        if (line.length === 0) continue;
        if (!didApplyLeaseRecordLine(facts, line)) return null;
    }
    if (facts.holder === null) return null;
    return {
        holder: facts.holder,
        holderStart: facts.holderStart,
        command: facts.command,
        commandStart: facts.commandStart,
        prepared: facts.isPrepared,
        supervisedNotStarted: facts.isSupervisedNotStarted,
        settled: facts.isSettled || facts.isSupervisedSettled || facts.isSupervisedNotStarted,
        cleanupUncertain: facts.isCleanupUncertain && !facts.isSupervisedSettled && !facts.isSupervisedNotStarted
    };
}

/**
Read the lease file, if it is a readable regular file with a readable record.
*/
interface CommandLeaseSnapshot {
    readonly record: CommandLeaseRecord;
    readonly identity: ReturnType<typeof fstatSync>;
}

function readLeaseSnapshot(lockPath: string): CommandLeaseSnapshot | null {
    let descriptor: number | undefined;
    try {
        const before = lstatSync(lockPath);
        if (!before.isFile()) return null;
        descriptor = openSync(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const identity = fstatSync(descriptor);
        if (
            !isSameRegularFile(identity, before) ||
            !isSameRegularFile(identity, lstatSync(lockPath)) ||
            identity.nlink !== 1 ||
            hasModeBits(identity.mode, 0o077, process.platform) ||
            (process.getuid && identity.uid !== process.getuid()) ||
            identity.size > MAX_LEASE_BYTES
        )
            return null;
        const buffer = Buffer.alloc(MAX_LEASE_BYTES + 1);
        let bytes = 0;
        while (bytes < buffer.length) {
            const count = readSync(descriptor, buffer, bytes, buffer.length - bytes, null);
            if (count === 0) break;
            bytes += count;
        }
        const after = fstatSync(descriptor);
        if (bytes !== identity.size || after.size !== identity.size || after.mtimeMs !== identity.mtimeMs || after.ctimeMs !== identity.ctimeMs)
            return null;
        const record = readLeaseRecord(buffer.toString("utf8", 0, bytes));
        return record ? { record, identity } : null;
    } catch {
        return null;
    } finally {
        if (descriptor !== undefined) closeSync(descriptor);
    }
}

/**
What a lease's record says about the workspace it protects.
*/
interface CommandLeaseAssessment {
    readonly state: CommandLeaseState;
    readonly supervised: boolean;
    readonly holder: number | null;
    readonly command: number | null;
    readonly isHolderAlive: boolean;
    readonly isCommandAlive: boolean;
    readonly launchProvenNotStarted: boolean;
    readonly settlement: "not_started" | "settled" | "uncertain" | "unrecorded" | "unreadable";
}

/**
The state of a lease, from its record and the operating system's own view.
*/
function assessLease(record: CommandLeaseRecord | null): CommandLeaseAssessment {
    if (!record) {
        return {
            state: "unverifiable",
            supervised: false,
            holder: null,
            command: null,
            isHolderAlive: false,
            isCommandAlive: false,
            launchProvenNotStarted: false,
            settlement: "unreadable"
        };
    }
    const isHolderAlive = isRecordedProcessAlive(record.holder, record.holderStart);
    const isCommandAlive = record.command !== null && isRecordedProcessAlive(record.command, record.commandStart);
    // A complete prepared record with no registered supervisor proves
    // that the new protocol never sent a start message. A legacy record
    // with a missing PID cannot establish the same fact.
    const notStarted = record.prepared && record.command === null && !record.settled && !record.cleanupUncertain;
    const isAbandoned = !isCommandAlive && (record.settled || notStarted);
    return {
        state: isHolderAlive ? "held" : isAbandoned ? "abandoned" : "unverifiable",
        supervised: record.prepared,
        holder: record.holder,
        command: record.command,
        isHolderAlive,
        isCommandAlive,
        // Keep nonlaunch evidence even when it also certifies cleanup.
        // Existing settlement/reclamation semantics remain unchanged.
        launchProvenNotStarted: record.supervisedNotStarted || (record.prepared && record.command === null && !record.cleanupUncertain),
        settlement: record.settled ? "settled" : record.cleanupUncertain ? "uncertain" : notStarted ? "not_started" : "unrecorded"
    };
}

/**
Where one workspace's lease lives.
*/
function commandWorkspaceLeasePath(runDirectory: string, workspaceKey: string): string {
    if (!LEASE_WORKSPACE_KEY.test(workspaceKey)) throw new CommandsAdmissionError("Invalid command workspace lease key.");
    return path.join(runDirectory, `${LEASE_FILE_PREFIX}${workspaceKey}${LEASE_FILE_SUFFIX}`);
}

/**
Open the lease file, or report that it is already held.

`ax` creates the file only when it does not exist, so exactly one server can
take the lease for a workspace. Append mode also protects the independent
supervisor's evidence from overwriting a concurrent broker transition.
*/
function openLease(lockPath: string): number | null {
    try {
        return openSync(lockPath, "ax", 0o600);
    } catch {
        return null;
    }
}

/**
Reclaim a settled lease whose holder and command are no longer alive.

The lock file is removed only when the record proves the workspace is idle.
Anything unproven leaves the lease in place: an uncertain overlap between two
commands is worse than a workspace that stays closed until the operator has
looked at it.
*/
function didRemoveObservedLease(lockPath: string, snapshot: CommandLeaseSnapshot): boolean {
    // Exclusive recovery ownership serializes automatic reclaim and operator
    // release. Otherwise two reclaimers could both check an old inode, then
    // the slower unlink could remove a newly acquired lease. Normal command
    // release still belongs to the live holder and needs no recovery guard.
    const recoveryPath = `${lockPath}${LEASE_RECOVERY_SUFFIX}`;
    try {
        mkdirSync(recoveryPath, { mode: 0o700 });
    } catch {
        // A concurrent or interrupted recovery must not be overridden by age.
        return false;
    }
    try {
        const current = readLeaseSnapshot(lockPath);
        if (
            !current ||
            current.identity.dev !== snapshot.identity.dev ||
            current.identity.ino !== snapshot.identity.ino ||
            current.identity.mtimeMs !== snapshot.identity.mtimeMs ||
            current.identity.ctimeMs !== snapshot.identity.ctimeMs ||
            current.identity.size !== snapshot.identity.size ||
            JSON.stringify(current.record) !== JSON.stringify(snapshot.record)
        )
            return false;
        const assessment = assessLease(current.record);
        if (assessment.isHolderAlive || assessment.isCommandAlive) return false;
        unlinkSync(lockPath);
        return true;
    } catch {
        return false;
    } finally {
        try {
            rmdirSync(recoveryPath);
        } catch {
            // An interrupted recovery guard blocks later recovery, not normal
            // acquisition of a new lease. Never recursively remove it.
        }
    }
}

function reclaimAbandonedLease(lockPath: string): void {
    const snapshot = readLeaseSnapshot(lockPath);
    if (snapshot && assessLease(snapshot.record).state === "abandoned") didRemoveObservedLease(lockPath, snapshot);
}

/**
A workspace-wide exclusive lease.

Two sessions in one workspace must not run commands against it at the same
time: an install and a test would race over the same build outputs. The
lease is a file in the Runtime's own run directory, so it is shared by every
session's server process and never by the workspace itself.
*/
export function createWorkspaceLease(
    runDirectory: string,
    workspaceKey: string
): {
    tryAcquire(): CommandWorkspaceLease | null;
    describeBlock(): string;
    reconcileSettled(): boolean;
} {
    const physicalRun = ensureCommandRunDirectory(runDirectory);
    const runIdentity = commandDirectoryIdentity(physicalRun, false);
    const lockPath = commandWorkspaceLeasePath(physicalRun, workspaceKey);
    return {
        /**
    Check whether a previously uncertain workspace lease has since received
    authoritative detached supervisor settlement (`supervised-settled=1` or
    `supervised-not-started=1`) and its command is gone. If so, remove the
    settled lock safely so the live scheduler can resume admitting work.
    */
        reconcileSettled(): boolean {
            if (!isSameDirectory(physicalRun, runIdentity)) return false;
            const snapshot = readLeaseSnapshot(lockPath);
            if (!snapshot) {
                try {
                    lstatSync(lockPath);
                    return false; // unreadable/malformed lock must stay blocked
                } catch (error) {
                    return (error as NodeJS.ErrnoException).code === "ENOENT";
                }
            }
            const assessment = assessLease(snapshot.record);
            if (assessment.settlement !== "settled" || assessment.isCommandAlive) {
                return false;
            }
            // If the live broker (ourselves) still owns this settled lock because
            // a detached supervisor wrote `supervised-settled=1` after our wait
            // timed out, we can safely reclaim it now that the supervisor exited.
            if (snapshot.record.holder === process.pid) {
                const recoveryPath = `${lockPath}${LEASE_RECOVERY_SUFFIX}`;
                try {
                    mkdirSync(recoveryPath, { mode: 0o700 });
                } catch {
                    return false;
                }
                try {
                    const current = readLeaseSnapshot(lockPath);
                    if (
                        !current ||
                        current.identity.dev !== snapshot.identity.dev ||
                        current.identity.ino !== snapshot.identity.ino ||
                        current.record.holder !== process.pid ||
                        assessLease(current.record).settlement !== "settled" ||
                        assessLease(current.record).isCommandAlive
                    ) {
                        return false;
                    }
                    unlinkSync(lockPath);
                    return true;
                } catch {
                    return false;
                } finally {
                    try {
                        rmdirSync(recoveryPath);
                    } catch {
                        /*
                        retain interrupted guard
                        */
                    }
                }
            }
            return assessment.state === "abandoned" && didRemoveObservedLease(lockPath, snapshot);
        },
        describeBlock(): string {
            if (!isSameDirectory(physicalRun, runIdentity)) return "Command state directory changed; execution refused.";
            if (hasLeaseRecoveryGuard(lockPath))
                return "Workspace lease recovery is already in progress or was interrupted; inspect it with autodev lease list.";
            const snapshot = readLeaseSnapshot(lockPath);
            const assessment = assessLease(snapshot?.record ?? null);
            if (assessment.settlement === "uncertain")
                return "Workspace command cleanup is uncertain; inspect the retained lease with autodev lease list.";
            const recoveryHint = "Inspect the guard with autodev lease list.";
            if (assessment.isCommandAlive) {
                const processName = assessment.supervised ? "supervisor" : "command";
                return assessment.isHolderAlive
                    ? `Workspace already has an active command (recorded ${processName} PID is live). ${recoveryHint}`
                    : `Workspace recovery guard names a running ${processName} whose broker is gone. ${recoveryHint} Do not release until cleanup is verified.`;
            }
            if (assessment.isHolderAlive)
                return assessment.settlement === "settled"
                    ? `Workspace recovery guard records verified settlement but its holder is still live. ${recoveryHint}`
                    : `Workspace lease holder is live but no recorded command PID is live; settlement is ${assessment.settlement}. ${recoveryHint}`;
            return `Workspace lease could not be acquired safely (settlement: ${assessment.settlement}). ${recoveryHint}`;
        },
        tryAcquire(): CommandWorkspaceLease | null {
            if (!isSameDirectory(physicalRun, runIdentity)) return null;
            let descriptor = openLease(lockPath);
            if (descriptor === null) {
                // The lease exists. Only recorded settlement and dead holder/root
                // permit automatic reclaim. Root exit alone proves nothing about
                // descendants. Opening again succeeds only after actual removal.
                reclaimAbandonedLease(lockPath);
                descriptor = openLease(lockPath);
                if (descriptor === null) return null;
            }
            let identity: ReturnType<typeof fstatSync>;
            try {
                identity = fstatSync(descriptor);
                let holderStart: string | null = null;
                try {
                    holderStart = readProcessStartIdentitySync(process.pid);
                } catch {
                    // Process start identity is optional; kill(pid, 0) remains fail-closed.
                }
                const startLine = holderStart && LEASE_START_VALUE.test(holderStart) ? `${LEASE_HOLDER_START_KEY}=${holderStart}\n` : "";
                writeAndSyncPrivateRecord(descriptor, `${LEASE_HOLDER_KEY}=${process.pid}\n${startLine}${LEASE_PREPARED_KEY}=1\n`);
            } catch {
                closeSync(descriptor);
                // Preserve the lease on an uncertain acquisition failure.
                return null;
            }
            let isReleased = false;
            let isCommandRecorded = false;
            return {
                supervisorDescriptor: descriptor,
                noteCommand(pid: number): void {
                    if (isReleased || isCommandRecorded || !Number.isSafeInteger(pid) || pid <= 0)
                        throw new Error("Cannot record the command process.");
                    // Refuse launch if the guard was replaced while preparing inputs.
                    const current = lstatSync(lockPath);
                    if (!isSameDirectory(physicalRun, runIdentity) || current.dev !== identity.dev || current.ino !== identity.ino)
                        throw new Error("Command recovery guard identity changed before launch.");
                    let commandStart: string | null = null;
                    try {
                        commandStart = readProcessStartIdentitySync(pid);
                    } catch {
                        // Optional start identity; kill(pid, 0) remains fail-closed.
                    }
                    const startLine = commandStart && LEASE_START_VALUE.test(commandStart) ? `${LEASE_COMMAND_START_KEY}=${commandStart}\n` : "";
                    writeAndSyncPrivateRecord(descriptor, `${LEASE_COMMAND_KEY}=${pid}\n${startLine}`);
                    isCommandRecorded = true;
                },
                release(isCleanupVerified = true): void {
                    if (isReleased) return;
                    isReleased = true;
                    try {
                        // Never mark uncertain cleanup as settled, even when the root
                        // has already exited. Close the descriptor but retain the lock.
                        const marker = isCleanupVerified ? LEASE_SETTLED_KEY : LEASE_UNCERTAIN_KEY;
                        // Record evidence on the original open inode, even if the
                        // directory was moved. Never remove a replacement guard.
                        writeAndSyncPrivateRecord(descriptor, `${marker}=1\n`);
                        if (!isSameDirectory(physicalRun, runIdentity)) throw new Error("Command recovery state directory changed.");
                        const current = lstatSync(lockPath);
                        if (current.dev !== identity.dev || current.ino !== identity.ino) throw new Error("Command recovery guard identity changed.");
                        if (isCleanupVerified) unlinkSync(lockPath);
                    } catch {
                        // The scheduler must distinguish successful settlement from
                        // a missing, replaced or unwritable guard. Do not leak paths.
                        throw new Error("Command recovery guard could not be settled.");
                    } finally {
                        // Retain the descriptor until release to prevent inode reuse
                        // from making a replacement lock look like our original.
                        closeSync(descriptor);
                    }
                }
            };
        }
    };
}

type CommandLeaseActivity = "idle" | "busy" | "unavailable";

function inspectCommandLeaseActivity(lockPath: string, requiresSettlement: boolean): CommandLeaseActivity {
    if (hasLeaseRecoveryGuard(lockPath)) return "unavailable";
    const snapshot = readLeaseSnapshot(lockPath);
    if (!snapshot) {
        try {
            lstatSync(lockPath);
            return "unavailable";
        } catch (error) {
            return !requiresSettlement && (error as NodeJS.ErrnoException).code === "ENOENT" ? "idle" : "unavailable";
        }
    }
    const assessment = assessLease(snapshot.record);
    if (assessment.isCommandAlive) return "busy";
    if (assessment.settlement === "settled") return "idle";
    if (assessment.settlement === "not_started") {
        if (assessment.isHolderAlive) return "busy";
        return requiresSettlement ? "unavailable" : "idle";
    }
    return "unavailable";
}

/**
Check the exact durable recovery guards without taking a lease or changing
the run directory. A detached command can outlive its request and gateway.
*/
function inspectCommandWorkspaceActivity(
    runDirectory: string,
    workspaces: readonly string[],
    quarantined: ReadonlySet<string> = new Set()
): CommandLeaseActivity {
    if (!path.isAbsolute(runDirectory) || workspaces.some((workspace) => !path.isAbsolute(workspace))) {
        return "unavailable";
    }
    try {
        const runIdentity = commandDirectoryIdentity(runDirectory, false);
        const physicalRun = realpathSync(runDirectory);
        for (const workspace of workspaces) {
            const key = commandWorkspaceKey(workspace, { allowMissing: true });
            const activity = inspectCommandLeaseActivity(commandWorkspaceLeasePath(physicalRun, key), quarantined.has(workspace));
            if (activity !== "idle") return activity;
        }
        return isSameDirectory(physicalRun, runIdentity) && realpathSync(runDirectory) === physicalRun ? "idle" : "unavailable";
    } catch (error) {
        // Only a missing run directory establishes that there was no guard to
        // inspect. An unobservable workspace or a replaced root is different.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            try {
                lstatSync(runDirectory);
            } catch (runError) {
                if (quarantined.size === 0 && (runError as NodeJS.ErrnoException).code === "ENOENT") return "idle";
            }
        }
        return "unavailable";
    }
}

/**
The existing Runtime and gateway run directories. The gateway may project a
different CODEX_HOME from a standalone Runtime's AUTODEV_HOME; neither is
inferred from the workspace. Preserve the existing operator scope selection.
*/
export function commandRunDirectories(
    environment: NodeJS.ProcessEnv = process.env,
    home = environment.HOME?.trim() || homedir(),
    gatewayHome = environment.CODEX_HOME?.trim() || path.join(home, ".codex")
): string[] {
    return [
        ...new Set(
            [autodevRunDirectory(environment, home), autodevRunDirectory({ CODEX_HOME: gatewayHome }, home)].map((directory) => {
                if (!path.isAbsolute(directory)) throw new CommandsAdmissionError(ABSOLUTE_COMMAND_STATE_ERROR);
                return path.normalize(directory);
            })
        )
    ];
}

/**
Observe the same trusted Runtime and gateway lease roots as recovery
diagnostics, but only for the exact workspace keys supplied by the goal.
The gateway scheduler's quarantine requires settlement in its own root;
absence of a lease in the independent Runtime root is not itself a fence.
*/
export function inspectCommandWorkspaceActivityAcrossRoots(
    workspaces: readonly string[],
    {
        gatewayHome,
        environment = process.env,
        home = environment.HOME?.trim() || homedir(),
        quarantined = new Set()
    }: {
        readonly gatewayHome: string;
        readonly environment?: NodeJS.ProcessEnv;
        readonly home?: string | undefined;
        readonly quarantined?: ReadonlySet<string>;
    }
): CommandLeaseActivity {
    try {
        const gatewayRun = path.normalize(autodevRunDirectory({ CODEX_HOME: gatewayHome }, home));
        let result: CommandLeaseActivity = "idle";
        for (const directory of commandRunDirectories(environment, home, gatewayHome)) {
            const activity = inspectCommandWorkspaceActivity(directory, workspaces, directory === gatewayRun ? quarantined : undefined);
            // One verified active lease suffices to block, even when another
            // root is unobservable; no unobservable root can establish idle.
            if (activity === "busy") return "busy";
            if (activity === "unavailable") result = "unavailable";
        }
        return result;
    } catch {
        return "unavailable";
    }
}

export type CommandLeaseRootObservation =
    | { readonly status: "observed"; readonly directory: string; readonly leases: readonly CommandLeaseReport[] }
    | { readonly status: "absent" | "unreadable"; readonly directory: string; readonly leases: readonly [] };

function commandLeaseKeyFromEntry(name: string): string | null {
    const lockName = name.endsWith(LEASE_RECOVERY_SUFFIX) ? name.slice(0, -LEASE_RECOVERY_SUFFIX.length) : name;
    if (!lockName.startsWith(LEASE_FILE_PREFIX) || !lockName.endsWith(LEASE_FILE_SUFFIX)) return null;
    const key = lockName.slice(LEASE_FILE_PREFIX.length, -LEASE_FILE_SUFFIX.length);
    return LEASE_WORKSPACE_KEY.test(key) ? key : null;
}

export function readCommandLeaseDirectory(runDirectory: string): Extract<CommandLeaseRootObservation, { status: "observed" }> | null {
    if (!path.isAbsolute(runDirectory)) throw new CommandsAdmissionError(ABSOLUTE_COMMAND_STATE_ERROR);
    const expected = resolvePathWithExistingAncestor(runDirectory);
    let identity;
    try {
        identity = commandDirectoryIdentity(runDirectory, false);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
    }
    const physicalRun = realpathSync(runDirectory);
    if (physicalRun !== expected || !isSameDirectory(physicalRun, identity)) {
        throw new CommandsAdmissionError("Command state directory changed during inspection.");
    }
    const keys = new Set<string>();
    const entries = readdirSync(physicalRun, { withFileTypes: true });
    for (const entry of entries) {
        const key = commandLeaseKeyFromEntry(entry.name);
        if (key !== null) keys.add(key);
    }
    const leases = Array.from(keys)
        .sort(LEASE_KEY_ORDER.compare)
        .map((workspaceKey) => {
            const lockPath = commandWorkspaceLeasePath(physicalRun, workspaceKey);
            return {
                workspaceKey,
                ...assessLease(readLeaseSnapshot(lockPath)?.record ?? null),
                recoveryGuardPresent: hasLeaseRecoveryGuard(lockPath)
            };
        });
    // Guard-only entries also carry uncertainty, even if the corresponding
    // lease file has been removed by an interrupted recovery owner.
    if (!isSameDirectory(physicalRun, identity) || realpathSync(runDirectory) !== physicalRun) {
        throw new CommandsAdmissionError("Command state directory changed during inspection.");
    }
    return { status: "observed", directory: physicalRun, leases };
}

/**
Observe each canonical run root once, preserving unreadable versus absent.
An unreadable or redirected root never establishes that no work was retained.
*/
export function inspectCommandLeaseRoots(environment: NodeJS.ProcessEnv, home: string, gatewayHome?: string): readonly CommandLeaseRootObservation[] {
    const roots: CommandLeaseRootObservation[] = [];
    const seen = new Set<string>();
    for (const directory of commandRunDirectories(environment, home, gatewayHome)) {
        try {
            const evidence = readCommandLeaseDirectory(directory);
            if (evidence) {
                if (seen.has(evidence.directory)) continue;
                seen.add(evidence.directory);
                roots.push(evidence);
            } else roots.push({ status: "absent", directory, leases: [] });
        } catch {
            roots.push({ status: "unreadable", directory, leases: [] });
        }
    }
    return roots;
}

/**
Release one lease, when the operator has decided it may be released.

A settled lease whose holder and command are gone is released on that
evidence. A readable lease without proof of settlement requires explicit
operator confirmation after both recorded processes have stopped.
*/
export function releaseCommandLease(
    runDirectory: string,
    workspaceKey: string,
    options: { readonly force: boolean }
): { readonly released: boolean; readonly reason: string } {
    const physicalRun = ensureCommandRunDirectory(runDirectory);
    const lockPath = commandWorkspaceLeasePath(physicalRun, workspaceKey);
    const snapshot = readLeaseSnapshot(lockPath);
    if (!snapshot) {
        return {
            released: false,
            reason: "there is no readable lease for that workspace"
        };
    }
    const assessment = assessLease(snapshot.record);
    if (assessment.isHolderAlive) {
        return {
            released: false,
            reason: "the lease is held by a running server"
        };
    }
    if (assessment.isCommandAlive) {
        return {
            released: false,
            reason: "the lease still names a running command"
        };
    }
    if (assessment.state !== "abandoned" && !options.force) {
        return {
            released: false,
            reason: "the lease cannot be verified as abandoned; release it with --force once you have checked the workspace"
        };
    }
    if (!didRemoveObservedLease(lockPath, snapshot)) {
        return {
            released: false,
            reason: hasLeaseRecoveryGuard(lockPath)
                ? "lease recovery is in progress or was interrupted"
                : "the lease changed or could not be safely removed"
        };
    }
    return {
        released: true,
        reason:
            assessment.state === "abandoned"
                ? assessment.settlement === "not_started"
                    ? "the broker exited before registering a command supervisor"
                    : "the lease was settled and its holder and command are gone"
                : "the lease was released on the operator's authority"
    };
}

// POSIX uses `/tmp` rather than `TMPDIR` (see below). Windows has no `/tmp`:
// its per-user temporary directory is the host's, and is already short.
const COMMAND_SCRATCH_PARENT = process.platform === "win32" ? tmpdir() : "/tmp";
const COMMAND_SCRATCH_DIGEST_LENGTH = 12;
const COMMAND_SCRATCH_OWNER_FILE = "owner";

/**
The private root every command execution's own scratch is created in.

Each execution gets a fresh private child that only it may read or write, so
the root needs no per-workspace level: that isolation is per execution. The
root lives directly under the host's temporary directory, named by a digest
of the run directory, rather than inside the Runtime's home:

- `TMPDIR` stays short. A Unix socket path a command creates there must fit
  `sockaddr_un` (104 bytes on macOS), and a daemon a test starts nests its
  sockets a few directories deeper.
- No ancestor is the operator's home, so nothing the operator keeps there
  (a tool's user-level project marker, for one) is an ancestor of the
  command's working files.

The directory must be owned by this user with no group or other access and
must not redirect; a directory another user created first is refused.

The root belongs to the run directory it is named by, and it records that
owner. A run directory that is gone takes its root with it: the Runtime
reclaims the roots whose owner has gone, so a host's temporary directory does
not collect them.
*/
function commandScratchRoot(runDirectory: string): string {
    const run = ensureCommandRunDirectory(runDirectory);
    const root = privateDirectory(commandScratchRootPath(run));
    writeScratchRootOwner(root, run);
    reclaimAbandonedScratchRoots(root);
    return root;
}

/**
The path the private scratch root has, before the Runtime provisions it.

The rule that names the root belongs to the Runtime that owns it, so a caller
that must know where the root is -- to observe what the Runtime wrote there,
without provisioning anything itself -- asks here. The root is named by a
digest of the run directory, so every process that serves the same run
directory finds the same root.
*/
function commandScratchRootPath(runDirectory: string): string {
    const digest = createHash("sha256").update(commandRunDirectoryPath(runDirectory)).digest("hex").slice(0, COMMAND_SCRATCH_DIGEST_LENGTH);
    return path.join(realpathSync(COMMAND_SCRATCH_PARENT), `ad-${digest}`);
}

/**
Record which run directory a scratch root belongs to.

The record is what makes the root reclaimable: a root whose run directory is
gone can no longer be serving a command, because the leases and task records
a command needs to keep running live in that run directory.
*/
function writeScratchRootOwner(root: string, runDirectory: string): void {
    const owner = path.join(root, COMMAND_SCRATCH_OWNER_FILE);
    writeFileSync(owner, `${runDirectory}\n`, { mode: 0o600 });
    chmodSync(owner, 0o600);
    if (!lstatSync(owner).isFile()) {
        throw new CommandsAdmissionError("Command state directory must be private and must not redirect.");
    }
}

/**
The run directory a scratch root belongs to, when the root records one.

A root without a readable record keeps its contents: an unreadable record is
no evidence that anything is finished with it.
*/
function readScratchRootOwner(root: string): string | null {
    try {
        const owner = path.join(root, COMMAND_SCRATCH_OWNER_FILE);
        if (!lstatSync(owner).isFile()) return null;
        const recorded = readFileSync(owner, "utf8").trim();
        return path.isAbsolute(recorded) ? recorded : null;
    } catch {
        return null;
    }
}

/**
Whether a scratch root holds nothing but the record of its owner.

A root that still holds an execution's private directory is left alone: the
command that owns it may still be running, even when its run directory has
already gone.
*/
function isEmptyScratchRoot(root: string): boolean {
    try {
        return readdirSync(root).every((entry) => entry === COMMAND_SCRATCH_OWNER_FILE);
    } catch {
        return false;
    }
}

/**
Remove the scratch roots whose run directory is gone.

Only a root this user owns is removed, and only when its owner is gone and it
holds no execution's files.
*/
function reclaimAbandonedScratchRoots(currentRoot: string): void {
    let entries: string[];
    try {
        entries = readdirSync(COMMAND_SCRATCH_PARENT);
    } catch {
        return;
    }
    for (const entry of entries) {
        if (!entry.startsWith("ad-")) continue;
        const root = path.join(realpathSync(COMMAND_SCRATCH_PARENT), entry);
        if (root === currentRoot) continue;
        const owner = readScratchRootOwner(root);
        if (!owner || existsSync(owner) || !isEmptyScratchRoot(root)) continue;
        try {
            commandDirectoryIdentity(root, true);
            rmSync(root, { recursive: true, force: true });
        } catch {
            // Another user's root, or one that is already gone.
        }
    }
}

/**
The private, per-workspace cache root one scope's commands may write.
*/
function commandCacheRoot(runDirectory: string, workspaceKey: string): string {
    return privateCommandRoot(runDirectory, "command-cache", workspaceKey);
}

/**
The role and workspace key shapes one scope's name is built from.
*/
const COMMAND_ROLE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const COMMAND_WORKSPACE_KEY_PATTERN = /^[a-f0-9]{16}$/u;
const COMMAND_SCOPE_KEY_PATTERN = /^(?:[a-f0-9]{16}|[a-z0-9][a-z0-9_-]{0,63}-[a-f0-9]{16})$/u;

/**
The key one scope's durable task records are named by.

A task belongs to a role and a workspace, so its records live in their own
directory: one role's tasks are never readable by another role's, even when
both serve the same workspace.
*/
function commandScopeKey(role: string, workspaceKey: string): string {
    if (!COMMAND_ROLE_PATTERN.test(role)) {
        throw new CommandsAdmissionError("Invalid command role.");
    }
    if (!COMMAND_WORKSPACE_KEY_PATTERN.test(workspaceKey)) {
        throw new CommandsAdmissionError("Invalid command workspace key.");
    }
    return `${role}-${workspaceKey}`;
}

/**
The private directory one scope's durable task records live in.

The records outlive the backend process, so they are kept in the Runtime's
own run directory, never in the workspace and never in a shared cache.
*/
function commandTaskRoot(runDirectory: string, role: string, workspaceKey: string): string {
    return privateCommandRoot(runDirectory, "command-tasks", commandScopeKey(role, workspaceKey));
}

type PrivateCommandRootKind = "command-cache" | "command-tasks" | "command-dependency-state";

function privateCommandRoot(runDirectory: string, kind: PrivateCommandRootKind, scopeKey: string): string {
    const key = commandScopeKeyValue(scopeKey);
    return privateDirectory(path.join(privateCommandDirectory(runDirectory, kind), key));
}

function commandScopeKeyValue(scopeKey: string): string {
    if (!COMMAND_SCOPE_KEY_PATTERN.test(scopeKey)) {
        throw new CommandsAdmissionError("Invalid command workspace key.");
    }
    return scopeKey;
}

function privateCommandDirectory(runDirectory: string, kind: PrivateCommandRootKind): string {
    return privateDirectory(path.join(ensureCommandRunDirectory(runDirectory), kind));
}

/**
The physical path of a run directory, whether or not it exists yet.

The Runtime creates the run directory before it uses it, but the path a
command's private roots are named by must be derivable from the run directory
alone, so it is resolved here rather than read back from the filesystem.
*/
function commandRunDirectoryPath(runDirectory: string): string {
    if (!path.isAbsolute(runDirectory)) {
        throw new CommandsAdmissionError(ABSOLUTE_COMMAND_STATE_ERROR);
    }
    return resolvePathWithExistingAncestor(runDirectory);
}

function privateDirectory(directory: string): string {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    commandDirectoryIdentity(directory, true);
    if (realpathSync(directory) !== directory) {
        throw new CommandsAdmissionError("Command state directory must be private and must not redirect.");
    }
    return directory;
}

export interface CommandsServerOptions {
    readonly moduleDirectory: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly home?: string;
    /**
  The trusted launcher's arguments. The Runtime that starts the server
  knows the role and the workspace, and passes them here; the agent never
  sees or supplies them.
  */
    readonly args?: readonly string[];
}

/**
One value of a trusted command-line option.

Only the options the Runtime itself passes are read; an unknown option is
ignored rather than treated as a request.
*/
function commandsArgumentValue(arguments_: readonly string[] | undefined, name: string): string | null {
    const index = arguments_ ? arguments_.indexOf(name) : -1;
    if (index === -1) return null;
    return arguments_![index + 1] ?? null;
}

/**
A workspace that declares the pnpm workspace it belongs to.
*/
function isPnpmWorkspaceDeclared(workspace: string): boolean {
    return existsSync(path.join(workspace, "pnpm-workspace.yaml")) || existsSync(path.join(workspace, "pnpm-lock.yaml"));
}

/**
The Node profile a workspace's own package manifest declares.
*/
function declaredNodeProfile(packageJsonPath: string, available: Set<string>): string | null {
    try {
        const manifest = JSON.parse(readFileSync(packageJsonPath, "utf8")) as { packageManager?: unknown };
        if (typeof manifest.packageManager === "string" && manifest.packageManager.startsWith("pnpm@") && available.has("pnpm-node")) {
            return "pnpm-node";
        }
    } catch {
        // Fall through to generic Node profile.
    }
    if (available.has("npm-node")) return "npm-node";
    if (available.has("pnpm-node")) return "pnpm-node";
    return null;
}

export function detectWorkspaceCommandProfile(workspace: string, catalogue: CommandCatalogue): string | null {
    const available = new Set(Object.keys(catalogue.profiles ?? {}));
    if (available.size === 0) return null;
    if (isPnpmWorkspaceDeclared(workspace) && available.has("pnpm-node")) return "pnpm-node";
    const packageJsonPath = path.join(workspace, "package.json");
    if (existsSync(packageJsonPath)) {
        const declared = declaredNodeProfile(packageJsonPath, available);
        if (declared) return declared;
    }
    if ((existsSync(path.join(workspace, "pyproject.toml")) || existsSync(path.join(workspace, "uv.lock"))) && available.has("python-uv"))
        return "python-uv";
    if (existsSync(path.join(workspace, "Cargo.toml")) && available.has("rust-cargo")) return "rust-cargo";
    if (existsSync(path.join(workspace, "go.mod")) && available.has("go")) return "go";
    return available.has("none") ? "none" : null;
}

function resolveCommandEntitlement(
    workspace: string,
    environment: NodeJS.ProcessEnv,
    home: string,
    moduleDirectory: string
): { workspaceId: string | null; configuredProfile: string | null; isGithubWorkspace: boolean; delivery: WorkspaceDelivery } {
    const configRepository = new ConfigRepository(resolveRuntimeSourceRoot(moduleDirectory), { environment, home });
    const match = findHostWorkspace(workspace, configRepository);
    const consumerPath = resolveHostConfigPath(configRepository.consumerConfigPath(), workspace);
    const consumer = consumerPath && !match?.commandProfile ? loadEffectiveConsumerConfig({ configPath: consumerPath }) : null;
    return {
        workspaceId: match?.id ?? null,
        configuredProfile: match?.commandProfile ?? consumer?.commandProfile ?? null,
        isGithubWorkspace: !!match && isGithubWorkspace(match),
        delivery: workspaceDelivery(match ?? {})
    };
}

export interface ResolvedCommandsScope {
    readonly role: string;
    readonly workspace: string;
    /**
    Exact host-registered checkout entitlement, never its observed remote identity.
    */
    readonly workspaceId: string | null;
    readonly isGithubWorkspace: boolean;
    readonly delivery: WorkspaceDelivery;
    readonly observedProjectId: string | null;
    readonly commandProfile: string | null;
    readonly scope: CommandExecutionScope;
    readonly catalogue: CommandCatalogue;
    readonly digest: string;
    readonly isAuthorized: () => boolean;
    readonly workspaceKey: string;
    readonly runDirectory: string;
    /**
  The private directory this scope's durable task records live in.
  */
    readonly taskDirectory: string;
    /**
  Re-resolve the declared scripts from the workspace.
  */
    readonly currentScripts: () => ReadonlyMap<string, CommandDefinition>;
    /**
  The canonical commands the workspace's scoped scripts widen,
  resolved at admission.
  */
    readonly scopedCommands: ReadonlyMap<string, CommandDefinition>;
    /**
  Re-resolve the scoped commands from the workspace.
  */
    readonly currentScopedCommands: () => ReadonlyMap<string, CommandDefinition>;
    /**
  Ask, before a host install runs, whether its post-settle action can work.
  */
    readonly refusePostSettle: (action: NonNullable<CommandDefinition["postSettle"]>) => Promise<string | null>;
    /**
  Start a successful host install's post-settle action, detached.
  */
    readonly startPostSettle: (action: NonNullable<CommandDefinition["postSettle"]>) => PostSettleStatus;
}

/**
Resolve everything the server needs from trusted context alone.

Every value here comes from the Runtime's own configuration, the Runtime's
own environment and the installed catalogue. Nothing is taken
from the workspace, and nothing is taken from the MCP request.
*/
function resolveCommandRecoveryScope(
    options: CommandsServerOptions
): Omit<
    ResolvedCommandsScope,
    | "workspaceId"
    | "isGithubWorkspace"
    | "delivery"
    | "observedProjectId"
    | "commandProfile"
    | "scope"
    | "currentScripts"
    | "scopedCommands"
    | "currentScopedCommands"
    | "refusePostSettle"
    | "startPostSettle"
> {
    const environment = options.env ?? process.env;
    const home = options.home ?? (environment.HOME?.trim() || homedir());
    const role = (commandsArgumentValue(options.args, "--role") ?? environment[COMMANDS_ROLE_ENV] ?? "").trim().toLowerCase();
    if (!role) {
        throw new CommandsAdmissionError(`The Commands MCP requires ${COMMANDS_ROLE_ENV}; it serves one admitted role scope.`);
    }
    const requestedWorkspace = (commandsArgumentValue(options.args, "--workspace") ?? environment[COMMANDS_WORKSPACE_ENV] ?? "").trim();
    if (!requestedWorkspace || !path.isAbsolute(requestedWorkspace)) {
        throw new CommandsAdmissionError(`The Commands MCP requires an absolute ${COMMANDS_WORKSPACE_ENV}.`);
    }
    const workspace = realpathSync(requestedWorkspace);
    const workspaceIdentity = statSync(workspace);
    if (!workspaceIdentity.isDirectory()) {
        throw new CommandsAdmissionError("The Commands MCP workspace is not a directory.");
    }
    const installed = createInstalledCatalogueGrant(installedCataloguePath(options.moduleDirectory, workspace));
    const runDirectory = ensureCommandRunDirectory(autodevRunDirectory(environment, home), workspace);
    const runIdentity = commandDirectoryIdentity(runDirectory, false);
    const workspaceKey = commandWorkspaceKey(workspace);
    const taskDirectory = commandTaskRoot(runDirectory, role, workspaceKey);
    const taskIdentity = commandDirectoryIdentity(taskDirectory, true);
    return {
        role,
        workspace,
        catalogue: installed.catalogue,
        digest: installed.digest,
        isAuthorized() {
            if (!installed.isAuthorized() || !isSameDirectory(runDirectory, runIdentity) || !isSameDirectory(taskDirectory, taskIdentity, true)) {
                return false;
            }
            try {
                const current = statSync(workspace);
                return realpathSync(workspace) === workspace && current.dev === workspaceIdentity.dev && current.ino === workspaceIdentity.ino;
            } catch {
                return false;
            }
        },
        workspaceKey,
        runDirectory,
        taskDirectory
    };
}

/**
Resolve execution-only resources after establishing the durable recovery scope.
*/
export function resolveCommandsScope(options: CommandsServerOptions): ResolvedCommandsScope {
    const environment = options.env ?? process.env;
    const home = options.home ?? (environment.HOME?.trim() || homedir());
    const recovery = resolveCommandRecoveryScope(options);
    const { role, workspace, workspaceKey, runDirectory, catalogue } = recovery;
    const resolveEntitlement = () => resolveCommandEntitlement(workspace, environment, home, options.moduleDirectory);
    const { workspaceId, configuredProfile, delivery, ...entitlement } = resolveEntitlement();
    const commandProfile = configuredProfile ?? detectWorkspaceCommandProfile(workspace, catalogue);
    // Launch options are assertions, not a source of authority. Validate both
    // independently so argv cannot override a contradictory environment.
    for (const [asserted, actual] of [
        [commandsArgumentValue(options.args, "--workspace-id"), workspaceId],
        [environment[COMMANDS_WORKSPACE_ID_ENV], workspaceId],
        [commandsArgumentValue(options.args, "--command-profile"), commandProfile],
        [environment[COMMANDS_PROFILE_ENV], commandProfile]
    ]) {
        if (asserted != null && asserted.trim() !== actual) {
            throw new CommandsAdmissionError("The launch scope contradicts the host-authorized workspace entitlement.");
        }
    }
    const profileCommands = effectiveCommands({ role, workspaceId, commandProfile, catalogue });
    const scriptRunner = effectiveScriptRunner({ role, workspaceId, commandProfile, catalogue });
    const currentScripts = (): ReadonlyMap<string, CommandDefinition> => workspaceScriptCommands(scriptRunner, workspace);
    const profileRunner = profileScriptRunner({ commandProfile, catalogue });
    const currentScopedCommands = (): ReadonlyMap<string, CommandDefinition> => workspaceScopedCommands(profileCommands, profileRunner, workspace);
    const scopedCommands = currentScopedCommands();
    const effective = effectiveCommands({ role, workspaceId, commandProfile, catalogue, scopedCommands });
    const executables = resolveTrustedExecutables(
        [...effective.values(), ...(scriptRunner ? [scriptRunner] : [])].map((entry) => entry.executable),
        environment,
        home
    );
    const codexHome = environment.CODEX_HOME?.trim() || path.join(home, ".codex");
    const dependencyStateRoot = privateCommandRoot(runDirectory, "command-dependency-state", workspaceKey);
    const scope: CommandExecutionScope = {
        workspace,
        scratch: commandScratchRoot(runDirectory),
        cache: commandCacheRoot(runDirectory, workspaceKey),
        dependencyStateRoot,
        toolchainRoots: executables.toolchainRoots,
        executables: executables.executables,
        ...(executables.pnpmVersionStore && { pnpmVersionStore: executables.pnpmVersionStore }),
        // A command that commits must attribute the commit to the agent that
        // made it, exactly as the Runtime's other agent paths do. One scope
        // serves agents of several providers, so the identity names only the
        // role; the gateway records each call's provider beside the commit.
        commitIdentityEnv: gitCommitIdentityEnvironment({ role }),
        hostHome: home,
        ...(environment.PATH && { hostSearchPath: environment.PATH }),
        // A host install never writes the Workspaces records or the broker's
        // dependency state, inside its declared roots or not.
        protectedHostPaths: [path.join(codexHome, "workspaces"), dependencyStateRoot]
    };
    const isEntitlementCurrent = (): boolean => {
        try {
            const current = resolveEntitlement();
            return (
                current.workspaceId === workspaceId &&
                current.configuredProfile === configuredProfile &&
                current.isGithubWorkspace === entitlement.isGithubWorkspace &&
                current.delivery === delivery
            );
        } catch {
            return false;
        }
    };
    const scratchIdentity = commandDirectoryIdentity(scope.scratch, true);
    const cacheIdentity = commandDirectoryIdentity(scope.cache, true);
    const dependencyStateIdentity = commandDirectoryIdentity(dependencyStateRoot, true);
    return {
        ...recovery,
        workspaceId,
        isGithubWorkspace: entitlement.isGithubWorkspace,
        delivery,
        observedProjectId: resolveObservedProjectId(workspace),
        commandProfile,
        scope,
        currentScripts,
        scopedCommands,
        currentScopedCommands,
        refusePostSettle: () => refuseInstallActivation({ moduleDirectory: options.moduleDirectory, workspace, home, codexHome, environment }),
        startPostSettle: (action) =>
            startInstallActivation(action, {
                moduleDirectory: options.moduleDirectory,
                workspace,
                home,
                codexHome,
                runDirectory,
                environment
            }),
        isAuthorized() {
            return (
                recovery.isAuthorized() &&
                isEntitlementCurrent() &&
                isSameDirectory(scope.scratch, scratchIdentity, true) &&
                isSameDirectory(scope.cache, cacheIdentity, true) &&
                isSameDirectory(dependencyStateRoot, dependencyStateIdentity, true)
            );
        }
    };
}

/**
How long the activation process waits before restarting services, so the
broker records the install's result before its gateway restarts.
*/
const INSTALL_ACTIVATION_DELAY_MS = 5000;
const INSTALL_ACTIVATION_CHECK_TIMEOUT_MS = 60_000;

interface InstallActivationContext {
    readonly moduleDirectory: string;
    readonly workspace: string;
    readonly home: string;
    readonly codexHome: string;
    readonly environment: NodeJS.ProcessEnv;
}

function installActivationModule({ moduleDirectory }: InstallActivationContext): string {
    return path.resolve(moduleDirectory, "..", "platform", "install-activation.ts");
}

/**
Ask the Runtime whether the running Router could be handed over to this
checkout. The confined install cannot reach the Router, so the broker asks
before it starts one. A check that cannot answer is a refusal.
*/
async function refuseInstallActivation(context: InstallActivationContext): Promise<string | null> {
    try {
        await promisify(execFile)(process.execPath, [installActivationModule(context), "check", context.workspace, context.home, context.codexHome], {
            env: { ...context.environment, HOME: context.home, CODEX_HOME: context.codexHome },
            timeout: INSTALL_ACTIVATION_CHECK_TIMEOUT_MS
        });
        return null;
    } catch (error) {
        const stderr = isRecord(error) && typeof error.stderr === "string" ? error.stderr.trim() : "";
        return `The installation was not started and nothing changed. ${stderr || "Whether the running Router can be replaced could not be checked."}`;
    }
}

/**
Start the Runtime's own installation activation, detached from this broker:
activation restarts the gateway that hosts it. Its output goes to a log in
the scope's private run directory.
*/
function startInstallActivation(
    action: NonNullable<CommandDefinition["postSettle"]>,
    context: InstallActivationContext & { readonly runDirectory: string }
): PostSettleStatus {
    if (action !== "service_restart") return "failed";
    let log: number | undefined;
    try {
        log = openSync(path.join(context.runDirectory, "install-activation.log"), "a", 0o600);
        const child = spawn(
            process.execPath,
            [installActivationModule(context), "activate", context.workspace, context.home, context.codexHome, String(INSTALL_ACTIVATION_DELAY_MS)],
            { detached: true, env: { ...context.environment, HOME: context.home, CODEX_HOME: context.codexHome }, stdio: ["ignore", log, log] }
        );
        child.unref();
        return child.pid === undefined ? "failed" : "scheduled";
    } catch {
        return "failed";
    } finally {
        if (log !== undefined) closeSync(log);
    }
}

/**
Start the server for one admitted scope.

The registry proxy is only started when the effective grant actually
contains a dependency install, so a scope that may not install packages
never opens a network path at all.
*/
export async function startCommandsServer(
    resolved: ResolvedCommandsScope,
    transport: Transport,
    {
        scheduler,
        environment = process.env,
        workspaceGoals,
        startupSignal,
        taskStore,
        registerTaskCancellation
    }: {
        readonly scheduler?: CommandScheduler;
        readonly environment?: NodeJS.ProcessEnv;
        readonly workspaceGoals?: Pick<ChatgptGoalStore, "beginWorkspaceCommand" | "hasActiveGoalForWorkspace">;
        readonly startupSignal?: AbortSignal;
        readonly taskStore?: DurableCommandTaskStore;
        readonly registerTaskCancellation?: (taskId: string, cancel: () => Promise<void>) => () => void;
    } = {}
): Promise<{
    readonly server: Awaited<ReturnType<typeof createCommandsMcpServer>>;
    close(): Promise<void>;
}> {
    const assertStartupAuthorized = (): void => {
        startupSignal?.throwIfAborted();
        if (!resolved.isAuthorized()) throw new CommandsAdmissionError("Command execution grant is unavailable or revoked.");
    };
    assertStartupAuthorized();
    const lease = createWorkspaceLease(resolved.runDirectory, resolved.workspaceKey);
    const effective = effectiveCommands(resolved);
    const gitHubIdentity =
        resolved.isGithubWorkspace && resolved.role === "orchestrator" && effective.values().some((definition) => definition.gitHubTransport)
            ? parseGitHubRepositoryIdentity(resolved.workspaceId)
            : null;
    const gitHubAuthorization = gitHubIdentity
        ? {
              repository: gitHubIdentity,
              delivery: resolved.delivery,
              readToken: () => readRuntimeSecret(GITHUB_MCP_TOKEN_SECRET, environment)
          }
        : undefined;
    // A granted runner can receive its first host_install declaration in this
    // warm scope. Provision only its trusted registry proxy; the command's
    // current execution class controls whether it may actually reach it.
    const scriptRunner = effectiveScriptRunner(resolved);
    const isRegistryNeeded =
        (scriptRunner !== undefined && Object.hasOwn(resolved.scope.executables, scriptRunner.executable)) ||
        effective
            .values()
            .some((definition) => isPackageRegistryRequired(definition) && Object.hasOwn(resolved.scope.executables, definition.executable));
    const registry = isRegistryNeeded
        ? await startRegistryProxy({
              registry: environment[COMMANDS_REGISTRY_ENV]?.trim() || "https://registry.npmjs.org",
              ...(startupSignal && { startupSignal })
          })
        : null;
    const scope: CommandExecutionScope = registry ? { ...resolved.scope, registryEndpoint: registry.endpoint } : resolved.scope;
    let created: ReturnType<typeof createCommandsMcpServer> | undefined;
    try {
        assertStartupAuthorized();
        created = createCommandsMcpServer({
            role: resolved.role,
            workspaceId: resolved.workspaceId,
            observedProjectId: resolved.observedProjectId,
            commandProfile: resolved.commandProfile,
            catalogue: resolved.catalogue,
            catalogueRevision: resolved.digest,
            scope,
            ...(gitHubAuthorization && { gitHubAuthorization }),
            taskDirectory: resolved.taskDirectory,
            isAuthorized: resolved.isAuthorized,
            tryAcquireWorkspace: lease.tryAcquire,
            describeWorkspaceBlock: lease.describeBlock,
            reconcileWorkspaceLease: lease.reconcileSettled,
            currentScripts: resolved.currentScripts,
            scopedCommands: resolved.scopedCommands,
            currentScopedCommands: resolved.currentScopedCommands,
            refusePostSettle: resolved.refusePostSettle,
            startPostSettle: resolved.startPostSettle,
            ...(scheduler && { scheduler }),
            ...(taskStore && { taskStore }),
            ...(registerTaskCancellation && { registerTaskCancellation }),
            ...(workspaceGoals && {
                beginWorkspaceCommand: () => workspaceGoals.beginWorkspaceCommand(resolved.workspace),
                allowGoalObservation() {
                    try {
                        return workspaceGoals.hasActiveGoalForWorkspace(resolved.workspace);
                    } catch {
                        return false;
                    }
                }
            })
        });
        await created.server.connect(transport);
        assertStartupAuthorized();
    } catch (error) {
        try {
            await created?.close();
        } finally {
            await registry?.close();
        }
        throw error;
    }
    const server = created;
    let closing: Promise<void> | undefined;
    return {
        server,
        close() {
            closing ??= (async () => {
                try {
                    await server.close();
                } finally {
                    await registry?.close();
                }
            })();
            return closing;
        }
    };
}

/**
Start the server for the scope the trusted launcher described.
*/
async function runCommandsMain(): Promise<void> {
    const environment = process.env;
    const home = environment.HOME?.trim() || homedir();
    try {
        const resolved = resolveCommandsScope({
            moduleDirectory: import.meta.dirname,
            env: environment,
            home,
            args: process.argv.slice(2)
        });
        configureCommandExecutionTelemetry(resolved.role, resolved.observedProjectId);
        const running = await startCommandsServer(resolved, new StdioServerTransport());
        const registered = new Set(running.server.commandIds);
        const unavailable = effectiveCommands(resolved)
            .keys()
            .filter((id) => !registered.has(id))
            .toArray();
        if (unavailable.length > 0) {
            process.stderr.write(`autodev commands mcp: unavailable command tools: ${unavailable.join(", ")}\n`);
        }
        // The SDK's stdio transport does not close on stdin EOF by itself.
        // Do not leave active commands and a listening registry proxy behind
        // when the trusted gateway closes or stops this backend.
        const shutdown = (): void => {
            void running
                .close()
                .finally(shutdownTelemetry)
                .catch(() => {
                    process.stderr.write("autodev commands mcp: shutdown failed\n");
                    process.exitCode = 2;
                })
                .finally(() => {
                    process.stdin.off("end", shutdown);
                    stopListening();
                });
        };
        // eslint-disable-next-line unicorn/prefer-add-event-listener -- MCP SDK Server exposes an onclose callback property, not EventTarget.
        running.server.server.server.onclose = shutdown;
        process.stdin.once("end", shutdown);
        const stopListening = onStopSignal(shutdown);
        if (process.stdin.readableEnded) shutdown();
    } catch (error) {
        process.stderr.write(`autodev commands mcp: ${errorMessage(error)}\n`);
        process.exitCode = 2;
    }
}

if (isEntryPoint(import.meta.url)) {
    void runCommandsMain();
}
