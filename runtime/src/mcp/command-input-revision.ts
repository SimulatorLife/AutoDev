/**
Observe a bounded revision of a command's readable workspace and private
inputs. The probe runs under the same independent Seatbelt read boundary.
Workspace code cannot supply a digest, probe source, exclusion list or
executable. Results expose only redacted counters and a digest.
*/
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import { autodevRunDirectory } from "../shared/autodev-home.ts";

import { compareStrings } from "../shared/sorting.ts";
import { runCommand } from "../shared/subprocess.ts";
import type { CommandInputObservation } from "./command-scheduler.ts";
import {
    type CommandDefinition,
    type CommandInputObservationDiagnostics,
    type CommandInputObservationFailure,
    commandInputObservationDiagnosticsSchema,
    commandInputObservationFailureSchema
} from "./commands-catalogue.ts";
import {
    type ApprovedCommandScope,
    commandSandboxProfile,
    commandSandboxReadRoots,
    prepareCommand,
    runApprovedCommand
} from "./commands-execution.ts";

const commandObservationLimits = {
    timeoutMs: 10_000,
    maxEntries: 150_000,
    maxBytes: 1024 ** 3
};
const goalObservationLimits = {
    timeoutMs: 45_000,
    maxEntries: 225_000,
    maxBytes: 16 * 1024 ** 3
};
type InputObservationLimits = typeof commandObservationLimits;
const MAX_GOAL_OBSERVATIONS = 2;
const activeGoalObservations = new Set<symbol>();
const capacitySensitiveFailures = new Set<CommandInputObservationFailure>(["entry_limit", "byte_limit", "observation_timeout"]);

function privateDirectory(directory: string): boolean {
    const stat = statSync(directory);
    return (stat.mode & 0o077) === 0 && (!process.getuid || stat.uid === process.getuid());
}

function revisionCache(roots: readonly string[]):
    | {
          readonly directory: string;
          readonly file: string;
      }
    | undefined {
    try {
        const runDirectory = autodevRunDirectory();
        mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
        const parent = path.join(runDirectory, "command-input-revision-cache");
        mkdirSync(parent, { recursive: true, mode: 0o700 });
        const key = createHash("sha256").update(JSON.stringify(roots)).digest("hex");
        const directory = path.join(parent, key);
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        if (
            realpathSync(runDirectory) !== path.resolve(runDirectory) ||
            realpathSync(parent) !== path.resolve(parent) ||
            realpathSync(directory) !== path.resolve(directory) ||
            !privateDirectory(runDirectory) ||
            !privateDirectory(parent) ||
            !privateDirectory(directory)
        )
            return undefined;
        return { directory, file: path.join(directory, "revisions.json.gz") };
    } catch {
        // The cache only avoids hashing unchanged files; it never supplies proof.
        return undefined;
    }
}

async function observeWithLimits(
    canUseGoalObservation: boolean,
    purpose: CommandInputObservationDiagnostics["purpose"],
    observe: (limits: InputObservationLimits) => Promise<WorkspaceRevisionObservation>
): Promise<WorkspaceRevisionObservation> {
    if (!canUseGoalObservation || activeGoalObservations.size >= MAX_GOAL_OBSERVATIONS) {
        const result = await observe(commandObservationLimits);
        if (canUseGoalObservation && result.failure && capacitySensitiveFailures.has(result.failure)) {
            return {
                ...result,
                revision: null,
                failure: "observation_capacity",
                ...(result.diagnostics && {
                    diagnostics: commandInputObservationDiagnosticsSchema.parse({
                        ...result.diagnostics,
                        purpose,
                        stage: "capacity",
                        classification: "capacity_limit"
                    })
                })
            };
        }
        return result;
    }
    const observation = Symbol();
    activeGoalObservations.add(observation);
    try {
        return await observe(goalObservationLimits);
    } finally {
        activeGoalObservations.delete(observation);
    }
}

/**
Fixed code passed to the installed Node binary; not a shell and not
workspace-controlled code. Full content hashes, file identities and a
second metadata pass prevent reusing a partial or raced observation.
Unknown, inaccessible or oversized input coverage declines coalescing.
*/
export const COMMAND_INPUT_PROBE = `
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync,
  readdirSync, readlinkSync, readSync, realpathSync, renameSync, unlinkSync,
  writeFileSync
} from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import path from "node:path";

const [maxEntriesText, maxBytesText, cacheFile, readRootsJson, generatedOutputsJson, ...roots] = process.argv.slice(1);
const maxEntries = Number(maxEntriesText);
const maxBytes = Number(maxBytesText);
const startedAt = performance.now();
const observed = [];
const cachedFiles = new Map();
let stage = "coverage";
let entriesInspected = 0;
let bytesProcessed = 0;
let cacheHits = 0;
let cacheMisses = 0;
const buffer = Buffer.alloc(64 * 1024);
const identity = (stat) => [
  stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs,
  stat.birthtimeNs, stat.nlink
].map(String).join(":");
const directoryIdentity = (stat) => [
  stat.dev, stat.ino, stat.mode, stat.birthtimeNs, stat.nlink
].map(String).join(":");
const within = (root, file) => file === root || file.startsWith(root + path.sep);
const inaccessible = (error) => error?.code === "EACCES" || error?.code === "EPERM";
class ObservationFailure extends Error {}
const fail = (reason) => { throw new ObservationFailure(reason); };
const readableRoots = JSON.parse(readRootsJson).map((root) => {
  try { return realpathSync(root); } catch { return root; }
});
const workspaceRoot = roots[0];
const generatedOutputs = JSON.parse(generatedOutputsJson).map((output) => {
  if (!workspaceRoot || typeof output?.path !== "string" ||
      !/^[A-Za-z0-9._-]+(?:\\/[A-Za-z0-9._-]+)*$/u.test(output.path) ||
      output.path.split("/").some((segment) => segment === "." || segment === "..") ||
      !["file", "directory"].includes(output.kind))
    fail("unsupported_input");
  const file = path.resolve(workspaceRoot, ...output.path.split("/"));
  if (!within(workspaceRoot, file) || file === workspaceRoot) fail("unsupported_input");
  return { file, kind: output.kind };
});
const generatedOutputsByPath = new Map(generatedOutputs.map((output) => [output.file, output]));

function validateGeneratedOutput(output) {
  const segments = path.relative(workspaceRoot, output.file).split(path.sep);
  let current = workspaceRoot;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    let entry;
    try {
      entry = lstatSync(current, { bigint: true });
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    const leaf = index === segments.length - 1;
    if (entry.isSymbolicLink() || (!leaf && !entry.isDirectory()) ||
        (leaf && output.kind === "directory" && !entry.isDirectory()) ||
        (leaf && output.kind === "file" && !entry.isFile()))
      fail("unsupported_input");
  }
}

function visibleNames(directory, names, root) {
  return names.filter((name) => {
    const output = root === workspaceRoot ? generatedOutputsByPath.get(path.join(directory, name)) : undefined;
    if (!output) return true;
    validateGeneratedOutput(output);
    return false;
  });
}

function readCachedFiles() {
  if (!cacheFile || !path.isAbsolute(cacheFile)) return;
  try {
    const compressed = readFileSync(cacheFile);
    if (compressed.length > 32 * 1024 * 1024) return;
    const parsed = JSON.parse(gunzipSync(compressed, {
      maxOutputLength: 128 * 1024 * 1024
    }).toString("utf8"));
    if (parsed?.version !== 1 || !Array.isArray(parsed.files) ||
        parsed.files.length > maxEntries) return;
    for (const [file, signature, digest] of parsed.files) {
      if (typeof file === "string" && typeof signature === "string" &&
          typeof digest === "string" && /^[a-f0-9]{64}$/u.test(digest))
        cachedFiles.set(file, { signature, digest });
    }
  } catch {
    // A missing or corrupt cache costs time; it cannot supply proof.
  }
}

function writeCache() {
  if (!cacheFile || !path.isAbsolute(cacheFile)) return;
  let temporary;
  try {
    const files = observed
      .filter((entry) => entry.regularFile && /^[a-f0-9]{64}$/u.test(entry.contentDigest))
      .map((entry) => [entry.file, entry.signature, entry.contentDigest]);
    const compressed = gzipSync(JSON.stringify({ version: 1, files }), { level: 1 });
    if (compressed.length > 32 * 1024 * 1024) return;
    temporary = cacheFile + "." + process.pid + "." + Date.now() + ".tmp";
    writeFileSync(temporary, compressed, { flag: "wx", mode: 0o600 });
    renameSync(temporary, cacheFile);
  } catch {
    if (temporary) {
      try { unlinkSync(temporary); } catch {}
    }
  }
}

function failureFor(error) {
  if (error instanceof ObservationFailure) return error.message;
  const code = error?.code;
  if (code === "EACCES" || code === "EPERM") return "filesystem_inaccessible";
  if (code === "ENOENT" || code === "ESTALE" || code === "ENOTDIR" || code === "ELOOP")
    return "input_changed";
  if (code === "EMFILE" || code === "ENFILE" || code === "ENOMEM")
    return "resource_exhausted";
  return stage === "probe_start" ? "sandbox_unavailable" : "filesystem_error";
}

function classify(reason) {
  if (reason === "entry_limit" || reason === "byte_limit") return "capacity_limit";
  if (reason === "input_changed") return "filesystem_race";
  if (reason === "uncovered_link" || reason === "unsupported_input" ||
      reason === "filesystem_inaccessible") return "filesystem_access";
  if (reason === "resource_exhausted") return "resource_limit";
  if (reason === "sandbox_unavailable") return "sandbox_unavailable";
  if (reason === "filesystem_error") return "filesystem_failure";
  return "unknown";
}

function emit(revision, failure, kind) {
  process.stdout.write(JSON.stringify({
    revision,
    failure,
    diagnostics: {
      stage,
      classification: kind,
      elapsedMs: Math.min(45_000, Math.max(0, Math.round(performance.now() - startedAt))),
      entriesInspected,
      bytesProcessed,
      cacheHits,
      cacheMisses
    }
  }));
}

function deniedExternalFile(resolved) {
  if (readableRoots.some((root) => within(root, resolved))) fail("uncovered_link");
  const entry = lstatSync(resolved, { bigint: true });
  if (!entry.isFile()) fail("uncovered_link");
  let fd;
  try {
    fd = openSync(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (inaccessible(error)) return identity(entry);
    throw error;
  }
  closeSync(fd);
  fail("uncovered_link");
}

function visit(file, root, hash) {
  if (entriesInspected >= maxEntries) fail("entry_limit");
  entriesInspected++;
  const initial = lstatSync(file, { bigint: true });
  const directory = initial.isDirectory();
  const signature = directory ? directoryIdentity(initial) : identity(initial);
  const entry = { file, root, signature, hash, directory };
  observed.push(entry);
  if (initial.isSymbolicLink()) {
    const target = readlinkSync(file);
    const resolved = realpathSync(file);
    if (!roots.some((candidate) => within(candidate, resolved)))
      entry.deniedLinkIdentity = deniedExternalFile(resolved);
    entry.rawLink = target;
    entry.resolvedLink = resolved;
    return;
  }
  if (initial.isDirectory()) {
    if (!within(root, realpathSync(file))) fail("input_changed");
    let names;
    try {
      names = visibleNames(file, readdirSync(file).sort(), root);
    } catch (error) {
      if (!inaccessible(error)) throw error;
      entry.signature = identity(initial);
      entry.deniedDirectory = true;
      return;
    }
    entry.names = names;
    for (const name of names) visit(path.join(file, name), root, hash);
    return;
  }
  if (initial.isSocket()) return;
  if (!initial.isFile()) fail("unsupported_input");
  entry.regularFile = true;
}

function hashFile(entry) {
  let fd;
  try {
    fd = openSync(entry.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (!inaccessible(error)) throw error;
    entry.contentDigest = createHash("sha256").update("denied-file").digest("hex");
    return;
  }
  try {
    const before = fstatSync(fd, { bigint: true });
    if (identity(before) !== entry.signature || !before.isFile()) fail("input_changed");
    const cached = cachedFiles.get(entry.file);
    if (cached?.signature === entry.signature) {
      entry.contentDigest = cached.digest;
      cacheHits++;
      return;
    }
    cacheMisses++;
    if (before.size > BigInt(maxBytes - bytesProcessed)) fail("byte_limit");
    const content = createHash("sha256");
    let count;
    let length = 0;
    do {
      count = readSync(fd, buffer, 0, buffer.length, null);
      bytesProcessed += count;
      length += count;
      if (bytesProcessed > maxBytes) fail("byte_limit");
      content.update(buffer.subarray(0, count));
    } while (count !== 0);
    if (BigInt(length) !== before.size ||
        identity(fstatSync(fd, { bigint: true })) !== entry.signature)
      fail("input_changed");
    entry.contentDigest = content.digest("hex");
  } finally {
    closeSync(fd);
  }
}

try {
  readCachedFiles();
  for (const output of generatedOutputs) validateGeneratedOutput(output);
  const hashes = roots.map((root) => {
    if (realpathSync(root) !== root) fail("input_changed");
    const hash = createHash("sha256");
    visit(root, root, hash);
    return hash;
  });
  stage = "hash";
  for (const entry of observed) {
    const {
      file, signature, hash, rawLink, deniedDirectory, regularFile,
      deniedLinkIdentity, resolvedLink, directory
    } = entry;
    hash.update(JSON.stringify([file, signature]));
    if (deniedLinkIdentity !== undefined) {
      hash.update(JSON.stringify(["denied-external-file", rawLink, resolvedLink, deniedLinkIdentity]));
    } else if (rawLink !== undefined) {
      hash.update(JSON.stringify(["link", rawLink]));
    } else if (deniedDirectory) {
      hash.update("denied-directory");
    } else if (regularFile) {
      hashFile(entry);
      hash.update(entry.contentDigest);
    }
  }
  stage = "recheck";
  for (const entry of observed) {
    const { file, signature, resolvedLink, deniedLinkIdentity, directory, deniedDirectory } = entry;
    const current = lstatSync(file, { bigint: true });
    const currentSignature = directory && !deniedDirectory ? directoryIdentity(current) : identity(current);
    if (currentSignature !== signature ||
        (resolvedLink !== undefined && realpathSync(file) !== resolvedLink) ||
        (deniedLinkIdentity !== undefined &&
          deniedExternalFile(resolvedLink) !== deniedLinkIdentity))
      fail("input_changed");
    if (directory) {
      if (!current.isDirectory()) fail("input_changed");
      if (deniedDirectory) {
        try {
          readdirSync(file);
          fail("input_changed");
        } catch (error) {
          if (error instanceof ObservationFailure || !inaccessible(error)) throw error;
        }
      } else {
        const names = visibleNames(file, readdirSync(file).sort(), entry.root);
        if (JSON.stringify(names) !== JSON.stringify(entry.names)) fail("input_changed");
      }
    }
  }
  for (const output of generatedOutputs) validateGeneratedOutput(output);
  const digests = hashes.map((hash) => hash.digest("hex"));
  const combined = createHash("sha256").update(JSON.stringify(digests)).digest("hex");
  writeCache();
  stage = "complete";
  emit(combined + " " + digests[0], null, "none");
} catch (error) {
  const failure = failureFor(error);
  emit(null, failure, classify(failure));
  process.exitCode = 1;
}
`;

const inputRevisionPattern = /^[a-f0-9]{64} ([a-f0-9]{64})$/u;

function observationDiagnostics(
    purpose: CommandInputObservationDiagnostics["purpose"],
    stage: CommandInputObservationDiagnostics["stage"],
    classification: CommandInputObservationDiagnostics["classification"],
    elapsedMs = 0
): CommandInputObservationDiagnostics {
    return {
        purpose,
        stage,
        classification,
        elapsedMs: Math.min(45_000, Math.max(0, Math.round(elapsedMs))),
        entriesInspected: 0,
        bytesProcessed: 0,
        cacheHits: 0,
        cacheMisses: 0
    };
}

function parseProbeOutput(value: string, purpose: CommandInputObservationDiagnostics["purpose"]): WorkspaceRevisionObservation {
    try {
        const parsed = JSON.parse(value) as {
            revision?: unknown;
            failure?: unknown;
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

export function workspaceDigestFromRevision(value: string): string | undefined {
    return inputRevisionPattern.exec(value)?.[1];
}

export function workspaceDigestFromCommandInputs(value: string): string | undefined {
    try {
        const parsed = JSON.parse(value) as { revision?: unknown };
        return typeof parsed.revision === "string" ? workspaceDigestFromRevision(parsed.revision) : undefined;
    } catch {
        return undefined;
    }
}

/**
Use the same bounded scanner and read confinement as the workspace portion
of the command probe. Scratch and cache are outside this observation.
*/
export type WorkspaceRevisionObservation =
    | {
          readonly revision: string;
          readonly failure?: undefined;
          readonly diagnostics?: CommandInputObservationDiagnostics;
      }
    | {
          readonly revision: null;
          readonly failure: CommandInputObservationFailure;
          readonly diagnostics?: CommandInputObservationDiagnostics;
      };

export function observeCommandWorkspaceRevision(
    workspace: string,
    signal?: AbortSignal,
    canUseGoalObservation = false
): Promise<WorkspaceRevisionObservation> {
    const purpose = canUseGoalObservation ? "goal_validation" : "command_coalescing";
    return observeWithLimits(canUseGoalObservation, purpose, async (limits) => {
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
            const toolchainRoots = [path.dirname(node)];
            const cache = revisionCache([physicalWorkspace]);
            const profile = commandSandboxProfile(workspace, "/dev/null", "/dev/null", toolchainRoots, {
                readOnly: true,
                ...(cache && { observationCacheRoot: cache.directory })
            });
            const readRoots = commandSandboxReadRoots(workspace, "/dev/null", "/dev/null", toolchainRoots);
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
                    cache?.file ?? "",
                    JSON.stringify(readRoots),
                    "[]",
                    workspace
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
                if (result.failure === "cancelled" || signal?.aborted) return failed("observation_cancelled", "probe_start", "unknown");
                // The probe classifies its own failures on stdout before exiting non-zero.
                if (result.stdout) {
                    const reported = parseProbeOutput(result.stdout, purpose);
                    if (reported.failure !== "observation_failed") return reported;
                }
                if (result.failure === "timeout") return failed("observation_timeout", "probe_start", "unknown");
                const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
                if (code === "ENOENT") return failed("sandbox_unavailable", "probe_start", "sandbox_unavailable");
                if (code === "EMFILE" || code === "ENFILE") return failed("resource_exhausted", "probe_start", "resource_limit");
                return failed("observation_failed", "probe_start", "unknown");
            }
            const observed = parseProbeOutput(result.stdout, purpose);
            if (observed.revision === null) return observed;
            const revision = workspaceDigestFromCommandInputs(result.stdout);
            return revision ? { ...observed, revision } : failed("observation_failed", "hash", "unknown");
        } catch {
            return failed("observation_failed", "probe_start", "unknown");
        }
    });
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

export function commandInputObservation(
    catalogueRevision: string,
    commandId: string,
    definition: CommandDefinition,
    argv: readonly string[],
    scope: ApprovedCommandScope,
    canUseGoalObservation = false
): CommandInputObservation | null {
    const canCoalesce = definition.coalescing === "verified_inputs";
    if (!canCoalesce && !canUseGoalObservation) return null;
    const purpose = canCoalesce ? (canUseGoalObservation ? "command_coalescing_and_goal_validation" : "command_coalescing") : "goal_validation";
    let lastFailure: CommandInputObservationFailure | undefined;
    let lastDiagnostics = observationDiagnostics(purpose, "execution_identity", "unknown");
    const unavailable: CommandInputObservation = {
        revision: () => Promise.resolve(null),
        failure: () => "execution_identity_unavailable",
        diagnostics: () => lastDiagnostics
    };
    const effectiveKey = (): string => {
        const prepared = prepareCommand(scope, definition, argv);
        return createHash("sha256")
            .update(
                JSON.stringify([
                    catalogueRevision,
                    commandId,
                    definition,
                    prepared.executable,
                    prepared.args,
                    prepared.cwd,
                    Object.entries(prepared.env).sort(compareEntriesByKey),
                    [scope.workspace, scope.scratch, scope.cache].map((root) => realpathSync(root)),
                    Object.entries(scope.executables)
                        .sort(compareEntriesByKey)
                        .map(([name, file]) => [name, executionFileIdentity(file)]),
                    executionFileIdentity(process.execPath),
                    scope.toolchainRoots.map(executionFileIdentity)
                ])
            )
            .digest("hex");
    };
    let key: string;
    let roots: string[];
    let node: string;
    try {
        key = effectiveKey();
        roots = [scope.workspace, scope.scratch, scope.cache].map((root) => realpathSync(root));
        node = realpathSync(process.execPath);
    } catch {
        return unavailable;
    }
    const cache = revisionCache(roots);
    const probeScope: ApprovedCommandScope = {
        ...scope,
        ...(cache && { inputRevisionCacheRoot: cache.directory }),
        executables: {
            ...scope.executables,
            node
        }
    };
    const readRoots = JSON.stringify(commandSandboxReadRoots(scope.workspace, scope.scratch, scope.cache, scope.toolchainRoots));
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
        const probeArgv = [
            "--input-type=module",
            "--eval",
            COMMAND_INPUT_PROBE,
            String(maxEntries),
            String(maxBytes),
            cache?.file ?? "",
            readRoots,
            JSON.stringify(definition.generatedOutputs ?? []),
            ...roots
        ];
        const probeDefinition: CommandDefinition = {
            description: "Observe the command's complete readable input revision",
            executable: "node",
            args: probeArgv,
            parameters: {},
            timeoutMs,
            executionClass: "validation",
            concurrency: "read_only"
        };
        const result = await runApprovedCommand("input_revision", probeDefinition, probeArgv, probeScope, signal);
        if (signal.aborted || result.status === "cancelled") return failed("observation_cancelled", "probe_start", "unknown");
        if (result.status === "timed_out") return failed("observation_timeout", "probe_start", "unknown");
        if (effectiveKey() !== key) return failed("execution_identity_changed", "execution_identity", "filesystem_race");
        const observed = parseProbeOutput(result.stdout, purpose);
        if (observed.failure === "observation_failed" && result.status === "startup_failure") {
            return failed("sandbox_unavailable", "probe_start", "sandbox_unavailable");
        }
        return observed;
    };
    return {
        ...(canCoalesce && { coalescingKey: key }),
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
                if (effectiveKey() !== key) {
                    lastFailure = "execution_identity_changed";
                    lastDiagnostics = observationDiagnostics(purpose, "execution_identity", "filesystem_race");
                    return null;
                }
                const observation = await observeWithLimits(canUseGoalObservation, purpose, (limits) => observe(limits, signal));
                lastFailure = observation.failure;
                if (observation.diagnostics) lastDiagnostics = observation.diagnostics;
                return observation.revision;
            } catch {
                lastFailure = "observation_error";
                lastDiagnostics = observationDiagnostics(purpose, "probe_start", "unknown");
                return null;
            }
        }
    };
}
