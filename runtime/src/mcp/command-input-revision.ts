/**
Observe a bounded revision of a command's readable workspace and private
inputs. The probe runs under the same independent Seatbelt read boundary.
Workspace code cannot supply a digest, probe source, exclusion list or
executable. Results expose only redacted counters and a digest.
*/
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import { hasModeBits } from "@simulatorlife/autodev-core";
import { type CommandOutcome, runCommand } from "@simulatorlife/autodev-data/subprocess";

import { autodevRunDirectory } from "../shared/autodev-home.ts";
import { sha256Hex } from "../shared/secure-digest.ts";
import { compareStrings } from "../shared/sorting.ts";
import { commandAwareInputCoverage, type CommandAwareInputCoveragePlan } from "./command-input-coverage.ts";
import { COMMAND_INPUT_PROBE } from "./command-input-probe.ts";
import { workspaceExecutables } from "./command-pnpm-version.ts";
import { type CommandInputObservation } from "./command-scheduler.ts";
import {
    canonicalCommandInputCoverage,
    type CommandDefinition,
    type CommandInputCoverage,
    commandInputCoverage,
    commandInputCoverageSchema,
    type CommandInputObservationDiagnostics,
    commandInputObservationDiagnosticsSchema,
    type CommandInputObservationFailure,
    commandInputObservationFailureSchema,
    excludedInputsOf,
    OBSERVATION_MAX_REPORTED_BYTES
} from "./commands-catalogue.ts";
import {
    type CommandExecutionScope,
    commandInputRoots,
    commandSandboxProfile,
    commandSandboxReadRoots,
    prepareCommand,
    runConfinedCommand
} from "./commands-execution.ts";
import {
    coverageDigestFromCommandInputs,
    createRevisionObservationAdmission,
    createRevisionObservationBatcher,
    type InputObservationLimits,
    observationDiagnostics,
    observeWithRaceRecovery,
    type WorkspaceRevisionObservation
} from "./revision-observation-coordination.ts";

export { type WorkspaceRevisionObservation } from "./revision-observation-coordination.ts";

/**
The absence of a revision cache or a workspace digest. The sentinel is named
so that every path of a function states the value it returns.
*/
const NO_REVISION_CACHE = undefined;
const GIT_EXCLUDES_FILE_PATTERN = /^\s*excludesFile\s*=/imu;

function isPrivateDirectory(directory: string): boolean {
    const stat = statSync(directory);
    return !hasModeBits(stat.mode, 0o077, process.platform) && (!process.getuid || stat.uid === process.getuid());
}

function revisionCache(workspaceRoot: string):
    | {
          readonly directory: string;
          readonly file: string;
      }
    | undefined {
    try {
        const runDirectory = autodevRunDirectory(process.env);
        mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
        const parent = path.join(runDirectory, "command-input-revision-cache");
        mkdirSync(parent, { recursive: true, mode: 0o700 });
        // One private cache belongs to one physical workspace, regardless of
        // the coverage roots in an observation. Entries remain keyed by their
        // complete absolute path and full stat identity.
        const key = createHash("sha256")
            .update(JSON.stringify([workspaceRoot]))
            .digest("hex");
        const directory = path.join(parent, key);
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        if (
            realpathSync(runDirectory) !== path.resolve(runDirectory) ||
            realpathSync(parent) !== path.resolve(parent) ||
            realpathSync(directory) !== path.resolve(directory) ||
            !isPrivateDirectory(runDirectory) ||
            !isPrivateDirectory(parent) ||
            !isPrivateDirectory(directory)
        )
            return NO_REVISION_CACHE;
        return { directory, file: path.join(directory, "revisions.json.gz") };
    } catch {
        // The cache only avoids hashing unchanged files; it never supplies proof.
        return NO_REVISION_CACHE;
    }
}

const observeWithLimits = createRevisionObservationAdmission();

/**
The identity of a toolchain root directory: which directory it is, not when
something inside it last changed. Package managers create and remove
temporary entries in their home directory on every run, which moves its
modification time without changing a single trusted executable; those
executables carry their own full file identity.
*/
function executionRootIdentity(directory: string): readonly string[] {
    const physical = realpathSync(directory);
    const stat = statSync(physical, { bigint: true });
    return [physical, stat.dev, stat.ino, stat.mode, stat.birthtimeNs].map(String);
}

/**
The probe's own deadline: early enough that it can stop, persist its proved
digests and report where it stopped before its supervisor terminates it.
*/
function probeDeadlineMs(timeoutMs: number): number {
    return Math.max(Math.floor(timeoutMs / 2), timeoutMs - 2000);
}

/**
Bind cached read attestations to the actual trusted profile, not merely
its list of allowed roots. Scratch is normalized to the execution's
private root when constructing the profile identity.
*/
function probeReadBoundary(roots: readonly string[], profile: string): string {
    return JSON.stringify({ roots, policy: createHash("sha256").update(profile).digest("hex") });
}

/**
Fixed code passed to the installed Node binary; not a shell and not
workspace-controlled code. Full content hashes, file identities and a
second metadata pass prevent reusing a partial or raced observation.
Unknown, inaccessible or oversized input coverage declines coalescing.
*/

const inputRevisionPattern = /^[a-f0-9]{64}$/u;

function parseProbeOutput(value: string, purpose: CommandInputObservationDiagnostics["purpose"]): WorkspaceRevisionObservation {
    try {
        const parsed = JSON.parse(value) as {
            revision?: unknown;
            failure?: unknown;
            stoppedAt?: unknown;
            diagnostics?: Record<string, unknown>;
        };
        const diagnostics = commandInputObservationDiagnosticsSchema.safeParse({
            ...parsed.diagnostics,
            purpose
        });
        const fallback = observationDiagnostics(purpose, "probe_start", "unknown");
        if (typeof parsed.revision === "string" && inputRevisionPattern.test(parsed.revision)) {
            return {
                revision: parsed.revision,
                diagnostics: diagnostics.success ? diagnostics.data : fallback
            };
        }
        const failure = commandInputObservationFailureSchema.safeParse(parsed.failure);
        return {
            revision: null,
            failure: failure.success ? failure.data : "observation_failed",
            ...(typeof parsed.stoppedAt === "string" && { stoppedAt: parsed.stoppedAt }),
            diagnostics: diagnostics.success ? diagnostics.data : fallback
        };
    } catch {
        return {
            revision: null,
            failure: "observation_failed",
            diagnostics: observationDiagnostics(purpose, "probe_start", "unknown")
        };
    }
}

function absoluteCoverageRoots(workspace: string, coverage: CommandInputCoverage): string[] | null {
    const roots = Array.from(new Set(coverage.roots), (relative) => (relative === "." ? workspace : path.resolve(workspace, relative)));
    if (roots.some((root) => root !== workspace && !root.startsWith(workspace + path.sep))) return null;
    const externalRoots = coverage.commandAware?.externalRoots ?? [];
    for (const root of externalRoots) {
        if (!path.isAbsolute(root) || path.resolve(root) !== root || root.startsWith(workspace + path.sep)) return null;
        try {
            if (realpathSync(root) !== root || !statSync(root).isDirectory()) return null;
        } catch {
            return null;
        }
    }
    return [...new Set([...roots, ...externalRoots])].sort(compareStrings);
}

function verifiedCommandAwareCoverage(workspace: string, coverage: CommandInputCoverage): CommandAwareInputCoveragePlan | null {
    const commandAware = coverage.commandAware;
    if (!commandAware) return null;
    const plan = commandAwareInputCoverage(workspace, commandAware.workspaceSelection, coverage.excluded, commandAware.toolchainRoots);
    if (!plan) return null;
    const expected = canonicalCommandInputCoverage({
        ...plan.coverage,
        ...(coverage.toolchain && { toolchain: coverage.toolchain })
    });
    return JSON.stringify(expected) === JSON.stringify(canonicalCommandInputCoverage(coverage)) ? plan : null;
}

function unavailableObservation(failure: CommandInputObservationFailure, diagnostics: CommandInputObservationDiagnostics): CommandInputObservation {
    return {
        revision: () => Promise.resolve(null),
        failure: () => failure,
        diagnostics: () => diagnostics
    };
}

const batchInputObservation = createRevisionObservationBatcher();

/**
Observe one coverage of a workspace: exactly the inputs a check recorded, so
its revision can be compared with the one the check was measured under.
*/
export function observeCommandWorkspaceRevision(
    workspace: string,
    signal?: AbortSignal,
    canUseGoalObservation = false,
    coverage?: CommandInputCoverage
): Promise<WorkspaceRevisionObservation> {
    const purpose = canUseGoalObservation ? "goal_validation" : "command_coalescing";
    const parsedCoverage = coverage ? commandInputCoverageSchema.safeParse(coverage) : undefined;
    if (parsedCoverage && !parsedCoverage.success) {
        return Promise.resolve({
            revision: null,
            failure: "unsupported_input",
            diagnostics: observationDiagnostics(purpose, "coverage", "unknown")
        });
    }
    const canonical = parsedCoverage?.success ? canonicalCommandInputCoverage(parsedCoverage.data) : undefined;
    const isFullWorkspace = canonical?.roots.length === 1 && canonical.roots[0] === ".";
    // Historical partial descriptors do not establish that their original
    // command was confined to those roots. New partial descriptors must
    // reproduce the selected package closure and the exact enforced boundary.
    if (canonical && !isFullWorkspace && !canonical.commandAware) {
        return Promise.resolve({
            revision: null,
            failure: "unsupported_input",
            diagnostics: observationDiagnostics(purpose, "coverage", "unknown")
        });
    }
    const commandAwarePlan = canonical?.commandAware ? (verifiedCommandAwareCoverage(workspace, canonical) ?? undefined) : undefined;
    if (!commandAwarePlan && canonical?.commandAware) {
        return Promise.resolve({
            revision: null,
            failure: "execution_identity_changed",
            diagnostics: observationDiagnostics(purpose, "coverage", "filesystem_race")
        });
    }
    const key = JSON.stringify(["workspace", workspace, canonical]);
    return batchInputObservation(key, purpose, signal, (sharedSignal) =>
        observeWorkspaceRevision(workspace, sharedSignal, canUseGoalObservation, purpose, canonical, commandAwarePlan)
    );
}

/**
Classify a probe that did not succeed.

The probe reports its own failures on stdout before it exits, so its own
account of the failure wins over the runner's.
*/
function probeFailureObservation(
    result: CommandOutcome,
    purpose: CommandInputObservationDiagnostics["purpose"],
    signal: AbortSignal | undefined,
    failed: (
        failure: CommandInputObservationFailure,
        stage: CommandInputObservationDiagnostics["stage"],
        classification: CommandInputObservationDiagnostics["classification"]
    ) => WorkspaceRevisionObservation
): WorkspaceRevisionObservation {
    if (result.failure === "cancelled" || signal?.aborted) return failed("observation_cancelled", "probe_start", "unknown");
    if (result.stdout) {
        const reported = parseProbeOutput(result.stdout, purpose);
        if (reported.failure !== "observation_failed") return reported;
    }
    if (result.failure === "timeout") return failed("observation_timeout", "probe_start", "capacity_limit");
    const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return failed("sandbox_unavailable", "probe_start", "sandbox_unavailable");
    if (code === "EMFILE" || code === "ENFILE") return failed("resource_exhausted", "probe_start", "resource_limit");
    return failed("observation_failed", "probe_start", "unknown");
}

/**
The revision of a coverage, including the toolchain it was measured under.

A toolchain that can no longer be read is a changed input: the observation
fails rather than reporting the digest of something else.
*/
function coverageRevision(coverageDigest: string, paths: readonly string[]): { revision: string } | { changed: true } {
    const toolchain = toolchainGeneration(paths);
    if (toolchain === undefined && paths.length > 0) return { changed: true };
    return { revision: combineCoverageRevision(coverageDigest, toolchain) };
}

function observeWorkspaceRevision(
    workspace: string,
    signal: AbortSignal,
    canUseGoalObservation: boolean,
    purpose: CommandInputObservationDiagnostics["purpose"],
    coverage: CommandInputCoverage | undefined,
    commandAwarePlan?: CommandAwareInputCoveragePlan
): Promise<WorkspaceRevisionObservation> {
    return observeWithLimits(canUseGoalObservation, purpose, (allowance) =>
        observeWithRaceRecovery(allowance.timeoutMs, signal, async (timeoutMs) => {
            const limits = { ...allowance, timeoutMs };
            const startedAt = performance.now();
            const failed = (
                failure: CommandInputObservationFailure,
                stage: CommandInputObservationDiagnostics["stage"],
                classification: CommandInputObservationDiagnostics["classification"]
            ): WorkspaceRevisionObservation => ({
                revision: null,
                failure,
                diagnostics: observationDiagnostics(purpose, stage, classification, performance.now() - startedAt)
            });
            try {
                const physicalWorkspace = realpathSync(workspace);
                if (physicalWorkspace !== workspace) return failed("execution_identity_changed", "execution_identity", "filesystem_race");
                const node = realpathSync(process.execPath);
                const toolchainRoots = coverage?.commandAware?.toolchainRoots ?? [path.dirname(node)];
                const cache = revisionCache(physicalWorkspace);
                const excludedInputs = coverage?.excluded ?? [];
                const roots = coverage ? absoluteCoverageRoots(physicalWorkspace, coverage) : [physicalWorkspace];
                if (!roots) return failed("unsupported_input", "coverage", "unknown");
                const workspaceReadRoots = commandAwarePlan?.workspaceReadRoots ?? [physicalWorkspace];
                const profile = commandSandboxProfile(workspace, "/dev/null", "/dev/null", toolchainRoots, {
                    readOnly: true,
                    workspaceReadRoots,
                    isolatedPaths: excludedInputs.filter((entry) => entry.kind === "isolated").map((entry) => entry.path),
                    ...(cache && { observationCacheRoot: cache.directory })
                });
                const readRoots = commandSandboxReadRoots(workspace, "/dev/null", "/dev/null", toolchainRoots, workspaceReadRoots);
                const externalRoots = new Set(coverage?.commandAware?.externalRoots);
                const probeRoots = roots.map((root) => (externalRoots.has(root) ? `dependency:${root}` : root));
                const result = await runCommand(
                    "/usr/bin/sandbox-exec",
                    [
                        "-p",
                        profile,
                        node,
                        "--input-type=module",
                        "--eval",
                        COMMAND_INPUT_PROBE,
                        String(limits.maxEntries),
                        String(limits.maxBytes),
                        String(probeDeadlineMs(limits.timeoutMs)),
                        String(OBSERVATION_MAX_REPORTED_BYTES),
                        cache?.file ?? "",
                        probeReadBoundary(readRoots, profile),
                        JSON.stringify(excludedInputs),
                        workspace,
                        ...probeRoots
                    ],
                    {
                        cwd: workspace,
                        env: {},
                        stdio: ["ignore", "pipe", "ignore"],
                        timeoutMs: limits.timeoutMs,
                        maxOutput: 1024,
                        signal
                    }
                );
                if (result.status !== 0) {
                    return probeFailureObservation(result, purpose, signal, failed);
                }
                const observed = parseProbeOutput(result.stdout, purpose);
                if (observed.revision === null) return observed;
                const revision = coverageDigestFromCommandInputs(result.stdout);
                if (!revision) return failed("observation_failed", "hash", "unknown");
                // Re-observe the toolchain the check was measured under. A
                // toolchain that moved or vanished is a changed input, not
                // ordinary churn.
                const combined = coverageRevision(revision, coverage?.toolchain ?? []);
                if ("changed" in combined) return failed("execution_identity_changed", "execution_identity", "filesystem_race");
                return { ...observed, revision: combined.revision };
            } catch {
                return failed("observation_failed", "probe_start", "unknown");
            }
        })
    );
}

/**
Order environment and executable entries by their key.

The revision hash below covers these entries, so their order is part of the
identity of a verified command. The key is what the entry is named by and
the value follows it, so the entries are ordered by their key -- in the
code-unit order the Runtime uses everywhere -- rather than by the joined
"key,value" text an implicit sort would have compared.
*/
function compareEntriesByKey(left: readonly [string, string], right: readonly [string, string]): number {
    return compareStrings(left[0], right[0]);
}

function executionFileIdentity(file: string): readonly string[] {
    const physical = realpathSync(file);
    const stat = statSync(physical, { bigint: true });
    return [physical, stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].map(String);
}

function hasUncoveredGitExcludeConfig(workspace: string): boolean {
    try {
        const gitDirectory = path.join(workspace, ".git");
        const infoDirectory = path.join(gitDirectory, "info");
        const configPath = path.join(gitDirectory, "config");
        const gitStat = lstatSync(gitDirectory);
        const infoStat = lstatSync(infoDirectory);
        const configStat = lstatSync(configPath);
        if (!gitStat.isDirectory() || !infoStat.isDirectory() || !configStat.isFile() || configStat.size > 1024 * 1024) return true;
        const descriptor = openSync(configPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const before = fstatSync(descriptor, { bigint: true });
            if (!before.isFile() || before.size > 1024n * 1024n) return true;
            const config = readFileSync(descriptor, "utf8");
            const after = fstatSync(descriptor, { bigint: true });
            const identity = (stat: typeof before) =>
                [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs, stat.nlink].map(String).join(":");
            if (identity(before) !== identity(after)) return true;
            return GIT_EXCLUDES_FILE_PATTERN.test(config);
        } finally {
            closeSync(descriptor);
        }
    } catch {
        return true;
    }
}

/**
The toolchain one run used: the trusted executables and the reviewed
toolchain roots, outside the workspace.
*/
function toolchainPaths(scope: CommandExecutionScope): string[] {
    return [...Object.values(workspaceExecutables(scope)), ...scope.toolchainRoots];
}

/**
The identity of a toolchain generation: the physical identity of every
toolchain path, not its contents. A replaced or moved toolchain changes the
generation, so a pass made under one toolchain cannot be presented as a pass
under another.
*/
function toolchainGeneration(paths: readonly string[]): string | undefined {
    // The same path may be named twice: once as an executable and once as a
    // toolchain root. It is one entry of the generation, not two.
    const entries = [...new Set(paths)].sort(compareStrings);
    const identities: string[] = [];
    let isUnreadable = false;
    for (const entry of entries) {
        const identity = toolchainIdentity(entry);
        if (identity === null) {
            isUnreadable = true;
            break;
        }
        identities.push(JSON.stringify(identity));
    }
    return isUnreadable || entries.length === 0 ? undefined : sha256Hex(JSON.stringify(identities));
}

/**
The physical identity of one toolchain path.

A toolchain root identifies the installation, not the activity inside it:
package managers write to their own home, and that churn must not read as a
changed toolchain.
*/
function toolchainIdentity(entry: string): string[] | null {
    try {
        const physical = realpathSync(entry);
        const stat = statSync(physical, { bigint: true });
        return stat.isDirectory()
            ? [physical, stat.dev, stat.ino, stat.mode, stat.birthtimeNs].map(String)
            : [physical, stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].map(String);
    } catch {
        return null;
    }
}

/**
Combine the covered workspace's digest with the toolchain generation. The
command's own observation and a later re-observation of the same coverage
combine the same way, so their revisions are comparable.
*/
function combineCoverageRevision(workspaceDigest: string, toolchain: string | undefined): string {
    return toolchain === undefined ? workspaceDigest : sha256Hex(`${workspaceDigest}:${toolchain}`);
}

function isCommandAwareArgumentTemplate(template: unknown): boolean {
    if (Array.isArray(template)) return template.every(isCommandAwareArgumentTemplate);
    if (typeof template === "string") return !template.includes("{");
    if (template === null || typeof template !== "object") return false;
    const record = template as Record<string, unknown>;
    const hasOnlyWorkspaceFields = Object.keys(record).every((key) => ["each", "prefix", "suffix"].includes(key));
    const hasLiteralAffixes = [record.prefix, record.suffix].every(
        (value) => value === undefined || (typeof value === "string" && !value.includes("{"))
    );
    return record.each === "workspaces" && hasOnlyWorkspaceFields && hasLiteralAffixes;
}

function hasWorkspaceArgumentTemplate(template: unknown): boolean {
    if (Array.isArray(template)) return template.some(hasWorkspaceArgumentTemplate);
    if (template === null || typeof template !== "object") return false;
    return (template as Record<string, unknown>).each === "workspaces";
}

interface CommandObservationCoveragePlan {
    readonly coverage: CommandInputCoverage | undefined;
    readonly workspaceReadRoots: readonly string[] | undefined;
    readonly excludedInputs: ReturnType<typeof excludedInputsOf>;
    isCurrent(): boolean;
    didChange(): boolean;
}

function canUseCommandAwareCoverage(definition: CommandDefinition, selectedPaths: readonly string[], selectedWorkspaces: readonly string[]): boolean {
    if (
        definition.executionClass !== "validation" ||
        definition.concurrency !== "read_only" ||
        definition.cacheScope !== "execution" ||
        definition.requiresPackageRegistry === true ||
        definition.gitHubTransport !== undefined ||
        Object.keys(definition.parameters).length > 0 ||
        definition.selectors?.paths !== undefined ||
        definition.exactlyOneOf !== undefined ||
        (definition.generatedOutputs?.length ?? 0) > 0
    ) {
        return false;
    }
    return (
        selectedWorkspaces.length > 0 &&
        selectedPaths.length === 0 &&
        definition.selectors?.workspaces !== undefined &&
        isCommandAwareArgumentTemplate(definition.args) &&
        hasWorkspaceArgumentTemplate(definition.args)
    );
}

function commandObservationCoveragePlan(
    definition: CommandDefinition,
    selectedPaths: readonly string[],
    selectedWorkspaces: readonly string[],
    scope: CommandExecutionScope,
    toolchain: readonly string[]
): CommandObservationCoveragePlan {
    const excludedInputs = excludedInputsOf(definition, selectedPaths);
    let plan = canUseCommandAwareCoverage(definition, selectedPaths, selectedWorkspaces)
        ? commandAwareInputCoverage(scope.workspace, selectedWorkspaces, excludedInputs, scope.toolchainRoots)
        : null;
    let candidate = plan ? { ...plan.coverage, ...(toolchain.length > 0 && { toolchain }) } : undefined;
    let parsed = candidate ? commandInputCoverageSchema.safeParse(candidate) : undefined;
    if (!parsed?.success) {
        plan = null;
        candidate = commandInputCoverage(definition, selectedPaths, toolchain);
        parsed = candidate ? commandInputCoverageSchema.safeParse(candidate) : undefined;
    }
    const coverage = parsed?.success ? canonicalCommandInputCoverage(parsed.data) : undefined;
    const workspaceReadRoots = plan?.workspaceReadRoots;
    const plannedCoverageIdentity = plan && coverage ? JSON.stringify(canonicalCommandInputCoverage(coverage)) : undefined;
    let didChange = false;
    const isCurrent = (): boolean => {
        if (!plan || !coverage || !plannedCoverageIdentity) return true;
        const currentPlan = commandAwareInputCoverage(scope.workspace, selectedWorkspaces, excludedInputs, scope.toolchainRoots);
        const currentCandidate = currentPlan ? { ...currentPlan.coverage, ...(toolchain.length > 0 && { toolchain }) } : undefined;
        const currentCoverage = currentCandidate ? commandInputCoverageSchema.safeParse(currentCandidate) : undefined;
        const isPlanMatch =
            currentPlan !== null &&
            currentCoverage?.success === true &&
            JSON.stringify(canonicalCommandInputCoverage(currentCoverage.data)) === plannedCoverageIdentity &&
            JSON.stringify(currentPlan.workspaceReadRoots) === JSON.stringify(workspaceReadRoots);
        if (!isPlanMatch) didChange = true;
        return isPlanMatch;
    };
    return {
        coverage,
        workspaceReadRoots,
        excludedInputs,
        isCurrent,
        didChange: () => didChange
    };
}

export function commandInputObservation(
    catalogueRevision: string,
    commandId: string,
    definition: CommandDefinition,
    argv: readonly string[],
    scope: CommandExecutionScope,
    canUseGoalObservation = false,
    selectedPaths: readonly string[] = [],
    selectedWorkspaces: readonly string[] = []
): CommandInputObservation | null {
    const canCoalesce = definition.coalescing === "verified_inputs";
    if (!canCoalesce && !canUseGoalObservation) return null;
    const toolchain = toolchainPaths(scope);
    const inputPlan = commandObservationCoveragePlan(definition, selectedPaths, selectedWorkspaces, scope, toolchain);
    const { coverage, workspaceReadRoots, excludedInputs } = inputPlan;
    const executionScope: CommandExecutionScope = workspaceReadRoots ? { ...scope, workspaceReadRoots } : scope;
    const purpose = canCoalesce ? (canUseGoalObservation ? "command_coalescing_and_goal_validation" : "command_coalescing") : "goal_validation";
    const effectiveKey = (): string => {
        if (!inputPlan.isCurrent()) return "";
        if (commandId === "duplicates" && hasUncoveredGitExcludeConfig(scope.workspace)) return "";
        const prepared = prepareCommand(executionScope, definition, argv, scope.scratch);
        const executables = workspaceExecutables(scope);
        return createHash("sha256")
            .update(
                JSON.stringify([
                    catalogueRevision,
                    commandId,
                    definition,
                    excludedInputs,
                    coverage && canonicalCommandInputCoverage(coverage),
                    prepared.executable,
                    prepared.args,
                    prepared.cwd,
                    Object.entries(prepared.env).sort(compareEntriesByKey),
                    [scope.workspace, scope.scratch, scope.cache].map((root) => realpathSync(root)),
                    Object.entries(executables)
                        .sort(compareEntriesByKey)
                        .map(([name, file]) => [name, executionFileIdentity(file)]),
                    executionFileIdentity(process.execPath),
                    scope.toolchainRoots.map(executionRootIdentity)
                ])
            )
            .digest("hex");
    };
    const initial = (() => {
        try {
            const key = effectiveKey();
            return key
                ? { key, roots: commandInputRoots(scope, definition), node: realpathSync(process.execPath) }
                : {
                      failure: inputPlan.didChange() ? ("execution_identity_changed" as const) : ("unsupported_input" as const),
                      diagnostics: observationDiagnostics(purpose, inputPlan.didChange() ? "execution_identity" : "coverage", "filesystem_race")
                  };
        } catch {
            return {
                failure: "execution_identity_unavailable" as const,
                diagnostics: observationDiagnostics(purpose, "execution_identity", "unknown")
            };
        }
    })();
    if ("failure" in initial) {
        return unavailableObservation(initial.failure, initial.diagnostics ?? observationDiagnostics(purpose, "execution_identity", "unknown"));
    }
    const { key, roots, node } = initial;
    const cache = revisionCache(realpathSync(scope.workspace));
    const scanRoots = coverage ? absoluteCoverageRoots(realpathSync(scope.workspace), coverage) : roots;
    if (!scanRoots) {
        return unavailableObservation("unsupported_input", observationDiagnostics(purpose, "coverage", "filesystem_race"));
    }
    let lastFailure: CommandInputObservationFailure | undefined;
    let lastDiagnostics = observationDiagnostics(purpose, "execution_identity", "unknown");
    const probeScope: CommandExecutionScope = {
        ...executionScope,
        ...(cache && { inputRevisionCacheRoot: cache.directory }),
        executables: {
            ...scope.executables,
            node
        }
    };
    // What any command of this scope can read: each execution's scratch is a
    // fresh private directory, so no part of the scratch root is readable.
    const executionRoots = commandInputRoots(scope, definition);
    const readRoots = commandSandboxReadRoots(
        scope.workspace,
        "/dev/null",
        executionRoots[1] ?? "/dev/null",
        scope.toolchainRoots,
        workspaceReadRoots ?? [realpathSync(scope.workspace)]
    );
    const observe = async (
        { maxEntries, maxBytes, timeoutMs }: InputObservationLimits,
        signal: AbortSignal
    ): Promise<WorkspaceRevisionObservation> => {
        const probeStartedAt = performance.now();
        const failed = (
            failure: CommandInputObservationFailure,
            stage: CommandInputObservationDiagnostics["stage"],
            classification: CommandInputObservationDiagnostics["classification"]
        ): WorkspaceRevisionObservation => ({
            revision: null,
            failure,
            diagnostics: observationDiagnostics(purpose, stage, classification, performance.now() - probeStartedAt)
        });
        const probeDefinition: CommandDefinition = {
            description: "Observe the command's complete readable input revision",
            executable: "node",
            args: [],
            parameters: {},
            timeoutMs,
            executionClass: "validation",
            concurrency: "read_only",
            ...(definition.cacheScope && { cacheScope: definition.cacheScope }),
            ...(definition.isolatedPaths && { isolatedPaths: definition.isolatedPaths })
        };
        const prepared = prepareCommand(probeScope, probeDefinition, [], scope.scratch);
        const profile = prepared.args[1];
        if (!profile) return failed("execution_identity_unavailable", "execution_identity", "unknown");
        const probeArgv = [
            "--input-type=module",
            "--eval",
            COMMAND_INPUT_PROBE,
            String(maxEntries),
            String(maxBytes),
            String(probeDeadlineMs(timeoutMs)),
            String(OBSERVATION_MAX_REPORTED_BYTES),
            cache?.file ?? "",
            probeReadBoundary(readRoots, profile),
            JSON.stringify(excludedInputs),
            realpathSync(scope.workspace),
            ...scanRoots.map((root) => (coverage?.commandAware?.externalRoots.includes(root) ? `dependency:${root}` : root))
        ];
        const result = await runConfinedCommand("input_revision", { ...probeDefinition, args: probeArgv }, probeArgv, probeScope, signal);
        if (signal.aborted || result.status === "cancelled") return failed("observation_cancelled", "probe_start", "unknown");
        if (result.status === "timed_out") return failed("observation_timeout", "probe_start", "capacity_limit");
        const currentKey = effectiveKey();
        if (currentKey !== key)
            return failed(
                currentKey || inputPlan.didChange() ? "execution_identity_changed" : "unsupported_input",
                currentKey || inputPlan.didChange() ? "execution_identity" : "coverage",
                "filesystem_race"
            );
        const observed = parseProbeOutput(result.stdout, purpose);
        if (observed.failure === "observation_failed" && result.status === "startup_failure") {
            return failed("sandbox_unavailable", "probe_start", "sandbox_unavailable");
        }
        if (observed.revision === null) return observed;
        // The toolchain is an input of the run: a replaced toolchain must not
        // keep an earlier pass valid.
        const paths = toolchainPaths(scope);
        const currentToolchainGeneration = toolchainGeneration(paths);
        if (currentToolchainGeneration === undefined && paths.length > 0) {
            return failed("execution_identity_changed", "execution_identity", "filesystem_race");
        }
        return { ...observed, revision: combineCoverageRevision(observed.revision, currentToolchainGeneration) };
    };
    return {
        ...(canCoalesce && { coalescingKey: key }),
        // Completion can re-observe a coverage, not a command's mutable
        // persistent cache. Never discard part of a verified execution
        // revision and present it as equivalent goal evidence.
        ...(coverage && { coverage }),
        ...(workspaceReadRoots && { workspaceReadRoots }),
        failure: () => lastFailure,
        diagnostics: () => lastDiagnostics,
        async revision(signal) {
            lastFailure = undefined;
            try {
                if (signal.aborted) {
                    lastFailure = "observation_cancelled";
                    lastDiagnostics = observationDiagnostics(purpose, "probe_start", "unknown");
                    return null;
                }
                const currentKey = effectiveKey();
                if (currentKey !== key) {
                    const identityChanged = currentKey || inputPlan.didChange();
                    lastFailure = identityChanged ? "execution_identity_changed" : "unsupported_input";
                    lastDiagnostics = observationDiagnostics(purpose, identityChanged ? "execution_identity" : "coverage", "filesystem_race");
                    return null;
                }
                const observation = await batchInputObservation(JSON.stringify(["command", key]), purpose, signal, (sharedSignal) =>
                    observeWithLimits(canUseGoalObservation, purpose, (limits) =>
                        observeWithRaceRecovery(limits.timeoutMs, sharedSignal, (timeoutMs) => observe({ ...limits, timeoutMs }, sharedSignal))
                    )
                );
                const finalKey = effectiveKey();
                if (finalKey !== key && observation.revision !== null) {
                    const identityChanged = finalKey || inputPlan.didChange();
                    lastFailure = identityChanged ? "execution_identity_changed" : "unsupported_input";
                    lastDiagnostics = observationDiagnostics(purpose, identityChanged ? "execution_identity" : "coverage", "filesystem_race");
                    return null;
                }
                lastFailure = observation.failure;
                if (observation.diagnostics) lastDiagnostics = observation.diagnostics;
                return observation.revision;
            } catch {
                // A toolchain that vanished or moved changes the execution
                // identity; anything else is an observation error.
                const paths = toolchainPaths(scope);
                lastFailure = toolchainGeneration(paths) === undefined && paths.length > 0 ? "execution_identity_changed" : "observation_error";
                lastDiagnostics = observationDiagnostics(purpose, "probe_start", "unknown");
                return null;
            }
        }
    };
}
