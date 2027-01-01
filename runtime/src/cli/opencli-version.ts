/**
The opencli version this repository pins, the files that have to carry it,
and the command that keeps them in step.

The Runtime manifest pins the exact OpenCLI release. AutoDev may carry a
package patch when it has changes that are not upstream, and it always carries
a Browser Bridge patch against the corresponding upstream source commit. The
package patch key, file name and lockfile hash are checked when that optional
package patch exists; a fully upstreamed package patch is removed.

This module reads the version from the Runtime manifest and checks the
workspace, lockfile, patch files and installed package against it.
`opencliRepositoryDrift` is that check as a function, which the test guarding
the repository asserts is empty.
*/

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";
import { type Document, isMap, isScalar, parseAllDocuments, parseDocument } from "yaml";

/**
The package AutoDev patches and runs.
*/
export const OPENCLI_PACKAGE = "@jackwener/opencli";

/**
The OpenCLI version a Runtime manifest pins, or null when it pins none.

`runtime/package.json` is the single source of truth. The version sync
command moves a package patch when one exists and always moves the Browser
Bridge patch. A package patch is kept only while it carries changes that are
not upstream; the Browser Bridge patch is rebased onto the exact upstream
source commit and pins that commit in its header.
*/
export function pinnedOpencliVersion(manifest: string): string | null {
    let parsed: { dependencies?: Record<string, unknown> };
    try {
        parsed = JSON.parse(manifest) as typeof parsed;
    } catch {
        return null;
    }
    const declared = parsed.dependencies?.[OPENCLI_PACKAGE];
    return typeof declared === "string" && EXACT_VERSION.test(declared) ? declared : null;
}

/**
An exact release: no range operator, tag or wildcard.
*/
const EXACT_VERSION = /^\d+\.\d+\.\d+$/u;

/**
The key pnpm patches a package version under.
*/
export function opencliPatchKey(version: string): string {
    return `${OPENCLI_PACKAGE}@${version}`;
}

/**
The patch file name for optional AutoDev changes to a version.

pnpm's naming is `<scope>__<name>@<version>.patch` in the repository's
`patches/` directory. The workspace entry is present only when that file
contains package changes that are not upstream.
*/
export function opencliPatchFileName(version: string): string {
    return `patches/${OPENCLI_PACKAGE.replace("/", "__")}@${version}.patch`;
}

/**
The patch file that carries AutoDev's changes to a version's Browser Bridge
extension source.

The bridge is built from the upstream repository at the commit the patch
pins, not from the npm package, so pnpm never applies this patch; the bridge
build reads it by this name, and it moves with every version bump just like
the package patch.
*/
export function opencliBridgePatchFileName(version: string): string {
    return `patches/opencli-browser-bridge-v${version}.patch`;
}

/**
The files that state the pinned version, relative to the repository root.
*/
const MANIFEST_FILE = "runtime/package.json";
const WORKSPACE_FILE = "pnpm-workspace.yaml";
const LOCKFILE_FILE = "pnpm-lock.yaml";

/**
One file that does not say the version the repository pins.
*/
export interface OpencliVersionDrift {
    /**
  The file, relative to the repository root.
  */
    readonly file: string;
    /**
  What the file has to say.
  */
    readonly expected: string;
    /**
  What it says.
  */
    readonly found: string;
    /**
  Why the two differ, in one sentence.
  */
    readonly reason: string;
}

/**
The `patchedDependencies` map of a pnpm YAML document as string pairs, or an
empty map when the document has none.
*/
function patchedDependenciesOf(document: Document.Parsed): Map<string, string> {
    const entries = new Map<string, string>();
    const block = document.get("patchedDependencies");
    if (!isMap(block)) return entries;
    for (const pair of block.items)
        if (isScalar(pair.key) && isScalar(pair.value) && pair.value.value !== null) entries.set(String(pair.key.value), String(pair.value.value));
    return entries;
}

/**
The `patchedDependencies` entries of a pnpm workspace file, as key to the
patch file's path.
*/
export function parsePatchedDependencies(workspaceYaml: string): Map<string, string> {
    return patchedDependenciesOf(parseDocument(workspaceYaml));
}

/**
A workspace file whose patched dependencies name one version of opencli.

Every opencli entry is replaced by the one for `key`, so a version bump
retires the previous version's patch key instead of leaving it beside the
new one. Other entries, comments and the rest of the file keep their shape.
A workspace without a `patchedDependencies` block is returned unchanged.
*/
export function withOpencliPatchEntry(workspaceYaml: string, key: string, patchPath: string): string {
    const document = parseDocument(workspaceYaml);
    const block = document.get("patchedDependencies");
    if (!isMap(block)) return workspaceYaml;
    for (const existing of patchedDependenciesOf(document).keys())
        if (existing !== key && existing.startsWith(`${OPENCLI_PACKAGE}@`)) block.delete(existing);
    block.set(key, patchPath);
    return document.toString({ indent: workspaceIndent(workspaceYaml) });
}

/**
A workspace file without package patches for OpenCLI.
*/
export function withoutOpencliPatchEntry(workspaceYaml: string): string {
    const document = parseDocument(workspaceYaml);
    const block = document.get("patchedDependencies");
    if (!isMap(block)) return workspaceYaml;
    const entries = patchedDependenciesOf(document)
        .keys()
        .filter((key) => key.startsWith(`${OPENCLI_PACKAGE}@`))
        .toArray();
    if (entries.length === 0) return workspaceYaml;
    for (const key of entries) block.delete(key);
    return document.toString({ indent: workspaceIndent(workspaceYaml) });
}

/**
The indentation width a workspace file uses.

The YAML writer re-indents every block it writes back, so a file that keeps
its own shape has to be written with the width it was read at: a four-space
workspace file read and rewritten at the writer's own two-space default
would come back reformatted.
*/
const LEADING_SPACES_BEFORE_TOKEN = /^([ ]+)\S/u;

function workspaceIndent(workspaceYaml: string): number {
    for (const line of workspaceYaml.split("\n")) {
        const match = LEADING_SPACES_BEFORE_TOKEN.exec(line);
        if (match?.[1]) return match[1].length;
    }
    return 2;
}

/**
Every place the pinned version has to appear and does not.

The manifest and the workspace are read as text and judged here, so the
check is a pure function of two strings and can be tested without a
repository.
*/
export function opencliVersionDrift(input: {
    /**
  The contents of `runtime/package.json`.
  */
    readonly manifest: string;
    /**
  The contents of `pnpm-workspace.yaml`.
  */
    readonly workspace: string;
    /**
  The contents of `pnpm-lock.yaml`, when the repository has one.
  */
    readonly lockfile?: string;
    /**
  The sha256 of the patch file the repository holds.
  */
    readonly patchHash?: string;
}): OpencliVersionDrift[] {
    const version = pinnedOpencliVersion(input.manifest);
    if (version === null)
        return [
            {
                file: MANIFEST_FILE,
                expected: `an exact ${OPENCLI_PACKAGE} version`,
                found: "unpinned",
                reason: `the Runtime manifest does not pin ${OPENCLI_PACKAGE} to one exact version`
            }
        ];
    const drift: OpencliVersionDrift[] = [];

    const patched = parsePatchedDependencies(input.workspace);
    const opencliEntries = patched
        .entries()
        .filter(([key]) => key.startsWith(`${OPENCLI_PACKAGE}@`))
        .toArray();
    const expectedKey = opencliPatchKey(version);
    if (opencliEntries.length === 0 && input.patchHash !== undefined)
        drift.push({
            file: WORKSPACE_FILE,
            expected: expectedKey,
            found: "no entry",
            reason: "the package patch exists but the workspace does not apply it"
        });
    if (opencliEntries.length === 0 && input.lockfile !== undefined) {
        const staleLockEntries = parseLockfilePatchedDependencies(input.lockfile)
            .keys()
            .filter((key) => key.startsWith(`${OPENCLI_PACKAGE}@`))
            .toArray();
        if (staleLockEntries.length > 0)
            drift.push({
                file: LOCKFILE_FILE,
                expected: "no OpenCLI package patch",
                found: staleLockEntries.join(", "),
                reason: "the lockfile still records an OpenCLI package patch that the workspace no longer applies"
            });
    }
    for (const [key] of opencliEntries)
        if (key !== expectedKey)
            drift.push({
                file: WORKSPACE_FILE,
                expected: expectedKey,
                found: key,
                reason: "the workspace patches a different opencli version"
            });
    const expectedPath = opencliPatchFileName(version);
    const patchPath = patched.get(expectedKey);
    if (patchPath !== undefined && patchPath !== expectedPath)
        drift.push({
            file: WORKSPACE_FILE,
            expected: expectedPath,
            found: patchPath,
            reason: "the patched dependency does not point at the patch file"
        });

    // The lockfile records the hash of the patch it installed, so it says
    // which patch the bridge is really running: a patch file that was edited
    // and not installed leaves the repository describing code the site never
    // serves.
    drift.push(
        ...lockfilePatchDrift({
            ...(input.lockfile !== undefined && { lockfile: input.lockfile }),
            ...(input.patchHash !== undefined && { patchHash: input.patchHash }),
            key: expectedKey
        })
    );
    return drift;
}

/**
What the lockfile says about the patch that was installed.

The lockfile records the hash of the patch file it installed, so it says
which patch the bridge is really running: a patch file that was edited and
not installed leaves the repository describing code the site never serves.
*/
function lockfilePatchDrift(input: { readonly lockfile?: string; readonly patchHash?: string; readonly key: string }): OpencliVersionDrift[] {
    if (input.lockfile === undefined || input.patchHash === undefined) return [];
    const hash = parseLockfilePatchedDependencies(input.lockfile).get(input.key);
    if (hash === undefined)
        return [
            {
                file: LOCKFILE_FILE,
                expected: input.key,
                found: "no entry",
                reason: "the lockfile installs no patch for the pinned version"
            }
        ];
    if (hash === input.patchHash) return [];
    return [
        {
            file: LOCKFILE_FILE,
            expected: input.patchHash,
            found: hash,
            reason: "the lockfile installs a different patch than the repository holds"
        }
    ];
}

/**
The `patchedDependencies` entries of a pnpm lockfile, as key to the sha256
of the patch file pnpm installed.

The hash is the sha256 of that file's bytes: it says which patch the running
code came from, so the patch in the repository can be checked against it.
pnpm writes the lockfile as several YAML documents (the package manager's own
environment first, then the project's), and the entries are read from the
document that carries them.
*/
export function parseLockfilePatchedDependencies(lockfile: string): Map<string, string> {
    for (const document of parseAllDocuments(lockfile)) {
        const entries = patchedDependenciesOf(document);
        if (entries.size > 0) return entries;
    }
    return new Map();
}

function manifestPath(root: string): string {
    return path.join(root, MANIFEST_FILE);
}

function workspacePath(root: string): string {
    return path.join(root, WORKSPACE_FILE);
}

function readLockfile(root: string): string | undefined {
    const lockfile = path.join(root, LOCKFILE_FILE);
    return existsSync(lockfile) ? readFileSync(lockfile, "utf8") : undefined;
}

/**
The hash of the patch the repository holds.

It is the sha256 of the patch file's bytes, which is what pnpm records in
the lockfile: the two together say whether the code the bridge runs is the
patch in this repository. A repository without the patch file has no hash.
*/
function patchHash(root: string, version: string): string {
    const file = path.join(root, opencliPatchFileName(version));
    if (!existsSync(file)) return "";
    return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/**
The version of the opencli package that is installed, when one is.

The installed package is what the bridge runs, so a tree whose installed
version is not the pinned one serves turns from code the repository does
not describe. The check reports it; it cannot repair it, because only an
install can.
*/
function installedVersion(root: string): string | null {
    const manifest = path.join(root, "runtime", "node_modules", ...OPENCLI_PACKAGE.split("/"), "package.json");
    if (!existsSync(manifest)) return null;
    try {
        const parsed = JSON.parse(readFileSync(manifest, "utf8")) as {
            version?: unknown;
        };
        return typeof parsed.version === "string" ? parsed.version : null;
    } catch {
        return null;
    }
}

function write(root: string): void {
    const version = pinnedOpencliVersion(readFileSync(manifestPath(root), "utf8"));
    if (version === null) throw new Error(`${MANIFEST_FILE} does not pin ${OPENCLI_PACKAGE} to one exact version`);
    const workspaceFile = workspacePath(root);
    let workspace = readFileSync(workspaceFile, "utf8");
    const patches = path.join(root, "patches");
    const entries = existsSync(patches) ? readdirSync(patches) : [];
    const packagePatchPrefix = "@jackwener__opencli@";
    const packagePatchFiles = entries.filter((entry) => entry.startsWith(packagePatchPrefix));
    if (packagePatchFiles.length > 1) throw new Error("The patches directory contains multiple OpenCLI package patches.");
    const hasPackagePatch = packagePatchFiles.length === 1;
    if (hasPackagePatch) {
        const packagePatch = packagePatchFiles[0]!;
        const canonical = path.basename(opencliPatchFileName(version));
        if (packagePatch !== canonical) renameSync(path.join(patches, packagePatch), path.join(patches, canonical));
        workspace = withOpencliPatchEntry(workspace, opencliPatchKey(version), opencliPatchFileName(version));
    } else {
        workspace = withoutOpencliPatchEntry(workspace);
    }
    writeFileSync(workspaceFile, workspace);

    // The Browser Bridge is always built from its pinned source patch; the
    // version sync moves that patch name while its release commit is rebased.
    const bridgePatchPath = path.basename(opencliBridgePatchFileName(version));
    for (const entry of entries)
        if (entry !== bridgePatchPath && entry.startsWith("opencli-browser-bridge-v"))
            renameSync(path.join(patches, entry), path.join(root, opencliBridgePatchFileName(version)));
    writeLine(`opencli pinned at ${version}`);
}

/**
Every statement about the pinned version the repository at `root` gets
wrong.

It judges the manifest, the workspace patch key and the lockfile with
`opencliVersionDrift`, and adds what only a repository can say: whether the
patch file is there, and whether the installed package is the pinned one.
An empty list is a repository whose bridge runs the code AutoDev patched.
*/
export function opencliRepositoryDrift(root: string): OpencliVersionDrift[] {
    const manifest = readFileSync(manifestPath(root), "utf8");
    const version = pinnedOpencliVersion(manifest);
    if (version === null) return opencliVersionDrift({ manifest, workspace: "" });
    const lockfile = readLockfile(root);
    const hash = patchHash(root, version);
    const drift = opencliVersionDrift({
        manifest,
        workspace: readFileSync(workspacePath(root), "utf8"),
        ...(lockfile !== undefined && { lockfile }),
        ...(hash !== "" && { patchHash: hash })
    });
    const workspace = readFileSync(workspacePath(root), "utf8");
    const packagePatchPath = parsePatchedDependencies(workspace).get(opencliPatchKey(version));
    if (packagePatchPath !== undefined && !existsSync(path.join(root, packagePatchPath)))
        drift.push({
            file: packagePatchPath,
            expected: "present",
            found: "missing",
            reason: "the workspace applies a package patch that is not in the repository"
        });
    const bridgePatch = opencliBridgePatchFileName(version);
    if (!existsSync(path.join(root, bridgePatch)))
        drift.push({
            file: bridgePatch,
            expected: "present",
            found: "missing",
            reason: "the Browser Bridge patch for the pinned version is not in the repository"
        });
    const installed = installedVersion(root);
    if (installed !== null && installed !== version)
        drift.push({
            file: `runtime/node_modules/${OPENCLI_PACKAGE}`,
            expected: version,
            found: installed,
            reason: "the installed package is not the pinned version"
        });
    return drift;
}

function isRepositoryConsistent(root: string): boolean {
    const drift = opencliRepositoryDrift(root);
    const version = pinnedOpencliVersion(readFileSync(manifestPath(root), "utf8")) ?? "(unpinned)";
    if (drift.length === 0) {
        writeLine(`opencli ${version}: manifest, optional package patch, Browser Bridge patch, lockfile and installed package agree`);
        return true;
    }
    for (const entry of drift) writeErrorLine(`${entry.file}: ${entry.reason} (expected ${entry.expected}, found ${entry.found})`);
    writeErrorLine(`opencli ${version} is not consistent; run: node runtime/src/cli/opencli-version.ts --write`);
    return false;
}

const IS_MAIN = isEntryPoint(import.meta.url);

function setExitCode(exitCode: number): void {
    process.exitCode = exitCode;
}

if (IS_MAIN) {
    const root = resolveRuntimeSourceRoot(import.meta.dirname);
    if (process.argv.includes("--write")) write(root);
    else if (!isRepositoryConsistent(root)) setExitCode(1);
}
