/**
Observe a bounded revision of a command's readable workspace and private
inputs. The probe runs under the same independent Seatbelt read boundary
and a stricter no-write profile. Workspace code cannot supply a digest,
probe source, exclusion list or executable. Only a digest leaves the probe.
*/
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";

import { compareStrings } from "../shared/sorting.ts";
import type { CommandEquivalence } from "./command-scheduler.ts";
import {
  type CommandDefinition,
  type CommandInputObservationFailure,
  commandInputObservationFailureSchema
} from "./commands-catalogue.ts";
import {
  type ApprovedCommandScope,
  prepareCommand,
  runApprovedCommand
} from "./commands-execution.ts";

const OBSERVATION_MS = 10_000;
const MAX_ENTRIES = 150_000;
const MAX_BYTES = 1024 * 1024 * 1024;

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

const [maxEntriesText, maxBytesText, ...roots] = process.argv.slice(1);
const maxEntries = Number(maxEntriesText);
const maxBytes = Number(maxBytesText);
const hash = createHash("sha256");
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
function visit(file, root) {
  if (observed.length >= maxEntries) fail("entry_limit");
  const initial = lstatSync(file, { bigint: true });
  const signature = identity(initial);
  observed.push([file, signature]);
  hash.update(JSON.stringify([file, signature]));
  if (initial.isSymbolicLink()) {
    const target = readlinkSync(file);
    // Every readable link target must itself be covered by a scanned root.
    // A dangling link or an outside link is not a valid revision proof.
    if (!roots.some((candidate) => within(candidate, realpathSync(file))))
      fail("uncovered_link");
    hash.update(JSON.stringify(["link", target]));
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
      hash.update("denied-directory");
      return;
    }
    for (const name of names) visit(path.join(file, name), root);
    return;
  }
  if (!initial.isFile()) fail("unsupported_input");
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
  for (const root of roots) {
    if (realpathSync(root) !== root) fail("input_changed");
    visit(root, root);
  }
  for (const [file, signature] of observed)
    if (identity(lstatSync(file, { bigint: true })) !== signature)
      fail("input_changed");
  process.stdout.write(hash.digest("hex"));
} catch (error) {
  // Never print a path, content, credential or filesystem exception.
  process.stderr.write(error instanceof ObservationFailure ? error.message : "observation_error");
  process.exitCode = 1;
}
`;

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

export function commandInputEquivalence(
  catalogueRevision: string,
  commandId: string,
  definition: CommandDefinition,
  argv: readonly string[],
  scope: ApprovedCommandScope
): CommandEquivalence | undefined {
  if (definition.coalescing !== "verified_inputs") return undefined;
  const unavailable: CommandEquivalence = {
    key: "unavailable",
    revision: async () => null,
    failure: () => "execution_identity_unavailable"
  };
  const identity = (file: string): readonly string[] => {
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
            .map(([name, file]) => [name, identity(file)]),
          identity(process.execPath),
          scope.toolchainRoots.map(identity)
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
  const probeArgv = [
    "--input-type=module",
    "--eval",
    COMMAND_INPUT_PROBE,
    String(MAX_ENTRIES),
    String(MAX_BYTES),
    ...roots
  ];
  const probeDefinition: CommandDefinition = {
    description: "Observe the command's complete readable input revision",
    executable: "node",
    args: probeArgv,
    parameters: {},
    timeoutMs: OBSERVATION_MS,
    executionClass: "validation",
    concurrency: "read_only"
  };
  let lastFailure: CommandInputObservationFailure | undefined;
  const unavailableRevision = (
    reason: CommandInputObservationFailure
  ): null => {
    lastFailure = reason;
    return null;
  };
  return {
    key,
    failure: () => lastFailure,
    async revision(signal) {
      lastFailure = undefined;
      try {
        if (signal.aborted) return unavailableRevision("observation_cancelled");
        if (effectiveKey() !== key)
          return unavailableRevision("execution_identity_changed");
        const result = await runApprovedCommand(
          "input_revision",
          probeDefinition,
          probeArgv,
          probeScope,
          signal
        );
        if (signal.aborted || result.status === "cancelled")
          return unavailableRevision("observation_cancelled");
        if (result.status === "timed_out")
          return unavailableRevision("observation_timeout");
        if (effectiveKey() !== key)
          return unavailableRevision("execution_identity_changed");
        if (
          result.status === "succeeded" &&
          /^[a-f0-9]{64}$/u.test(result.stdout)
        )
          return result.stdout;
        // This code is fixed by the Runtime, but do not trust arbitrary stderr
        // from the OS, toolchain or process infrastructure as a diagnostic.
        const reason = commandInputObservationFailureSchema.safeParse(
          result.stderr
        );
        return unavailableRevision(
          reason.success ? reason.data : "observation_failed"
        );
      } catch {
        return unavailableRevision("observation_error");
      }
    }
  };
}
