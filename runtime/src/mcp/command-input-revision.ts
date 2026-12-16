/**
Observe a bounded revision of a command's readable workspace and private
inputs. The probe runs under the same independent Seatbelt read boundary.
Workspace code cannot supply a digest, probe source, exclusion list or
executable. Results expose only redacted counters and a digest.
*/
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { setImmediate as nextEventLoopTurn } from "node:timers/promises";

import { hasModeBits } from "@simulatorlife/autodev-core";

import { autodevRunDirectory } from "../shared/autodev-home.ts";
import { compareStrings } from "../shared/sorting.ts";
import { runCommand } from "../shared/subprocess.ts";
import type { CommandInputObservation } from "./command-scheduler.ts";
import {
    canonicalCommandInputCoverage,
    commandInputCoverageSchema,
    type CommandDefinition,
    type CommandInputCoverage,
    type CommandInputObservationDiagnostics,
    commandInputObservationDiagnosticsSchema,
    type CommandInputObservationFailure,
    commandInputObservationFailureSchema,
    excludedInputsOf,
    OBSERVATION_MAX_ATTEMPTS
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
const MAX_COMMAND_OBSERVATIONS = 2;
/**
The absence of a revision cache or a workspace digest. The sentinel is named
so that every path of a function states the value it returns.
*/
const NO_REVISION_CACHE = undefined;
const NO_COVERAGE_DIGEST = undefined;
const capacitySensitiveFailures = new Set<CommandInputObservationFailure>(["entry_limit", "byte_limit", "observation_timeout"]);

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
export function createRevisionObservationAdmission() {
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
                return await observe(goalObservationLimits);
            } finally {
                activeGoalObservations--;
            }
        }
        if (activeCommandObservations >= MAX_COMMAND_OBSERVATIONS) {
            return {
                revision: null,
                failure: "observation_capacity",
                diagnostics: observationDiagnostics(purpose, "capacity", "capacity_limit")
            };
        }
        activeCommandObservations++;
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
modification time without changing a single approved executable; those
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

const [maxEntriesText, maxBytesText, deadlineText, cacheFile, readBoundaryJson, excludedJson, workspaceRoot, ...roots] = process.argv.slice(1);
const maxEntries = Number(maxEntriesText);
const maxBytes = Number(maxBytesText);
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
const readBoundary = JSON.parse(readBoundaryJson);
const readableRoots = readBoundary.roots.map((root) => {
  try { return realpathSync(root); } catch { return root; }
});
const excluded = JSON.parse(excludedJson).map((output) => {
  if (!workspaceRoot || typeof output?.path !== "string" ||
      !/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u.test(output.path) ||
      output.path.split("/").some((segment) => segment === "." || segment === "..") ||
      !["file", "directory", "isolated"].includes(output.kind))
    fail("unsupported_input");
  const file = path.resolve(workspaceRoot, ...output.path.split("/"));
  if (!within(workspaceRoot, file) || file === workspaceRoot) fail("unsupported_input");
  return { file, kind: output.kind };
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
  // A covered input outside the workspace is the command's own cache.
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
      bytesProcessed: Math.min(16 * 1024 ** 3, bytesProcessed),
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
  if (!roots.some((candidate) => within(candidate, resolved) || within(resolved, candidate)))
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
    flatten(await walkRoot(root, hash, within(workspaceRoot, root) ? inputClassOf(root) ?? "source" : "cache"));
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
      hash.update(entry.contentDigest);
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

function absoluteCoverageRoots(workspace: string, coverage: CommandInputCoverage): string[] | undefined {
    const roots = [...new Set(coverage.roots)].map((relative) =>
        relative === "." ? workspace : path.resolve(workspace, relative)
    );
    if (roots.some((root) => root !== workspace && !root.startsWith(workspace + path.sep))) return undefined;
    return roots.sort(compareStrings);
}

function observationFailure(
    purpose: CommandInputObservationDiagnostics["purpose"],
    failure: "observation_cancelled" | "observation_failed"
): WorkspaceRevisionObservation {
    return { revision: null, failure, diagnostics: observationDiagnostics(purpose, "probe_start", "unknown") };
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
    const key = JSON.stringify(["workspace", workspace, canonical]);
    return batchInputObservation(key, purpose, signal, (sharedSignal) =>
        observeWorkspaceRevision(workspace, sharedSignal, canUseGoalObservation, purpose, canonical)
    );
}

function observeWorkspaceRevision(
    workspace: string,
    signal: AbortSignal,
    canUseGoalObservation: boolean,
    purpose: CommandInputObservationDiagnostics["purpose"],
    coverage: CommandInputCoverage | undefined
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
                const toolchainRoots = [path.dirname(node)];
                const cache = revisionCache(physicalWorkspace);
                const excludedInputs = coverage?.excluded ?? [];
                const roots = coverage ? absoluteCoverageRoots(physicalWorkspace, coverage) : [physicalWorkspace];
                if (!roots) return failed("unsupported_input", "coverage", "unknown");
                const profile = commandSandboxProfile(workspace, "/dev/null", "/dev/null", toolchainRoots, {
                    readOnly: true,
                    isolatedPaths: excludedInputs.filter((entry) => entry.kind === "isolated").map((entry) => entry.path),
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
                        String(probeDeadlineMs(limits.timeoutMs)),
                        cache?.file ?? "",
                        probeReadBoundary(readRoots, profile),
                        JSON.stringify(excludedInputs),
                        workspace,
                        ...roots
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
                    if (result.failure === "timeout") return failed("observation_timeout", "probe_start", "capacity_limit");
                    const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
                    if (code === "ENOENT") return failed("sandbox_unavailable", "probe_start", "sandbox_unavailable");
                    if (code === "EMFILE" || code === "ENFILE") return failed("resource_exhausted", "probe_start", "resource_limit");
                    return failed("observation_failed", "probe_start", "unknown");
                }
                const observed = parseProbeOutput(result.stdout, purpose);
                if (observed.revision === null) return observed;
                const revision = coverageDigestFromCommandInputs(result.stdout);
                return revision ? { ...observed, revision } : failed("observation_failed", "hash", "unknown");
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
The physical roots whose contents can be carried into an approved execution.
Its private scratch is initially empty; a persistent cache is a real input
unless the command uses an independently confined execution-private cache.
*/
export function commandInputRoots(
    scope: Pick<ApprovedCommandScope, "workspace" | "cache">,
    definition: Pick<CommandDefinition, "cacheScope">
): string[] {
    return [scope.workspace, ...(definition.cacheScope === "execution" ? [] : [scope.cache])].map((root) => realpathSync(root));
}

/** Return whether file is the root itself or a path below it. */
function isWithinPath(root: string, file: string): boolean {
    return file === root || file.startsWith(root + path.sep);
}

function workspaceRelativePath(workspace: string, file: string): string | undefined {
    const relative = path.relative(workspace, file).split(path.sep).join("/");
    if (relative === "") return ".";
    if (relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) return undefined;
    return relative;
}

function readJsonObject(file: string): Record<string, unknown> | undefined {
    try {
        if (!lstatSync(file).isFile()) return undefined;
        const value: unknown = JSON.parse(readFileSync(file, "utf8"));
        return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
    } catch {
        return undefined;
    }
}

function packageRootForFile(file: string, name: string, workspace: string): string | undefined {
    let current = path.dirname(realpathSync(file));
    while (isWithinPath(workspace, current)) {
        const manifest = readJsonObject(path.join(current, "package.json"));
        if (manifest?.name === name) return current;
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
    }
    return undefined;
}
function recordMissingDependencyPaths(
    requireFromPackage: ReturnType<typeof createRequire>,
    name: string,
    workspace: string,
    coveredPackages: readonly string[],
    roots: Set<string>
): boolean {
    for (const searchPath of requireFromPackage.resolve.paths(name) ?? []) {
        if (!isWithinPath(workspace, searchPath)) continue;
        const candidate = path.join(searchPath, name);
        if (coveredPackages.some((packageRoot) => isWithinPath(packageRoot, candidate))) continue;
        if (existsSync(searchPath) && realpathSync(searchPath) !== searchPath) return false;
        if (existsSync(candidate)) return false;
        const observedPath = existsSync(searchPath) ? candidate : searchPath;
        const relative = workspaceRelativePath(workspace, observedPath);
        if (!relative) return false;
        roots.add(relative);
        if (roots.size > 64) return false;
    }
    // Candidate paths above the workspace are denied by the command's
    // read boundary and cannot supply a package to this invocation.
    return true;
}


/**
Resolve the selected check's actual workspace-installed tool and its declared
runtime dependency closure. Package roots are covered by path and their links
are checked by the probe; if resolution leaves the workspace or is ambiguous,
the caller falls back to whole-workspace observation.
*/
function commandToolCoverageRoots(workspace: string, tool: string): string[] | undefined {
    const roots = new Set<string>();
    const queue: Array<{ readonly directory: string; readonly expectedName: string }> = [];
    const alias = path.join(workspace, "node_modules", tool);
    const executableLink = path.join(workspace, "node_modules", ".bin", tool);
    if (!existsSync(alias) || !existsSync(executableLink)) return undefined;
    for (const file of [alias, executableLink]) {
        const relative = workspaceRelativePath(workspace, file);
        if (!relative) return undefined;
        roots.add(relative);
    }
    const physical = realpathSync(alias);
    const relativePhysical = workspaceRelativePath(workspace, physical);
    if (!relativePhysical) return undefined;
    queue.push({ directory: physical, expectedName: tool });
    const visited = new Set<string>();
    while (queue.length > 0) {
        const item = queue.shift()!;
        const directory = realpathSync(item.directory);
        const relative = workspaceRelativePath(workspace, directory);
        if (!relative) return undefined;
        roots.add(relative);
        if (visited.has(directory)) continue;
        visited.add(directory);
        if (roots.size > 64) return undefined;
        const manifestPath = path.join(directory, "package.json");
        const manifest = readJsonObject(manifestPath);
        if (!manifest || manifest.name !== item.expectedName) return undefined;
        const requireFromPackage = createRequire(manifestPath);
        const dependencyNames = (value: unknown): string[] =>
            value !== null && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : [];
        const optionalNames = new Set(dependencyNames(manifest.optionalDependencies));
        const peerMetadata = manifest.peerDependenciesMeta;
        if (peerMetadata !== null && typeof peerMetadata === "object" && !Array.isArray(peerMetadata)) {
            for (const [name, metadata] of Object.entries(peerMetadata)) {
                if (metadata !== null && typeof metadata === "object" && !Array.isArray(metadata) &&
                    (metadata as Record<string, unknown>).optional === true) optionalNames.add(name);
            }
        }
        const dependencies = [
            ...dependencyNames(manifest.dependencies),
            ...dependencyNames(manifest.optionalDependencies),
            ...dependencyNames(manifest.peerDependencies)
        ];
        for (const dependency of [...new Set(dependencies)].sort(compareStrings)) {
            let entry: string;
            try {
                entry = requireFromPackage.resolve(dependency);
            } catch {
                if (!optionalNames.has(dependency) ||
                    !recordMissingDependencyPaths(requireFromPackage, dependency, workspace, [...visited, directory], roots))
                    return undefined;
                continue;
            }
            const dependencyRoot = packageRootForFile(entry, dependency, workspace);
            if (!dependencyRoot) return undefined;
            const dependencyRelative = workspaceRelativePath(workspace, dependencyRoot);
            if (!dependencyRelative) return undefined;
            roots.add(dependencyRelative);
            if (!visited.has(dependencyRoot)) queue.push({ directory: dependencyRoot, expectedName: dependency });

            const resolvedEntry = realpathSync(entry);
            let resolvedLinkCovered = false;
            const coveredPackages = [...visited, directory];
            for (const searchPath of requireFromPackage.resolve.paths(dependency) ?? []) {
                const candidate = path.join(searchPath, dependency);
                if (coveredPackages.some((packageRoot) => isWithinPath(packageRoot, candidate))) {
                    if (existsSync(candidate) && isWithinPath(realpathSync(candidate), resolvedEntry)) {
                        resolvedLinkCovered = true;
                        break;
                    }
                    continue;
                }
                if (!isWithinPath(workspace, searchPath)) return undefined;
                if (existsSync(searchPath) && realpathSync(searchPath) !== searchPath) return undefined;
                const candidateExists = existsSync(candidate);
                const observedPath = candidateExists || existsSync(searchPath) ? candidate : searchPath;
                const observedRelative = workspaceRelativePath(workspace, observedPath);
                if (!observedRelative) return undefined;
                roots.add(observedRelative);
                if (candidateExists) {
                    const candidatePhysical = realpathSync(candidate);
                    if (!isWithinPath(workspace, candidatePhysical)) return undefined;
                    const candidateTarget = workspaceRelativePath(workspace, candidatePhysical);
                    if (!candidateTarget) return undefined;
                    roots.add(candidateTarget);
                    if (isWithinPath(candidatePhysical, resolvedEntry)) {
                        resolvedLinkCovered = true;
                        break;
                    }
                }
                if (roots.size > 64) return undefined;
            }
            if (!resolvedLinkCovered || roots.size > 64) return undefined;
        }
    }
    return [...roots].sort(compareStrings);
}

const jscpdConfigNames = [".jscpd.json", ".jscpd.yaml", ".jscpd.yml", ".jscpdrc", ".config/jscpd.json", ".config/.jscpd.json"] as const;

function hasUncoveredGitExcludeConfiguration(workspace: string): boolean {
    try {
        const gitDirectory = path.join(workspace, ".git");
        const infoDirectory = path.join(gitDirectory, "info");
        const configurationPath = path.join(gitDirectory, "config");
        const gitStat = lstatSync(gitDirectory);
        const infoStat = lstatSync(infoDirectory);
        const configurationStat = lstatSync(configurationPath);
        if (!gitStat.isDirectory() || !infoStat.isDirectory() || !configurationStat.isFile() ||
            configurationStat.size > 1024 * 1024) return true;
        const descriptor = openSync(configurationPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const before = statSync(descriptor, { bigint: true });
            if (!before.isFile() || before.size > 1024n * 1024n) return true;
            const configuration = readFileSync(descriptor, "utf8");
            const after = statSync(descriptor, { bigint: true });
            const identity = (stat: typeof before) =>
                [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs, stat.nlink].map(String).join(":");
            if (identity(before) !== identity(after)) return true;
            return /^\s*excludesFile\s*=/imu.test(configuration);
        } finally {
            closeSync(descriptor);
        }
    } catch {
        return true;
    }
}

function configHasDynamicDependencies(workspace: string, roots: readonly string[]): boolean {
    const hasDynamicOption = (configuration: Record<string, unknown>): boolean => {
        const plugins = configuration.plugins;
        if (plugins !== undefined && !(Array.isArray(plugins) && plugins.length === 0)) return true;
        const reporters = configuration.reporters;
        if (reporters === undefined) return false;
        const allowedReporters = new Set(["console", "csv", "html", "json", "xml"]);
        return !Array.isArray(reporters) || reporters.some((reporter) => typeof reporter !== "string" || !allowedReporters.has(reporter));
    };
    for (const relative of roots) {
        const name = path.basename(relative);
        const isPackage = name === "package.json";
        const isToolConfig = jscpdConfigNames.includes(relative as (typeof jscpdConfigNames)[number]);
        if (!isPackage && !isToolConfig) continue;
        const file = path.resolve(workspace, relative);
        if (!existsSync(file)) continue;
        const manifest = isPackage ? readJsonObject(file) : undefined;
        if (isPackage && !manifest) return true;
        const configuration = isPackage ? manifest?.jscpd : readJsonObject(file);
        if (isPackage && (configuration === undefined || configuration === null)) continue;
        if (!configuration || typeof configuration !== "object" || Array.isArray(configuration) ||
            hasDynamicOption(configuration as Record<string, unknown>)) return true;
    }
    return false;
}

/**
Build a re-observable coverage only for explicit jscpd selections. The scoped
runner reads the root manifest, lock and ignore configuration, plus jscpd and
its installed dependency graph. Other checks stay on whole-workspace coverage.
*/
export function commandInputCoverage(
    definition: Pick<CommandDefinition, "cacheScope" | "generatedOutputs" | "isolatedPaths">,
    selectedPaths: readonly string[] = [],
    commandId?: string,
    workspace?: string,
    argv: readonly string[] = []
): CommandInputCoverage | undefined {
    const excluded = [...excludedInputsOf(definition, selectedPaths)];
    if (definition.cacheScope !== "execution") return undefined;
    const fullCoverage: CommandInputCoverage = { version: 1, roots: ["."], excluded };
    if (!workspace || commandId !== "duplicates") return fullCoverage;

    const selected = [...new Set([
        ...selectedPaths,
        ...argv.filter((argument) => argument.startsWith("--path=")).map((argument) => argument.slice("--path=".length))
    ])];
    const selectedWorkspaces = argv.filter((argument) => argument.startsWith("--workspace="));
    if (selectedWorkspaces.length > 0 || selected.length === 0) return fullCoverage;

    const physicalWorkspace = realpathSync(workspace);
    const roots = new Set<string>([
        "package.json",
        "pnpm-lock.yaml",
        "pnpm-workspace.yaml",
        "scripts/run-scoped-check.ts",
        ".gitignore",
        ".git/config",
        ".git/info/exclude",
        "node_modules/.modules.yaml",
        "node_modules/.pnpm/lock.yaml",
        ...jscpdConfigNames
    ]);
    const toolRoots = commandToolCoverageRoots(physicalWorkspace, "jscpd");
    if (!toolRoots) return fullCoverage;
    for (const root of toolRoots) roots.add(root);

    for (const selectedPath of selected) {
        if (!/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u.test(selectedPath) ||
            selectedPath.split("/").some((segment) => segment === "." || segment === ".."))
            return fullCoverage;
        const file = path.resolve(physicalWorkspace, selectedPath);
        if (!isWithinPath(physicalWorkspace, file)) return fullCoverage;
        let stat;
        try {
            stat = statSync(file);
        } catch {
            return fullCoverage;
        }
        if (!stat.isFile() && !stat.isDirectory()) return fullCoverage;
        const relative = workspaceRelativePath(physicalWorkspace, file);
        if (!relative || relative === ".") return fullCoverage;
        roots.add(relative);
        let current = physicalWorkspace;
        const segments = relative.split("/");
        let firstSymlinkIndex: number | undefined;
        for (const [index, segment] of segments.entries()) {
            current = path.join(current, segment);
            try {
                if (lstatSync(current).isSymbolicLink()) {
                    roots.add(segments.slice(0, index + 1).join("/"));
                    firstSymlinkIndex ??= index;
                }
            } catch {
                return fullCoverage;
            }
        }
        const physical = realpathSync(file);
        const physicalRelative = workspaceRelativePath(physicalWorkspace, physical);
        if (!physicalRelative) return fullCoverage;
        roots.add(physicalRelative);

        const logicalDirectorySegments = stat.isDirectory() ? segments : segments.slice(0, -1);
        const logicalDirectoryDepth = firstSymlinkIndex === undefined
            ? logicalDirectorySegments.length
            : Math.min(logicalDirectorySegments.length, firstSymlinkIndex);
        const logicalDirectory = logicalDirectorySegments.slice(0, logicalDirectoryDepth).join("/") || ".";
        const physicalDirectory = stat.isDirectory() ? physicalRelative : path.posix.dirname(physicalRelative);
        for (const directory of new Set([logicalDirectory, physicalDirectory])) {
            let ancestor = directory;
            for (;;) {
                roots.add(path.posix.join(ancestor, ".gitignore"));
                roots.add(path.posix.join(ancestor, ".ignore"));
                if (ancestor === ".") break;
                ancestor = path.posix.dirname(ancestor);
            }
        }
    }

    if (configHasDynamicDependencies(physicalWorkspace, [...roots])) return fullCoverage;
    for (const root of roots) {
        const resolved = path.resolve(physicalWorkspace, root);
        if (!isWithinPath(physicalWorkspace, resolved)) return fullCoverage;
    }
    // The scoped runner calls jscpd with explicit paths. Its configured
    // gitignore behavior reads .gitignore and .git/info/exclude; neither the
    // runner nor jscpd consults Git objects, so those objects are not inputs.
    const candidate = { version: 1 as const, roots: [...roots].sort(compareStrings), excluded };
    return commandInputCoverageSchema.safeParse(candidate).success ? candidate : fullCoverage;
}

export function commandInputObservation(
    catalogueRevision: string,
    commandId: string,
    definition: CommandDefinition,
    argv: readonly string[],
    scope: ApprovedCommandScope,
    canUseGoalObservation = false,
    selectedPaths: readonly string[] = []
): CommandInputObservation | null {
    const canCoalesce = definition.coalescing === "verified_inputs";
    if (!canCoalesce && !canUseGoalObservation) return null;
    const excludedInputs = excludedInputsOf(definition, selectedPaths);
    const coverage = commandInputCoverage(definition, selectedPaths, commandId, scope.workspace, argv);
    const purpose = canCoalesce ? (canUseGoalObservation ? "command_coalescing_and_goal_validation" : "command_coalescing") : "goal_validation";
    let lastFailure: CommandInputObservationFailure | undefined;
    let lastDiagnostics = observationDiagnostics(purpose, "execution_identity", "unknown");
    const unavailable: CommandInputObservation = {
        revision: () => Promise.resolve(null),
        failure: () => "execution_identity_unavailable",
        diagnostics: () => lastDiagnostics
    };
    if (commandId === "duplicates" && hasUncoveredGitExcludeConfiguration(scope.workspace)) {
        lastDiagnostics = observationDiagnostics(purpose, "coverage", "unknown");
        return {
            ...unavailable,
            failure: () => "unsupported_input",
            diagnostics: () => lastDiagnostics
        };
    }
    const expectedCoverage = coverage && canonicalCommandInputCoverage(coverage);
    const effectiveKey = (): string | undefined => {
        if (expectedCoverage) {
            const currentCoverage = commandInputCoverage(definition, selectedPaths, commandId, scope.workspace, argv);
            if (!currentCoverage || canonicalCommandInputCoverage(currentCoverage) !== expectedCoverage) return undefined;
        }
        const prepared = prepareCommand(scope, definition, argv, scope.scratch);
        return createHash("sha256")
            .update(
                JSON.stringify([
                    catalogueRevision,
                    commandId,
                    definition,
                    excludedInputs,
                    coverage && canonicalCommandInputCoverage(coverage),
                    commandId === "duplicates" && hasUncoveredGitExcludeConfiguration(scope.workspace),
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
    let key: string;
    let roots: string[];
    let node: string;
    try {
        const initialKey = effectiveKey();
        if (!initialKey) {
            lastDiagnostics = observationDiagnostics(purpose, "coverage", "filesystem_race");
            return {
                ...unavailable,
                failure: () => "unsupported_input",
                diagnostics: () => lastDiagnostics
            };
        }
        key = initialKey;
        roots = commandInputRoots(scope, definition);
        node = realpathSync(process.execPath);
    } catch {
        return unavailable;
    }
    const cache = revisionCache(realpathSync(scope.workspace));
    const scanRoots = coverage ? absoluteCoverageRoots(realpathSync(scope.workspace), coverage) : roots;
    if (!scanRoots) return unavailable;
    const probeScope: ApprovedCommandScope = {
        ...scope,
        ...(cache && { inputRevisionCacheRoot: cache.directory }),
        executables: {
            ...scope.executables,
            node
        }
    };
    // What any command of this scope can read: each execution's scratch is a
    // fresh private directory, so no part of the scratch root is readable.
    const executionRoots = commandInputRoots(scope, definition);
    const readRoots = commandSandboxReadRoots(scope.workspace, "/dev/null", executionRoots[1] ?? "/dev/null", scope.toolchainRoots);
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
            cache?.file ?? "",
            probeReadBoundary(readRoots, profile),
            JSON.stringify(excludedInputs),
            realpathSync(scope.workspace),
            ...scanRoots
        ];
        const result = await runApprovedCommand("input_revision", { ...probeDefinition, args: probeArgv }, probeArgv, probeScope, signal);
        if (signal.aborted || result.status === "cancelled") return failed("observation_cancelled", "probe_start", "unknown");
        if (result.status === "timed_out") return failed("observation_timeout", "probe_start", "capacity_limit");
        const currentKey = effectiveKey();
        if (currentKey !== key)
            return failed(currentKey ? "execution_identity_changed" : "unsupported_input", currentKey ? "execution_identity" : "coverage", "filesystem_race");
        const observed = parseProbeOutput(result.stdout, purpose);
        if (observed.failure === "observation_failed" && result.status === "startup_failure") {
            return failed("sandbox_unavailable", "probe_start", "sandbox_unavailable");
        }
        return observed;
    };
    return {
        ...(canCoalesce && { coalescingKey: key }),
        // Completion can re-observe a coverage, not a command's mutable
        // persistent cache. Never discard part of a verified execution
        // revision and present it as equivalent goal evidence.
        ...(coverage && { coverage }),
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
                    lastFailure = currentKey ? "execution_identity_changed" : "unsupported_input";
                    lastDiagnostics = observationDiagnostics(purpose, currentKey ? "execution_identity" : "coverage", "filesystem_race");
                    return null;
                }
                const observation = await batchInputObservation(JSON.stringify(["command", key]), purpose, signal, (sharedSignal) =>
                    observeWithLimits(canUseGoalObservation, purpose, (limits) =>
                        observeWithRaceRecovery(limits.timeoutMs, sharedSignal, (timeoutMs) => observe({ ...limits, timeoutMs }, sharedSignal))
                    )
                );
                const finalKey = effectiveKey();
                if (observation.revision !== null && finalKey !== key) {
                    lastFailure = finalKey ? "execution_identity_changed" : "unsupported_input";
                    lastDiagnostics = observationDiagnostics(purpose, finalKey ? "execution_identity" : "coverage", "filesystem_race");
                    return null;
                }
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
