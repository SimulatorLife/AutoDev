/**
Observe a bounded revision of a command's readable workspace and private
inputs. The probe runs under the same independent Seatbelt read boundary
and a stricter no-write profile. Workspace code cannot supply a digest,
probe source, exclusion list or executable. Only a digest leaves the probe.
*/
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { compareStrings } from "../shared/sorting.ts";
import type { CommandInputObservation } from "./command-scheduler.ts";
import {
  type CommandDefinition,
  type CommandInputObservationFailure,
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
  timeoutMs: 10_000, maxEntries: 150_000, maxBytes: 1024 ** 3
};
const goalObservationLimits = {
  timeoutMs: 45_000, maxEntries: 225_000, maxBytes: 16 * 1024 ** 3
};
type InputObservationLimits = typeof commandObservationLimits;
const MAX_GOAL_OBSERVATIONS = 2;
const activeGoalObservations = new Set<symbol>();
const capacitySensitiveFailures = new Set<CommandInputObservationFailure>([
  "entry_limit", "byte_limit", "observation_timeout"
]);

async function observeWithLimits(
  canUseGoalObservation: boolean,
  observe: (limits: InputObservationLimits) => Promise<WorkspaceRevisionObservation>
): Promise<WorkspaceRevisionObservation> {
  if (!canUseGoalObservation || activeGoalObservations.size >= MAX_GOAL_OBSERVATIONS) {
    const result = await observe(commandObservationLimits);
    if (canUseGoalObservation && result.failure && capacitySensitiveFailures.has(result.failure)) {
      return { revision: null, failure: "observation_capacity" };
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
import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readdirSync,
  readlinkSync, readSync, realpathSync
} from "node:fs";
import path from "node:path";

const [maxEntriesText, maxBytesText, readRootsJson, ...roots] = process.argv.slice(1);
const readableRoots = JSON.parse(readRootsJson).map((root) => {
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
});
const maxEntries = Number(maxEntriesText);
const maxBytes = Number(maxBytesText);
const observed = [];
let bytes = 0;
const buffer = Buffer.alloc(64 * 1024);
const identity = (stat) => [
  stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs,
  stat.birthtimeNs, stat.nlink
].map(String).join(":");
const within = (root, file) => file === root || file.startsWith(root + path.sep);
const inaccessible = (error) => error?.code === "EACCES" || error?.code === "EPERM";
class ObservationFailure extends Error {}
const fail = (reason) => { throw new ObservationFailure(reason); };

function deniedExternalFile(resolved) {
  // A directory can expose descendants through alternate paths. An
  // executable in the sandbox's normal read roots may also be usable.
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
  if (observed.length >= maxEntries) fail("entry_limit");
  const initial = lstatSync(file, { bigint: true });
  const signature = identity(initial);
  const entry = { file, signature, hash };
  observed.push(entry);
  if (initial.isSymbolicLink()) {
    const target = readlinkSync(file);
    const resolved = realpathSync(file);
    if (!roots.some((candidate) => within(candidate, resolved))) {
      entry.deniedLinkIdentity = deniedExternalFile(resolved);
    }
    entry.rawLink = target;
    entry.resolvedLink = resolved;
    return;
  }
  if (initial.isDirectory()) {
    if (!within(root, realpathSync(file))) fail("input_changed");
    let names;
    try {
      names = readdirSync(file).sort();
    } catch (error) {
      if (!inaccessible(error)) throw error;
      // The probe has exactly the command's read confinement. A denied
      // directory contributes its identity but no inaccessible contents.
      entry.deniedDirectory = true;
      return;
    }
    for (const name of names) visit(path.join(file, name), root, hash);
    return;
  }
  // Commands cannot connect to Unix sockets. Preserve the endpoint's
  // identity and type without pretending it has readable file contents.
  if (initial.isSocket()) return;
  if (!initial.isFile()) fail("unsupported_input");
  entry.regularFile = true;
}

function hashFile({ file, signature, hash }) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (!inaccessible(error)) throw error;
    hash.update("denied-file");
    return;
  }
  try {
    const before = fstatSync(fd, { bigint: true });
    if (identity(before) !== signature || !before.isFile())
      fail("input_changed");
    if (before.size > BigInt(maxBytes - bytes)) fail("byte_limit");
    let count;
    let length = 0;
    do {
      count = readSync(fd, buffer, 0, buffer.length, null);
      bytes += count;
      length += count;
      if (bytes > maxBytes) fail("byte_limit");
      hash.update(buffer.subarray(0, count));
    } while (count !== 0);
    if (BigInt(length) !== before.size ||
        identity(fstatSync(fd, { bigint: true })) !== signature)
      fail("input_changed");
  } finally {
    closeSync(fd);
  }
}
try {
  // Establish topology and coverage for every root before reading file
  // bodies. A late uncovered link cannot waste the byte budget on a proof
  // that will never succeed.
  const hashes = roots.map((root) => {
    if (realpathSync(root) !== root) fail("input_changed");
    const hash = createHash("sha256");
    visit(root, root, hash);
    return hash;
  });
  for (const entry of observed) {
    const { file, signature, hash, rawLink, deniedDirectory, regularFile, deniedLinkIdentity, resolvedLink } = entry;
    hash.update(JSON.stringify([file, signature]));
    if (deniedLinkIdentity !== undefined) {
      hash.update(JSON.stringify(["denied-external-file", rawLink, resolvedLink, deniedLinkIdentity]));
    } else if (rawLink !== undefined) hash.update(JSON.stringify(["link", rawLink]));
    else if (deniedDirectory) hash.update("denied-directory");
    else if (regularFile) hashFile(entry);
  }
  for (const { file, signature, resolvedLink, deniedLinkIdentity } of observed) {
    if (identity(lstatSync(file, { bigint: true })) !== signature ||
        (resolvedLink !== undefined && realpathSync(file) !== resolvedLink) ||
        (deniedLinkIdentity !== undefined && deniedExternalFile(resolvedLink) !== deniedLinkIdentity))
      fail("input_changed");
  }
  const digests = hashes.map((hash) => hash.digest("hex"));
  const combined = createHash("sha256").update(JSON.stringify(digests)).digest("hex");
  process.stdout.write(combined + " " + digests[0]);
} catch (error) {
  // Never print a path, content, credential or filesystem exception.
  process.stderr.write(error instanceof ObservationFailure ? error.message : "observation_error");
  process.exitCode = 1;
}
`;

const inputRevisionPattern = /^[a-f0-9]{64} ([a-f0-9]{64})$/u;
const executeInputProbe = promisify(execFile);

export function workspaceDigestFromCommandInputs(value: string): string | undefined {
  return inputRevisionPattern.exec(value)?.[1];
}

/**
Use the same bounded scanner and read confinement as the workspace portion
of the command probe. Scratch and cache are outside this observation.
*/
export type WorkspaceRevisionObservation =
  | { readonly revision: string; readonly failure?: undefined }
  | { readonly revision: null; readonly failure: CommandInputObservationFailure };

export function observeCommandWorkspaceRevision(
  workspace: string,
  signal?: AbortSignal,
  canUseGoalObservation = false
): Promise<WorkspaceRevisionObservation> {
  return observeWithLimits(canUseGoalObservation, async (limits) => {
    try {
      const physicalWorkspace = realpathSync(workspace);
      if (physicalWorkspace !== workspace) return { revision: null, failure: "execution_identity_changed" };
      const node = realpathSync(process.execPath);
      const toolchainRoots = [path.dirname(node)];
      const profile = commandSandboxProfile(
        workspace, "/dev/null", "/dev/null", toolchainRoots, { readOnly: true }
      );
      const readRoots = commandSandboxReadRoots(workspace, "/dev/null", "/dev/null", toolchainRoots);
      const { stdout } = await executeInputProbe("/usr/bin/sandbox-exec", [
        "-p", profile, node, "--input-type=module", "--eval", COMMAND_INPUT_PROBE,
        String(limits.maxEntries), String(limits.maxBytes), JSON.stringify(readRoots), workspace
      ], {
        cwd: workspace,
        env: {},
        timeout: limits.timeoutMs,
        maxBuffer: 1024,
        ...(signal && { signal })
      });
      const revision = workspaceDigestFromCommandInputs(stdout);
      return revision ? { revision } : { revision: null, failure: "observation_failed" };
    } catch (error) {
      if (signal?.aborted) return { revision: null, failure: "observation_cancelled" };
      const subprocess = error as { killed?: boolean; stderr?: string };
      if (subprocess.killed) return { revision: null, failure: "observation_timeout" };
      const failure = commandInputObservationFailureSchema.safeParse(subprocess.stderr);
      return { revision: null, failure: failure.success ? failure.data : "observation_failed" };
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
function compareEntriesByKey(
  left: readonly [string, string],
  right: readonly [string, string]
): number {
  return compareStrings(left[0], right[0]);
}

function executionFileIdentity(file: string): readonly string[] {
  const physical = realpathSync(file);
  const stat = statSync(physical, { bigint: true });
  return [
    physical,
    stat.dev,
    stat.ino,
    stat.mode,
    stat.size,
    stat.mtimeNs,
    stat.ctimeNs,
    stat.birthtimeNs
  ].map(String);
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
  const unavailable: CommandInputObservation = {
    revision: () => Promise.resolve(null),
    failure: () => "execution_identity_unavailable"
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
          [scope.workspace, scope.scratch, scope.cache].map((root) =>
            realpathSync(root)
          ),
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
    roots = [scope.workspace, scope.scratch, scope.cache].map((root) =>
      realpathSync(root)
    );
    node = realpathSync(process.execPath);
  } catch {
    return unavailable;
  }
  const probeScope: ApprovedCommandScope = {
    ...scope,
    executables: {
      ...scope.executables,
      node
    }
  };
  const readRoots = JSON.stringify(commandSandboxReadRoots(
    scope.workspace, scope.scratch, scope.cache, scope.toolchainRoots
  ));
  const observe = async (
    { maxEntries, maxBytes, timeoutMs }: InputObservationLimits,
    signal: AbortSignal
  ): Promise<WorkspaceRevisionObservation> => {
    const probeArgv = [
      "--input-type=module", "--eval", COMMAND_INPUT_PROBE,
      String(maxEntries), String(maxBytes), readRoots, ...roots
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
    const result = await runApprovedCommand(
      "input_revision", probeDefinition, probeArgv, probeScope, signal
    );
    if (signal.aborted || result.status === "cancelled")
      return { revision: null, failure: "observation_cancelled" };
    if (result.status === "timed_out")
      return { revision: null, failure: "observation_timeout" };
    if (effectiveKey() !== key)
      return { revision: null, failure: "execution_identity_changed" };
    if (result.status === "succeeded" && inputRevisionPattern.test(result.stdout))
      return { revision: result.stdout };
    const reason = commandInputObservationFailureSchema.safeParse(result.stderr);
    return { revision: null, failure: reason.success ? reason.data : "observation_failed" };
  };
  let lastFailure: CommandInputObservationFailure | undefined;
  const unavailableRevision = (
    reason: CommandInputObservationFailure
  ): null => {
    lastFailure = reason;
    return null;
  };
  return {
    ...(canCoalesce && { coalescingKey: key }),
    failure: () => lastFailure,
    async revision(signal) {
      lastFailure = undefined;
      try {
        if (signal.aborted) return unavailableRevision("observation_cancelled");
        if (effectiveKey() !== key)
          return unavailableRevision("execution_identity_changed");
        const observation = await observeWithLimits(canUseGoalObservation, (limits) => observe(limits, signal));
        lastFailure = observation.failure;
        return observation.revision;
      } catch {
        return unavailableRevision("observation_error");
      }
    }
  };
}
