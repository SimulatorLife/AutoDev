/**
Observe a bounded revision of a command's readable workspace and private
inputs. The probe runs under the same independent Seatbelt read boundary.
Workspace code cannot supply a digest, probe source, exclusion list or
executable. Results expose only redacted counters and a digest.
*/
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { setImmediate as nextEventLoopTurn } from "node:timers/promises";

import { hasModeBits } from "@simulatorlife/autodev-core";
import { type CommandOutcome, runCommand } from "@simulatorlife/autodev-data/subprocess";

import { autodevRunDirectory } from "../shared/autodev-home.ts";
import { sha256Hex } from "../shared/secure-digest.ts";
import { compareStrings } from "../shared/sorting.ts";
import { commandAwareInputCoverage, type CommandAwareInputCoveragePlan } from "./command-input-coverage.ts";
import { type CommandInputObservation } from "./command-scheduler.ts";
import {
    canonicalCommandInputCoverage,
    type CommandDefinition,
    type CommandInputCoverage,
    commandInputCoverageSchema,
    type CommandInputObservationDiagnostics,
    commandInputObservationDiagnosticsSchema,
    type CommandInputObservationFailure,
    commandInputObservationFailureSchema,
    excludedInputsOf,
    OBSERVATION_MAX_ATTEMPTS,
    OBSERVATION_MAX_REPORTED_BYTES
} from "./commands-catalogue.ts";
import {
    type CommandExecutionScope,
    commandSandboxProfile,
    commandSandboxReadRoots,
    prepareCommand,
    runConfinedCommand
} from "./commands-execution.ts";
import { acquireHostObservationSlot, type HostObservationAdmissionOptions, type HostObservationRefusal } from "./observation-admission.ts";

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
const MAX_COMMAND_OBSERVATIONS = 2;
/**
The absence of a revision cache or a workspace digest. The sentinel is named
so that every path of a function states the value it returns.
*/
const NO_REVISION_CACHE = undefined;
const NO_COVERAGE_DIGEST = undefined;
const capacitySensitiveFailures = new Set<CommandInputObservationFailure>(["entry_limit", "byte_limit", "observation_timeout"]);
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

/**
Both observation lanes have a finite process budget. A goal may use spare
standard capacity, but an overloaded observer never starts another probe.
Commands can still execute independently without a freshness proof.
*/
/**
An observation the host could not admit: the bound is in force and had no
room, or the host could not hold the bound at all. Either way the
observation does not start, and the reason travels with it.
*/
function observationCapacityFailure(
    purpose: CommandInputObservationDiagnostics["purpose"],
    reason: HostObservationRefusal
): WorkspaceRevisionObservation {
    return {
        revision: null,
        failure: "observation_capacity",
        diagnostics: {
            ...observationDiagnostics(purpose, "capacity", "capacity_limit"),
            hostBound: reason === "shared_state_unavailable" ? "unavailable" : "enforced"
        }
    };
}

export function createRevisionObservationAdmission(options: HostObservationAdmissionOptions = {}) {
    let activeGoalObservations = 0;
    let activeCommandObservations = 0;

    return async (
        canUseGoalObservation: boolean,
        purpose: CommandInputObservationDiagnostics["purpose"],
        observe: (limits: InputObservationLimits) => Promise<WorkspaceRevisionObservation>
    ): Promise<WorkspaceRevisionObservation> => {
        if (canUseGoalObservation && activeGoalObservations < MAX_GOAL_OBSERVATIONS) {
            activeGoalObservations++;
            try {
                // The host bounds concurrent observations across every backend
                // process that serves it, not only this one.
                const slot = acquireHostObservationSlot("goal", options);
                if (!slot.admitted) return observationCapacityFailure(purpose, slot.reason);
                try {
                    return await observe(goalObservationLimits);
                } finally {
                    slot.release();
                }
            } finally {
                activeGoalObservations--;
            }
        }
        if (activeCommandObservations >= MAX_COMMAND_OBSERVATIONS) {
            return observationCapacityFailure(purpose, "host_capacity");
        }
        activeCommandObservations++;
        try {
            const slot = acquireHostObservationSlot("command", options);
            if (!slot.admitted) return observationCapacityFailure(purpose, slot.reason);
            try {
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
            } finally {
                slot.release();
            }
        } finally {
            activeCommandObservations--;
        }
    };
}

const observeWithLimits = createRevisionObservationAdmission();

/**
Repeat an observation pass that met a concurrent change, within the one
deadline the measurement already has: each pass gets only what is left of
it, so recovery never extends the observation. The last pass decides, and a
measurement that never settles stays unverified.
*/
export async function observeWithRaceRecovery(
    timeoutMs: number,
    signal: AbortSignal | undefined,
    pass: (remainingMs: number) => Promise<WorkspaceRevisionObservation>
): Promise<WorkspaceRevisionObservation> {
    const startedAt = performance.now();
    let observation = await pass(timeoutMs);
    let attempts = 1;
    // Require enough remaining budget before starting another full scan on a
    // large workspace so a doomed retry does not mask input_changed as timeout.
    const minRetryBudgetMs = timeoutMs >= 3000 ? 1500 : 1;
    while (observation.failure === "input_changed" && attempts < OBSERVATION_MAX_ATTEMPTS && !signal?.aborted) {
        const remainingMs = Math.round(timeoutMs - (performance.now() - startedAt));
        if (remainingMs < minRetryBudgetMs) break;
        const previous = observation;
        attempts++;
        // eslint-disable-next-line no-await-in-loop -- passes are sequential by definition
        const next = await pass(remainingMs);
        if (next.failure === "observation_timeout") {
            observation = previous;
            break;
        }
        observation = next;
    }
    return observation.diagnostics ? { ...observation, diagnostics: { ...observation.diagnostics, attempts } } : observation;
}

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
export const COMMAND_INPUT_PROBE = String.raw`
import { createHash } from "node:crypto";
import {
  closeSync, constants, lstatSync, openSync, readFileSync, realpathSync,
  renameSync, unlinkSync, writeFileSync, writeSync
} from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import path from "node:path";

const [maxEntriesText, maxBytesText, deadlineText, reportedBytesText, cacheFile, readBoundaryJson, excludedJson, workspaceRoot, ...rootArguments] = process.argv.slice(1);
const dependencyRoots = new Set(rootArguments.filter((root) => root.startsWith("dependency:")).map((root) => root.slice("dependency:".length)));
const roots = rootArguments.map((root) => (root.startsWith("dependency:") ? root.slice("dependency:".length) : root));
const maxEntries = Number(maxEntriesText);
const maxBytes = Number(maxBytesText);
// The bound on what this pass may report. Every reported byte count is
// clamped to it, so a pass that read more still publishes diagnostics a
// reader can parse: the stage it stopped in and the failure it stopped at.
// The ceiling is the one a reader's schema accepts, so no bound a caller
// names can make this pass publish a count nothing can read.
const REPORTED_BYTE_CEILING = ${OBSERVATION_MAX_REPORTED_BYTES};
const reportedBytes = Math.min(Number(reportedBytesText), REPORTED_BYTE_CEILING);
const startedAt = performance.now();
// The probe stops itself before its supervisor would, so the digests it has
// already proved are kept for the next pass instead of being lost with it.
const deadline = startedAt + Number(deadlineText);
const checkDeadline = () => {
  if (performance.now() > deadline) fail("observation_timeout");
};
const observed = [];
const cachedFiles = new Map();
const cachedDirectories = new Map();
let stage = "coverage";
let entriesInspected = 0;
const entriesByInputClass = { source: 0, dependencies: 0, vcs: 0, cache: 0 };
// The bytes each input class cost, measured the same way the entries are:
// one total per class, never attributed across classes. A class that cannot
// be measured contributes nothing rather than borrowing another's bytes.
const bytesByInputClass = { source: 0, dependencies: 0, vcs: 0, cache: 0 };
let bytesProcessed = 0;
let cacheHits = 0;
let cacheMisses = 0;
let directoryRechecksAvoided = 0;
let directoryListingsReused = 0;
let contentIdentityHits = 0;
const identity = (stat) => [
  stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs,
  stat.birthtimeNs, stat.nlink
].map(String).join(":");
const directoryIdentity = (stat) => [
  stat.dev, stat.ino, stat.mode, stat.birthtimeNs
].map(String).join(":");
const within = (root, file) => file === root || file.startsWith(root + path.sep);
const inaccessible = (error) => error?.code === "EACCES" || error?.code === "EPERM";
// A link whose target does not resolve is a stable, observable state: the
// command meets exactly the same missing target. Only a change of that state
// between passes is a change of input.
const unresolvable = (error) => error?.code === "ENOENT" || error?.code === "ENOTDIR" || error?.code === "ELOOP";
class ObservationFailure extends Error {}
const fail = (reason, file) => {
  const failure = new ObservationFailure(reason);
  failure.inputPath = file;
  throw failure;
};
// A caller that omits the reported-byte bound would otherwise report NaN
// for every byte count, which no reader can parse: the pass would look
// like it never reported anything. The contract violation is the failure,
// published the way every other failure is published, so the reader still
// learns what the pass could not do and why.
if (!Number.isFinite(reportedBytes) || reportedBytes < 0) {
  emit(null, "unsupported_input", classify("unsupported_input"));
  process.exit(1);
}
const located = (error, file) => {
  if (error !== null && typeof error === "object" && error.inputPath === undefined) error.inputPath = file;
  return error;
};
// Bound pending work as well as filesystem concurrency. Never allocate
// one waiting promise per file. Workers stop admitting operations after a
// failure and settle the operations already in flight before returning.
const METADATA_CONCURRENCY = 32;
const HASH_CONCURRENCY = 16;
async function forEachBounded(entries, concurrency, operation) {
  let next = 0;
  let failed = false;
  let failure;
  async function worker() {
    while (!failed && next < entries.length) {
      const entry = entries[next++];
      try {
        await operation(entry);
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, entries.length) }, worker));
  if (failed) throw failure;
}
const HASH_CHUNK_BYTES = 1024 * 1024;
// This cache is disposable. Only the current format supplies reusable
// content and directory identities; older records are never interpreted.
const digestCacheVersion = 4;
const MAX_READ_ATTESTATIONS = 8;
// The probe's contract with its caller: the arguments it reads. A caller
// that names them wrongly gets the same typed failure every other contract
// violation gets, never a crash that leaves the reader with nothing.
let readBoundary;
let excluded;
try {
  readBoundary = JSON.parse(readBoundaryJson);
  excluded = JSON.parse(excludedJson).map((output) => {
    if (!workspaceRoot || typeof output?.path !== "string" ||
        !/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u.test(output.path) ||
        output.path.split("/").some((segment) => segment === "." || segment === "..") ||
        !["file", "directory", "isolated"].includes(output.kind))
      fail("unsupported_input");
    const file = path.resolve(workspaceRoot, ...output.path.split("/"));
    if (!within(workspaceRoot, file) || file === workspaceRoot) fail("unsupported_input");
    return { file, kind: output.kind };
  });
} catch (error) {
  emit(null, "unsupported_input", classify("unsupported_input"));
  process.exit(1);
}
const readableRoots = readBoundary.roots.map((root) => {
  try { return realpathSync(root); } catch { return root; }
});
const excludedByPath = new Map(excluded.map((output) => [output.file, output]));
const isolated = excluded.filter((output) => output.kind === "isolated");
// Directory membership depends on the effective read boundary. Content
// digests can cross boundaries only after confirming current readability.
const readScope = createHash("sha256").update(JSON.stringify([
  readBoundary.policy,
  process.getuid?.(), process.geteuid?.(), process.getgid?.(), process.getegid?.(),
  process.getgroups?.().sort((a, b) => a - b),
  readableRoots.slice().sort(), isolated.map((output) => output.file).sort()
])).digest("hex");

function validAttestations(scopes) {
  return Array.isArray(scopes) && scopes.length <= MAX_READ_ATTESTATIONS &&
    scopes.every((scope) => typeof scope === "string" && /^[a-f0-9]{64}$/u.test(scope));
}

function attest(scopes = []) {
  return [...scopes.filter((scope) => scope !== readScope), readScope].slice(-MAX_READ_ATTESTATIONS);
}

function validateExcluded(output) {
  const segments = path.relative(workspaceRoot, output.file).split(path.sep);
  let current = workspaceRoot;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    let entry;
    try {
      entry = lstatSync(current, { bigint: true });
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw located(error, current);
    }
    const leaf = index === segments.length - 1;
    if (entry.isSymbolicLink() || (!leaf && !entry.isDirectory()) ||
        (leaf && output.kind === "directory" && !entry.isDirectory()) ||
        (leaf && output.kind === "file" && !entry.isFile()) ||
        (leaf && output.kind === "isolated" && !entry.isDirectory() && !entry.isFile()))
      fail("unsupported_input", current);
  }
}

function visibleNames(directory, names, root) {
  return names.filter((name) => {
    const output = within(workspaceRoot, directory) ? excludedByPath.get(path.join(directory, name)) : undefined;
    if (!output) return true;
    validateExcluded(output);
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
    // Do not discard a cache written under a larger budget: every entry is still
    // verified against live stat identity and recheck, and visit() enforces maxEntries.
    if (parsed?.version !== digestCacheVersion || !Array.isArray(parsed.files) ||
        !Array.isArray(parsed.directories) || parsed.files.length > 500_000 ||
        parsed.directories.length > 225_000) return;
    for (const [file, signature, digest, scopes] of parsed.files) {
      if (typeof file === "string" && typeof signature === "string" &&
          typeof digest === "string" && /^[a-f0-9]{64}$/u.test(digest) &&
          validAttestations(scopes))
        cachedFiles.set(file, { signature, digest, scopes });
    }
    for (const [file, signature, names, scopes] of parsed.directories) {
      if (typeof file === "string" && typeof signature === "string" &&
          validAttestations(scopes) && Array.isArray(names) &&
          names.every((name) => typeof name === "string" && name !== "." &&
            name !== ".." && name.length > 0 && !name.includes(path.sep) && !name.includes("\0")))
        cachedDirectories.set(file, { signature, names, scopes });
    }
  } catch {
    // A missing or corrupt cache costs time; it cannot supply proof.
  }
}

function writeCache() {
  if (!cacheFile || !path.isAbsolute(cacheFile)) return;
  let temporary;
  try {
    let addedOrUpdated = 0;
    for (const entry of observed) {
      if (entry.regularFile && !entry.deniedFile && /^[a-f0-9]{64}$/u.test(entry.contentDigest)) {
        const existing = cachedFiles.get(entry.file);
        const sameContent = existing?.signature === entry.signature && existing?.digest === entry.contentDigest;
        if (!sameContent || !existing.scopes.includes(readScope)) {
          cachedFiles.set(entry.file, {
            signature: entry.signature, digest: entry.contentDigest,
            scopes: attest(sameContent ? existing.scopes : undefined)
          });
          addedOrUpdated++;
        }
      }
      // Directory membership is reusable only after its own metadata
      // recheck succeeded. A partial coverage/hash pass cannot cache it.
      if (entry.membershipVerified && entry.rawNames) {
        const existing = cachedDirectories.get(entry.file);
        const sameMembership = existing?.signature === entry.membershipSignature &&
          (existing.names === entry.rawNames || JSON.stringify(existing.names) === JSON.stringify(entry.rawNames));
        if (!sameMembership || !existing.scopes.includes(readScope)) {
          cachedDirectories.set(entry.file, {
            signature: entry.membershipSignature, names: entry.rawNames,
            scopes: attest(sameMembership ? existing.scopes : undefined)
          });
          addedOrUpdated++;
        }
      }
    }
    // An unchanged cache needs no rewrite: every digest was a hit.
    if (addedOrUpdated === 0) return;
    const files = [];
    for (const [file, { signature, digest, scopes }] of cachedFiles) {
      files.push([file, signature, digest, scopes]);
      if (files.length >= 500_000) break;
    }
    const directories = [];
    for (const [file, { signature, names, scopes }] of cachedDirectories) {
      directories.push([file, signature, names, scopes]);
      if (directories.length >= 225_000) break;
    }
    const compressed = gzipSync(JSON.stringify({ version: digestCacheVersion, files, directories }), { level: 1 });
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
  if (reason === "entry_limit" || reason === "byte_limit" || reason === "observation_timeout") return "capacity_limit";
  if (reason === "input_changed") return "filesystem_race";
  if (reason === "uncovered_link" || reason === "unsupported_input" ||
      reason === "filesystem_inaccessible") return "filesystem_access";
  if (reason === "resource_exhausted") return "resource_limit";
  if (reason === "sandbox_unavailable") return "sandbox_unavailable";
  if (reason === "filesystem_error") return "filesystem_failure";
  return "unknown";
}

// The kind of input a failed pass stopped at, never the path: enough to say
// whether dependencies, version control or sources were moving.
function inputClassOf(file) {
  if (typeof file !== "string") return undefined;
  if (!roots.some((root) => within(root, file))) return undefined;
  if ([...dependencyRoots].some((root) => within(root, file))) return "dependencies";
  // A covered input outside the workspace and dependency closure is the
  // command's own cache.
  if (!within(workspaceRoot, file)) return "cache";
  if (excluded.some((output) => within(output.file, file))) return "excluded_path";
  const segments = path.relative(workspaceRoot, file).split(path.sep);
  if (segments[0] === ".git") return "vcs";
  if (segments.includes("node_modules")) return "dependencies";
  return "source";
}

function emit(revision, failure, kind, inputPath) {
  const inputClass = failure ? inputClassOf(inputPath) : undefined;
  // Synchronous: the process exits right after, with walks possibly still
  // pending, and an asynchronous pipe write could be lost.
  writeSync(1, JSON.stringify({
    revision,
    failure,
    diagnostics: {
      stage,
      classification: kind,
      elapsedMs: Math.min(45_000, Math.max(0, Math.round(performance.now() - startedAt))),
      entriesInspected: Math.min(225_000, entriesInspected),
      entriesByInputClass,
      bytesByInputClass: {
        source: Math.min(reportedBytes, bytesByInputClass.source),
        dependencies: Math.min(reportedBytes, bytesByInputClass.dependencies),
        vcs: Math.min(reportedBytes, bytesByInputClass.vcs),
        cache: Math.min(reportedBytes, bytesByInputClass.cache)
      },
      bytesProcessed: Math.min(reportedBytes, bytesProcessed),
      cacheHits: Math.min(225_000, cacheHits),
      cacheMisses: Math.min(225_000, cacheMisses),
      directoryRechecksAvoided,
      directoryListingsReused,
      contentIdentityHits,
      ...(inputClass && { inputClass })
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

async function visitLink(entry) {
  const { file } = entry;
  entry.rawLink = await readlink(file);
  let resolved;
  try {
    resolved = await realpath(file);
  } catch (error) {
    if (!unresolvable(error)) throw error;
    entry.unresolvedLink = error.code;
    return;
  }
  entry.resolvedLink = resolved;
  // The command is denied the isolated target, exactly as it is denied an
  // unreadable external file: only the link itself is an input.
  if (isolated.some((output) => within(output.file, resolved))) {
    entry.isolatedLink = true;
    return;
  }
  // A readable alias into excluded generated output can make those bytes
  // inputs after all. A directory target is covered only when its entire
  // subtree is observed, not when one selected descendant is observed.
  if (excluded.some((output) => within(output.file, resolved))) fail("uncovered_link", file);
  if (!roots.some((candidate) => within(candidate, resolved)))
    entry.deniedLinkIdentity = deniedExternalFile(resolved);
}

async function visit(file, root, hash, inputClass) {
  if (entriesInspected >= maxEntries) fail("entry_limit", file);
  checkDeadline();
  entriesInspected++;
  entriesByInputClass[inputClass]++;
  try {
    const initial = await lstat(file, { bigint: true });
    const directory = initial.isDirectory();
    const entry = { file, root, signature: directory ? directoryIdentity(initial) : identity(initial), hash, directory, inputClass };
    if (file === root && !initial.isSymbolicLink()) entry.resolvedPath = await realpath(file);
    if (initial.isSymbolicLink()) {
      await visitLink(entry);
      return entry;
    }
    if (directory) {
      if (!within(root, await realpath(file))) fail("input_changed", file);
      let names;
      try {
        const cached = cachedDirectories.get(file);
        const signature = identity(initial);
        if (cached?.signature === signature && cached.scopes.includes(readScope)) {
          entry.rawNames = cached.names;
          directoryListingsReused++;
        } else {
          entry.rawNames = (await readdir(file)).sort();
        }
        names = visibleNames(file, entry.rawNames, root);
      } catch (error) {
        if (!inaccessible(error)) throw error;
        entry.signature = identity(initial);
        entry.deniedDirectory = true;
        return entry;
      }
      entry.names = names;
      // The semantic directory digest deliberately omits timestamps so
      // excluded output churn does not invalidate checks. Keep the full
      // stat separately to avoid rereading unchanged directory membership.
      entry.membershipSignature = identity(initial);
      entry.children = [];
      return entry;
    }
    if (initial.isSocket()) return entry;
    if (!initial.isFile()) fail("unsupported_input", file);
    entry.regularFile = true;
    entry.hardLinked = initial.nlink > 1n;
    return entry;
  } catch (error) {
    throw located(error, file);
  }
}

// Keep only directory cursors and one bounded metadata batch pending.
// The sorted child order is retained in the tree, so the digest is independent
// of I/O completion order and unchanged from the depth-first hash format.
async function walkRoot(root, hash, inputClass) {
  let entry;
  try {
    entry = await visit(root, root, hash, inputClass);
  } catch (error) {
    if (error?.code !== "ENOENT" || path.dirname(root) === root) throw error;
    // A named configuration file can be absent today and appear before the
    // next observation. Its parent membership is the independently rechecked
    // negative input; no recursive scan of that parent is needed.
    const parent = path.dirname(root);
    const name = path.basename(root);
    entry = await visit(parent, parent, hash, inputClass);
    if (!entry.directory || !entry.rawNames) fail("unsupported_input", parent);
    if (entry.rawNames.includes(name)) fail("input_changed", root);
    entry.missingRoots = [...(entry.missingRoots ?? []), root];
    return entry;
  }
  const cursors = entry.names?.length ? [{ entry, next: 0 }] : [];
  let head = 0;
  while (head < cursors.length) {
    checkDeadline();
    const batch = [];
    while (batch.length < METADATA_CONCURRENCY && head < cursors.length) {
      const cursor = cursors[head];
      const parent = cursor.entry;
      const name = parent.names[cursor.next++];
      if (cursor.next === parent.names.length) {
        cursors[head++] = undefined;
      }
      const childClass = parent.inputClass !== "source" ? parent.inputClass :
        name === "node_modules" ? "dependencies" :
        parent.file === workspaceRoot && name === ".git" ? "vcs" : "source";
      batch.push({ parent, name, childClass });
    }
    await forEachBounded(batch, METADATA_CONCURRENCY, async (item) => {
      item.child = await visit(path.join(item.parent.file, item.name), root, hash, item.childClass);
    });
    for (const { parent, child } of batch) {
      parent.children.push(child);
      if (child.names?.length) cursors.push({ entry: child, next: 0 });
    }
  }
  return entry;
}

function flatten(entry) {
  observed.push(entry);
  for (const child of entry.children ?? []) flatten(child);
}

// Paths remain distinct inputs even when pnpm or another installer hard-links
// their bytes. Share only the digest of a fully verified inode identity.
const linkedDigests = new Map();

async function hashContents(handle, before, entry) {
  cacheMisses++;
  if (before.size > BigInt(maxBytes - bytesProcessed)) fail("byte_limit", entry.file);
  const content = createHash("sha256");
  const buffer = Buffer.allocUnsafe(Math.min(Number(before.size) + 1, HASH_CHUNK_BYTES));
  let length = 0;
  for (;;) {
    checkDeadline();
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) break;
    bytesProcessed += bytesRead;
    if (entry.inputClass in bytesByInputClass) bytesByInputClass[entry.inputClass] += bytesRead;
    length += bytesRead;
    if (bytesProcessed > maxBytes) fail("byte_limit", entry.file);
    content.update(buffer.subarray(0, bytesRead));
  }
  if (BigInt(length) !== before.size ||
      identity(await handle.stat({ bigint: true })) !== entry.signature)
    fail("input_changed", entry.file);
  return content.digest("hex");
}

function rememberLinkedDigest(entry, digest) {
  if (entry.hardLinked && !linkedDigests.has(entry.signature))
    linkedDigests.set(entry.signature, Promise.resolve(digest));
}

async function hashFile(entry) {
  // A dependency is an installation, not source under edit. Its identity --
  // path, size, times and inode -- is what the revision observes, so the
  // installed tree's bytes do not enter the revision at all. Any change to
  // a dependency's bytes changes its times and inode with them, and the
  // pass verifies that identity again before it publishes the revision.
  if (entry.inputClass === "dependencies") {
    entry.identityObserved = true;
    return;
  }
  const cached = cachedFiles.get(entry.file);
  if (cached?.signature === entry.signature && cached.scopes.includes(readScope)) {
    entry.contentDigest = cached.digest;
    rememberLinkedDigest(entry, cached.digest);
    cacheHits++;
    return;
  }
  checkDeadline();
  let handle;
  try {
    handle = await open(entry.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (!inaccessible(error)) throw located(error, entry.file);
    // Access denial describes this probe's boundary, not the file bytes.
    entry.deniedFile = true;
    return;
  }
  try {
    const before = await handle.stat({ bigint: true });
    if (identity(before) !== entry.signature || !before.isFile()) fail("input_changed", entry.file);
    if (cached?.signature === entry.signature) {
      entry.contentDigest = cached.digest;
      rememberLinkedDigest(entry, cached.digest);
      cacheHits++;
      return;
    }
    // Only an independently opened alias with the exact same inode,
    // generation and stat identity can reuse another path's content.
    const existing = entry.hardLinked ? linkedDigests.get(entry.signature) : undefined;
    if (existing) {
      entry.contentDigest = await existing;
      if (identity(await handle.stat({ bigint: true })) !== entry.signature) fail("input_changed", entry.file);
      cacheHits++;
      contentIdentityHits++;
      return;
    }
    const digest = hashContents(handle, before, entry);
    if (entry.hardLinked) linkedDigests.set(entry.signature, digest);
    entry.contentDigest = await digest;
  } catch (error) {
    throw located(error, entry.file);
  } finally {
    await handle.close();
  }
}

async function recheck(entry) {
  checkDeadline();
  const { file, signature, resolvedLink, deniedLinkIdentity, unresolvedLink, directory, deniedDirectory } = entry;
  try {
    const current = await lstat(file, { bigint: true });
    const currentSignature = directory && !deniedDirectory ? directoryIdentity(current) : identity(current);
    if (currentSignature !== signature) fail("input_changed", file);
    if (entry.resolvedPath !== undefined && await realpath(file) !== entry.resolvedPath)
      fail("input_changed", file);
    if (unresolvedLink !== undefined) {
      try {
        await realpath(file);
      } catch (error) {
        if (unresolvable(error) && error.code === unresolvedLink) return;
        if (!unresolvable(error)) throw error;
      }
      fail("input_changed", file);
    }
    if ((resolvedLink !== undefined && await realpath(file) !== resolvedLink) ||
        (deniedLinkIdentity !== undefined &&
          deniedExternalFile(resolvedLink) !== deniedLinkIdentity))
      fail("input_changed", file);
    if (entry.deniedFile) {
      let handle;
      try {
        handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch (error) {
        if (inaccessible(error)) return;
        throw error;
      }
      await handle.close();
      fail("input_changed", file);
    }
    if (directory) {
      if (!current.isDirectory()) fail("input_changed", file);
      if (deniedDirectory) {
        try {
          await readdir(file);
          fail("input_changed", file);
        } catch (error) {
          if (error instanceof ObservationFailure || !inaccessible(error)) throw error;
        }
      } else if (identity(current) === entry.membershipSignature) {
        directoryRechecksAvoided++;
        entry.membershipVerified = true;
      } else {
        const rawNames = (await readdir(file)).sort();
        const names = visibleNames(file, rawNames, entry.root);
        if (JSON.stringify(names) !== JSON.stringify(entry.names)) fail("input_changed", file);
        // Do not cache a raced membership snapshot under an old identity.
      }
    }
  } catch (error) {
    throw located(error, file);
  }
}

try {
  readCachedFiles();
  for (const output of excluded) validateExcluded(output);
  const hashes = [];
  for (const root of roots) {
    const hash = createHash("sha256");
    hashes.push(hash);
    const inputClass = [...dependencyRoots].some((dependency) => within(dependency, root))
      ? "dependencies"
      : within(workspaceRoot, root) ? inputClassOf(root) ?? "source" : "cache";
    flatten(await walkRoot(root, hash, inputClass));
  }
  stage = "hash";
  await forEachBounded(observed.filter((entry) => entry.regularFile), HASH_CONCURRENCY, hashFile);
  for (const entry of observed) {
    const {
      file, signature, hash, rawLink, deniedDirectory, deniedFile, regularFile,
      deniedLinkIdentity, resolvedLink, unresolvedLink, isolatedLink
    } = entry;
    hash.update(JSON.stringify([file, signature, entry.resolvedPath ?? null]));
    if (entry.missingRoots) hash.update(JSON.stringify(["missing-roots", entry.missingRoots.sort()]));
    if (unresolvedLink !== undefined) {
      hash.update(JSON.stringify(["unresolved-link", rawLink, unresolvedLink]));
    } else if (isolatedLink) {
      hash.update(JSON.stringify(["isolated-link", rawLink, resolvedLink]));
    } else if (deniedLinkIdentity !== undefined) {
      hash.update(JSON.stringify(["denied-external-file", rawLink, resolvedLink, deniedLinkIdentity]));
    } else if (rawLink !== undefined) {
      hash.update(JSON.stringify(["link", rawLink]));
    } else if (deniedDirectory) {
      hash.update("denied-directory");
    } else if (deniedFile) {
      hash.update("denied-file");
    } else if (regularFile) {
      hash.update(entry.identityObserved ? "dependency-identity" : entry.contentDigest);
    }
  }
  stage = "recheck";
  await forEachBounded(observed, METADATA_CONCURRENCY, recheck);
  for (const output of excluded) validateExcluded(output);
  const digests = hashes.map((hash) => hash.digest("hex"));
  const combined = createHash("sha256").update(JSON.stringify(digests)).digest("hex");
  writeCache();
  stage = "complete";
  emit(combined, null, "none");
  process.exit(0);
} catch (error) {
  const failure = failureFor(error);
  // Every digest already computed is valid for its exact file identity.
  if (stage === "hash" || stage === "recheck") writeCache();
  emit(null, failure, classify(failure), error?.inputPath);
  process.exit(1);
}
`;

const inputRevisionPattern = /^[a-f0-9]{64}$/u;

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

/**
The revision of one covered input set. Two observations of the same coverage
are comparable; a revision of a different coverage is not.
*/
export function coverageDigestFromRevision(value: string): string | undefined {
    return inputRevisionPattern.test(value) ? value : undefined;
}

export function coverageDigestFromCommandInputs(value: string): string | undefined {
    try {
        const parsed = JSON.parse(value) as { revision?: unknown };
        return typeof parsed.revision === "string" ? coverageDigestFromRevision(parsed.revision) : NO_COVERAGE_DIGEST;
    } catch {
        return NO_COVERAGE_DIGEST;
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

interface RevisionObservationBatch {
    readonly controller: AbortController;
    readonly result: Promise<WorkspaceRevisionObservation>;
    subscribers: number;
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

function observationFailure(
    purpose: CommandInputObservationDiagnostics["purpose"],
    failure: "observation_cancelled" | "observation_failed"
): WorkspaceRevisionObservation {
    return { revision: null, failure, diagnostics: observationDiagnostics(purpose, "probe_start", "unknown") };
}

function unavailableObservation(failure: CommandInputObservationFailure, diagnostics: CommandInputObservationDiagnostics): CommandInputObservation {
    return {
        revision: () => Promise.resolve(null),
        failure: () => failure,
        diagnostics: () => diagnostics
    };
}

function subscribeToRevisionBatch(
    batch: RevisionObservationBatch,
    purpose: CommandInputObservationDiagnostics["purpose"],
    signal: AbortSignal | undefined
): Promise<WorkspaceRevisionObservation> {
    batch.subscribers++;
    return new Promise((resolve) => {
        let isSettled = false;
        let isCancelled = false;
        const finish = (result: WorkspaceRevisionObservation): void => {
            if (isSettled) return;
            isSettled = true;
            signal?.removeEventListener("abort", cancel);
            if (!isCancelled) batch.subscribers--;
            resolve(isCancelled ? observationFailure(purpose, "observation_cancelled") : result);
        };
        const cancel = (): void => {
            if (isSettled || isCancelled) return;
            isCancelled = true;
            batch.subscribers--;
            if (batch.subscribers === 0) {
                // The last subscriber owns cancellation settlement. Do not
                // release its scheduler/observation guard while the probe
                // is still running or its cleanup remains in progress.
                batch.controller.abort();
            } else {
                finish(observationFailure(purpose, "observation_cancelled"));
            }
        };
        signal?.addEventListener("abort", cancel, { once: true });
        if (signal?.aborted) cancel();
        void batch.result.then(finish);
    });
}

/**
Share equivalent independently admitted observations arriving before a
probe launches. Close admission before any filesystem read: a later
caller must never receive a revision whose observation began earlier than
its request. Individual cancellation cannot abort another subscriber.
No completed revisions are retained.
*/
export function createRevisionObservationBatcher() {
    const pending = new Map<string, RevisionObservationBatch>();
    return (
        key: string,
        purpose: CommandInputObservationDiagnostics["purpose"],
        signal: AbortSignal | undefined,
        observe: (signal: AbortSignal) => Promise<WorkspaceRevisionObservation>
    ): Promise<WorkspaceRevisionObservation> => {
        if (signal?.aborted) return Promise.resolve(observationFailure(purpose, "observation_cancelled"));
        const batchKey = JSON.stringify([purpose, key]);
        const existing = pending.get(batchKey);
        if (existing && !existing.controller.signal.aborted) return subscribeToRevisionBatch(existing, purpose, signal);
        const controller = new AbortController();
        const completion = Promise.withResolvers<WorkspaceRevisionObservation>();
        const batch: RevisionObservationBatch = { controller, result: completion.promise, subscribers: 0 };
        pending.set(batchKey, batch);
        const start = async (): Promise<WorkspaceRevisionObservation> => {
            await nextEventLoopTurn();
            if (pending.get(batchKey) === batch) pending.delete(batchKey);
            return controller.signal.aborted ? observationFailure(purpose, "observation_cancelled") : observe(controller.signal);
        };
        void start()
            .then(completion.resolve)
            .catch(() => completion.resolve(observationFailure(purpose, "observation_failed")));
        return subscribeToRevisionBatch(batch, purpose, signal);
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

/**
The physical roots whose contents can be carried into an execution.
Its private scratch is initially empty; a persistent cache is a real input
unless the command uses an independently confined execution-private cache.
*/
export function commandInputRoots(
    scope: Pick<CommandExecutionScope, "workspace" | "cache">,
    definition: Pick<CommandDefinition, "cacheScope">
): string[] {
    return [scope.workspace, ...(definition.cacheScope === "execution" ? [] : [scope.cache])].map((root) => realpathSync(root));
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
The exact workspace coverage currently enforced by command confinement.
Selectors describe invocation arguments, not a read boundary. Until a
narrower boundary is independently enforced, goal evidence must cover the
entire readable workspace; a persistent cache cannot be projected away.
*/
export function commandInputCoverage(
    definition: Pick<CommandDefinition, "cacheScope" | "generatedOutputs" | "isolatedPaths">,
    selectedPaths: readonly string[] = [],
    toolchain: readonly string[] = []
): CommandInputCoverage | undefined {
    const excluded = [...excludedInputsOf(definition, selectedPaths)];
    return definition.cacheScope === "execution"
        ? {
              version: 1,
              roots: ["."],
              excluded,
              ...(toolchain.length > 0 && { toolchain: [...toolchain] })
          }
        : undefined;
}

/**
The toolchain one run used: the trusted executables and the reviewed
toolchain roots, outside the workspace.
*/
function toolchainPaths(scope: CommandExecutionScope): string[] {
    return [...Object.values(scope.executables), ...scope.toolchainRoots];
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
        definition.requiresGitHubPushTransport === true ||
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
                    Object.entries(scope.executables)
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
