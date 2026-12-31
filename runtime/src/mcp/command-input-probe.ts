/**
The probe program a command's input observation runs.

The probe is fixed code handed to the installed Node binary: it is not a
shell, and workspace code cannot supply a digest, a probe source, an
exclusion list or an executable. The observation that runs it lives in
`command-input-revision.ts`; this module owns the program.
*/
import { OBSERVATION_MAX_REPORTED_BYTES } from "./commands-catalogue.ts";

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

// The kind of input a failed pass stopped at: enough for the diagnostics to say
// whether dependencies, version control or sources were moving, without a path.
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
  const stoppedAt = inputClass && within(workspaceRoot, inputPath) ? path.relative(workspaceRoot, inputPath) : undefined;
  // Synchronous: the process exits right after, with walks possibly still
  // pending, and an asynchronous pipe write could be lost.
  writeSync(1, JSON.stringify({
    revision,
    failure,
    stoppedAt,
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
